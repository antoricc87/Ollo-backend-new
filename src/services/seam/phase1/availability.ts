/**
 * DOCTOR AVAILABILITY (Dec 16 2026, "No doctor available" step A) — never
 * promise a doctor we can't deliver.
 *
 * Who can take a request (org, on call, licence, schedule, claim history)
 * lives in the clinician service, so we ASK it: a signed POST to
 * `${CLINICIAN_SERVICE_URL}/api/seam-query/availability` (same HMAC as the
 * seam webhook; no patient identifier — only the patient's state and their
 * preferred doctor's external id). Cached 60 s per (state, preferred doctor).
 * Unreachable / not configured → `unknown`, whose wording promises nothing.
 *
 * `availabilityWords` is the one place the patient-facing sentence is built
 * (route, Ollie's tool note, the app). Every variant keeps "If it gets worse,
 * call 911." The emergency flow is separate and unchanged: an EMERGENCY never
 * becomes a consult.
 */
import moment from "moment-timezone";
import prisma from "../../../utility/prismaClient";
import { safeTz } from "../../agent/memory/dates";
import { activeGrant } from "../grants";
import { signPayload } from "../events/seamEvents";
import { preferredFromFollowUp } from "./consult.model";

export type AvailabilityState = "now" | "later" | "none" | "unknown";
export type Availability = {
  state: AvailabilityState;
  typicalWaitMin: number | null;
  nextOpenAt: string | null;
  /** When a ROUTINE request made now would be answered by (the clinician service's promise); null when unknown. */
  routineReplyBy: string | null;
};
export type AvailabilityView = Availability & {
  /** What to tell the patient (and what Ollie may say), for a request of this urgency. */
  line: string;
  /** Same-day request with no doctor: show the other options (urgent care, 911) instead of a request that would just expire. */
  sameDayOptions: boolean;
  /** A booking path exists in the app (/bookings/book), so "book a slot" may be offered. */
  canBook: boolean;
};

export const CACHE_MS = 60_000;
const TIMEOUT_MS = 3_000;
const UNKNOWN: Availability = { state: "unknown", typicalWaitMin: null, nextOpenAt: null, routineReplyBy: null };
/** The app's booking screen (Book with an Ollo doctor) exists; step B builds on it. */
export const CAN_BOOK = true;

const cache = new Map<string, { at: number; value: Availability }>();
export const clearAvailabilityCache = () => cache.clear();

const config = () => {
  const url = (process.env.CLINICIAN_SERVICE_URL ?? "").trim().replace(/\/+$/, "");
  const secret = (process.env.SEAM_WEBHOOK_SECRET ?? "").trim();
  return url && secret.length >= 32 ? { url: `${url}/api/seam-query/availability`, secret } : null;
};

const isState = (s: unknown): s is "now" | "later" | "none" => s === "now" || s === "later" || s === "none";

/** Ask the clinician service (cached). Never throws. */
export const fetchAvailability = async (q: { patientState: string | null; preferredClinicianExternalId: string | null }, now = Date.now()): Promise<Availability> => {
  const key = `${q.patientState ?? "-"}|${q.preferredClinicianExternalId ?? "-"}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_MS) return hit.value;
  const cfg = config();
  if (!cfg) return UNKNOWN;
  try {
    const body = JSON.stringify(q);
    const res = await fetch(cfg.url, { method: "POST", headers: { "Content-Type": "application/json", "X-Seam-Signature": signPayload(body, cfg.secret) }, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = ((await res.json()) as { data?: Record<string, unknown> })?.data ?? {};
    if (!isState(d.state)) throw new Error("bad answer");
    const value: Availability = {
      state: d.state,
      typicalWaitMin: typeof d.typicalWaitMin === "number" ? d.typicalWaitMin : null,
      nextOpenAt: typeof d.nextOpenAt === "string" ? d.nextOpenAt : null,
      routineReplyBy: typeof d.routineReplyBy === "string" ? d.routineReplyBy : null,
    };
    cache.set(key, { at: now, value });
    return value;
  } catch (e) {
    console.warn("[consults] availability unknown:", (e as Error)?.message);
    return UNKNOWN; // not cached: the next ask retries
  }
};

/** The same preferred doctor a request would get (consult.model creation rule), and the patient's state. Scoped to this patient only. */
const routingKeyFor = async (patientId: string) => {
  const p = await prisma.patient.findUnique({ where: { id: patientId }, select: { state: true } });
  const fromFollowUp = await preferredFromFollowUp(prisma as any, patientId);
  const primary = fromFollowUp
    ? null
    : await prisma.careTeamMember.findFirst({ where: { patientId, role: "PRIMARY", ...activeGrant(), clinician: { isActive: true } }, select: { clinician: { select: { externalId: true } } } });
  return { patientState: p?.state ?? null, preferredClinicianExternalId: (fromFollowUp?.externalId ?? primary?.clinician.externalId) ?? null };
};

/** "08:00", "tomorrow at 08:00", "Wed at 08:00" in the patient's time zone. */
export const whenWords = (iso: string, tz: string, now = new Date()) => {
  const at = moment(iso).tz(tz);
  const today = moment(now).tz(tz);
  const time = at.format("HH:mm");
  if (at.isSame(today, "day")) return time;
  if (at.isSame(today.clone().add(1, "day"), "day")) return `tomorrow at ${time}`;
  return `${at.format("ddd")} at ${time}`;
};

const WORSE = "If it gets worse, call 911.";

/** The patient-facing sentence for a request of this urgency. Pure. */
export const availabilityWords = (a: Availability, urgency: "URGENT" | "ROUTINE", tz: string, now = new Date(), canBook = CAN_BOOK): Pick<AvailabilityView, "line" | "sameDayOptions"> => {
  const book = canBook ? ", or book a slot" : "";
  if (a.state === "now") return { line: `A doctor usually replies within ~${a.typicalWaitMin ?? 10} min. ${WORSE}`, sameDayOptions: false };
  if (a.state === "later" && a.nextOpenAt) {
    if (urgency === "URGENT")
      return { line: `No Ollo doctor is on call right now; doctors are back at ${whenWords(a.nextOpenAt, tz, now)}. For today, an urgent care clinic can see you. ${WORSE}`, sameDayOptions: true };
    return { line: `Doctors are back at ${whenWords(a.nextOpenAt, tz, now)}. You can leave it now and get a reply then${book}. ${WORSE}`, sameDayOptions: false };
  }
  if (a.state === "none" || a.state === "later") {
    if (urgency === "URGENT") return { line: `No Ollo doctor is free right now. For today, an urgent care clinic can see you. ${WORSE}`, sameDayOptions: true };
    return { line: `No Ollo doctor is on call or scheduled right now.${canBook ? " You can book a visit," : ""} or leave it — we'll tell you if no doctor can take it. ${WORSE}`, sameDayOptions: false };
  }
  // unknown: no promise either way.
  return { line: `We can't check when a doctor will be free right now, so we can't say how long a reply will take. ${WORSE}`, sameDayOptions: false };
};

/** For one patient (the caller): scoped by their id only. */
export const availabilityForPatient = async (patientId: string, urgency: "URGENT" | "ROUTINE" = "ROUTINE", now = new Date()): Promise<AvailabilityView> => {
  const [key, p] = await Promise.all([routingKeyFor(patientId), prisma.patient.findUnique({ where: { id: patientId }, select: { timeZone: true } })]);
  const a = await fetchAvailability(key, now.getTime());
  return { ...a, ...availabilityWords(a, urgency, safeTz(p?.timeZone), now), canBook: CAN_BOOK };
};

/** Would a ROUTINE request made now wait overnight (its reply-by is on a later day)? Ollie then asks once if anything changed. */
export const waitsOvernight = (a: Availability, tz: string, now = new Date()) =>
  !!a.routineReplyBy && a.state !== "now" && !moment(a.routineReplyBy).tz(tz).isSame(moment(now).tz(tz), "day");
