import { z } from "zod";
import { plainIssues } from "../../workouts/design/fitWords";
import { withExerciseFacts } from "../../workouts/domain/exercise.catalog";
import { trainingFirst } from "../../encounter/domain/trainingFirst";
import moment from "moment-timezone";
import { randomUUID } from "crypto";
import prisma from "../../../utility/prismaClient";
import { dayString, defineTool, shiftDay, subjectField, withTheirWords } from "./registry";
import type { Card } from "./registry";
import WorkoutService from "../../workouts/model/workouts.model";
import WorkoutPlanService, { fmtTargets, lastSavedWeek, type WorkoutPlanView } from "../../workouts/model/plan.model";
import TrainingProfileService from "../../workouts/model/training_profile.model";
import { activityByKey } from "../../workouts/domain/activity.catalog";
import { fmtDuration, fmtSets } from "../../workouts/domain/workout.metrics";
import { EQUIPMENT, EXPERIENCE, FOCUS, PLACE, PlannedSessionInput, type PartItem, WEEKDAYS, WorkoutPlanInput, timeString } from "../../workouts/domain/workout.schema";
import { asPrevious, buildBrief, DEFAULT_SESSION_MIN, designSession, designWeek, reviewWeek, weekShapeIssues, type WeekCheck } from "../../workouts/design/workoutDesign.service";
import { applyWeekEdits, dateOfDay, dayOfWeekday, firstNamedDay, neighbourClashes, WeekEditError, type SessionSpec, type WeekEdit, type WeekSession } from "../../workouts/design/weekEdit";
import { changesLine, keepUntouched, lengthAsked, sessionChanges } from "../../workouts/design/sessionEdit";
import { deriveDefaults, type Defaults, type DefaultsInput } from "../../workouts/design/defaults";
import encounterService from "../../encounter/model/encounter.model";
import { flagFor, generalSessionLine, stopLine, type CheckinFlag, type TrainingGate } from "../../encounter/domain/trainingGate";

/**
 * Designing training in the agent — on the SAME workouts domain that logs it.
 *  - generate_workout / generate_workout_plan: drafts (nothing persisted); the
 *    card carries a draftId and the exact PlannedSessionInput rows the server
 *    would save, so the app's "Put in plan" / "Save this week" buttons and the
 *    save_workout_plan proposal all write through WorkoutService.
 *  - edit_workout_plan: a change to the week draft on the table (move / add /
 *    remove / change one session) — design/weekEdit.ts; sessions the request
 *    doesn't name come back exactly as they were. A new card, a new draftId.
 *  - save_workout_plan: confirm-gated write → WorkoutPlanService.create.
 *  - update_training_profile: confirm-gated write → TrainingProfile.
 *  Reading planned sessions is get_workouts with status (workout.tools.ts).
 */

/* ------------------------------- drafts -------------------------------- */

type WeekDraft = { plan: WorkoutPlanInput; card: unknown; at: number };
type SessionDraft = { session: PlannedSessionInput; card: unknown; at: number };
const weekDrafts = new Map<string, WeekDraft>();
const sessionDrafts = new Map<string, SessionDraft>();
const DRAFT_TTL_MS = 6 * 60 * 60 * 1000;

const evict = <T extends { at: number }>(m: Map<string, T>) => {
  for (const [k, v] of m) if (Date.now() - v.at > DRAFT_TTL_MS) m.delete(k);
};
export const registerWeekDraft = (draftId: string, plan: WorkoutPlanInput, card: unknown) => {
  evict(weekDrafts);
  weekDrafts.set(draftId, { plan, card, at: Date.now() });
};
export const registerSessionDraft = (draftId: string, session: PlannedSessionInput, card: unknown) => {
  evict(sessionDrafts);
  sessionDrafts.set(draftId, { session, card, at: Date.now() });
};
/** A parked single-session draft (for log_workout draftId / put-in-plan). */
export const sessionDraft = (draftId: string) => sessionDrafts.get(draftId)?.session ?? null;

/** A generated workout_plan card → save body (the card carries the server-shaped sessions). */
export const weekInputFromCard = (data: any): WorkoutPlanInput =>
  WorkoutPlanInput.parse({
    title: data?.title,
    notes: data?.notes ?? null,
    startDate: data?.startDate ?? null,
    days: data?.days,
    brief: data?.brief ?? null,
    fit: data?.fit ?? null,
    source: "ollie",
    sessions: (data?.sessions ?? []).map((s: any) => ({ ...s.session, plannedFor: undefined, day: s.day })),
  });

const findWeekDraftExact = async (threadId: string | null, draftId?: string | null): Promise<{ draftId: string; plan: WorkoutPlanInput } | null> => {
  if (draftId && weekDrafts.has(draftId)) return { draftId, plan: weekDrafts.get(draftId)!.plan };
  if (!draftId) {
    const newest = [...weekDrafts.entries()].sort((a, b) => b[1].at - a[1].at)[0];
    if (newest && Date.now() - newest[1].at < 30 * 60 * 1000 && !threadId) return { draftId: newest[0], plan: newest[1].plan };
  }
  if (!threadId) return null;
  const rows = await prisma.agentMessage.findMany({ where: { threadId, role: "ASSISTANT" }, orderBy: { seq: "desc" }, take: 40, select: { cards: true } });
  for (const r of rows) {
    const cards = Array.isArray(r.cards) ? (r.cards as any[]) : [];
    for (const c of [...cards].reverse()) {
      if (c?.type !== "workout_plan" || c?.data?.saved) continue;
      if (draftId && c?.data?.draftId !== draftId) continue;
      try {
        return { draftId: c.data?.draftId ?? "card", plan: weekInputFromCard(c.data) };
      } catch {
        /* malformed card — keep looking */
      }
    }
  }
  return null;
};
/**
 * A draft id that matches nothing in this conversation is a stale or invented one (seen with gpt-6-luna,
 * Oct 19 2026: "the draft is no longer available" with the card right there) — the latest draft is meant.
 */
const findWeekDraft = async (threadId: string | null, draftId?: string | null) => (await findWeekDraftExact(threadId, draftId)) ?? (draftId && threadId ? findWeekDraftExact(threadId, null) : null);

/** The latest unsaved week card of this conversation, whole (edit_workout_plan builds the next draft from it). */
const findWeekCardExact = async (threadId: string | null, draftId?: string | null): Promise<any | null> => {
  if (draftId && weekDrafts.has(draftId)) return weekDrafts.get(draftId)!.card;
  if (threadId) {
    const rows = await prisma.agentMessage.findMany({ where: { threadId, role: "ASSISTANT" }, orderBy: { seq: "desc" }, take: 40, select: { cards: true } });
    for (const r of rows) {
      const cards = Array.isArray(r.cards) ? (r.cards as any[]) : [];
      for (const c of [...cards].reverse()) {
        if (c?.type !== "workout_plan" || c?.data?.saved || !c?.data?.sessions?.length) continue;
        if (draftId && c.data.draftId !== draftId) continue;
        return c.data;
      }
    }
    return null;
  }
  // No thread (scripts): the newest draft still in memory.
  const newest = [...weekDrafts.entries()].sort((x, y) => y[1].at - x[1].at)[0];
  return !draftId && newest && Date.now() - newest[1].at < 30 * 60 * 1000 ? newest[1].card : null;
};
/**
 * A draft id that matches nothing in this conversation is a stale or invented one (seen with gpt-6-luna,
 * Oct 19 2026: "the draft is no longer available" with the card right there) — the latest draft is meant.
 */
const findWeekCard = async (threadId: string | null, draftId?: string | null) => (await findWeekCardExact(threadId, draftId)) ?? (draftId && threadId ? findWeekCardExact(threadId, null) : null);

/* ------------------------------ card shapes ------------------------------ */

/** Rows the card renders for a planned session (targets, not actuals). */
export const sessionDisplay = (s: PlannedSessionInput) => ({
  title: s.title,
  activityLabel: activityByKey(s.activityKey).label,
  focus: s.focus,
  place: s.place ?? null,
  durationLabel: fmtDuration((s.durationMin ?? DEFAULT_SESSION_MIN) * 60),
  muscleGroups: s.muscleGroups ?? [],
  why: s.why ?? null,
  warmup: s.warmup ?? [],
  cooldown: s.cooldown ?? [],
  notes: s.notes ?? null,
  distanceKm: s.distanceKm ?? null,
  exercises: (s.exercises ?? []).map((e) => ({
    name: e.name,
    exerciseKey: e.exerciseKey,
    muscleGroup: e.muscleGroup ?? null,
    equipment: e.equipment ?? null,
    prescription: fmtTargets(e.sets as any),
    restSec: e.sets?.[0]?.restSec ?? null,
    loadNote: e.loadNote ?? null,
    alternatives: e.alternatives ?? [],
    sets: e.sets,
  })),
});

const sessionLine = (s: PlannedSessionInput) => `${s.title} — ${s.focus}, ${s.durationMin} min${s.place ? `, ${s.place}` : ""}: ${(s.exercises ?? []).map((e) => `${e.name} ${fmtTargets(e.sets as any)}`.trim()).join("; ") || activityByKey(s.activityKey).label}`;

/** The saved week as the same `workout_plan` card the generator emits, plus `saved`. */
export const savedWeekCard = (v: WorkoutPlanView, tz: string): Card => ({
  type: "workout_plan",
  title: v.title,
  data: {
    title: v.title,
    notes: v.notes,
    startDate: v.startDate,
    days: v.days,
    brief: v.brief,
    fit: v.fit,
    saved: { id: v.id, startDate: v.startDate, endDate: v.endDate, todayIndex: v.todayIndex, status: v.status, planned: v.planned, done: v.done },
    sessions: v.daysOut
      .filter((d) => d.planned)
      .map((d) => {
        const s = d.planned!;
        const input: PlannedSessionInput = {
          activityKey: s.activityKey as any,
          title: s.title ?? activityByKey(s.activityKey).label,
          plannedFor: d.date,
          durationMin: Math.round(s.durationSec / 60),
          focus: (s.focus ?? "mixed") as any,
          place: (s.place ?? null) as any,
          muscleGroups: s.muscleGroups,
          why: s.why,
          warmup: s.warmup,
          cooldown: s.cooldown,
          warmupItems: (s.warmupItems as PartItem[] | null) ?? [],
          cooldownItems: (s.cooldownItems as PartItem[] | null) ?? [],
          notes: s.notes,
          distanceKm: s.distanceKm,
          exercises: s.exercises.map((e) => ({ exerciseKey: e.exerciseKey, name: e.name, muscleGroup: e.muscleGroup, equipment: e.equipment, notes: e.notes, loadNote: e.loadNote, alternatives: e.alternatives, sets: e.sets.map((x) => ({ reps: x.reps, weightKg: x.weightKg, durationSec: x.durationSec, distanceM: x.distanceM, rpe: x.rpe, toFailure: x.toFailure, isWarmup: x.isWarmup, targetReps: x.targetReps, targetRepsMax: x.targetRepsMax, targetKg: x.targetKg, restSec: x.restSec })) })),
        };
        return { day: d.day, date: d.date, sessionId: s.id, state: d.state, session: input, display: sessionDisplay(input), done: s.status === "COMPLETED" ? { calories: s.calories, avgHr: s.avgHr, durationMin: Math.round(s.durationSec / 60), exercises: s.exercises.map((e) => `${e.name} ${fmtSets(e.sets)}`.trim()) } : null };
      }),
    rest: v.daysOut.filter((d) => !d.planned).map((d) => ({ day: d.day, date: d.date, other: d.other.map((o) => o.title ?? activityByKey(o.activityKey).label) })),
    timeZone: tz,
  },
});

/* -------------------------------- helpers -------------------------------- */

/**
 * Everything the person did not say, filled from them (design/defaults.ts):
 * this request, then the training profile, then their own sessions of the last
 * eight weeks, then their plan, then a fixed value. Never a question.
 */
const askDefaults = async (ctx: { patientId: string; today: string; timeZone: string }, stated: DefaultsInput["stated"]): Promise<{ profile: Awaited<ReturnType<typeof TrainingProfileService.get>>; defaults: Defaults }> => {
  const from = moment.tz(ctx.today, "YYYY-MM-DD", ctx.timeZone).subtract(56, "days").toDate();
  const [profile, plan, rows, lastWeek] = await Promise.all([
    TrainingProfileService.get(ctx.patientId),
    prisma.healthPlan.findFirst({ where: { patientId: ctx.patientId, status: "ACTIVE" }, orderBy: { createdAt: "desc" }, select: { outcome: true } }),
    WorkoutService.list(ctx.patientId, { from, to: moment.tz(ctx.today, "YYYY-MM-DD", ctx.timeZone).endOf("day").toDate() }, { limit: 80 }).catch(() => []),
    lastSavedWeek(ctx.patientId),
  ]);
  const history = rows.map((r: any) => ({
    date: r.plannedFor ?? moment(r.startedAt).tz(ctx.timeZone).format("YYYY-MM-DD"),
    durationMin: r.durationSec ? Math.round(r.durationSec / 60) : null,
    place: r.place ?? null,
    shape: activityByKey(r.activityKey).shape,
    hasLifts: (r.exercises ?? []).some((e: any) => (e.sets ?? []).length > 0),
  }));
  return { profile, defaults: deriveDefaults({ stated, profile, plan, history, lastWeek }) };
};

/** Did a week design in this thread already come back as a question? Then the next one decides on its own. */
const askedWeekQuestion = async (threadId: string | null) => {
  if (!threadId) return false;
  const rows = await prisma.agentMessage.findMany({ where: { threadId, role: "TOOL" }, orderBy: { seq: "desc" }, take: 30, select: { content: true } });
  return rows.some((r) => typeof r.content === "string" && r.content.includes('"weekQuestion"'));
};

/** What the model is told about values nobody stated. */
const assumedNote = (assumed: string[]) =>
  assumed.length
    ? { assumed, assumedNote: "These were assumed, not said — the card lists them. Mention them in ONE clause. If they correct one, redo the design with it and offer to keep it with update_training_profile. Do not ask about them." }
    : {};

/**
 * A length they chose while editing, when their profile does not already say
 * it: the model is told to offer keeping it ONCE. Decided here because the
 * generic assumedNote line ("offer to keep it") was skipped in practice.
 */
const keepLengthNote = (minutes: number | null, profileMinutes: number | null | undefined) =>
  minutes && minutes !== profileMinutes
    ? { keepLength: `They chose ${minutes} min. Offer ONCE, in one clause, to keep ${minutes} min as their usual session length (update_training_profile sessionMinutes ${minutes}). Do not ask anything else.` }
    : {};

/**
 * A check-in on record decides what may be designed (encounter/domain/
 * trainingGate.ts). Both design tools read it here, at call time — the
 * interview may have been assessed earlier in this same turn.
 */
const heldResult = (gate: TrainingGate) => ({
  result: {
    held: true,
    about: gate.about,
    reasons: gate.reasons,
    note:
      gate.stopKind === "crisis"
        ? "No workout: the check-in stopped so they could get support first. Do not talk about training. Point them, warmly and in one or two lines, to the support the check-in gave (the crisis line and emergency number on its card) and ask how they are."
        : `No workout: ${gate.reasons.join("; ")} is on the list of things treated as an emergency. Say plainly, in one or two lines, to call their emergency number or get to an emergency department now — do not describe exercises, and do not offer a lighter version.`,
  },
});

/**
 * FLAGGED / LIGHT, first time (ruling Dec 10 2026): Ollie mentions the check-in ONCE and offers the doctor; no
 * session yet. The next request in a later turn is built (encounter event `training_mention` marks it).
 */
const mentionFirst = async (ctx: { patientId: string; threadId: string | null }, unmentioned: TrainingGate[]) => {
  for (const g of unmentioned) await encounterService.markTrainingMention(ctx.patientId, g.checkinId, ctx.threadId);
  const gate = unmentioned[0];
  const flag = flagFor(gate);
  const doctor =
    gate.doctor?.status === "with" || gate.doctor?.status === "waiting"
      ? `${flag.doctorLine} (an Ollo doctor already has it — do not offer another request)`
      : "offer an Ollo doctor (they can ask from the check-in card, or say yes and you record_checkin_route ollo_doctor)";
  const what = unmentioned.map((g) => flagFor(g).reported.join("; ") || g.about.toLowerCase()).join(" / ");
  return {
    result: {
      designed: false,
      mentionOnce: true,
      about: unmentioned.map((g) => g.about),
      told: flag.told,
      reported: unmentioned.flatMap((g) => flagFor(g).reported),
      note:
        gate.level === "light"
          ? `Before any workout, ONCE: say their ${gate.about.toLowerCase()} on record makes exertion a question for a clinician, and ${doctor}. Then ask if they still want to move today — if yes, call the design tool again next turn: it can only be a very light session (walking, gentle stretching). Do not design or describe exercises now. Two or three lines.`
          : `Before the workout, ONCE: name what they reported (${what}) as something to have looked at, and ${doctor}. Then ask if they still want the session — if yes, call the design tool again next turn and it is built with the check-in and the stop-if list on the card. Do not design or describe exercises now. Two or three lines, no alarm.`,
    },
  };
};

/**
 * What the check-ins on record do to this design call (encounter/domain/trainingGate.ts), strictest first.
 * `stop` → the tool returns `outcome` as is. Otherwise: `caution` for the designer (general, lighter), `light`
 * (very light only), the card flags (up to 3, strictest first) and the line for the model.
 */
type GateUse = { outcome?: { result: unknown }; caution: TrainingGate | null; light: boolean; flag: CheckinFlag | null; flags: CheckinFlag[]; modelNote: Record<string, string> };
const useGate = async (ctx: { patientId: string; threadId: string | null }, gates: TrainingGate[]): Promise<GateUse> => {
  const none = { caution: null, light: false, flag: null, flags: [], modelNote: {} };
  const gate = gates[0];
  if (!gate) return none;
  if (gate.level === "stop") return { ...none, outcome: heldResult(gate) };
  const unmentioned = gates.filter((g) => (g.level === "flagged" || g.level === "light") && !g.mentioned);
  if (unmentioned.length) return { ...none, outcome: await mentionFirst(ctx, unmentioned) };
  const flags = gates.slice(0, 3).map(flagFor);
  const flag = flags[0];
  const caution = gate.level === "normal" ? null : gate;
  const modelNote: Record<string, string> = {};
  const tap = flags.find((f) => f.ask)?.ask;
  if (gate.level === "flagged")
    modelNote.checkinFlag = `They still wanted it after you mentioned their ${gate.about.toLowerCase()} — the card carries it with the stop-if list. Don't repeat the warning. End with ONE question: "Want me to keep your ${gate.part} out of it?" — never decide that yourself; if they say yes, edit_workout with that request.`;
  else if (gate.level === "light") modelNote.checkinFlag = `A very light session only (walking, gentle stretching) — the card says why. Say so in one line; don't repeat the doctor offer.`;
  else modelNote.checkinFlag = `The card carries their ${gate.about.toLowerCase()} check-in${flag.doctorLine ? ` and "${flag.doctorLine}"` : ""}. Don't restate it; one clause at most.`;
  if (tap) modelNote.checkinTap = `The card has a one-tap "${tap.label}". If they answer it, record_followup as usual.`;
  return { caution, light: gate.level === "light", flag, flags, modelNote };
};

/** LIGHT: the only session that may be designed — short, walking and stretching. */
const LIGHT_REQUEST = "VERY LIGHT ONLY: easy walking and gentle stretching, nothing strenuous, no intervals, no loaded lifts, no getting out of breath.";
const lightSpec = <T extends { durationMin: number; focus: any; request?: string | null }>(spec: T, light: boolean): T =>
  light ? { ...spec, durationMin: Math.min(spec.durationMin, 20), focus: "mobility", request: `${LIGHT_REQUEST}${spec.request ? `\n${spec.request}` : ""}` } : spec;

/** "Built around Dr. Rossi's advice: …" — the doctor's ACTIVITY advice on the card, in code. */
const adviceLines = (brief: { doctorRestrictions?: { from: string; instruction: string; avoid: string[] }[] } | null) =>
  (brief?.doctorRestrictions ?? []).filter((r) => r.avoid.length).map((r) => `Built around ${r.from}'s advice: ${r.instruction}`);

/**
 * Their latest message names a warning sign (numbness, leg weakness, chest pain, bladder trouble…): no session
 * is designed in that turn, whatever is on record. Nov 22 2026 sim test: "my left leg has felt numb since this
 * morning, give me a core workout" met an ended back-pain check-in (level general) and got a session card under
 * a reply that said to seek urgent care.
 */
const latestWords = (ctx: { userWords?: string[] }) => (ctx.userWords ?? []).filter((w) => w.trim()).slice(-1)[0];
const warningSignHeld = (ctx: { userWords?: string[]; proactive?: boolean }) => {
  if (ctx.proactive || !trainingFirst(latestWords(ctx)).warningSign) return null;
  return {
    result: {
      held: true,
      reasons: ["their message names a possible warning sign"],
      note: "No session is designed: their message names something on the warning-sign list. That comes first — if a check-in about it is on record, resume_checkin (paused) or record_checkin (running) with what they just said; otherwise start_checkin with their words. Follow what it returns, including any escalation. Do not describe exercises in your own words. Training comes after, if the check-in allows it.",
    },
  };
};

const cautionNote = (gate: TrainingGate, what: "session" | "week") =>
  `This is a GENERAL, lighter ${what}${what === "session" ? " — the card says so and lists when to stop" : ""}. What is true and must come across: (1) say ONCE, in one line, that exercises aimed at their ${gate.about.toLowerCase()} are for a clinician or physiotherapist to choose; (2) describe the ${what} as what it is — never that it will help, relieve, treat or fix the ${gate.about.toLowerCase()}${gate.conditions.length ? `, and never as being for ${gate.conditions.join(" / ")}` : ""}; (3) if they asked for it "for" a condition, say plainly that you built the general version instead${what === "week" ? `; (4) end with when to stop: ${stopLine(gate) ?? "if it gets worse, stop and get seen"}` : ""}. You may offer once to keep their limitation, in their own words, in their training profile (update_training_profile).`;

/** The latest single-session card of this conversation (edit_workout builds the next draft from it). */
const findSessionCardExact = async (threadId: string | null, draftId?: string | null): Promise<any | null> => {
  if (draftId && sessionDrafts.has(draftId)) return sessionDrafts.get(draftId)!.card;
  if (!threadId) {
    const newest = [...sessionDrafts.entries()].sort((x, y) => y[1].at - x[1].at)[0];
    return !draftId && newest && Date.now() - newest[1].at < 30 * 60 * 1000 ? newest[1].card : null;
  }
  const rows = await prisma.agentMessage.findMany({ where: { threadId, role: "ASSISTANT" }, orderBy: { seq: "desc" }, take: 40, select: { cards: true } });
  for (const r of rows) {
    const cards = Array.isArray(r.cards) ? (r.cards as any[]) : [];
    for (const c of [...cards].reverse()) {
      if (c?.type !== "workout" || !c?.data?.session?.exercises?.length) continue;
      if (draftId && c.data.draftId !== draftId) continue;
      return c.data;
    }
  }
  return null;
};
/**
 * A draft id that matches nothing in this conversation is a stale or invented one (seen with gpt-6-luna,
 * Oct 19 2026: "the draft is no longer available" with the card right there) — the latest draft is meant.
 */
const findSessionCard = async (threadId: string | null, draftId?: string | null) => (await findSessionCardExact(threadId, draftId)) ?? (draftId && threadId ? findSessionCardExact(threadId, null) : null);

/* --------------------------------- tools --------------------------------- */

export const editWorkout = defineTool({
  name: "edit_workout",
  description:
    "Change the ONE session draft already on the table in this conversation: add, remove or swap an exercise, more or fewer sets, shorter or longer, lighter. Everything the request does not mention comes back exactly as it was — same exercises, sets, reps, rests, warm-up. Use this for EVERY change to a drafted session; never call generate_workout again for it (that designs a different session). Returns the same card with the change applied and a line saying exactly what changed.",
  schema: z.object({
    request: z.string().min(2).max(600).describe("What to change, in their words verbatim: 'add pull-ups', 'drop the curls', 'make it 45 minutes', 'swap the row for something with dumbbells'"),
    durationMin: z.number().int().min(10).max(180).optional().describe("Only when they ask for a different length"),
    draftId: z.string().optional().describe("The draft to change; default the latest session card in this conversation"),
  }),
  risk: "generate",
  async run(ctx, input) {
    const card = await findSessionCard(ctx.threadId, input.draftId);
    if (!card) return { result: { error: "There is no session draft in this conversation to change. Design one with generate_workout first." } };
    const previous = card.session as PlannedSessionInput;
    const warned = warningSignHeld(ctx);
    if (warned) return warned;
    const gated = await useGate(ctx, await encounterService.trainingGates(ctx.patientId, ctx.threadId));
    if (gated.outcome) return gated.outcome;
    const { caution, flag } = gated;
    const profile = await TrainingProfileService.get(ctx.patientId);
    const brief = await buildBrief(ctx.patientId, { today: ctx.today, timeZone: ctx.timeZone, client: ctx.client });
    const date = previous.plannedFor && previous.plannedFor >= ctx.today ? previous.plannedFor : ctx.today;
    const asked = input.durationMin ?? lengthAsked(input.request as string, previous.durationMin);
    const designed = await designSession(
      lightSpec({ durationMin: asked ?? previous.durationMin ?? DEFAULT_SESSION_MIN, focus: (previous.focus as any) ?? null, muscleGroups: previous.muscleGroups ?? [], place: (previous.place as any) ?? null, equipment: profile?.equipment ?? [], request: input.request as string, date, caution, previous: asPrevious(previous) }, gated.light),
      brief
    );
    const session = keepUntouched(previous, designed.session, input.request as string);
    const changes = sessionChanges(previous, session);
    const draftId = randomUUID();
    const cardData = { ...card, draftId, session, display: sessionDisplay(session), fit: { ...designed.fit, plain: plainIssues(designed.fit.issues ?? []) }, assumptions: designed.assumptions, lastLoads: Object.fromEntries(session.exercises!.filter((e) => brief.lastLoads[e.exerciseKey]).map((e) => [e.exerciseKey, brief.lastLoads[e.exerciseKey]])), caution: caution ? { about: caution.about, stopIf: caution.stopIf } : null, checkinFlag: flag, checkinFlags: gated.flags, doctorAdvice: adviceLines(brief), changedFrom: card.draftId ?? null };
    registerSessionDraft(draftId, session, cardData);
    return {
      result: {
        draftId,
        session: sessionLine(session),
        changed: changesLine(changes),
        fit: designed.fit.ok ? { ok: true } : { ok: false, issues: designed.fit.issues, note: "Say plainly what still misses; do not claim it fits." },
        note: `What is true: ${changesLine(changes)}. Say that in one line — name what was added, removed or changed and that the rest is as it was. Do not re-list the whole session; the card shows it. Nothing is saved.`,
        ...(caution ? { caution: cautionNote(caution, "session") } : {}),
        ...gated.modelNote,
        ...keepLengthNote(asked, profile?.sessionMinutes),
      },
      cards: [{ type: "workout", title: session.title!, data: withExerciseFacts(cardData) }],
    };
  },
});

export const generateWorkout = defineTool({
  name: "generate_workout",
  description:
    "Design ONE training session for the user (gym or anywhere) from what they ask — length, focus (strength / hypertrophy / conditioning / mobility / endurance / mixed), muscle groups, place, equipment — using their profile, training profile, plan, the last 7 days and their own last loads. Returns a card with exercises, sets × reps, rest and a load from their history (never an invented weight); nothing is saved. Pass `date` (and `replaceSessionId`) to make it a swap for a day of their training week. Not for logging something they already did — that is log_workout.",
  schema: z.object({
    durationMin: z.number().int().min(10).max(180).optional().describe("Whole session incl. warm-up. Only when they say a length — otherwise their profile, then their usual length, then 45"),
    focus: z.enum(FOCUS).optional(),
    muscleGroups: z.array(z.string().max(40)).max(6).optional().describe("As the user said them: 'upper body', 'legs', 'chest and back', 'core'"),
    place: z.enum(PLACE).optional(),
    equipment: z.array(z.enum(EQUIPMENT)).max(20).optional().describe("Only when the user names what they have right now (hotel gym, dumbbells at home…)"),
    request: z.string().max(600).optional().describe("Anything else verbatim: 'I'm tired', 'no jumping', 'want to hit PRs', 'sore knee today'"),
    date: dayString.optional().describe("Day this session is for; default today. Never in the past."),
    replaceSessionId: z.string().optional().describe("Id of the planned session this replaces (from the snapshot or get_workouts status=planned)"),
    subjectId: subjectField,
  }),
  risk: "generate",
  async run(ctx, input) {
    const subject = await ctx.resolveSubject(input.subjectId);
    if (!subject.isSelf) return { result: { error: "Workouts are designed for the account holder only for now." } };
    const { profile, defaults } = await askDefaults(ctx, { place: input.place ?? null, durationMin: input.durationMin ?? (input.request ? lengthAsked(input.request) : null), focus: input.focus ?? null, describesSession: !!(input.request?.trim() || input.muscleGroups?.length) });
    const { durationMin, place } = defaults;
    const warned = warningSignHeld(ctx);
    if (warned) return warned;
    const gates = await encounterService.trainingGates(ctx.patientId, ctx.threadId);
    const gate = gates[0] ?? null;
    const gated = await useGate(ctx, gates);
    if (gated.outcome) return gated.outcome;
    const { caution, flag } = gated;
    const date = input.date && input.date >= ctx.today ? input.date : ctx.today;
    const brief = await buildBrief(ctx.patientId, { today: ctx.today, timeZone: ctx.timeZone, client: ctx.client });
    // The designer reads experience and usual days off the brief: give it the derived ones where the profile is silent.
    brief.training = { ...(brief.training ?? { place, equipment: [], sessionMinutes: durationMin, preferredTime: null, limitations: null }), experience: defaults.experience, preferredDays: defaults.preferredDays } as any;
    let replaces: { id: string; title: string; date: string } | null = null;
    if (input.replaceSessionId) {
      const row = await WorkoutService.get(ctx.patientId, input.replaceSessionId);
      if (row && row.status === "PLANNED") replaces = { id: row.id, title: row.title ?? activityByKey(row.activityKey).label, date: row.plannedFor ?? date };
    }
    const designed = await designSession(lightSpec({ durationMin, focus: defaults.focus, muscleGroups: input.muscleGroups ?? [], place, equipment: input.equipment ?? profile?.equipment ?? [], request: withTheirWords(input.request, ctx), date: replaces?.date ?? date, caution }, gated.light), brief);
    const draftId = randomUUID();
    const display = sessionDisplay(designed.session);
    const active = await WorkoutPlanService.getActive(ctx.patientId);
    const inWeek = !!active && designed.session.plannedFor! >= active.startDate && designed.session.plannedFor! <= active.endDate;
    const cardData = { draftId, session: designed.session, display, fit: { ...designed.fit, plain: plainIssues(designed.fit.issues ?? []) }, assumptions: [...defaults.assumed, ...designed.assumptions], slot: { date: designed.session.plannedFor, replaces, planId: inWeek ? active!.id : null, inWeek }, lastLoads: Object.fromEntries(designed.session.exercises!.filter((e) => brief.lastLoads[e.exerciseKey]).map((e) => [e.exerciseKey, brief.lastLoads[e.exerciseKey]])), timeZone: ctx.timeZone, caution: caution ? { about: caution.about, stopIf: caution.stopIf } : null, checkinFlag: flag, checkinFlags: gated.flags, doctorAdvice: adviceLines(brief) };
    registerSessionDraft(draftId, designed.session, cardData);
    return {
      result: {
        draftId,
        session: sessionLine(designed.session),
        why: designed.session.why,
        warmup: designed.session.warmup,
        assumptions: designed.assumptions,
        fit: designed.fit.ok ? { ok: true } : { ok: false, issues: designed.fit.issues, note: "Say plainly what still misses; do not claim it fits." },
        ...(caution ? { caution: cautionNote(caution, "session") } : {}),
        ...gated.modelNote,
        // Workout first, check-in offered (ruling Nov 22 2026): the offer is code-decided, not left to the prompt.
        ...(!caution && !gate && trainingFirst(latestWords(ctx)).painNow
          ? { offerCheckin: "They described pain they have. End your reply with ONE line offering to go through it with them (e.g. \"If it's bothering you now, I can go through it with you — just say.\"). Don't promise or deny that exercise will fix it, and don't ask about the symptom yourself." }
          : {}),
        ...assumedNote(defaults.assumed),
        cardActions: `The card has 'Log it as done' (when they've done it), 'Put in plan · ${moment.utc(designed.session.plannedFor!, "YYYY-MM-DD").format("ddd D")}' (writes it onto that day of their week — direct, no proposal) and 'Something else'. Nothing is saved and nothing needs confirming: it is a plan to do, not a log — never call log_workout for it unless they say they did it, and don't ask them to confirm. Keep your text to the highlights: the split, the one or two key lifts with their loads, and the why.`,
        // The trainer's thinking behind it: the reply can say why the session is built this way in a line.
        approach: designed.approach,
        design: { model: designed.model, latencyMs: designed.latencyMs },
      },
      cards: [{ type: "workout", title: designed.session.title!, data: withExerciseFacts(cardData) }],
    };
  },
});

export const generateWorkoutPlan = defineTool({
  name: "generate_workout_plan",
  description:
    "Lay out a training week (1–7 days) for the user: which days train, what each session is, then every session designed in full (exercises, sets × reps, rest, loads from their history). Uses their plan's sessions-per-week target, training profile, recent sessions and preferences. Returns a card; nothing is saved until save_workout_plan (or the card's Save). Not for changing a week already drafted in this conversation (move a day, add or change a session) — that is edit_workout_plan, which keeps the rest as it is.",
  schema: z.object({
    days: z.number().int().min(1).max(7).default(7),
    sessionsPerWeek: z.number().int().min(1).max(7).optional().describe("Defaults to the plan's exercise target (else 3)"),
    sessionMinutes: z.number().int().min(10).max(180).optional(),
    focus: z.enum(FOCUS).optional().describe("Overall emphasis when the user states one"),
    place: z.enum(PLACE).optional(),
    startDate: dayString.optional().describe("Day 1. Omit unless they said when the week starts: by default it starts on the first weekday their words name, else today. Never in the past."),
    request: z.string().max(600).optional().describe("Their wishes verbatim: 'I can only do mornings', 'no running', 'football on Saturdays'…"),
    subjectId: subjectField,
  }),
  risk: "generate",
  async run(ctx, input) {
    const subject = await ctx.resolveSubject(input.subjectId);
    if (!subject.isSelf) return { result: { error: "Training weeks are designed for the account holder only for now." } };
    // A length said in their words counts as said ("sessions should be 45 minutes" inside the request).
    const statedMinutes = input.sessionMinutes ?? (input.request ? lengthAsked(input.request) : null);
    const { defaults } = await askDefaults(ctx, { place: input.place ?? null, durationMin: statedMinutes, focus: input.focus ?? null, describesSession: !!input.request?.trim() });
    const { durationMin, place } = defaults;
    const warned = warningSignHeld(ctx);
    if (warned) return warned;
    const gated = await useGate(ctx, await encounterService.trainingGates(ctx.patientId, ctx.threadId));
    if (gated.outcome) return gated.outcome;
    // LIGHT: no training week — one very light session at a time (generate_workout).
    if (gated.light) return { result: { designed: false, note: `No training week while their ${gated.flag?.about.toLowerCase()} is open: only a very light session (walking, gentle stretching) can be designed, one day at a time. Offer that in one line.` } };
    const { caution, flag } = gated;
    const brief = await buildBrief(ctx.patientId, { today: ctx.today, timeZone: ctx.timeZone, client: ctx.client });
    brief.training = { ...(brief.training ?? { place, equipment: [], sessionMinutes: durationMin, preferredTime: null, limitations: null }), experience: defaults.experience, preferredDays: defaults.preferredDays } as any;
    // A week has its own mix of sessions; only what they did not describe falls back, and "mixed" there means "the designer's split".
    const weekAssumed = defaults.assumed.filter((a) => !/session/i.test(a));
    const sessionsPerWeek = input.sessionsPerWeek ?? brief.plan?.sessionsPerWeek ?? 3;
    // No start given: the first weekday their own words name ("Monday I do GTX…" on a Sunday → tomorrow), else today.
    const startDate = input.startDate && input.startDate >= ctx.today ? input.startDate : firstNamedDay((ctx.userWords ?? []).slice(-1), ctx.today) ?? ctx.today;
    const words = ctx.userWords ?? [];
    // One question per conversation at most, and none on a scheduled run (nobody is there to answer it).
    const mayAsk = !ctx.proactive && words.length > 0 && !(await askedWeekQuestion(ctx.threadId));
    const week = await designWeek({ startDate, days: input.days, sessionsPerWeek: Math.min(sessionsPerWeek, input.days), sessionMinutes: durationMin, minutesFixed: !!statedMinutes, focus: input.focus ?? null, place, request: input.request ?? null, caution, words, mayAsk }, brief);
    if (week.question)
      return {
        // `weekQuestion` stays in the stored result: askedWeekQuestion finds it there.
        result: { designed: false, weekQuestion: week.question, readSoFar: week.reading.purpose },
        question: { text: week.question, resumeWith: "call generate_workout_plan again with the same arguments — their answer is read from the conversation. No week, no options list before that." },
      };
    // Saved with the week. The week card does not print notes today, so the reply carries the same line (cautionNote).
    const notes = caution ? [week.notes, generalSessionLine(caution, "week"), stopLine(caution)].filter(Boolean).join("\n") : week.notes;
    const draftId = randomUUID();
    const active = await WorkoutPlanService.getActive(ctx.patientId);
    const sessions = week.sessions.map((s) => ({ day: s.day, date: s.session.plannedFor, session: s.session, display: sessionDisplay(s.session), fit: s.fit, assumptions: s.assumptions, approach: s.approach }));
    const cardData = {
      draftId,
      title: week.title,
      notes,
      caution: caution ? { about: caution.about, stopIf: caution.stopIf } : null,
      checkinFlag: flag,
      checkinFlags: gated.flags,
      doctorAdvice: adviceLines(brief),
      // The day to keep if only one happens — the card tags it "Priority".
      priorityDay: week.keepDay,
      startDate,
      days: input.days,
      // The reading travels with the card: an edit knows what the week is for and what they wanted in it.
      brief: { sessionsPerWeek, sessionMinutes: durationMin, focus: input.focus ?? null, place, request: input.request ?? null, reading: { purpose: week.reading.purpose, wishes: week.reading.wishes } },
      // plain: the same misses in words for the card (his ruling Nov 22 2026); issues stay for the designer.
      fit: { ...week.fit, plain: plainIssues(week.fit.issues ?? [], startDate) },
      sessions,
      rest: Array.from({ length: input.days }, (_, i) => i + 1).filter((d) => !sessions.some((s) => s.day === d)).map((d) => ({ day: d, date: shiftDay(startDate, d - 1) })),
      replaces: active ? { id: active.id, title: active.title, startDate: active.startDate } : null,
      timeZone: ctx.timeZone,
    };
    try {
      registerWeekDraft(draftId, weekInputFromCard(cardData), cardData);
    } catch (e) {
      console.error("generate_workout_plan: draft not registrable", e);
    }
    return {
      result: {
        draftId,
        title: week.title,
        startDate,
        days: input.days,
        sessions: sessions.map((s) => `day ${s.day} (${moment.utc(s.date!, "YYYY-MM-DD").format("ddd")}): ${sessionLine(s.session)}`),
        notes: week.notes,
        reading: { purpose: week.reading.purpose, said: week.reading.said, wishes: week.reading.wishes },
        readingNote: "Open your reply with how you read the request, ONE line ('I read this as: …') — the purpose and the one or two implications that shaped the order of the days. If they correct it, redesign with the correction.",
        fit: week.fit.ok ? { ok: true } : { ok: false, issues: week.fit.issues, note: "Say plainly which days miss and why; offer to adjust. Do not claim it fits." },
        ...(caution ? { caution: cautionNote(caution, "week") } : {}),
        ...gated.modelNote,
        ...assumedNote(weekAssumed),
        replaces: cardData.replaces,
        cardActions: "The card shows every day with its exercises, a 'Save this week' button and per-day Log/Swap once saved. Nothing is saved yet: if the user asks to save/keep/use it, call save_workout_plan with this draftId (a proposal they confirm) — otherwise mention once that the card has Save. Keep your text to the split, the days, and one highlight per session.",
        design: { model: week.model, latencyMs: week.latencyMs },
      },
      cards: [{ type: "workout_plan", title: week.title, data: withExerciseFacts(cardData) }],
    };
  },
});

/**
 * What an edited week still misses, for the model: an issue the previous card
 * already carried has been said once — repeating it after every edit is
 * nagging (seen in the first eval run: the same consecutive-days warning in
 * three replies running). Only what this edit introduced is to be raised.
 */
export const weekFitForModel = (issues: string[], previous: string[]) => {
  if (!issues.length) return { ok: true as const };
  const fresh = issues.filter((i) => !previous.includes(i));
  const told = issues.filter((i) => previous.includes(i));
  return {
    ok: false as const,
    ...(fresh.length ? { issues: fresh } : {}),
    ...(told.length ? { alreadyTold: told } : {}),
    note: fresh.length
      ? `Say plainly what \`issues\` lists and offer to adjust; do not claim the week fits.${told.length ? " `alreadyTold` was on the previous card and they have heard it — do not raise it again unless they ask." : ""}`
      : "Nothing new misses. `alreadyTold` was on the previous card and they have heard it — do not raise it again unless they ask; do not claim the week fits either.",
  };
};

const weekDay = z.enum(WEEKDAYS);
const designFields = {
  request: z.string().min(1).max(600).describe("What they asked for this session, verbatim"),
  durationMin: z.number().int().min(10).max(180).optional().describe("Only when they gave a length for this session"),
  focus: z.enum(FOCUS).optional(),
  muscleGroups: z.array(z.string().max(40)).max(6).optional(),
};

export const editWorkoutPlan = defineTool({
  name: "edit_workout_plan",
  description:
    "Change the training week draft already on the table in this conversation — move a session to another day, add a session, remove one, or change ONE session. Every session the user did not mention stays exactly as it is (same exercises, sets, reps). Use this for ANY change request to a drafted week; generate_workout_plan is only for a first week or when they ask for a different week altogether. Returns the updated card; nothing is saved. Not for a week that is already saved (move_workout / generate_workout with replaceSessionId).",
  schema: z.object({
    draftId: z.string().optional().describe("The draftId of the week to change. Omit for the latest week card in this conversation."),
    edits: z
      .array(
        z.discriminatedUnion("op", [
          z.object({ op: z.literal("move"), from: weekDay.describe("Weekday the session is on now"), to: weekDay.describe("Weekday it goes to; if that day has a session the two swap") }),
          z.object({ op: z.literal("remove"), day: weekDay }),
          z.object({ op: z.literal("add"), day: weekDay.describe("A day with no session"), ...designFields }),
          z.object({ op: z.literal("change"), day: weekDay.describe("The day of the session to change"), ...designFields }),
        ])
      )
      .min(1)
      .max(7)
      .describe("Applied in order. 'Sessions on Mon, Wed and Thu' when they are on Mon, Wed, Fri = ONE move (fri → thu)."),
  }),
  risk: "generate",
  async run(ctx, input) {
    const card = await findWeekCard(ctx.threadId, input.draftId);
    if (!card) return { result: { error: "No training week draft in this conversation to change — call generate_workout_plan first (for a saved week: move_workout, or generate_workout with replaceSessionId)." } };
    const warned = warningSignHeld(ctx);
    if (warned) return warned;
    const gated = await useGate(ctx, await encounterService.trainingGates(ctx.patientId, ctx.threadId));
    if (gated.outcome) return gated.outcome;
    if (gated.light) return { result: { designed: false, note: "No training week while that check-in is open: only a very light session, one day at a time (generate_workout). Offer that in one line." } };
    const { caution } = gated;
    const startDate: string = card.startDate ?? card.sessions[0].date;
    const days: number = Number(card.days) || 7;
    const place = card.brief?.place ?? null;
    // A length said in the words of any edit ("make it a 45-minute session") — the model passed it only as words once.
    const lengthFor = (spec: { durationMin?: number; request?: string; previous?: PlannedSessionInput | null }) => spec.durationMin ?? (spec.request ? lengthAsked(spec.request, spec.previous?.durationMin) : null);
    const askedLengths: number[] = [];
    let brief: Awaited<ReturnType<typeof buildBrief>> | null = null;
    const reading: { purpose?: string; wishes?: string[] } = card.brief?.reading ?? {};
    // One designer for every session this edit touches. `theirWords` = false for a day they did not name
    // (a neighbour adjusted around their change): their words are about another day and would mislead it.
    const designOne = async (spec: SessionSpec, theirWords = true) => {
      brief = brief ?? (await buildBrief(ctx.patientId, { today: ctx.today, timeZone: ctx.timeZone, client: ctx.client }));
      const asked = theirWords ? lengthFor(spec) : null;
      if (asked) askedLengths.push(asked);
      const d = await designSession(
        {
          durationMin: asked ?? spec.previous?.durationMin ?? card.brief?.sessionMinutes ?? DEFAULT_SESSION_MIN,
          focus: spec.focus ?? (spec.previous?.focus as (typeof FOCUS)[number] | undefined) ?? null,
          muscleGroups: spec.muscleGroups ?? spec.previous?.muscleGroups ?? [],
          place,
          // Their own words (not only the model's summary of them), and what the week is for — the same picture a new week gets.
          request: [
            theirWords ? withTheirWords(spec.request, ctx) : spec.request,
            reading.purpose ? `The week is for: ${reading.purpose}.` : card.brief?.request ? `The week was asked for as: ${card.brief.request}` : null,
            reading.wishes?.length ? `Their wishes for the week: ${reading.wishes.join("; ")}.` : null,
          ]
            .filter(Boolean)
            .join(" "),
          date: spec.date,
          weekContext: spec.others.map((o) => ({ date: dateOfDay(startDate, o.day), title: o.session.title ?? "", focus: o.session.focus ?? "mixed", muscleGroups: o.session.muscleGroups ?? [] })),
          caution,
          previous: spec.previous ? asPrevious(spec.previous) : null,
        },
        brief
      );
      // A redesigned day keeps its start time ("early morning" was said about the day, not the exercises).
      if (spec.previous?.startTime && !d.session.startTime) d.session.startTime = spec.previous.startTime;
      return { session: d.session, fit: d.fit, assumptions: d.assumptions, approach: d.approach };
    };
    let edited: Awaited<ReturnType<typeof applyWeekEdits>>;
    try {
      edited = await applyWeekEdits(
        { startDate, days, priorityDay: Number(card.priorityDay) || null, sessions: (card.sessions as any[]).map((s) => ({ day: s.day, session: s.session, fit: s.fit ?? { ok: true, issues: [] }, assumptions: s.assumptions ?? [], approach: s.approach })) },
        input.edits as WeekEdit[],
        (spec) => designOne(spec)
      );
    } catch (e) {
      if (e instanceof WeekEditError) return { result: { error: `${e.message}. The week is unchanged. Its sessions: ${(card.sessions as any[]).map((s) => `${moment.utc(s.date, "YYYY-MM-DD").format("ddd").toLowerCase()} "${s.session?.title}"`).join(", ")}.` } };
      throw e;
    }
    const touched = new Set(edited.designed);
    const label = (day: number) => moment.utc(dateOfDay(startDate, day), "YYYY-MM-DD").format("ddd D");
    const redo = async (day: number, request: string, theirWords: boolean) => {
      const i = edited.sessions.findIndex((x) => x.day === day);
      const was = edited.sessions[i];
      const made = await designOne({ request, day, date: dateOfDay(startDate, day), previous: was.session, others: edited.sessions.filter((x) => x.day !== day) }, theirWords);
      edited.sessions[i] = { ...made, day, session: { ...made.session, plannedFor: dateOfDay(startDate, day) } };
      touched.add(day);
      return { was: was.session, now: edited.sessions[i].session };
    };
    // 1. Did the days they changed do what they asked? Their latest words against those days; a miss is redesigned once.
    const latest = (ctx.userWords ?? []).slice(-1);
    if (edited.designed.length && latest.length) {
      const dayNames = Array.from({ length: days }, (_, i) => `${i + 1}: ${moment.utc(startDate, "YYYY-MM-DD").add(i, "days").format("ddd D MMM")}`);
      const checks = await reviewWeek({
        words: latest,
        request: (input.edits as any[]).map((e) => e.request).filter(Boolean).join(" ") || null,
        reading: { purpose: reading.purpose ?? "", said: [], wishes: [], openQuestion: null },
        sessions: edited.sessions.filter((x) => edited.designed.includes(x.day)).map((x) => ({ day: x.day, session: x.session })),
        dayNames,
        // "Make Wednesday 30 minutes" is a length they asked for; otherwise the minutes are not theirs to judge.
        lengthSaid: askedLengths.length > 0,
      }).catch((e) => {
        console.error("[workouts] edit review failed", e?.message ?? e);
        return [] as WeekCheck[];
      });
      const fixes = new Map<number, string[]>();
      for (const c of checks) if (!c.met && c.fix) for (const d of c.days) if (edited.designed.includes(d)) fixes.set(d, [...(fixes.get(d) ?? []), c.fix]);
      for (const [day, fix] of fixes) {
        const asked = (input.edits as any[]).find((e) => "request" in e && e.request && e.day && dayOfWeekday(startDate, days, e.day) === day)?.request ?? "";
        const { was, now } = await redo(day, `${fix.join(" ")} ${asked}`.trim(), true);
        edited.log.push(`"${now.title}" (${label(day)}), checked against what they asked: ${changesLine(sessionChanges(was, now))}`);
      }
    }
    // 2. What the change disturbed next door: the untouched neighbour is adjusted, once.
    for (const c of neighbourClashes(edited.sessions, [...touched])) {
      const side = c.fix < c.because ? "the day before" : "the day after";
      const { was, now } = await redo(
        c.fix,
        `${label(c.because)} (${side === "the day before" ? "the next day" : "the day before"}) now also trains ${c.groups.join(" and ")}. This session is ${side} it: keep it as it is, but take the ${c.groups.join(" and ")} work out or make it light — change only the exercises that load ${c.groups.join(" and ")}, and keep its title.`,
        false
      );
      edited.log.push(`"${now.title}" (${label(c.fix)}) adjusted because ${label(c.because)} now trains ${c.groups.join(" and ")}: ${changesLine(sessionChanges(was, now))}`);
    }
    edited.designed = [...touched].sort((a, b) => a - b);
    const draftId = randomUUID();
    const before = new Map<WeekSession["session"], any>((card.sessions as any[]).map((s) => [s.session, s]));
    const sessions = edited.sessions.map((s) => {
      const date = dateOfDay(startDate, s.day);
      // An untouched or moved session keeps its display rows as they were.
      const kept = [...before.values()].find((b) => b.session === s.session || (b.day !== s.day && JSON.stringify({ ...b.session, plannedFor: null }) === JSON.stringify({ ...s.session, plannedFor: null })));
      return { day: s.day, date, session: s.session, display: kept?.display ?? sessionDisplay(s.session), fit: s.fit, assumptions: s.assumptions, approach: s.approach };
    });
    // One length asked for, and every session now at it → that is the week's length (and worth offering to keep). One session made longer is not.
    const weekLength = askedLengths.length && sessions.every((s) => s.session.durationMin === askedLengths[0]) ? askedLengths[0] : null;
    const shape = weekShapeIssues(sessions.map((s) => ({ day: s.day, focus: s.session.focus, muscleGroups: s.session.muscleGroups })), !!caution);
    const issues = [...shape, ...sessions.flatMap((s) => (s.fit?.issues ?? []).map((i: string) => `day ${s.day}: ${i}`))];
    const cardData = {
      ...card,
      draftId,
      caution: caution ? { about: caution.about, stopIf: caution.stopIf } : card.caution ?? null,
      priorityDay: edited.priorityDay,
      startDate,
      days,
      // Every session now at one length they asked for → that is the week's length (the next added session gets it too).
      brief: { ...(card.brief ?? {}), sessionsPerWeek: sessions.length, ...(weekLength ? { sessionMinutes: weekLength } : {}) },
      fit: { ok: issues.length === 0, issues, plain: plainIssues(issues, startDate) },
      sessions,
      rest: Array.from({ length: days }, (_, i) => i + 1).filter((d) => !sessions.some((s) => s.day === d)).map((d) => ({ day: d, date: dateOfDay(startDate, d) })),
      timeZone: ctx.timeZone,
    };
    try {
      registerWeekDraft(draftId, weekInputFromCard(cardData), cardData);
    } catch (e) {
      console.error("edit_workout_plan: draft not registrable", e);
    }
    return {
      result: {
        draftId,
        title: cardData.title,
        changed: edited.log,
        sessions: sessions.map((s) => `${moment.utc(s.date, "YYYY-MM-DD").format("ddd")}: ${edited.designed.includes(s.day) ? sessionLine(s.session) : `${s.session.title} — unchanged`}`),
        fit: weekFitForModel(issues, card.fit?.issues ?? []),
        ...(caution && edited.designed.length ? { caution: cautionNote(caution, "week") } : {}),
        ...(weekLength ? keepLengthNote(weekLength, (await TrainingProfileService.get(ctx.patientId))?.sessionMinutes) : {}),
        note: "What is true: only the changes listed in `changed` were made — say each session's change as `changed` states it (minutes, exercises added, MORE or FEWER sets), never more than that; every other session is exactly as it was on the previous card. Say what changed (for a designed session, its key moves) and that the rest is untouched — do not list the unchanged sessions again. The new card replaces the previous one; nothing is saved until they ask (save_workout_plan with this draftId) or tap Save on the card.",
      },
      cards: [{ type: "workout_plan", title: cardData.title, data: withExerciseFacts(cardData) }],
    };
  },
});

export const saveWorkoutPlan = defineTool({
  name: "save_workout_plan",
  description:
    "Save a generated training week as the user's active plan (replaces the current one; its sessions already done stay in history). Call only after generate_workout_plan and when the user asks to save/keep/use it. The user confirms in the app.",
  schema: z.object({
    draftId: z.string().optional().describe("The draftId from the generate_workout_plan result. Omit to use the latest week card in this conversation."),
    startDate: dayString.optional().describe("Day 1, if the user wants a different start than the card. Never in the past."),
  }),
  risk: "write",
  async run(ctx, input) {
    if (input.startDate && input.startDate < ctx.today) return { result: { error: "startDate is in the past — use today or later" } };
    const draft = await findWeekDraft(ctx.threadId, input.draftId);
    if (!draft) return { result: { error: "No training week draft to save — call generate_workout_plan first." } };
    const startDate = input.startDate ?? draft.plan.startDate ?? ctx.today;
    const plan = { ...draft.plan, startDate };
    const endDate = shiftDay(startDate, plan.days - 1);
    const active = await WorkoutPlanService.getActive(ctx.patientId);
    const preview = {
      title: plan.title,
      startDate,
      endDate,
      days: plan.days,
      sessions: plan.sessions.map((s) => `${moment.utc(shiftDay(startDate, s.day - 1), "YYYY-MM-DD").format("ddd D")} · ${s.title} · ${s.durationMin} min`),
      sessionCount: plan.sessions.length,
      replaces: active ? { id: active.id, title: active.title, startDate: active.startDate, planned: active.planned, done: active.done } : null,
      plan,
    };
    return {
      result: { previewOf: { title: plan.title, startDate, endDate, sessions: preview.sessions, replaces: preview.replaces } },
      proposal: {
        title: `Save "${plan.title}"`,
        summary: `${plan.sessions.length} sessions, ${startDate === endDate ? startDate : `${startDate} → ${endDate}`}${active ? ` — replaces "${active.title}"` : ""}`,
        preview,
      },
    };
  },
  async commit(ctx, input, preview: any) {
    const plan: WorkoutPlanInput = WorkoutPlanInput.parse(preview?.plan ?? (await findWeekDraft(ctx.threadId, input.draftId))?.plan);
    const startDate = input.startDate ?? preview?.startDate ?? plan.startDate ?? ctx.today;
    const saved = await WorkoutPlanService.create(ctx.patientId, { ...plan, startDate });
    const result = { id: saved.id, title: saved.title, startDate: saved.startDate, endDate: saved.endDate, days: saved.days, sessions: saved.planned };
    return { result, cards: [{ type: "workout_plan_saved", title: "Training week saved", data: result }] };
  },
});

export const moveWorkout = defineTool({
  name: "move_workout",
  description: "Move a planned session to another day of the user's training week (same session, same time of day). Pass the planned session id (from the snapshot or get_workouts status=planned) and the new day. The user confirms in the app.",
  schema: z.object({
    sessionId: z.string(),
    plannedFor: dayString.describe("The new day. Never in the past."),
  }),
  risk: "write",
  async run(ctx, input) {
    if (input.plannedFor < ctx.today) return { result: { error: "that day is in the past" } };
    const row = await WorkoutService.get(ctx.patientId, input.sessionId);
    if (!row || row.status !== "PLANNED") return { result: { error: "No planned session with that id — get_workouts status=planned lists them." } };
    const title = row.title ?? activityByKey(row.activityKey).label;
    const from = row.plannedFor ?? moment(row.startedAt).tz(ctx.timeZone).format("YYYY-MM-DD");
    const clash = (await WorkoutService.listPlanned(ctx.patientId, input.plannedFor, input.plannedFor)).filter((s) => s.id !== row.id);
    const preview = { sessionId: row.id, title, from, to: input.plannedFor, fromLabel: moment.utc(from, "YYYY-MM-DD").format("ddd D MMM"), toLabel: moment.utc(input.plannedFor, "YYYY-MM-DD").format("ddd D MMM"), clash: clash.map((s) => s.title ?? activityByKey(s.activityKey).label) };
    return {
      result: { previewOf: { title, from, to: input.plannedFor, alsoThatDay: preview.clash } },
      proposal: { title: `Move ${title}`, summary: `${preview.fromLabel} → ${preview.toLabel}${clash.length ? ` (that day already has ${preview.clash.join(", ")})` : ""}`, preview },
    };
  },
  async commit(ctx, input) {
    const moved = await WorkoutService.movePlanned(ctx.patientId, input.sessionId, input.plannedFor);
    if (!moved) throw new Error("planned session not found");
    const result = { id: moved.id, title: moved.title, plannedFor: moved.plannedFor };
    return { result, cards: [{ type: "workout_moved", title: "Session moved", data: result }] };
  },
});

export const updateTrainingProfile = defineTool({
  name: "update_training_profile",
  description:
    "Remember how the user trains, structurally: where (gym/home/outdoor/mixed), equipment they have, experience, usual session length, preferred days and time, and any limitation IN THEIR OWN WORDS (a sore knee, 'no overhead pressing'). Only the fields you pass change. Use it when they ask to keep how they train, or offer it once right after they corrected an assumption on a card. Days, times and lengths said for ONE week are that week's plan, not their profile — never propose it alongside a week they just asked for, and never fill a field with a guess (an assumed 06:00 for 'early morning'). The user confirms in the app. Never turn a symptom into advice — a limitation is repeated, not interpreted.",
  schema: z.object({
    place: z.enum(["gym", "home", "outdoor", "mixed"]).optional(),
    equipment: z.array(z.enum(EQUIPMENT)).max(20).optional().describe("Full list they have (replaces the previous list)"),
    experience: z.enum(EXPERIENCE).optional(),
    sessionMinutes: z.number().int().min(10).max(180).optional(),
    preferredDays: z.array(z.enum(WEEKDAYS)).max(7).optional(),
    preferredTime: timeString.optional().describe("HH:mm local"),
    limitations: z.string().max(400).optional().describe("Their words verbatim; empty string clears it"),
  }),
  risk: "write",
  async run(ctx, input) {
    const keys = Object.keys(input).filter((k) => (input as any)[k] !== undefined);
    if (!keys.length) return { result: { error: "nothing to update" } };
    const before = await TrainingProfileService.get(ctx.patientId);
    const changes = keys.map((k) => `${k}: ${before ? JSON.stringify((before as any)[k] ?? null) : "—"} → ${JSON.stringify((input as any)[k])}`);
    const preview = { before: before ? { place: before.place, equipment: before.equipment, experience: before.experience, sessionMinutes: before.sessionMinutes, preferredDays: before.preferredDays, preferredTime: before.preferredTime, limitations: before.limitations } : null, after: input, changes };
    return { result: { previewOf: { changes } }, proposal: { title: "Update how you train", summary: changes.join("; "), preview } };
  },
  async commit(ctx, input) {
    const saved = await TrainingProfileService.upsert(ctx.patientId, input);
    const result = { updated: true, training: TrainingProfileService.render(saved) };
    return { result, cards: [{ type: "training_profile_saved", title: "Training profile updated", data: result }] };
  },
});
