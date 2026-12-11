import moment from "moment-timezone";
import { Prisma } from "@prisma/client";
import prisma from "../../utility/prismaClient";
import { RegistryProvider, RegistryUnavailable, searchRegistry } from "./specialists/nppes.client";
import { specialtyFor } from "./specialists/taxonomy";
import { resolveProtocol } from "../encounter/domain/protocols";
import { ActiveAdvice, activeAdvice, ADVICE_DAYS, CarePlanItem, Group, groupOf, isActionable, isProvisional, itemsOf, labKeyFor, RecordItems } from "./carePlan.domain";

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

type Diagnosis = { text: string; code: string | null; primary: boolean; explanation?: string | null };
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
  /** Dec 11 2026: where it sits on the after-visit screen (carePlan.domain groupOf). */
  group: Group | null;
  /** TEST (lab): the bookable catalog key, null = not bookable in Ollo ("bring the letter"). */
  labKey?: string | null;
};

/** The patient's single "Set this up" (Dec 11 2026): a marker row, so the dashboard stops asking. */
export const SETUP_ITEM = "plan-setup";
/** Open to-dos stay on the dashboard this long after signing (no "mark as done": Ollie asks later). */
export const TODO_DAYS = 30;
/** "Dr. X wants you seen today" stays this long. */
export const SAME_DAY_HOURS = 48;

const DAY = "YYYY-MM-DD";
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const doctorOf = (name: string) => (name.trim() ? `Dr. ${name.trim().split(/\s+/).slice(-1)[0]}` : "Your doctor");

/** The record's items as steps: diagnoses (dx-<n>) first, then the plan. Pure. */
export const stepItemsOf = (diagnoses: unknown, carePlan: unknown): StepItem[] => [
  ...((Array.isArray(diagnoses) ? diagnoses : []) as Diagnosis[])
    .filter((d) => d && typeof d.text === "string" && d.text.trim())
    .map((d, i) => ({ d, i }))
    // Dec 11 2026: a suspected / provisional diagnosis is never a step (ids keep their position).
    .filter(({ d }) => !isProvisional(d))
    .map(({ d, i }) => ({ id: `dx-${i}`, type: "DIAGNOSIS" as const, text: d.text.trim(), code: d.code ?? null })),
  ...itemsOf(carePlan),
];

/** The open to-dos outside the app, in the patient's words: "see the orthopedist", "get your blood tests", "get the MRI". Pure. */
export const openTodosOf = (items: CarePlanItem[], done: Set<string>): string[] => {
  const open = items.filter((i) => !done.has(i.id) && (groupOf(i, items) === "todo" || groupOf(i, items) === "later"));
  const out: string[] = [];
  for (const i of open) if (i.type === "REFERRAL") out.push(`see the ${specialtyFor(i.specialty)?.person ?? `${i.specialty.toLowerCase()} specialist`}`);
  if (open.some((i) => i.type === "TEST" && i.kind === "lab")) out.push("get your blood tests");
  for (const i of open) if (i.type === "TEST" && i.kind !== "lab" && !i.forReferralId) out.push(`get the ${i.name}`);
  return out;
};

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
  group: null,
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
      if (i.type === "TEST" && i.kind === "lab") s.labKey = labKeyFor(i.name);
      s.group = groupOf(i, items);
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
      // Explanations come only from the doctor (accepted in the clinician app); the app writes none.
      diagnoses: ((Array.isArray(record.diagnoses) ? record.diagnoses : []) as Diagnosis[]).map((d, n) => ({ itemId: `dx-${n}`, text: d.text, provisional: isProvisional(d), explanation: d.explanation ?? null })),
      setUpAt: (actions.find((a) => a.itemId === SETUP_ITEM)?.doneAt ?? null)?.toISOString() ?? null,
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

  /**
   * "Set this up" (Dec 11 2026): the patient's ONE confirmation for the rows
   * they left ticked. Every id must be a plan row of this visit (a condition,
   * a HOME medication, workouts, meals, the follow-up) — anything else (a
   * clinic or pickup medication, a referral, a test) is refused before
   * anything is written. Each goes through the same `done` path as before;
   * one already DONE is left as it is (idempotent). Unticked rows stay
   * SUGGESTED. A marker row records the set-up so the dashboard stops asking.
   */
  static async apply(patientId: string, consultId: string, itemIds: string[]) {
    const { record } = await recordOf(patientId, consultId);
    const items = stepItemsOf(record.diagnoses, record.carePlan);
    const ids = [...new Set(itemIds)];
    for (const id of ids) {
      const item = items.find((i) => i.id === id);
      if (!item) throw new CarePlanError(404, "That step isn't on this visit");
      if (groupOf(item, items) !== "plan") throw new CarePlanError(400, "Only the plan rows can be set up here");
    }
    const done = new Set((await prisma.carePlanAction.findMany({ where: { patientId, recordId: record.id, itemId: { in: ids }, status: "DONE" }, select: { itemId: true } })).map((a) => a.itemId));
    for (const id of ids) if (!done.has(id)) await CarePlanService.act(patientId, consultId, id, "done");
    const now = new Date();
    await prisma.carePlanAction.upsert({
      where: { recordId_itemId: { recordId: record.id, itemId: SETUP_ITEM } },
      create: { patientId, recordId: record.id, consultId, itemId: SETUP_ITEM, type: "SETUP", status: "DONE", doneAt: now, data: { applied: ids } },
      update: { status: "DONE", doneAt: now, data: { applied: ids } },
    });
    return CarePlanService.list(patientId, consultId);
  }

  /**
   * Lab tests booked IN THE APP (Dec 11 2026): marked done once the patient's
   * own booking is confirmed and covers each test's catalog key. Nothing else
   * marks a test done (no "mark as done": Ollie asks about the rest).
   */
  static async booked(patientId: string, consultId: string, bookingId: string, itemIds: string[]) {
    const { record } = await recordOf(patientId, consultId);
    const b = await prisma.serviceBooking.findFirst({ where: { id: bookingId, patientId, status: "confirmed" }, select: { id: true, itemKeys: true, startsAt: true } });
    if (!b) throw new CarePlanError(404, "Booking not found");
    const items = itemsOf(record.carePlan);
    const marked: string[] = [];
    for (const id of [...new Set(itemIds)]) {
      const t = items.find((i) => i.id === id);
      const key = t && t.type === "TEST" && t.kind === "lab" ? labKeyFor(t.name) : null;
      if (!key || !b.itemKeys.includes(key)) continue;
      const fields = { status: "DONE" as const, doneAt: new Date(), dismissedAt: null, data: { bookingId: b.id, bookedOn: b.startsAt.toISOString().slice(0, 10) } };
      await prisma.carePlanAction.upsert({
        where: { recordId_itemId: { recordId: record.id, itemId: id } },
        create: { patientId, recordId: record.id, consultId, itemId: id, type: "TEST", ...fields },
        update: fields,
      });
      marked.push(id);
    }
    return { marked };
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

  /**
   * Per visit, what the dashboard's Active care strip says (Dec 11 2026):
   *  - sameDay: a same-day referral not answered, signed < SAME_DAY_HOURS ago
   *  - setUp: false while the plan has rows and the patient hasn't tapped "Set this up"
   *  - todo: after that, the first open to-do outside the app (TODO_DAYS)
   *  - seenAsk: the day after a booked specialist visit (kept from Dec 10)
   */
  static async pendingByVisit(patientId: string, now = new Date()) {
    const recs = await CarePlanService.recentRecords(patientId, now);
    const actions = recs.length ? await prisma.carePlanAction.findMany({ where: { patientId, recordId: { in: recs.map((r) => r.recordId) }, status: { not: "SUGGESTED" } }, select: { recordId: true, itemId: true, type: true, status: true, data: true } }) : [];
    const today = now.toISOString().slice(0, 10);
    return recs
      .map((rec) => {
        const mine = actions.filter((a) => a.recordId === rec.recordId);
        const answered = new Set(mine.map((a) => a.itemId));
        const items = stepItemsOf(rec.diagnoses, rec.items);
        const open = (id: string) => !answered.has(id);
        const age = now.getTime() - rec.signedAt.getTime();
        const same = rec.items.find((i): i is Extract<CarePlanItem, { type: "REFERRAL" }> => i.type === "REFERRAL" && i.urgency === "same_day" && open(i.id));
        const planRows = items.filter((i) => groupOf(i, items) === "plan");
        const setUp = mine.some((a) => a.itemId === SETUP_ITEM) || !planRows.some((i) => open(i.id));
        // The first open to-do, in the patient's words (a referral first, then the blood draw, then other orders).
        const todos = items.filter((i) => (groupOf(i, items) === "todo" || groupOf(i, items) === "later") && open(i.id));
        const ref = todos.find((i): i is Extract<CarePlanItem, { type: "REFERRAL" }> => i.type === "REFERRAL");
        const labs = todos.filter((i) => i.type === "TEST" && i.kind === "lab");
        const other = todos.find((i): i is Extract<CarePlanItem, { type: "TEST" }> => i.type === "TEST" && i.kind !== "lab");
        const person = ref ? specialtyFor(ref.specialty)?.person ?? `${ref.specialty.toLowerCase()} specialist` : null;
        const todo =
          age < TODO_DAYS * 86_400_000
            ? ref
              ? `See ${/^[aeiou]/i.test(person!) ? "an" : "a"} ${person} · Find one near you`
              : labs.length
                ? "Get your blood tests · Book a blood draw"
                : other
                  ? `${other.name} · bring the letter`
                  : null
            : null;
        const booked = mine.find((a) => a.type === "REFERRAL" && a.status === "DONE" && typeof (a.data as { bookedOn?: unknown } | null)?.bookedOn === "string");
        const bd = (booked?.data ?? {}) as { bookedOn?: string; seenAt?: string };
        const seenRef = booked && bd.bookedOn! < today && !bd.seenAt ? rec.items.find((i) => i.id === booked.itemId) : null;
        return {
          consultId: rec.consultId,
          from: doctorOf(rec.clinicianName),
          signedAt: rec.signedAt,
          sameDay: same && age < SAME_DAY_HOURS * 3_600_000 ? { specialty: same.specialty, place: same.place } : null,
          setUp,
          todo,
          seenAsk: seenRef && seenRef.type === "REFERRAL" ? { itemId: seenRef.id, specialty: seenRef.specialty, person: specialtyFor(seenRef.specialty)?.person ?? null, bookedOn: bd.bookedOn! } : null,
        };
      })
      .filter((r) => r.sameDay || !r.setUp || r.todo || r.seenAsk);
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
    const due = rows
      .map((r) => ({ row: r, data: (r.data ?? {}) as { dueOn?: string; askedAt?: string; auto?: boolean } }))
      .filter((x) => x.data.dueOn && x.data.dueOn <= today && !x.data.askedAt);
    // Dec 11 2026: the to-dos outside the app still open on that visit (nothing to "mark as done" — Ollie asks here).
    const answered = due.length ? await prisma.carePlanAction.findMany({ where: { patientId, recordId: { in: due.map((x) => x.row.recordId) }, status: { not: "SUGGESTED" } }, select: { recordId: true, itemId: true } }) : [];
    return due
      .map((x) => {
        const all = itemsOf(x.row.record.carePlan);
        const done = new Set(answered.filter((a) => a.recordId === x.row.recordId).map((a) => a.itemId));
        const item = all.find((i) => i.id === x.row.itemId);
        const enc = x.row.record.consult.encounter;
        return {
          actionId: x.row.id,
          consultId: x.row.consultId,
          from: doctorOf(x.row.record.clinicianName),
          reason: item?.type === "FOLLOW_UP" ? item.reason : null,
          handover: x.row.itemId === HANDOVER_ITEM,
          about: enc ? resolveProtocol(enc.complaintKey).title : null,
          openTodos: openTodosOf(all, done),
          data: x.data,
        };
      });
  }

  static async markAsked(patientId: string, actionId: string, data: Record<string, unknown>, threadId: string | null) {
    await prisma.carePlanAction.updateMany({ where: { id: actionId, patientId }, data: { data: { ...data, askedAt: new Date().toISOString(), threadId } as Prisma.InputJsonObject } });
  }
}
