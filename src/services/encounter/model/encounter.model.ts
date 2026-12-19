import { addOwnQuestions, OwnQuestion, questionAsked } from "../domain/ownQuestions";
import { replyAsks } from "../domain/asked";
import { ownWordsFit, TIME_EXPRESSION } from "../domain/ownWords";
import type { DoctorOnCheckin } from "../../agent/prompt/system";
import { bodyFor, BodyQuestion, regionsKey, regionsLine, sanitizeRegions } from "../domain/bodyRegions";
import { EncounterRoute, EncounterStatus, EncounterTrend } from "@prisma/client";
import prisma from "../../../utility/prismaClient";
import { getLLM } from "../../agent/llm/openai.client";
import { regionFromTimeZone } from "../../agent/safety/policy";
import { classify, DIAGNOSIS_DECLINE, PROMPT_VERSION as CLASSIFY_VERSION } from "../llm/classify";
import { fillSlot, sanitize, PROMPT_VERSION as SLOTFILL_VERSION } from "../llm/slotFill";
import { escalationFor, NEUTRAL_CLOSE } from "../domain/escalation";
import { confirmKey, confirmSlotFor, declinedLines, doctorSignFlags, isConfirmKey, labelsOf, reportedLines, RULES, withFlags, withMatches } from "../domain/redflags";
import { postCorrectionNote } from "../../seam/phase1/consultNote";
import { CarePlanService } from "../../careplan/carePlan.service";
import { ownDataBlocks } from "../domain/context";
import { closeUnfollowed, closeVerdict, CheckinOutcome, followUpAck, followUpAsk, followUpFor, FollowUp, FOLLOW_UP_CHOICES, FOLLOW_UP_WINDOW_DAYS, CheckInRecord, nextFollowUpDay, nextAskDay } from "../domain/followUp";
import type { CheckinRow, DoctorLink } from "../../signals/domain/view";
import moment from "moment-timezone";
import { mergeSigns, NONE, rescreenFor, RouteChoice, ROUTE_OF, routeDecided } from "../domain/rescreen";
import { buildPatientSnapshot } from "../../agent/context/snapshot";
import { recentMeals, windowDays, type RecentMeal } from "../domain/recentMeals";
import { resolveProtocol, slug } from "../domain/protocols";
import { applyAnswer, historyComplete, isSafetySlot, markAsked, nextStep, open, questionFor, shouldHalt } from "../domain/stateMachine";
import { bookingReason, handout, recapLines } from "../domain/summary";
import type { SameDayAdvice } from "../domain/sameDay";
import { EncounterState, emptyState, Protocol, Slot, SlotValue, TrippedFlag } from "../domain/types";
import { calculateAgeFromDob } from "../../../utils/calculateAgefromDob";
import { checkinModeFor } from "../domain/mode";
import { CHECKIN_DISCLAIMER, type Assessment } from "../domain/assessment";
import { alreadyMentioned, GATE_DAYS, strictestGate, TrainingGate, trainingGateFor } from "../domain/trainingGate";
import { itemsOf } from "../../careplan/carePlan.domain";
import { requestConsultForEncounter } from "../../seam/phase1/consult.model";

/**
 * Persistence and orchestration for the check-in.
 *
 * The domain layer decides; this file stores the result and returns a view.
 * Two things it must never do: write a self-reported symptom into
 * PatientSummary, and let a model's answer through without `sanitize`.
 */

const CONSENT_VERSION = "checkin.v1";

/* ------------------------------- row ⇄ state ------------------------------- */

const toState = (row: any): EncounterState => ({
  complaintKey: row.complaintKey,
  protocolVersion: row.protocolVersion,
  phase: row.phase,
  complaintText: row.complaintText,
  slots: (row.slots ?? {}) as Record<string, SlotValue>,
  askedKeys: row.askedKeys ?? [],
  redFlags: withMatches((row.redFlags ?? []) as TrippedFlag[], { slots: (row.slots ?? {}) as Record<string, SlotValue>, complaintKey: row.complaintKey }),
  turns: row.turns ?? 0,
});

const persist = (id: string, state: EncounterState) =>
  prisma.encounter.update({
    where: { id },
    data: {
      phase: state.phase,
      slots: state.slots as any,
      askedKeys: state.askedKeys,
      redFlags: state.redFlags as any,
      turns: state.turns,
    },
  });

/** Append-only. Sequence is derived from the count so events cannot be reordered. */
const logEvent = async (encounterId: string, kind: string, payload?: any, slotKey?: string, model?: string, promptVersion?: string) => {
  const seq = await prisma.encounterEvent.count({ where: { encounterId } });
  return prisma.encounterEvent
    .create({ data: { encounterId, seq, kind, slotKey: slotKey ?? null, payload: payload ?? undefined, model: model ?? null, promptVersion: promptVersion ?? null } })
    .catch((e) => console.error("encounter event write failed", e));
};

/* --------------------------------- views ---------------------------------- */

export type QuestionView = { slot: Slot; phase: string; progress: { asked: number; total: number } };

export type EncounterView = {
  id: string;
  status: EncounterStatus;
  complaintKey: string;
  complaintTitle: string;
  complaintText: string;
  phase: string;
  opener: string;
  question: QuestionView | null;
  escalation: ReturnType<typeof escalationFor>;
  recap: { question: string; answer: string }[];
  neutralClose: string | null;
  route: EncounterRoute;
  bookingId: string | null;
  createdAt: Date;
  /** Phase 2: the episode's trajectory and whether it needs checking on. */
  followUp: FollowUp | null;
};

const view = (
  row: any,
  state: EncounterState,
  protocol: Protocol,
  region: ReturnType<typeof regionFromTimeZone>,
  checkIns: CheckInRecord[] | null = null
): EncounterView => {
  const step = nextStep(state, protocol);
  const total = protocol.slots.filter((s) => s.required).length;
  const asked = protocol.slots.filter((s) => s.required && state.askedKeys.indexOf(s.key) >= 0).length;
  const done = step.kind === "done";
  return {
    id: row.id,
    status: row.status,
    complaintKey: state.complaintKey,
    complaintTitle: protocol.title,
    complaintText: state.complaintText,
    phase: step.phase,
    opener: protocol.opener,
    question: step.kind === "ask" ? { slot: step.slot, phase: step.phase, progress: { asked, total } } : null,
    escalation: escalationFor(state.redFlags, region),
    recap: done ? recapLines(state, protocol) : [],
    // The close is withheld when the interview halted on a crisis — that screen is the escalation, not a recap.
    neutralClose: done && !shouldHalt(state.redFlags) ? NEUTRAL_CLOSE : null,
    route: row.route,
    bookingId: row.bookingId,
    createdAt: row.createdAt,
    // Only once the interview is finished — mid-interview there is nothing to follow up on yet.
    followUp: done && checkIns ? followUpFor(row.createdAt, checkIns) : null,
  };
};

/**
 * A check-in as the app draws it inside the Ollie chat (Sep 16 2026): its
 * state, how far the history has got, and the question being asked — with its
 * options, so the answer can be tapped instead of typed.
 */
export type CheckinThreadView = {
  id: string;
  /** A warning sign matched and the patient hasn't chosen yet (doctor now / more questions): nothing is asked, no buttons. */
  escalated?: boolean;
  about: string;
  /** active = interview in progress · paused = End tapped (answers kept) · assessed = ended with an assessment · halted = crisis stop · closed = finished elsewhere. */
  state: "active" | "paused" | "assessed" | "halted" | "closed" | "followup";
  /** Set with state "followup": Ollie has asked how a finished check-in is now, and the three answers are the chips. */
  followUp?: { day: number };
  progress: { covered: number; total: number };
  historyComplete: boolean;
  /**
   * "Get my assessment" (Dec 8 2026): the history is covered AND Ollie's last
   * reply is not waiting on an answer. While Ollie asks its own follow-up the
   * button would be a second instruction beside the question.
   */
  canAssess: boolean;
  /** `body`: this question also shows the tappable figure (domain/bodyRegions.ts). */
  question: { slotKey: string; prompt: string; kind: string; options: { value: string; label: string }[] | null; range: [number, number] | null; body?: BodyQuestion | null } | null;
  disclaimer: string;
};

/** Ollie's reply ends by asking something (its last sentence is a question). */
const endsWithQuestion = (text: string) => /\?["')\]]*\s*$/.test(text.trim());

/** One word for where a check-in stands — the same reading in the chat header, the list and the summary. */
const recordState = (row: { status: string; phase: string }, assessed: boolean): CheckinThreadView["state"] =>
  row.status === "CLOSED" ? "closed" : row.status === "ABANDONED" ? "paused" : checkinModeFor(row).active ? "active" : assessed ? "assessed" : "halted";

const patientContext = async (patientId: string) => {
  const p = await prisma.patient.findUnique({ where: { id: patientId }, select: { firstName: true, dob: true, gender: true, timeZone: true } });
  return {
    firstName: p?.firstName ?? null,
    age: p?.dob ? calculateAgeFromDob(p.dob as any) : null,
    sex: p?.gender ?? null,
    region: regionFromTimeZone(p?.timeZone ?? null),
  };
};

/* -------------------------------- commands -------------------------------- */

/**
 * The Ollo doctor request each check-in led to, for Signals (Phase 1): the
 * live one, else the latest a doctor took, else the latest. Scoped by the
 * encounter ids the caller already loaded for its own patient.
 */
/** "Dr. Rossi" from the record's clinician name. */
const doctorName = (full: string) => (full.trim() ? `Dr. ${full.trim().split(/\s+/).slice(-1)[0]}` : null);

const doctorLinks = async (encounterIds: string[]): Promise<Map<string, DoctorLink>> => {
  const out = new Map<string, DoctorLink>();
  if (!encounterIds.length) return out;
  const consults = await prisma.consultRequest.findMany({
    where: { encounterId: { in: encounterIds } },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      encounterId: true,
      status: true,
      claimedById: true,
      claimedBy: { select: { lastName: true } },
      record: { select: { id: true } },
      urgency: true,
      updatedAt: true,
      calls: { where: { answeredAt: { not: null } }, select: { answeredAt: true, endedAt: true } },
    },
  });
  const live = ["WAITING", "CLAIMED", "IN_VISIT"];
  for (const id of encounterIds) {
    const mine = consults.filter((c) => c.encounterId === id);
    const pick = mine.find((c) => live.indexOf(c.status) >= 0) ?? mine.find((c) => !!c.claimedById) ?? mine[0];
    if (!pick) continue;
    const ms = pick.calls.reduce((t, k) => t + Math.max(0, (k.endedAt ?? new Date()).getTime() - k.answeredAt!.getTime()), 0);
    out.set(id, {
      consultId: pick.id,
      status: pick.status,
      doctor: pick.claimedBy ? `Dr. ${pick.claimedBy.lastName}`.trim() : null,
      callMinutes: pick.calls.length ? Math.max(1, Math.round(ms / 60000)) : null,
      hasRecord: !!pick.record,
      urgency: pick.urgency,
      endedAt: pick.status === "EXPIRED" ? pick.updatedAt.toISOString() : null,
    });
  }
  return out;
};


/** The doctor's warning signs from recent visits (Dec 10 2026), raise-only; a load failure never blocks a check-in. */
const withDoctorSigns = async (patientId: string, state: EncounterState, protocol: Protocol, text?: string | null): Promise<EncounterState> => {
  if (!text?.trim()) return state;
  const signs = await CarePlanService.advice(patientId)
    .then((a) => a.warningSigns)
    .catch((e) => {
      console.warn("[checkin] doctor warning signs unavailable", (e as Error)?.message);
      return [] as { text: string; itemId: string; from: string }[];
    });
  const extra = doctorSignFlags(text, signs);
  if (!extra.length) return state;
  const next = { ...state, redFlags: withFlags(state.redFlags, extra) };
  return { ...next, phase: nextStep(next, protocol).phase };
};

class EncounterService {
  /** Opens a check-in from the patient's own words. The text prescan runs before any question. */
  /**
   * The check-in already on record for this complaint, if one is: open,
   * assessed or ended in the last GATE_DAYS. Seen Oct 7 2026: "I still have
   * pain in my lower back, so make the session…" opened a SECOND back-pain
   * check-in two hours after the day-3 follow-up of the first, and the new
   * one then held every training request. A symptom on record is followed
   * up, not re-interviewed.
   */
  async existingFor(patientId: string, complaintKey: string) {
    const since = new Date(Date.now() - GATE_DAYS * 86400000);
    const row = await prisma.encounter.findFirst({
      where: { patientId, complaintKey, status: { in: ["OPEN", "ABANDONED"] }, OR: [{ updatedAt: { gte: since } }, { checkIns: { some: { createdAt: { gte: since } } } }] },
      orderBy: { updatedAt: "desc" },
    });
    if (!row) return null;
    const assessed = await prisma.encounterEvent.findFirst({ where: { encounterId: row.id, kind: "assessment" }, select: { id: true } });
    const recordedState: CheckinThreadView["state"] = row.status === "ABANDONED" ? "paused" : checkinModeFor(row).active ? "active" : assessed ? "assessed" : "halted";
    return { row, state: toState(row), protocol: resolveProtocol(row.complaintKey), recordedState };
  }

  async start(patientId: string, complaintText: string, opts: { threadId?: string | null; newEpisode?: boolean } = {}) {
    const ctx = await patientContext(patientId);
    const { complaintKey, askingForDiagnosis } = await classify(getLLM(), complaintText);
    const protocol = resolveProtocol(complaintKey);
    // general_unwell is a catch-all, not a complaint — two of those may well be different things.
    const existing = !opts.newEpisode && protocol.key !== "general_unwell" ? await this.existingFor(patientId, protocol.key) : null;
    if (existing) return { existing };
    const opened = open(emptyState(protocol.key, complaintText.trim(), protocol.version), protocol);
    const state = await withDoctorSigns(patientId, opened, protocol, complaintText);

    const row = await prisma.encounter.create({
      data: {
        patientId,
        complaintKey: protocol.key,
        protocolVersion: protocol.version,
        complaintText: state.complaintText,
        phase: state.phase,
        slots: state.slots as any,
        askedKeys: state.askedKeys,
        redFlags: state.redFlags as any,
        turns: 0,
        consentVersion: CONSENT_VERSION,
        region: ctx.region,
        // Set when the check-in runs as a conversation, so the agent loop can
        // find it again from the thread alone (Sep 16 2026).
        threadId: opts.threadId ?? null,
      },
    });

    await logEvent(row.id, "open", { complaintKey: protocol.key, askingForDiagnosis }, undefined, undefined, CLASSIFY_VERSION);
    if (state.redFlags.length) await logEvent(row.id, "red_flag", { flags: state.redFlags });

    return { ...view(row, state, protocol, ctx.region), decline: askingForDiagnosis ? DIAGNOSIS_DECLINE : null };
  }

  async get(patientId: string, id: string) {
    const row = await prisma.encounter.findFirst({
      where: { id, patientId },
      include: { checkIns: { orderBy: { createdAt: "desc" } } },
    });
    if (!row) return null;
    const state = toState(row);
    const ctx = await patientContext(patientId);
    return view(row, state, resolveProtocol(state.complaintKey), ctx.region, row.checkIns as any);
  }

  async list(patientId: string, status?: EncounterStatus) {
    const rows = await prisma.encounter.findMany({
      where: { patientId, ...(status ? { status } : {}) },
      orderBy: { createdAt: "desc" },
      take: 50,
      include: { checkIns: { orderBy: { createdAt: "desc" } } },
    });
    const assessed = new Set(
      (
        await prisma.encounterEvent.findMany({
          where: { encounterId: { in: rows.map((r) => r.id) }, kind: "assessment" },
          select: { encounterId: true },
          distinct: ["encounterId"],
        })
      ).map((e) => e.encounterId)
    );
    return rows.map((row) => {
      const state = toState(row);
      const protocol = resolveProtocol(state.complaintKey);
      return {
        id: row.id,
        status: row.status,
        state: recordState(row, assessed.has(row.id)),
        threadId: row.threadId,
        complaintTitle: protocol.title,
        complaintText: row.complaintText,
        redFlagLevel: state.redFlags.some((f) => f.level === "EMERGENCY") ? "EMERGENCY" : state.redFlags.length ? "SEEK_CARE_NOW" : null,
        createdAt: row.createdAt,
        closedAt: row.closedAt,
        followUp: followUpFor(row.createdAt, row.checkIns as any),
      };
    });
  }

  /**
   * One check-in as a record to look back at: the latest assessment exactly as
   * it was stored (never rebuilt — what they were told is what they see), the
   * matched criteria, what they answered, and the chat thread it happened in.
   */
  async summary(patientId: string, id: string) {
    const row = await prisma.encounter.findFirst({
      where: { id, patientId },
      include: { checkIns: { orderBy: { createdAt: "desc" } } },
    });
    if (!row) return null;
    const state = toState(row);
    const protocol = resolveProtocol(state.complaintKey);
    const ctx = await patientContext(patientId);
    const last = await prisma.encounterEvent.findFirst({ where: { encounterId: id, kind: "assessment" }, orderBy: { seq: "desc" } });
    const recordedState = recordState(row, !!last);
    return {
      id: row.id,
      about: protocol.title,
      complaintText: row.complaintText,
      state: recordedState,
      threadId: row.threadId,
      createdAt: row.createdAt,
      assessedAt: last?.createdAt ?? null,
      assessment: last ? { checkinId: row.id, about: protocol.title, ...(last.payload as any) } : null,
      // Inside an assessment the escalation is already part of the card.
      escalation: last ? null : escalationFor(state.redFlags, ctx.region),
      recap: recapLines(state, protocol),
      followUp: recordedState === "active" || recordedState === "paused" ? null : followUpFor(row.createdAt, row.checkIns as any),
    };
  }

  /**
   * Every check-in as the Signals page reads it (signals/domain/view.ts builds
   * the words). Dates are local days in `tz`. `ids` narrows it to some rows —
   * the check-ins linked to data signals, or one detail page.
   */
  async signalRows(patientId: string, tz: string, opts: { ids?: string[] } = {}): Promise<CheckinRow[]> {
    const rows = await prisma.encounter.findMany({
      where: { patientId, ...(opts.ids ? { id: { in: opts.ids } } : {}) },
      orderBy: { createdAt: "desc" },
      take: 50,
      include: { checkIns: { orderBy: { createdAt: "desc" } } },
    });
    if (!rows.length) return [];
    const assessments = await prisma.encounterEvent.findMany({
      where: { encounterId: { in: rows.map((r) => r.id) }, kind: "assessment" },
      orderBy: { seq: "desc" },
      select: { encounterId: true, payload: true },
    });
    const local = (d: Date) => moment(d).tz(tz).format("YYYY-MM-DD");
    const now = new Date();
    const doctors = await doctorLinks(rows.map((r) => r.id));
    return rows.map((row): CheckinRow => {
      const state = toState(row);
      const protocol = resolveProtocol(state.complaintKey);
      const last = assessments.find((a) => a.encounterId === row.id);
      const recorded = recordState(row, !!last);
      const answered = (key: string) => {
        const v = state.slots[key];
        if (v === undefined || v === null) return false;
        if (Array.isArray(v)) return v.length > 0;
        return typeof v !== "string" || v.trim().length > 0;
      };
      const required = protocol.slots.filter((x) => x.required);
      const severity = typeof state.slots.severity === "number" ? (state.slots.severity as number) : null;
      const checkIns = row.checkIns as any as CheckInRecord[];
      const followed = recorded === "assessed" || recorded === "halted" ? !state.redFlags.length && row.status === "OPEN" : false;
      const askDay = followed ? nextAskDay(row.createdAt, checkIns, now) : null;
      const first = ((last?.payload as any)?.possibilities ?? [])[0];
      return {
        id: row.id,
        title: protocol.title,
        unnamed: protocol.key === "general_unwell",
        complaintText: row.complaintText,
        state: recorded === "followup" ? "assessed" : recorded,
        outcome: row.outcome ?? null,
        threadId: row.threadId,
        startedOn: local(row.createdAt),
        closedOn: row.closedAt ? local(row.closedAt) : null,
        checkIns: row.checkIns.map((c) => ({ day: c.day, trend: c.trend as any, note: c.note ?? null, on: local(c.createdAt) })),
        severity,
        questionsLeft: required.filter((x) => !answered(x.key) && state.askedKeys.indexOf(x.key) < 0).length,
        topPossibility: typeof first?.condition === "string" ? first.condition : null,
        // What they reported, never the criterion (Dec 9 2026); the level picks the Signals tag.
        warningSigns: reportedLines(state.redFlags).length ? reportedLines(state.redFlags) : state.redFlags.map(() => "A warning sign from your check-in"),
        warningLevel: state.redFlags.some((f) => f.level === "EMERGENCY") ? "EMERGENCY" : state.redFlags.length ? "SEEK_CARE_NOW" : null,
        followUp: followed ? (() => { const fu = followUpFor(row.createdAt, checkIns, now); return { due: fu.due, trajectory: fu.trajectory }; })() : null,
        nextAskOn: askDay ? local(new Date(row.createdAt.getTime() + askDay * 86400000)) : null,
        doctor: doctors.get(row.id) ?? null,
      };
    });
  }

  /**
   * Records one answer. `value` is a structured choice; `text` is the patient's
   * own words, which the model maps onto the slot's existing options.
   */
  async answer(patientId: string, id: string, slotKey: string, value?: SlotValue, text?: string) {
    const row = await prisma.encounter.findFirst({ where: { id, patientId } });
    if (!row) return null;
    if (row.status !== "OPEN") throw new Error("This check-in is closed");

    const state = toState(row);
    const protocol = resolveProtocol(state.complaintKey);
    // Dec 14 2026: the confirm question of a warning-sign answer is a slot too, while its rule matches.
    const slot = protocol.slots.find((s) => s.key === slotKey) ?? (isConfirmKey(slotKey) ? confirmSlotFor(state, slotKey) : null);
    if (!slot) throw new Error(`No question "${slotKey}" in this check-in`);

    let resolved: SlotValue = value !== undefined && value !== null ? sanitize(slot, value) : null;
    let usedModel = false;
    // A "when" question is not mapped from words that hold no time ("I've been having headaches" is not an onset).
    if (resolved === null && text && !(slot.key === "onset" && !TIME_EXPRESSION.test(text))) {
      resolved = await fillSlot(getLLM(), slot, text);
      usedModel = true;
    }

    const ctx = await patientContext(patientId);

    /**
     * They answered, but not with one of the listed options ("it comes back
     * after every match" to "when did this start?"). Keep their words AS the
     * answer and move on — the question used to stay open, so the tool told
     * the model to ask it again (Oct 4 2026). Never for the warning-sign
     * question (only its own options can settle it) or a 0–10 scale.
     */
    // …but never the opening sentence itself, and a "when" question only with a time in it (Dec 14 2026).
    const ownWords = resolved === null && !!text?.trim() && !isSafetySlot(slot) && (slot.kind === "single" || slot.kind === "multi") && ownWordsFit(slot, text!, state.complaintText);
    if (ownWords) resolved = text!.trim().slice(0, 300);

    // Unplaceable answer: mark asked only if it was optional, else keep the question up.
    if (resolved === null) {
      const next = slot.required ? state : markAsked(state, slotKey);
      await persist(id, next);
      await logEvent(id, "answer", { slotKey, unplaced: true, text: text?.slice(0, 500) }, slotKey, undefined, usedModel ? SLOTFILL_VERSION : undefined);
      return { ...view(row, next, protocol, ctx.region), unplaced: true };
    }

    const before = state.redFlags.length;
    const next = await withDoctorSigns(patientId, applyAnswer(state, protocol, slotKey, resolved, text), protocol, text);
    await persist(id, next);
    await logEvent(id, "answer", { slotKey, value: resolved, ...(ownWords ? { ownWords: true } : {}) }, slotKey, undefined, usedModel ? SLOTFILL_VERSION : undefined);
    if (next.redFlags.length > before) await logEvent(id, "red_flag", { flags: next.redFlags.slice(before) });
    // They said No to a confirm question: no flag, and the doctor sees that they were asked.
    if (isConfirmKey(slotKey) && resolved === "no") {
      const d = declinedLines(next).find((x) => confirmKey(x.ruleId) === slotKey);
      if (d) await logEvent(id, "red_flag_declined", { ruleId: d.ruleId, declined: d.line }, slotKey);
    }

    return { ...view({ ...row, phase: next.phase }, next, protocol, ctx.region), unplaced: false };
  }

  /**
   * The figure was tapped. Keeps WHICH regions beside the question's answer and
   * logs it (`via: "bodymap"`) — it does not settle the question: the app then
   * sends the same places as words, which go through `answer` like anything
   * said or typed, so there is still one path that decides what was answered.
   */
  async markRegions(patientId: string, id: string, slotKey: string, input: unknown) {
    const row = await prisma.encounter.findFirst({ where: { id, patientId } });
    if (!row) return null;
    if (row.status !== "OPEN") throw new Error("This check-in is closed");
    const state = toState(row);
    const protocol = resolveProtocol(state.complaintKey);
    if (!bodyFor(protocol.key, slotKey)) throw new Error(`"${slotKey}" has no body figure in this check-in`);
    const regions = sanitizeRegions(input);
    if (!regions.length) throw new Error("No known region was sent");
    await persist(id, { ...state, slots: { ...state.slots, [regionsKey(slotKey)]: regions } });
    await logEvent(id, "regions", { slotKey, regions, via: "bodymap" }, slotKey);
    return { id, slotKey, regions, text: regionsLine(regions) };
  }

  /** The clinician handout. Built from the record, never model-generated. */
  async handout(patientId: string, id: string) {
    const row = await prisma.encounter.findFirst({ where: { id, patientId } });
    if (!row) return null;
    const built = await this.buildHandout(row);
    await logEvent(id, "recap", { chars: built.text.length });
    return { text: built.text, bookingReason: built.bookingReason };
  }

  /**
   * The same handout for a clinician (Phase 1 seam #6): the exact code-built
   * text as lines, plus the tripped warning signs. Read-only (no event logged).
   */
  async clinicianHandout(encounterId: string) {
    const row = await prisma.encounter.findUnique({ where: { id: encounterId } });
    if (!row) return null;
    const built = await this.buildHandout(row);
    // The intake's own result (Dec 8 2026), for the clinician's differential draft: what Ollie
    // put forward and the next step it set. Model text, so it is labelled as such where it is used.
    const last = await prisma.encounterEvent.findFirst({ where: { encounterId: row.id, kind: "assessment" }, orderBy: { seq: "desc" }, select: { payload: true } });
    const a = last?.payload as Partial<Assessment> | null;
    return {
      encounterId: row.id,
      patientId: row.patientId,
      complaintText: row.complaintText,
      createdAt: row.createdAt.toISOString(),
      lines: built.text.split("\n").filter((l) => l.trim().length > 0),
      redFlags: built.state.redFlags.map((f) => ({ key: f.ruleId, label: f.criterion, level: f.level, matched: f.matched ?? [] })),
      assessment: a?.possibilities?.length
        ? {
            possibilities: a.possibilities.map((p) => ({ condition: p.condition, fits: p.fits ?? [], doesNotFit: p.doesNotFit ?? [], wouldChange: p.wouldChange ?? null })),
            nextStep: a.nextStep ? { kind: a.nextStep.kind, why: a.nextStep.why ?? null } : null,
          }
        : null,
      provenance: `Ollo check-in handout (protocol ${row.complaintKey} v${row.protocolVersion}), built by code from the patient's answers and record; not a diagnosis.`,
      // Dec 19 2026: meals logged in the 24 h before the check-in, for the differential only — NOT in `lines`.
      recentMeals: await this.recentMealsFor(row.patientId, row.createdAt, built.snapshot).catch(() => [] as RecentMeal[]),
    };
  }

  /** Food data only: logged meals in the 24 h before the check-in, matched against the patient's allergies (record + food). */
  private async recentMealsFor(patientId: string, checkInAt: Date, snapshot: { timeZone: string; records: { allergies: string[] }; nutrition: { foodAllergies: string[] } } | null): Promise<RecentMeal[]> {
    const tz = snapshot?.timeZone || "UTC";
    const { from, dayAfter } = windowDays(checkInAt, tz);
    const days = await prisma.dailyFood.findMany({
      where: { userId: patientId, date: { gte: from, lt: dayAfter } },
      select: { date: true, foodEntries: { select: { description: true, mealType: true, createdAt: true, ingredients: { select: { name: true }, orderBy: { sortOrder: "asc" } } } } },
    });
    const entries = days.flatMap((d) => d.foodEntries.map((e) => ({ description: e.description, mealType: e.mealType, createdAt: e.createdAt, day: d.date, ingredients: e.ingredients.map((i) => i.name) })));
    return recentMeals(entries, checkInAt, tz, [...(snapshot?.records.allergies ?? []), ...(snapshot?.nutrition.foodAllergies ?? [])]);
  }

  /** The code-built booking-reason line of a check-in ("Check-in: …"). */
  async bookingReasonFor(encounterId: string) {
    const row = await prisma.encounter.findUnique({ where: { id: encounterId }, select: { complaintKey: true } });
    return row ? bookingReason(resolveProtocol(row.complaintKey)) : null;
  }

  private async buildHandout(row: any) {
    const patientId = row.patientId as string;
    const state = toState(row);
    const protocol = resolveProtocol(state.complaintKey);
    const ctx = await patientContext(patientId);
    const snapshot = await buildPatientSnapshot(patientId).catch(() => null);
    const ownData = snapshot
      ? ownDataBlocks({
          flaggedLabs: snapshot.labs.flagged.map((l) => ({
            testType: l.testType,
            result: l.result,
            units: l.units,
            referenceRange: l.referenceRange,
            collectedAt: l.collectedAt,
          })),
          conditions: snapshot.records.conditions,
          medications: snapshot.records.medications,
          allergies: snapshot.records.allergies,
          bloodPressure: snapshot.vitals.bloodPressure
            ? { systolic: snapshot.vitals.bloodPressure.systolic, diastolic: snapshot.vitals.bloodPressure.diastolic, at: snapshot.vitals.bloodPressure.at }
            : null,
        })
      : [];
    const sameDay = await this.sameDayAdvice(row.id).catch(() => [] as SameDayAdvice[]);
    const text = handout(state, protocol, { firstName: ctx.firstName, age: ctx.age, sex: ctx.sex }, ownData, sameDay);
    return { text, bookingReason: bookingReason(protocol), state, snapshot };
  }

  async close(patientId: string, id: string, route: EncounterRoute, bookingId?: string) {
    const row = await prisma.encounter.findFirst({ where: { id, patientId } });
    if (!row) return null;
    const updated = await prisma.encounter.update({
      where: { id },
      data: { status: "CLOSED", closedAt: new Date(), route, bookingId: bookingId ?? row.bookingId, phase: "CLOSED" },
    });
    await logEvent(id, "close", { route, bookingId: bookingId ?? null });
    if (route === "OLLO_DOCTOR") await requestConsultForEncounter(id);
    const state = toState(updated);
    const ctx = await patientContext(patientId);
    return view(updated, state, resolveProtocol(state.complaintKey), ctx.region);
  }

  /** Episode follow-up. Trend only — the patient's own judgement, never ours. */
  async checkIn(patientId: string, id: string, trend: EncounterTrend, note?: string) {
    const row = await prisma.encounter.findFirst({ where: { id, patientId } });
    if (!row) return null;
    const day = Math.max(1, Math.round((Date.now() - new Date(row.createdAt).getTime()) / 86400000));
    const checkIn = await prisma.encounterCheckIn.create({ data: { encounterId: id, day, trend, note: note?.slice(0, 1000) ?? null } });
    await logEvent(id, "checkin", { day, trend });
    return checkIn;
  }

  /**
   * Open episodes that need checking on — what the dashboard row reads.
   * Only finished interviews with a due follow-up, newest first.
   */
  async openEpisodes(patientId: string) {
    return (await this.followed(patientId)).filter((e) => e.followUp.due || e.followUp.persistence);
  }

  /**
   * Check-ins still being followed: OPEN, the interview over, and no warning
   * sign matched (a matched sign already has its route — it is not asked
   * "better or worse?" on day 2). An unfinished or paused interview is not
   * followed up either: picking it back up is its next step. The dashboard
   * row, Ollie's prompt section and the follow-up tools all read this.
   */
  async followed(patientId: string) {
    const rows = await prisma.encounter.findMany({
      where: { patientId, status: "OPEN" },
      orderBy: { createdAt: "desc" },
      take: 10,
      include: { checkIns: { orderBy: { createdAt: "desc" } } },
    });
    const live = rows.filter((row) => !checkinModeFor(row).active && !((row.redFlags ?? []) as unknown[]).length);
    if (!live.length) return [];
    const since = new Date(Date.now() - 86400000);
    const asked = await prisma.encounterEvent.findMany({
      where: { encounterId: { in: live.map((r) => r.id) }, kind: "followup_asked" },
      orderBy: { createdAt: "desc" },
      select: { encounterId: true, payload: true, createdAt: true },
    });
    return live.map((row) => {
      const followUp = followUpFor(row.createdAt, row.checkIns as any);
      const asks = asked.filter((x) => x.encounterId === row.id);
      const lastAsk = asks[0] && asks[0].createdAt >= since ? asks[0] : null;
      const lastAnswer = row.checkIns[0]?.createdAt ?? null;
      const slot = followUp.slot;
      return {
        id: row.id,
        complaintTitle: resolveProtocol(row.complaintKey).title,
        /** The catch-all protocol took it: its title ("Something else") names nothing, so their words do. */
        unnamed: resolveProtocol(row.complaintKey).key === "general_unwell",
        complaintText: row.complaintText,
        startedAt: row.createdAt,
        /** The conversation it ran in — where a pushed follow-up question is put. */
        threadId: row.threadId,
        /** What they chose when offered a clinician; UNDECIDED = not asked or not answered yet. */
        route: row.route,
        followUp,
        // After a worse answer the next ask is tomorrow (domain/followUp.ts slotFor).
        nextDay: row.checkIns[0]?.trend === "WORSE" && row.checkIns[0].day >= followUp.day && followUp.day + 1 <= FOLLOW_UP_WINDOW_DAYS ? followUp.day + 1 : nextFollowUpDay(followUp.day),
        /** Ollie asked within the last day and no answer has come since — and in which thread. */
        awaiting: lastAsk && (!lastAnswer || lastAnswer < lastAsk.createdAt) ? { threadId: ((lastAsk.payload as any)?.threadId as string | null) ?? null } : null,
        /** Answered on this day of the check-in: nothing to ask again today. (Was "within 24 h", which
         *  hid the day-after-worse question from a 09:00 sweep when "worse" came the evening before.) */
        answeredToday: !!row.checkIns[0] && row.checkIns[0].day >= followUp.day,
        /**
         * Ollie brings it up by itself ONCE per scheduled day (2, 5, 10) — three
         * unprompted questions per check-in at most. After that it waits to be
         * asked (the dashboard row stays while it is due).
         */
        raise: followUp.due && slot !== null && !asks.some((x) => Number((x.payload as any)?.day) >= slot),
      };
    });
  }

  /** Ollie puts the follow-up question on the table in a thread: the app shows the three answers as chips there. */
  async askFollowUp(patientId: string, id: string, threadId: string | null) {
    const episode = (await this.followed(patientId)).find((e) => e.id === id);
    if (!episode) return null;
    await logEvent(id, "followup_asked", { threadId, day: episode.followUp.day });
    return { ...episode, question: followUpAsk(episode.complaintTitle, episode.followUp.day, episode.unnamed ? episode.complaintText : null) };
  }

  /** Record how it is now and return what may be said back (code-built — domain/followUp.ts). */
  async recordFollowUp(patientId: string, id: string, trend: EncounterTrend, note?: string, timeZone?: string) {
    const episode = (await this.followed(patientId)).find((e) => e.id === id);
    if (!episode) return null;
    await this.checkIn(patientId, id, trend, note);
    const checkIns = await prisma.encounterCheckIn.findMany({ where: { encounterId: id }, orderBy: { createdAt: "desc" } });
    const ack = followUpAck(episode.startedAt, checkIns as any, new Date(), timeZone);
    // Better twice in a row ends it now, not at tomorrow's sweep — the reply already says so.
    if (ack.closed) await this.closeWithOutcome(id, ack.closed);
    // Worse → the warning-sign question again (domain/rescreen.ts).
    const rescreen = trend === "WORSE" ? rescreenFor(resolveProtocol((await prisma.encounter.findUnique({ where: { id }, select: { complaintKey: true } }))!.complaintKey)) : null;
    return { id, about: episode.complaintTitle, complaintText: episode.complaintText, ack, route: episode.route, rescreen };
  }

  /**
   * The warning-sign question asked again after a worse follow-up. Recorded
   * through `answer`, the interview's own path, so the same rules decide and
   * a match escalates as it would have on day 1. Signs already reported stay.
   */
  async rescreen(patientId: string, id: string, picked: string[], words?: string) {
    const row = await prisma.encounter.findFirst({ where: { id, patientId } });
    if (!row || row.status !== "OPEN") return null;
    const state = toState(row);
    const screen = rescreenFor(resolveProtocol(state.complaintKey));
    if (!screen) return { flagsBefore: state.redFlags.length, state, nothingToAsk: true as const };
    const valid = picked.filter((v) => screen.options.some((o) => o.value === v));
    const merged = mergeSigns(state.slots[screen.slotKey] ?? null, valid.length ? valid : [NONE]);
    await logEvent(id, "rescreen", { picked: valid, words: words?.slice(0, 500) ?? null });
    await this.answer(patientId, id, screen.slotKey, merged, words);
    // A re-check is not a reopened interview: `applyAnswer` would move a
    // finished check-in back to RECAP (which the mode reads as "interview
    // running"), so a finished one keeps its phase.
    if (row.phase === "ROUTE" || row.phase === "CLOSED") await prisma.encounter.update({ where: { id }, data: { phase: row.phase } });
    const after = await this.stateFor(patientId, id);
    return { flagsBefore: state.redFlags.length, state: after!.state, region: after!.region };
  }

  /** What they chose when offered a clinician. Any decided route ends the offers for this check-in. */
  async setRoute(patientId: string, id: string, choice: RouteChoice) {
    const r = await prisma.encounter.updateMany({ where: { id, patientId }, data: { route: ROUTE_OF[choice] } });
    if (r.count) await logEvent(id, "route_choice", { choice, via: "followup" });
    if (r.count && ROUTE_OF[choice] === "OLLO_DOCTOR") await requestConsultForEncounter(id);
    return r.count > 0;
  }

  routeDecided = routeDecided;

  /**
   * "Ask an Ollo doctor" (Phase 1): records the OLLO_DOCTOR route WITHOUT
   * closing the check-in (follow-ups carry on) and opens the consult. Returns
   * the open consult for this check-in, or null when none could be opened
   * (an emergency outcome never becomes a consult). Unknown check-in → undefined.
   */
  /**
   * Their answer to "Anything changed or getting worse?" before an overnight
   * request (Dec 16 2026), kept on the check-in's log for the doctor. undefined
   * = not their check-in. The caller screened it (redflags `evaluateText`).
   */
  async noteChangedBeforeRequest(patientId: string, id: string, text: string, flag: string | null) {
    const e = await prisma.encounter.findFirst({ where: { id, patientId }, select: { id: true } });
    if (!e) return undefined;
    await logEvent(id, "changed_before_request", { text, flag });
    return true;
  }

  async askOlloDoctor(patientId: string, id: string) {
    const r = await prisma.encounter.updateMany({ where: { id, patientId }, data: { route: "OLLO_DOCTOR" } });
    if (!r.count) return undefined;
    await logEvent(id, "route_choice", { choice: "ollo_doctor", via: "consult" });
    await requestConsultForEncounter(id);
    return prisma.consultRequest.findFirst({ where: { encounterId: id, patientId, status: { in: ["WAITING", "CLAIMED", "IN_VISIT"] } }, select: { id: true } });
  }

  /**
   * Closed by itself (Nov 16 2026), with what they reported as the outcome.
   * `phase` is left alone: it describes the interview, which is unchanged.
   */
  async closeWithOutcome(id: string, outcome: CheckinOutcome) {
    const r = await prisma.encounter.updateMany({ where: { id, status: { in: ["OPEN", "ABANDONED"] } }, data: { status: "CLOSED", closedAt: new Date(), outcome } });
    if (r.count) await logEvent(id, "close", { outcome, auto: true });
    return r.count > 0;
  }

  /**
   * Check-ins an Ollo doctor has (waiting, with them, or finished), for
   * Ollie's prompt: `inThread` limits it to this conversation. Ids too, so
   * their follow-ups can be left out.
   */
  async withDoctor(patientId: string, threadId: string | null) {
    const rows = await prisma.encounter.findMany({ where: { patientId, ...(threadId ? { threadId } : {}), consults: { some: {} } }, orderBy: { createdAt: "desc" }, take: 10, select: { id: true, complaintKey: true, closedAt: true } });
    const links = await doctorLinks(rows.map((r) => r.id));
    // A finished visit stays in the prompt for GATE_DAYS after its close (patient-wide since Dec 10 2026), not forever.
    const fresh = Date.now() - GATE_DAYS * 86400000;
    return rows
      .map((r) => {
        const d = links.get(r.id);
        if (!d) return null;
        if (d.status === "DONE" && r.closedAt && r.closedAt.getTime() < fresh) return null;
        // Dec 16 2026: a request no doctor took, for 2 days — so Ollie never says a doctor has it.
        const expiredFresh = d.status === "EXPIRED" && !!d.endedAt && Date.now() - new Date(d.endedAt).getTime() < 2 * 86400000;
        const status = d.status === "WAITING" ? "waiting" : d.status === "DONE" && d.doctor ? "done" : (d.status === "CLAIMED" || d.status === "IN_VISIT") ? "with" : expiredFresh ? "expired" : null;
        return status ? { id: r.id, about: resolveProtocol(r.complaintKey).title, doctor: d.doctor, status: status as DoctorOnCheckin["status"], urgency: d.urgency } : null;
      })
      .filter((x): x is { id: string; about: string; doctor: string | null; status: DoctorOnCheckin["status"]; urgency: "URGENT" | "ROUTINE" | undefined } => !!x);
  }

  /**
   * An Ollo doctor finished the visit this check-in led to (Phase 1, Dec 8
   * 2026): it closes as "seen_by_doctor", also when the sweep had already
   * closed it (that outcome is replaced; its close date is kept).
   */
  async closeSeenByDoctor(id: string) {
    const opened = await prisma.encounter.updateMany({ where: { id, status: { in: ["OPEN", "ABANDONED"] } }, data: { status: "CLOSED", closedAt: new Date(), outcome: "seen_by_doctor" } });
    if (!opened.count) await prisma.encounter.updateMany({ where: { id, status: "CLOSED" }, data: { outcome: "seen_by_doctor" } });
    await logEvent(id, "close", { outcome: "seen_by_doctor", auto: false });
  }

  /**
   * The daily sweep: every check-in still OPEN or paused is judged by the
   * close rules (domain/followUp.ts) and closed when they say so.
   */
  async autoCloseFor(patientId: string, now: Date = new Date()) {
    const rows = await prisma.encounter.findMany({
      // Not while an Ollo doctor has it: the doctor's visit closes it (closeSeenByDoctor).
      where: { patientId, status: { in: ["OPEN", "ABANDONED"] }, consults: { none: { status: { in: ["WAITING", "CLAIMED", "IN_VISIT"] } } } },
      include: { checkIns: { orderBy: { createdAt: "desc" } } },
    });
    const closed: { id: string; outcome: CheckinOutcome }[] = [];
    for (const row of rows) {
      const lastActivity = [row.updatedAt, row.checkIns[0]?.createdAt].filter(Boolean).sort((a, b) => +b! - +a!)[0] as Date;
      const outcome = ((row.redFlags ?? []) as unknown[]).length
        ? closeUnfollowed("red_flag", row.createdAt, lastActivity, now)
        : row.status === "ABANDONED" || checkinModeFor(row).active
        ? closeUnfollowed("unfinished", row.createdAt, lastActivity, now)
        : closeVerdict(row.createdAt, row.checkIns as unknown as CheckInRecord[], now);
      if (outcome && (await this.closeWithOutcome(row.id, outcome))) closed.push({ id: row.id, outcome });
    }
    return closed;
  }

  async history(patientId: string, id: string) {
    const row = await prisma.encounter.findFirst({ where: { id, patientId }, include: { checkIns: { orderBy: { createdAt: "asc" } } } });
    return row ? row.checkIns : null;
  }

  /**
   * What training help the check-ins on record allow (domain/trainingGate.ts).
   * Patient-wide for a FINISHED check-in: a workout asked for in a new
   * conversation the next day is shaped by it. Null = nothing recent on record.
   * The workout tools and the prompt both read THIS, so they cannot disagree.
   * Ruling Dec 10 2026 (warn, don't block): a check-in an Ollo doctor has never
   * lapses after GATE_DAYS, and one closed seen_by_doctor keeps a flag for
   * GATE_DAYS unless the doctor's care plan carries ACTIVITY advice (that
   * advice then shapes the workout instead).
   */
  async trainingGate(patientId: string, threadId: string | null = null): Promise<TrainingGate | null> {
    return strictestGate(await this.trainingGates(patientId, threadId));
  }

  /** Every check-in on record that shapes training, strictest first. */
  async trainingGates(patientId: string, threadId: string | null = null): Promise<TrainingGate[]> {
    const since = new Date(Date.now() - GATE_DAYS * 86400000);
    const live = ["WAITING", "CLAIMED", "IN_VISIT"] as const;
    const rows = await prisma.encounter.findMany({
      where: {
        patientId,
        OR: [
          // A follow-up answer keeps it current: it is a child row, so it never touches updatedAt. A doctor on it: no lapse.
          { status: { in: ["OPEN", "ABANDONED"] }, OR: [{ updatedAt: { gte: since } }, { checkIns: { some: { createdAt: { gte: since } } } }, { consults: { some: { status: { in: [...live] } } } }] },
          { status: "CLOSED", outcome: "seen_by_doctor", closedAt: { gte: since } },
        ],
      },
      orderBy: { updatedAt: "desc" },
      take: 8,
      include: { checkIns: { orderBy: { createdAt: "desc" }, take: 1, select: { trend: true, day: true } } },
    });
    if (!rows.length) return [];
    const ids = rows.map((r) => r.id);
    const [assessments, mentions, links, seenRecords, lastUser] = await Promise.all([
      prisma.encounterEvent.findMany({ where: { encounterId: { in: ids }, kind: "assessment" }, orderBy: { seq: "desc" }, select: { encounterId: true, payload: true } }),
      prisma.encounterEvent.findMany({ where: { encounterId: { in: ids }, kind: "training_mention" }, orderBy: { seq: "desc" }, select: { encounterId: true, createdAt: true } }),
      doctorLinks(ids),
      prisma.consultRequest.findMany({
        where: { patientId, encounterId: { in: rows.filter((r) => r.status === "CLOSED").map((r) => r.id) }, status: "DONE", record: { isNot: null } },
        orderBy: { updatedAt: "desc" },
        select: { encounterId: true, record: { select: { clinicianName: true, signedAt: true, carePlan: true } } },
      }),
      threadId ? prisma.agentMessage.findFirst({ where: { threadId, role: "USER", thread: { patientId } }, orderBy: { seq: "desc" }, select: { createdAt: true } }) : Promise.resolve(null),
    ]);
    const gates = rows.map((row) => {
      const state = toState(row);
      const last = assessments.find((a) => a.encounterId === row.id);
      const mentionedAt = mentions.find((m) => m.encounterId === row.id)?.createdAt ?? null;
      let doctor: TrainingGate["doctor"] = null;
      if (row.status === "CLOSED") {
        const seen = seenRecords.find((c) => c.encounterId === row.id)?.record;
        // The doctor's ACTIVITY advice replaces the flag: the workout is built around it ("Built around Dr. X's advice").
        if (!seen || itemsOf(seen.carePlan).some((i) => i.type === "ACTIVITY")) return null;
        doctor = { status: "seen", name: doctorName(seen.clinicianName), on: seen.signedAt.toISOString().slice(0, 10) };
      } else {
        const d = links.get(row.id);
        if (d && d.status === "WAITING") doctor = { status: "waiting", name: d.doctor, on: null };
        else if (d && (d.status === "CLAIMED" || d.status === "IN_VISIT")) doctor = { status: "with", name: d.doctor, on: null };
      }
      const gate = trainingGateFor({ id: row.id, status: row.status, state, protocol: resolveProtocol(state.complaintKey) }, (last?.payload as any) ?? null, row.checkIns[0] ?? null, {
        openedOn: row.createdAt.toISOString().slice(0, 10),
        doctor,
        mentioned: alreadyMentioned(mentionedAt, lastUser?.createdAt ?? null),
      });
      // An unfinished or ended interview established nothing: it shapes training only in the conversation it ran in.
      return (gate.pending || row.status === "ABANDONED") && row.threadId !== threadId ? null : gate;
    });
    return gates.filter((g): g is TrainingGate => !!g).sort((a, b) => (strictestGate([a, b]) === a ? -1 : 1));
  }

  /** Ollie mentioned this check-in's flag before a workout (flagged / light): logged once per turn, never PHI. */
  async markTrainingMention(patientId: string, id: string, threadId: string | null) {
    const row = await prisma.encounter.findFirst({ where: { id, patientId }, select: { id: true } });
    if (row) await logEvent(row.id, "training_mention", { threadId });
  }

  /* ------------------------ the conversational path ------------------------ */

  /** The open check-in running in this chat thread, if any. */
  async activeForThread(patientId: string, threadId: string | null) {
    if (!threadId) return null;
    const row = await prisma.encounter.findFirst({ where: { patientId, threadId, status: "OPEN" }, orderBy: { createdAt: "desc" } });
    if (!row) return null;
    const state = toState(row);
    return { row, state, protocol: resolveProtocol(state.complaintKey) };
  }

  /** State + protocol for one check-in, for the tools that build on the domain. */
  async stateFor(patientId: string, id: string) {
    const row = await prisma.encounter.findFirst({ where: { id, patientId } });
    if (!row) return null;
    const state = toState(row);
    const ctx = await patientContext(patientId);
    return { row, state, protocol: resolveProtocol(state.complaintKey), region: ctx.region };
  }

  /**
   * Records what the conversation established, one slot at a time. Same path as
   * the stepped flow's `answer` — sanitised, persisted, red-flagged, audited —
   * so a history taken in chat is the same record as one taken on screens.
   */
  /** Ollie's own follow-up questions and what the person said (domain/ownQuestions.ts). */
  async recordOwnQuestions(patientId: string, id: string, items: OwnQuestion[]) {
    const row = await prisma.encounter.findFirst({ where: { id, patientId } });
    if (!row || row.status !== "OPEN") return { added: 0 };
    const { state, added } = addOwnQuestions(toState(row), items);
    if (!added.length) return { added: 0 };
    await persist(id, state);
    for (const q of added) await logEvent(id, "own_question", q);
    return { added: added.length };
  }

  async recordAnswers(patientId: string, id: string, answers: { slotKey: string; value?: SlotValue; text?: string }[]) {
    const unplaced: string[] = [];
    let last: (EncounterView & { unplaced?: boolean }) | null = null;
    for (const a of answers) {
      const out = await this.answer(patientId, id, a.slotKey, a.value, a.text).catch((e) => {
        // An invented slot key is the model's mistake to fix, not a 500.
        unplaced.push(`${a.slotKey} (${e?.message ?? "could not be recorded"})`);
        return null;
      });
      if (!out) continue;
      if ((out as any).unplaced) unplaced.push(a.slotKey);
      last = out as any;
    }
    return { view: last, unplaced };
  }

  /**
   * Which question the reply is about to ask (null = the next one in order).
   * Logged on every record so a stale choice never outlives its turn; the app's
   * choices and the tool's `askNext` both read it through `questionFor`.
   */
  async setAsking(id: string, slotKey: string | null) {
    await logEvent(id, "asking", { slotKey, source: "tool" }, slotKey ?? undefined);
  }

  /**
   * After the reply is final (Dec 14 2026): which question it really asked —
   * the pending slot when the text asks it (`replyAsks`, code, not the model's
   * word), else null with `own: true` when it asked a question of its own (no
   * chips under it), or `none` when it asked nothing. The latest `asking`
   * event wins, so this is what `askingFor` and the chips read next.
   */
  async recordAsked(patientId: string, threadId: string, reply: string) {
    const active = await this.activeForThread(patientId, threadId);
    if (!active || (await this.escalationHeld(active.row.id))) return null;
    const step = questionFor(active.state, active.protocol, await this.askingFor(active.row.id));
    const slot = step.kind === "ask" ? step.slot : null;
    const slotKey = slot && replyAsks(reply, slot) ? slot.key : null;
    const asked = questionAsked(reply);
    const payload = { slotKey, source: "reply", own: !slotKey && !!asked, none: !asked, pending: slot?.key ?? null };
    await logEvent(active.row.id, "asking", payload, slotKey ?? undefined);
    return payload;
  }

  /** The reply asked its own question (no protocol slot): no chips until the next turn. */
  async askedOwn(id: string): Promise<boolean> {
    const last = await prisma.encounterEvent.findFirst({ where: { encounterId: id, kind: "asking" }, orderBy: { seq: "desc" }, select: { payload: true } });
    return (last?.payload as any)?.own === true;
  }

  /**
   * THE ESCALATION HOLD (Dec 8 2026). On the turn a warning-sign criterion
   * trips mid-interview, the interview stops asking: no next question, no
   * answer buttons, until the patient chooses — ask an Ollo doctor now, or
   * answer a few more questions (continue_after_escalation). Before this the
   * app drew the next slot's buttons under the escalation message although
   * the reply had not asked it. Event-logged; the latest hold / continue wins.
   */
  async holdForEscalation(id: string) {
    await logEvent(id, "escalation_hold", {});
  }

  /** The patient chose to keep answering. Scoped to their own check-in; false when there was no hold. */
  async continueAfterEscalation(patientId: string, id: string) {
    const row = await prisma.encounter.findFirst({ where: { id, patientId }, select: { id: true } });
    if (!row || !(await this.escalationHeld(id))) return false;
    await logEvent(id, "escalation_continue", {});
    return true;
  }

  async hasAssessment(id: string): Promise<boolean> {
    return !!(await prisma.encounterEvent.findFirst({ where: { encounterId: id, kind: "assessment" }, select: { id: true } }));
  }

  /** They have already chosen "Answer a few more questions" on this check-in. */
  async escalationContinued(id: string): Promise<boolean> {
    return !!(await prisma.encounterEvent.findFirst({ where: { encounterId: id, kind: "escalation_continue" }, select: { id: true } }));
  }

  async escalationHeld(id: string): Promise<boolean> {
    // escalation_lifted (Dec 14 2026): the patient corrected the answer that raised the last flag.
    const last = await prisma.encounterEvent.findFirst({ where: { encounterId: id, kind: { in: ["escalation_hold", "escalation_continue", "escalation_lifted"] } }, orderBy: { seq: "desc" }, select: { kind: true } });
    return last?.kind === "escalation_hold";
  }

  /**
   * "CORRECT AN ANSWER" (Dec 14 2026). The patient says a warning-sign answer
   * was a mistake. Only their own check-in (patientId scope), only an answer
   * to a listed question (a rule of the table — never their typed words, a
   * doctor's warning sign, or the self-harm question), only on the day the
   * flag was raised (their time zone), and never on a check-in that halted
   * for a crisis. Removes the answer's labels from the slot (so the next
   * answer cannot re-raise it), drops the flag, lifts the hold when no flag
   * remains, audits it, and tells the doctor when one already has it.
   */
  async correctFlag(patientId: string, id: string, ruleId: string, now = new Date()) {
    const row = await prisma.encounter.findFirst({ where: { id, patientId } });
    if (!row) return null;
    const state = toState(row);
    const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
    if (shouldHalt(state.redFlags)) throw fail(409, "This check-in can't be changed");
    const flag = state.redFlags.find((f) => f.ruleId === ruleId);
    const rule = RULES.find((r) => r.id === ruleId);
    if (!flag) throw fail(404, "That answer isn't flagged");
    if (!rule || rule.id === "mood.self_harm") throw fail(400, "This one can't be corrected here");
    const raised = await prisma.encounterEvent.findMany({ where: { encounterId: id, kind: "red_flag" }, orderBy: { seq: "desc" }, select: { payload: true, createdAt: true } });
    const at = raised.find((e) => ((e.payload as any)?.flags ?? []).some((f: any) => f?.ruleId === ruleId))?.createdAt ?? row.createdAt;
    const tz = (await prisma.patient.findUnique({ where: { id: patientId }, select: { timeZone: true } }))?.timeZone || "UTC";
    if (moment(at).tz(tz).format("YYYY-MM-DD") !== moment(now).tz(tz).format("YYYY-MM-DD")) throw fail(409, "Answers can only be corrected on the day they were given");

    const original = flag.matched ?? [];
    const drop = new Set(labelsOf(rule).map(slug));
    const v = state.slots[rule.slotKey];
    const kept = Array.isArray(v) ? v.filter((x) => !drop.has(String(x))) : v !== null && v !== undefined && drop.has(String(v)) ? null : v;
    const protocol = resolveProtocol(state.complaintKey);
    const cleared: EncounterState = { ...state, slots: { ...state.slots, [rule.slotKey]: kept as SlotValue }, redFlags: state.redFlags.filter((f) => f.ruleId !== ruleId) };
    const next = { ...cleared, phase: nextStep(cleared, protocol).phase };
    await persist(id, next);
    await logEvent(id, "red_flag_corrected", { ruleId, original, at: now.toISOString() }, rule.slotKey);
    if (!next.redFlags.length && (await this.escalationHeld(id))) await logEvent(id, "escalation_lifted", { ruleId });

    // A doctor already has the check-in: say so in the consult thread (Ollo's SYSTEM line, not theirs).
    const consult = await prisma.consultRequest.findFirst({ where: { encounterId: id, patientId, claimedById: { not: null }, status: { in: ["CLAIMED", "IN_VISIT"] } }, orderBy: { createdAt: "desc" }, select: { id: true } });
    if (consult) await postCorrectionNote(consult.id, `Patient corrected an answer: "${original.join("; ") || ruleId}" was a mistake (${now.toISOString().slice(0, 16).replace("T", " ")} UTC). The warning sign it raised was cleared${next.redFlags.length ? "; other warning signs remain" : ""}.`);

    const ctx = await patientContext(patientId);
    return view({ ...row, phase: next.phase }, next, protocol, ctx.region);
  }

  /**
   * Same-day care advised without a matched criterion (sameDay.ts paths b/c):
   * the assessment's SEE_SOMEONE_TODAY, or Ollie's reply. Logged once per
   * source and wording; the handout shows it and a consult from it is URGENT.
   */
  async recordSameDayAdvice(id: string, source: "model" | "assessment", said: string) {
    const said_ = said.slice(0, 300);
    const seen = await prisma.encounterEvent.findMany({ where: { encounterId: id, kind: "advised_same_day" }, select: { payload: true } });
    if (seen.some((e) => (e.payload as any)?.source === source && (e.payload as any)?.said === said_)) return;
    await logEvent(id, "advised_same_day", { source, said: said_ });
  }

  async sameDayAdvice(id: string): Promise<SameDayAdvice[]> {
    const rows = await prisma.encounterEvent.findMany({ where: { encounterId: id, kind: "advised_same_day" }, orderBy: { seq: "asc" }, select: { payload: true, createdAt: true } });
    return rows.map((r) => ({ at: r.createdAt.toISOString(), source: (r.payload as any)?.source === "assessment" ? "assessment" : "model", said: String((r.payload as any)?.said ?? "") }));
  }

  async askingFor(id: string): Promise<string | null> {
    const last = await prisma.encounterEvent.findFirst({ where: { encounterId: id, kind: "asking" }, orderBy: { seq: "desc" }, select: { payload: true } });
    return ((last?.payload as any)?.slotKey as string | null) ?? null;
  }

  /**
   * Stores the assessment on the append-only event log. The encounter stays
   * OPEN: the follow-up loop is what happens after an assessment, not before.
   */
  async saveAssessment(patientId: string, id: string, assessment: unknown) {
    const row = await prisma.encounter.findFirst({ where: { id, patientId } });
    if (!row) return null;
    await prisma.encounter.update({ where: { id }, data: { phase: "ROUTE" } });
    await logEvent(id, "assessment", assessment as any);
    return true;
  }

  /**
   * End tapped. Ruling 2026-09-16: End means PAUSE, not close — someone who
   * ends a check-in and keeps describing the symptom should be one tap from
   * the answer, not locked out of it. ABANDONED is the paused state: answers
   * stay on the row, `resume` reopens it where it stopped.
   */
  async pause(patientId: string, id: string) {
    const row = await prisma.encounter.findFirst({ where: { id, patientId } });
    if (!row) return null;
    if (row.status !== "OPEN") return row;
    const updated = await prisma.encounter.update({ where: { id }, data: { status: "ABANDONED" } });
    await logEvent(id, "pause");
    return updated;
  }

  /** The paused check-in in this thread, if the latest one is paused. */
  async pausedForThread(patientId: string, threadId: string | null) {
    if (!threadId) return null;
    const row = await prisma.encounter.findFirst({ where: { patientId, threadId }, orderBy: { createdAt: "desc" } });
    if (!row || row.status !== "ABANDONED") return null;
    const state = toState(row);
    return { row, state, protocol: resolveProtocol(state.complaintKey) };
  }

  /** Picks a paused check-in back up where it stopped. Nothing already answered is lost. */
  async resume(patientId: string, id: string) {
    const row = await prisma.encounter.findFirst({ where: { id, patientId } });
    if (!row || row.status !== "ABANDONED") return null;
    const state = toState(row);
    const protocol = resolveProtocol(state.complaintKey);
    const phase = nextStep(state, protocol).phase;
    await prisma.encounter.update({ where: { id }, data: { status: "OPEN", phase } });
    await logEvent(id, "resume");
    return { state: { ...state, phase }, protocol };
  }

  /** The check-in in this chat thread, for the app's check-in mode. Null when there has never been one. */
  async threadView(patientId: string, threadId: string | null): Promise<CheckinThreadView | null> {
    if (!threadId) return null;
    const row = await prisma.encounter.findFirst({ where: { patientId, threadId }, orderBy: { createdAt: "desc" } });
    // A follow-up question asked in this thread and not answered yet shows its three answers —
    // unless an interview is running or paused here, which keeps the screen.
    if (!row || (!checkinModeFor(row).active && row.status !== "ABANDONED")) {
      const awaiting = (await this.followed(patientId)).find((e) => e.awaiting?.threadId === threadId);
      if (awaiting)
        return {
          id: awaiting.id,
          about: awaiting.complaintTitle,
          state: "followup",
          followUp: { day: awaiting.followUp.day },
          progress: { covered: 0, total: 0 },
          historyComplete: false,
          canAssess: false,
          question: { slotKey: "followup", prompt: followUpAsk(awaiting.complaintTitle, awaiting.followUp.day, awaiting.unnamed ? awaiting.complaintText : null), kind: "single", options: FOLLOW_UP_CHOICES.map((c) => ({ value: c.value, label: c.label })), range: null },
          disclaimer: CHECKIN_DISCLAIMER,
        };
    }
    if (!row) return null;
    const state = toState(row);
    const protocol = resolveProtocol(state.complaintKey);
    const active = checkinModeFor(row).active;
    const assessed = active
      ? null
      : await prisma.encounterEvent.findFirst({ where: { encounterId: row.id, kind: "assessment" }, select: { id: true } });

    const answered = (key: string) => {
      const v = state.slots[key];
      if (v === undefined || v === null) return false;
      if (Array.isArray(v)) return v.length > 0;
      return typeof v !== "string" || v.trim().length > 0;
    };
    // While an escalation waits for the patient's choice, nothing is asked (and no buttons are drawn).
    const held = active ? await this.escalationHeld(row.id) : false;
    // The reply asked a question of its own: its answer is typed, no chips of another question under it (Dec 14 2026).
    const step = active && !held && !(await this.askedOwn(row.id)) ? questionFor(state, protocol, await this.askingFor(row.id)) : null;
    const covered = !held && historyComplete(state, protocol);
    // Scoped: the thread is the one this patient's encounter lives in (found by patientId + threadId above).
    const last = covered
      ? await prisma.agentMessage.findFirst({ where: { threadId, role: "ASSISTANT", thread: { patientId } }, orderBy: { seq: "desc" }, select: { content: true } })
      : null;

    return {
      id: row.id,
      escalated: held,
      about: protocol.title,
      state: recordState(row, !!assessed),
      // Every protocol question, optional ones too (Dec 14 2026): "6 of 6 covered" sat above an optional question's chips.
      progress: { covered: protocol.slots.filter((s) => answered(s.key) || state.askedKeys.indexOf(s.key) >= 0).length, total: protocol.slots.length },
      historyComplete: covered,
      canAssess: covered && !endsWithQuestion(last?.content ?? ""),
      question:
        step && step.kind === "ask"
          ? { slotKey: step.slot.key, prompt: step.slot.prompt, kind: step.slot.kind, options: step.slot.options ?? null, range: step.slot.range ?? null, body: bodyFor(protocol.key, step.slot.key) }
          : null,
      disclaimer: CHECKIN_DISCLAIMER,
    };
  }
}

export default new EncounterService();
