import moment from "moment-timezone";
import { Prisma } from "@prisma/client";
import prisma from "../../utility/prismaClient";
import { RegistryProvider, RegistryUnavailable, searchRegistry } from "./specialists/nppes.client";
import { specialtyFor } from "./specialists/taxonomy";
import { resolveProtocol } from "../encounter/domain/protocols";
import { ActiveAdvice, activeAdvice, ADVICE_DAYS, CarePlanItem, isActionable, itemsOf, RecordItems } from "./carePlan.domain";

/**
 * NEXT STEPS (Dec 10 2026) — the patient's side of the doctor's care plan.
 * Every query carries the patient's id: a consult, record or action is only
 * read or written when it is the caller's own. NOTHING is applied without the
 * patient's tap: `act(done)` is the confirmation, and only then does a
 * diagnosis go to their conditions, a medication to their list, or a
 * follow-up get a date. "Not now" (dismiss) changes nothing but the row.
 */

/** Its own error (no import of the consult model: tools/index → here must not loop back). */
export class CarePlanError extends Error {
  constructor(public status: 400 | 404, message: string) {
    super(message);
  }
}

type Diagnosis = { text: string; code: string | null; primary: boolean };
export type StepItem = CarePlanItem | { id: string; type: "DIAGNOSIS"; text: string; code: string | null };
export type NextStep = {
  itemId: string;
  type: StepItem["type"];
  item: StepItem;
  status: "SUGGESTED" | "DONE" | "DISMISSED";
  doneAt: string | null;
  dismissedAt: string | null;
  data: Record<string, unknown> | null;
  /** Already on their record (diagnosis / medication by name): the card says so instead of asking. */
  alreadyOnRecord?: boolean;
  /** FOLLOW_UP: the day Ollie would check in (signedAt + inDays, never before tomorrow). */
  dueOn?: string;
  /** REFERRAL: "orthopedist" — the finder's name for it. */
  specialist?: string | null;
};

const DAY = "YYYY-MM-DD";
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const doctorOf = (name: string) => (name.trim() ? `Dr. ${name.trim().split(/\s+/).slice(-1)[0]}` : "Your doctor");

/** The record's items as steps: diagnoses (dx-<n>) first, then the plan. Pure. */
export const stepItemsOf = (diagnoses: unknown, carePlan: unknown): StepItem[] => [
  ...((Array.isArray(diagnoses) ? diagnoses : []) as Diagnosis[])
    .filter((d) => d && typeof d.text === "string" && d.text.trim())
    .map((d, i) => ({ id: `dx-${i}`, type: "DIAGNOSIS" as const, text: d.text.trim(), code: d.code ?? null })),
  ...itemsOf(carePlan),
];

/** Practice ZIP == the searched one first, then the same 3-digit area, then the rest (stable). Pure. */
export const byPracticeZip = <T extends { zip: string }>(xs: T[], zip: string): T[] => {
  const rank = (p: T) => (p.zip === zip ? 0 : p.zip.slice(0, 3) === zip.slice(0, 3) ? 1 : 2);
  return xs.map((p, i) => ({ p, i })).sort((a, b) => rank(a.p) - rank(b.p) || a.i - b.i).map((x) => x.p);
};

/** The handover check-in: one week after the visit, when the doctor set no follow-up. */
export const HANDOVER_DAYS = 7;
export const HANDOVER_ITEM = "handover-followup";
/** signedAt + HANDOVER_DAYS as a UTC day. Pure. */
export const handoverDue = (signedAt: Date) => new Date(signedAt.getTime() + HANDOVER_DAYS * 86_400_000).toISOString().slice(0, 10);

/** FOLLOW_UP's date: signedAt + inDays, local day; never today or earlier. Pure. */
export const followUpDue = (signedAt: Date, inDays: number, today: string, tz: string): string => {
  const due = moment(signedAt).tz(tz).add(inDays, "days").format(DAY);
  const tomorrow = moment.tz(today, DAY, tz).add(1, "day").format(DAY);
  return due < tomorrow ? tomorrow : due;
};

const recordOf = async (patientId: string, consultId: string) => {
  const c = await prisma.consultRequest.findFirst({
    where: { id: consultId, patientId },
    select: { id: true, patientId: true, claimedById: true, record: true },
  });
  if (!c) throw new CarePlanError(404, "Consult not found");
  if (!c.record) throw new CarePlanError(404, "The visit summary isn't shared yet");
  return { consult: c, record: c.record };
};

const tzOf = async (patientId: string) => (await prisma.patient.findUnique({ where: { id: patientId }, select: { timeZone: true } }))?.timeZone || "UTC";
const todayIn = (tz: string) => moment().tz(tz).format(DAY);

const onRecord = async (patientId: string) => {
  const s = await prisma.patientSummary.findUnique({
    where: { patientId },
    select: { id: true, conditions: { select: { condition: { select: { name: true } } } }, medications: { select: { medication: { select: { name: true } } } } },
  });
  return { summaryId: s?.id ?? null, conditions: s?.conditions.map((c) => c.condition.name) ?? [], medications: s?.medications.map((m) => m.medication.name) ?? [] };
};

/** Adds one condition / medication to the patient's own summary (never replaces the list). False when they have no summary yet. */
const addToRecord = async (patientId: string, kind: "condition" | "medication", name: string, extra: { onset?: string; dosage?: string }) => {
  const mine = await onRecord(patientId);
  if (!mine.summaryId) return false;
  if (kind === "condition") {
    if (mine.conditions.some((c) => same(c, name))) return true;
    const cond = await prisma.condition.upsert({ where: { name }, create: { name, clinicalStatus: "active", verificationStatus: "confirmed", onset: extra.onset ?? "" }, update: {} });
    await prisma.conditionSummary.create({ data: { patientSummaryId: mine.summaryId, conditionId: cond.id } });
  } else {
    if (mine.medications.some((m) => same(m, name))) return true;
    const med = await prisma.medication.upsert({ where: { name }, create: { name, dosage: extra.dosage ?? "", status: "active" }, update: {} });
    await prisma.medicationSummary.create({ data: { patientSummaryId: mine.summaryId, medicationId: med.id } });
  }
  return true;
};

const toStep = (item: StepItem, a: { status: NextStep["status"]; doneAt: Date | null; dismissedAt: Date | null; data: Prisma.JsonValue | null } | undefined): NextStep => ({
  itemId: item.id,
  type: item.type,
  item,
  status: a?.status ?? "SUGGESTED",
  doneAt: a?.doneAt?.toISOString() ?? null,
  dismissedAt: a?.dismissedAt?.toISOString() ?? null,
  data: (a?.data as Record<string, unknown> | null) ?? null,
});

export class CarePlanService {
  /** The record's next steps with the patient's answers. Rows are created on first read (SUGGESTED). */
  static async list(patientId: string, consultId: string) {
    const { record } = await recordOf(patientId, consultId);
    const tz = await tzOf(patientId);
    const today = todayIn(tz);
    const items = stepItemsOf(record.diagnoses, record.carePlan);
    const actionable = items.filter(isActionable);
    if (actionable.length)
      await prisma.carePlanAction.createMany({
        data: actionable.map((i) => ({ patientId, recordId: record.id, consultId, itemId: i.id, type: i.type })),
        skipDuplicates: true,
      });
    const [actions, mine, insurance] = await Promise.all([
      prisma.carePlanAction.findMany({ where: { patientId, recordId: record.id } }),
      onRecord(patientId),
      // Loaded on use: the insurance model's imports reach the agent registry, which imports this file (cycle).
      items.some((i) => i.type === "REFERRAL") ? import("../insurance/model/insurance.model").then((m) => m.default.get(patientId, today)).catch(() => null) : Promise.resolve(null),
    ]);
    const steps = actionable.map((i) => {
      const s = toStep(i, actions.find((a) => a.itemId === i.id));
      if (i.type === "DIAGNOSIS") s.alreadyOnRecord = mine.conditions.some((c) => same(c, i.text));
      if (i.type === "MEDICATION") s.alreadyOnRecord = mine.medications.some((m) => same(m, i.name));
      if (i.type === "FOLLOW_UP") s.dueOn = (s.data?.dueOn as string | undefined) ?? followUpDue(record.signedAt, i.inDays, today, tz);
      // The plain name the finder uses ("an orthopedist"); null when the registry table has no match.
      if (i.type === "REFERRAL") s.specialist = specialtyFor(i.specialty)?.person ?? null;
      return s;
    });
    // From the plan summary THEY uploaded — never a confirmation of coverage (the card says so).
    const specialist = insurance?.benefits?.services.find((x) => x.service === "specialist_visit");
    return {
      consultId,
      clinicianName: record.clinicianName,
      from: doctorOf(record.clinicianName),
      signedAt: record.signedAt.toISOString(),
      steps,
      warningSigns: items.filter((i): i is Extract<CarePlanItem, { type: "WARNING_SIGN" }> => i.type === "WARNING_SIGN").map((i) => ({ itemId: i.id, text: i.text })),
      pending: steps.filter((s) => s.status === "SUGGESTED" && !s.alreadyOnRecord).length,
      insurance: insurance?.benefits
        ? { referralRequired: insurance.benefits.referralRequired, specialistVisit: specialist?.inNetwork ?? null, expired: insurance.benefits.expired, caveat: insurance.caveat }
        : null,
    };
  }

  /**
   * The patient's answer to one step. `done` IS the confirmation: only here is
   * anything written outside the action row. Idempotent per state.
   */
  static async act(patientId: string, consultId: string, itemId: string, op: "done" | "dismiss", input: { bookedOn?: string | null; seen?: boolean } = {}) {
    const { record } = await recordOf(patientId, consultId);
    const item = stepItemsOf(record.diagnoses, record.carePlan).find((i) => i.id === itemId);
    if (!item) throw new CarePlanError(404, "That step isn't on this visit");
    if (!isActionable(item)) throw new CarePlanError(400, "Warning signs are a list to keep, not a step");
    const tz = await tzOf(patientId);
    const today = todayIn(tz);
    const now = new Date();
    let data: Record<string, unknown> = {};
    if (op === "done") {
      if (item.type === "DIAGNOSIS") data = { addedToRecord: await addToRecord(patientId, "condition", item.text, { onset: moment(record.signedAt).tz(tz).format(DAY) }) };
      if (item.type === "MEDICATION") data = { addedToRecord: await addToRecord(patientId, "medication", item.name, { dosage: [item.dose, item.frequency].filter(Boolean).join(", ") }) };
      if (item.type === "FOLLOW_UP") data = { dueOn: followUpDue(record.signedAt, item.inDays, today, tz) };
      if (item.type === "REFERRAL") {
        if (input.bookedOn && !moment(input.bookedOn, DAY, true).isValid()) throw new CarePlanError(400, "bookedOn must be YYYY-MM-DD");
        // "I saw them" after the booked day keeps the booking and stamps the visit (the nudge then stops).
        const before = await prisma.carePlanAction.findFirst({ where: { patientId, recordId: record.id, itemId }, select: { data: true } });
        const prev = (before?.data ?? {}) as Record<string, unknown>;
        data = { ...(input.seen ? prev : {}), ...(input.bookedOn ? { bookedOn: input.bookedOn } : {}), ...(input.seen ? { seenAt: now.toISOString() } : {}) };
      }
    }
    const fields = op === "done" ? { status: "DONE" as const, doneAt: now, dismissedAt: null, data: data as Prisma.InputJsonObject } : { status: "DISMISSED" as const, dismissedAt: now, doneAt: null };
    const row = await prisma.carePlanAction.upsert({
      where: { recordId_itemId: { recordId: record.id, itemId } },
      create: { patientId, recordId: record.id, consultId, itemId, type: item.type, ...fields },
      update: fields,
    });
    if (row.patientId !== patientId) throw new CarePlanError(404, "Consult not found");
    return toStep(item, row);
  }

  /** Records of the patient's visits signed in the last ADVICE_DAYS, with what they dismissed. */
  static async recentRecords(patientId: string, now = new Date()): Promise<(RecordItems & { recordId: string; diagnoses: unknown; claimedById: string | null; done: Set<string> })[]> {
    const since = new Date(now.getTime() - ADVICE_DAYS * 86_400_000);
    const rows = await prisma.consultRecord.findMany({
      where: { signedAt: { gte: since }, consult: { patientId } },
      select: { id: true, consultId: true, clinicianName: true, signedAt: true, carePlan: true, diagnoses: true, consult: { select: { claimedById: true, encounter: { select: { complaintKey: true } } } } },
      orderBy: { signedAt: "desc" },
      take: 20,
    });
    const actions = rows.length ? await prisma.carePlanAction.findMany({ where: { patientId, recordId: { in: rows.map((r) => r.id) } }, select: { recordId: true, itemId: true, status: true } }) : [];
    return rows.map((r) => ({
      recordId: r.id,
      consultId: r.consultId,
      clinicianName: r.clinicianName,
      signedAt: r.signedAt,
      items: itemsOf(r.carePlan),
      diagnoses: r.diagnoses,
      claimedById: r.consult.claimedById,
      about: r.consult.encounter ? resolveProtocol(r.consult.encounter.complaintKey).title : null,
      dismissed: new Set(actions.filter((a) => a.recordId === r.id && a.status === "DISMISSED").map((a) => a.itemId)),
      done: new Set(actions.filter((a) => a.recordId === r.id && a.status === "DONE").map((a) => a.itemId)),
    }));
  }

  /** NUTRITION / ACTIVITY advice in force and the warning signs — for Ollie, meal plans, workouts and check-ins. */
  static async advice(patientId: string, now = new Date()): Promise<ActiveAdvice> {
    return activeAdvice(await CarePlanService.recentRecords(patientId, now), now);
  }

  /** Per visit: steps still unanswered (for the dashboard's "N next steps from Dr. X"). */
  static async pendingByVisit(patientId: string, now = new Date()) {
    const recs = await CarePlanService.recentRecords(patientId, now);
    const actions = recs.length ? await prisma.carePlanAction.findMany({ where: { patientId, recordId: { in: recs.map((r) => r.recordId) }, status: { not: "SUGGESTED" } }, select: { recordId: true, itemId: true, type: true, status: true, data: true } }) : [];
    const referralBookings = actions
      .filter((a) => a.type === "REFERRAL" && a.status === "DONE")
      .map((a) => ({ recordId: a.recordId, itemId: a.itemId, ...((a.data ?? {}) as { bookedOn?: string; seenAt?: string }) }))
      .filter((b): b is { recordId: string; itemId: string; bookedOn: string; seenAt?: string } => typeof b.bookedOn === "string");
    return recs
      .map((r) => {
        const ids = stepItemsOf(r.diagnoses, r.items).filter(isActionable).map((i) => i.id);
        const answered = new Set(actions.filter((a) => a.recordId === r.recordId).map((a) => a.itemId));
        return { consultId: r.consultId, from: doctorOf(r.clinicianName), signedAt: r.signedAt, pending: ids.filter((id) => !answered.has(id)).length, seenAsk: null as null | { itemId: string; specialty: string; person: string | null; bookedOn: string } };
      })
      .map((r) => {
        // The day after a booked specialist visit: ask whether they went (until they say so or dismiss it).
        const today = now.toISOString().slice(0, 10);
        const rec = recs.find((x) => x.consultId === r.consultId)!;
        const booked = referralBookings.find((b) => b.recordId === rec.recordId && b.bookedOn < today && !b.seenAt);
        const ref = booked ? rec.items.find((i) => i.id === booked.itemId) : null;
        return ref && ref.type === "REFERRAL" ? { ...r, seenAsk: { itemId: ref.id, specialty: ref.specialty, person: specialtyFor(ref.specialty)?.person ?? null, bookedOn: booked!.bookedOn } } : r;
      })
      .filter((r) => r.pending > 0 || r.seenAsk);
  }

  /**
   * STEP 2 — specialists for a referral (Dec 10 2026). The registry gets the
   * taxonomy and a location only (the ZIP they typed, else their state);
   * Ollo clinicians of that specialty come first. Degrades to the Ollo list
   * when the registry is down. The registry knows nothing about insurance
   * networks or availability — the app says so.
   */
  static async specialists(patientId: string, consultId: string, itemId: string, input: { zip?: string | null } = {}, deps: { search?: typeof searchRegistry } = {}) {
    const { record } = await recordOf(patientId, consultId);
    const item = itemsOf(record.carePlan).find((i) => i.id === itemId);
    if (!item || item.type !== "REFERRAL") throw new CarePlanError(404, "That referral isn't on this visit");
    const zip = input.zip?.trim() || null;
    if (zip && !/^\d{5}$/.test(zip)) throw new CarePlanError(400, "Enter a 5-digit ZIP code");
    const sp = specialtyFor(item.specialty);
    const state = zip ? null : (await prisma.patient.findUnique({ where: { id: patientId }, select: { state: true } }))?.state ?? null;
    const base = { specialty: { written: item.specialty, person: sp?.person ?? null, taxonomy: sp?.taxonomy ?? null }, location: zip ? { zip } : state ? { state } : null };
    const ollo = sp
      ? (await prisma.clinician.findMany({ where: { isActive: true, specialty: { not: null } }, select: { id: true, firstName: true, lastName: true, specialty: true, clinicName: true, city: true, state: true }, take: 200 }))
          .filter((c) => specialtyFor(c.specialty)?.key === sp.key)
          .slice(0, 5)
          .map((c) => ({ id: c.id, name: `Dr. ${c.firstName} ${c.lastName}`.trim(), specialty: c.specialty, clinic: c.clinicName, city: c.city, state: c.state }))
      : [];
    if (!sp) return { ...base, ollo, registry: [] as RegistryProvider[], registryStatus: "unmatched" as const };
    if (!base.location) return { ...base, ollo, registry: [] as RegistryProvider[], registryStatus: "needs_location" as const };
    const search = deps.search ?? searchRegistry;
    try {
      let registry = await search(zip ? { taxonomy: sp.taxonomy, postalCode: zip, limit: 50 } : { taxonomy: sp.taxonomy, state, limit: 50 });
      // Few in that ZIP: the surrounding area (same 3-digit prefix), the exact ZIP kept first.
      if (zip && registry.length < 8) {
        const near = await search({ taxonomy: sp.taxonomy, postalCode: `${zip.slice(0, 3)}*`, limit: 50 });
        registry = [...registry, ...near.filter((n) => !registry.some((r) => r.npi === n.npi))];
      }
      // The registry also matches mailing addresses: order by the PRACTICE ZIP — that ZIP, then its area, then the rest.
      if (zip) registry = byPracticeZip(registry, zip);
      return { ...base, ollo, registry: registry.slice(0, 25), registryStatus: "ok" as const };
    } catch (e) {
      if (!(e instanceof RegistryUnavailable)) throw e;
      console.warn("[care plan] NPI registry unavailable", e.message);
      return { ...base, ollo, registry: [] as RegistryProvider[], registryStatus: "unavailable" as const };
    }
  }

  /**
   * DOCTOR HANDOVER (ruling Dec 10 2026): a visit whose care plan set no
   * FOLLOW_UP still gets ONE plain "how is it now?" about HANDOVER_DAYS after
   * signing. Stored as a FOLLOW_UP action the patient did not have to confirm
   * (itemId HANDOVER_ITEM, data.auto) so the doctor's follow-up path asks it
   * and "not better" goes back to the same doctor (preferredFromFollowUp).
   * Only visits signed in the last HANDOVER_DAYS: older ones are never asked.
   */
  static async ensureHandoverFollowUps(patientId: string, now = new Date()) {
    const since = new Date(now.getTime() - HANDOVER_DAYS * 86_400_000);
    const recs = await prisma.consultRecord.findMany({
      where: { signedAt: { gte: since }, consult: { patientId, status: "DONE" } },
      select: { id: true, consultId: true, signedAt: true, carePlan: true },
    });
    const missing = recs.filter((r) => !itemsOf(r.carePlan).some((i) => i.type === "FOLLOW_UP"));
    if (!missing.length) return 0;
    const made = await prisma.carePlanAction.createMany({
      data: missing.map((r) => ({ patientId, recordId: r.id, consultId: r.consultId, itemId: HANDOVER_ITEM, type: "FOLLOW_UP", status: "DONE" as const, doneAt: now, data: { dueOn: handoverDue(r.signedAt), auto: true } })),
      skipDuplicates: true,
    });
    return made.count;
  }

  /** Follow-ups whose day has come and that were not asked yet: the ones the patient confirmed, and the handover one. */
  static async dueFollowUps(patientId: string, today: string) {
    const rows = await prisma.carePlanAction.findMany({
      where: { patientId, type: "FOLLOW_UP", status: "DONE" },
      include: { record: { select: { clinicianName: true, carePlan: true, consult: { select: { claimedById: true, encounter: { select: { complaintKey: true } } } } } } },
    });
    return rows
      .map((r) => ({ row: r, data: (r.data ?? {}) as { dueOn?: string; askedAt?: string; auto?: boolean } }))
      .filter((x) => x.data.dueOn && x.data.dueOn <= today && !x.data.askedAt)
      .map((x) => {
        const item = itemsOf(x.row.record.carePlan).find((i) => i.id === x.row.itemId);
        const enc = x.row.record.consult.encounter;
        return {
          actionId: x.row.id,
          consultId: x.row.consultId,
          from: doctorOf(x.row.record.clinicianName),
          reason: item?.type === "FOLLOW_UP" ? item.reason : null,
          handover: x.row.itemId === HANDOVER_ITEM,
          about: enc ? resolveProtocol(enc.complaintKey).title : null,
          data: x.data,
        };
      });
  }

  static async markAsked(patientId: string, actionId: string, data: Record<string, unknown>, threadId: string | null) {
    await prisma.carePlanAction.updateMany({ where: { id: actionId, patientId }, data: { data: { ...data, askedAt: new Date().toISOString(), threadId } as Prisma.InputJsonObject } });
  }
}
