/**
 * PHASE 1 CONSULTS — a check-in routed to an Ollo doctor becomes a
 * ConsultRequest; Ollo-Clinician-Service routes it to its doctors, one claims
 * it (atomically) and opens a visit. Contract:
 * Ollo-Clinician-Service/docs/phase1-seam-contract.md (routes #7–#10, CREATION,
 * PATIENT ROUTES). Events carry ids and enums only; pushes carry no PHI (the
 * claim push names the doctor — their name only, user ruling Dec 9 2026).
 */
import type { CallState, Clinician, ConsultRequest, ConsultStatus, Patient, Prisma } from "@prisma/client";
import prisma from "../../../utility/prismaClient";
import { calculateAgeFromDob } from "../../../utils/calculateAgefromDob";
import { sendNow } from "../../notifications/notifications.service";
import { resolveProtocol } from "../../encounter/domain/protocols";
import { bookingReason } from "../../encounter/domain/summary";
import { emitSeamEvent, kickSeamWebhookSender } from "../events/seamEvents";
import { activeGrant, isGrantActive, isLicensedFor } from "../grants";
import { emitConsultMessage, emitConsultStatus } from "../../realtime/consultRealtime";
import { doctorShort, postClaimNote } from "./consultNote";

export const OPEN_STATUSES: ConsultStatus[] = ["WAITING", "CLAIMED", "IN_VISIT"];
export const CONSULT_GRANT_DAYS = 30;

/** A refusal the controller maps onto an HTTP status (JSON envelope). */
export class ConsultError extends Error {
  constructor(public status: 400 | 403 | 404 | 409 | 502 | 503, message: string) {
    super(message);
  }
}

type Caller = Pick<Clinician, "id" | "externalId" | "licensedStates">;

const consultInclude = {
  patient: { select: { id: true, firstName: true, lastName: true, dob: true, gender: true, state: true } },
  encounter: { select: { complaintKey: true } },
  preferredClinician: { select: { externalId: true } },
  claimedBy: { select: { externalId: true, firstName: true, lastName: true } },
} as const;

type ConsultRow = ConsultRequest & {
  patient: Pick<Patient, "id" | "firstName" | "lastName" | "dob" | "gender" | "state">;
  encounter: { complaintKey: string } | null;
  preferredClinician: { externalId: string | null } | null;
  claimedBy: { externalId: string | null; firstName: string; lastName: string } | null;
};

/** "Ada L." — first name plus last initial, nothing more. */
export const displayName = (p: { firstName: string | null; lastName: string | null }) => {
  const first = (p.firstName ?? "").trim();
  const initial = (p.lastName ?? "").trim().charAt(0);
  const name = [first, initial ? `${initial.toUpperCase()}.` : ""].filter(Boolean).join(" ");
  return name || "Patient";
};

const ageOf = (dob: Date | null) => {
  if (!dob) return null;
  const a = calculateAgeFromDob(dob as any);
  return typeof a === "number" && Number.isFinite(a) ? a : null;
};

/** The SeamConsult wire shape (contract, do not rename fields). */
export const toSeamConsult = (c: ConsultRow) => ({
  id: c.id,
  patientId: c.patientId,
  patientDisplayName: displayName(c.patient),
  patientAge: ageOf(c.patient.dob),
  patientSex: c.patient.gender ?? null,
  patientState: c.patient.state ?? null,
  encounterId: c.encounterId,
  urgency: c.urgency,
  reason: c.encounter ? bookingReason(resolveProtocol(c.encounter.complaintKey)) : null,
  status: c.status,
  preferredClinicianExternalId: c.preferredClinician?.externalId ?? null,
  claimedByExternalId: c.claimedBy?.externalId ?? null,
  claimedAt: c.claimedAt ? c.claimedAt.toISOString() : null,
  visitExternalId: c.visitExternalId,
  createdAt: c.createdAt.toISOString(),
  updatedAt: c.updatedAt.toISOString(),
});

/** What a clinician may see: preferred = caller, claimed by the caller, or WAITING and licence-eligible. */
const visibleTo = (caller: Caller) => ({
  OR: [
    { preferredClinicianId: caller.id },
    { claimedById: caller.id },
    {
      status: "WAITING" as const,
      ...(caller.licensedStates.length ? { patient: { OR: [{ state: null }, { state: { in: caller.licensedStates } }] } } : {}),
    },
  ],
});

const push = async (input: Parameters<typeof sendNow>[0]) => {
  try {
    await sendNow(input);
  } catch (e) {
    console.warn("[consults] push failed", (e as Error)?.message);
  }
};

const statusData = (c: { id: string; status: ConsultStatus; visitExternalId: string | null }) => ({
  consultId: c.id,
  status: c.status,
  visitExternalId: c.visitExternalId,
});

/**
 * Unread for the CLAIMER (Dec 22 2026): PATIENT messages with readAt null (readAt is set when the
 * claimer's thread is fetched with markRead — seam #12). SYSTEM lines and the doctor's own never count.
 * Rows not claimed by the caller get nulls (no counts for other doctors' consults).
 */
export type UnreadInfo = { unread: number | null; unreadAnswers: number | null; lastPatientMessageAt: string | null };
type Count = { consultId: string; _count: { _all: number } };
type Last = { consultId: string; _max: { createdAt: Date | null } };
export const combineUnread = (claimedIds: string[], unread: Count[], answers: Count[], last: Last[]): Map<string, UnreadInfo> => {
  const u = new Map(unread.map((r) => [r.consultId, r._count._all]));
  const a = new Map(answers.map((r) => [r.consultId, r._count._all]));
  const l = new Map(last.map((r) => [r.consultId, r._max.createdAt]));
  return new Map(claimedIds.map((id) => [id, { unread: u.get(id) ?? 0, unreadAnswers: a.get(id) ?? 0, lastPatientMessageAt: l.get(id)?.toISOString() ?? null }]));
};

const unreadFor = async (callerId: string, rows: { id: string; claimedById: string | null }[]) => {
  const ids = rows.filter((r) => r.claimedById === callerId).map((r) => r.id);
  if (!ids.length) return new Map<string, UnreadInfo>();
  const base = { consultId: { in: ids }, senderType: "PATIENT" as const };
  const [unread, answers, last] = await Promise.all([
    prisma.consultMessage.groupBy({ by: ["consultId"], where: { ...base, readAt: null }, _count: { _all: true } }),
    prisma.consultMessage.groupBy({ by: ["consultId"], where: { ...base, readAt: null, replyTo: { not: null } }, _count: { _all: true } }),
    prisma.consultMessage.groupBy({ by: ["consultId"], where: base, _max: { createdAt: true } }),
  ]);
  return combineUnread(ids, unread as Count[], answers as Count[], last as Last[]);
};
const NO_UNREAD: UnreadInfo = { unread: null, unreadAnswers: null, lastPatientMessageAt: null };

/* ------------------------------- clinician side ------------------------------ */

export class ConsultService {
  /** #7 */
  static async list(caller: Caller, statuses: ConsultStatus[]) {
    const rows = await prisma.consultRequest.findMany({
      where: { status: { in: statuses }, ...visibleTo(caller) },
      orderBy: { createdAt: "desc" },
      take: 200,
      include: consultInclude,
    });
    const unread = await unreadFor(caller.id, rows);
    return rows.map((r) => ({ ...toSeamConsult(r as ConsultRow), ...(unread.get(r.id) ?? NO_UNREAD) }));
  }

  /** #8 — same visibility, else null (404). */
  static async get(caller: Caller, id: string) {
    const row = await prisma.consultRequest.findFirst({ where: { id, ...visibleTo(caller) }, include: consultInclude });
    if (!row) return null;
    const unread = await unreadFor(caller.id, [row]);
    return { ...toSeamConsult(row as ConsultRow), ...(unread.get(row.id) ?? NO_UNREAD) };
  }

  /**
   * #9 — atomic WAITING → CLAIMED. 404 unknown; 403 not licence-eligible;
   * 409 `Already claimed` when it is no longer WAITING (even to its claimer).
   * The claimer gets a 30-day CONSULT grant unless an active one exists.
   */
  static async claim(caller: Caller, id: string) {
    const c = await prisma.consultRequest.findUnique({ where: { id }, include: { patient: { select: { state: true } } } });
    if (!c) throw new ConsultError(404, "Consult not found");
    if (!isLicensedFor(caller.licensedStates, c.patient.state)) throw new ConsultError(403, "Not licensed in the patient's state");
    const now = new Date();
    const note = await prisma.$transaction(async (tx) => {
      const u = await tx.consultRequest.updateMany({ where: { id, status: "WAITING" }, data: { status: "CLAIMED", claimedById: caller.id, claimedAt: now } });
      if (!u.count) throw new ConsultError(409, "Already claimed");
      const grant = await tx.careTeamMember.findUnique({ where: { patientId_clinicianId: { patientId: c.patientId, clinicianId: caller.id } } });
      if (!isGrantActive(grant, now)) {
        const expiresAt = new Date(now.getTime() + CONSULT_GRANT_DAYS * 86400_000);
        await tx.careTeamMember.upsert({
          where: { patientId_clinicianId: { patientId: c.patientId, clinicianId: caller.id } },
          create: { patientId: c.patientId, clinicianId: caller.id, role: "MEMBER", source: "CONSULT", expiresAt },
          update: { revokedAt: null, role: "MEMBER", source: "CONSULT", expiresAt },
        });
      }
      await emitSeamEvent("consult.claimed", { consultId: id, clinicianExternalId: caller.externalId }, tx);
      // Ollo's note in the thread, so the chat the patient lands in isn't empty (consultNote.ts).
      return postClaimNote(tx, id, caller.id, c.urgency);
    });
    kickSeamWebhookSender();
    emitConsultStatus(id, "CLAIMED");
    if (note) emitConsultMessage(id, { id: note.id, from: note.senderType, content: note.content, createdAt: note.createdAt.toISOString(), readAt: null });
    // The doctor's name is the one exception to "no names in pushes" (user, Dec 9 2026): their name only, nothing about symptoms.
    const doctor = await prisma.clinician.findUnique({ where: { id: caller.id }, select: { firstName: true, lastName: true } }).catch(() => null);
    await push({ userId: c.patientId, kind: "consult_claimed", title: `${doctorShort(doctor)} is reviewing your check-in`, body: "Open Ollo to talk with them.", route: `consults/${id}`, dedupeKey: `consult:${id}:claimed` });
    return this.loadWire(id);
  }

  /**
   * #10 — IN_VISIT (from CLAIMED), DONE / CANCELLED (from CLAIMED or IN_VISIT)
   * only by the claimer; EXPIRED only from WAITING, by any active clinician.
   * Illegal transition → 409.
   */
  static async setStatus(caller: Caller, id: string, status: "IN_VISIT" | "DONE" | "EXPIRED" | "CANCELLED", visitExternalId?: string) {
    const c = await prisma.consultRequest.findUnique({ where: { id }, select: { id: true, patientId: true, status: true, claimedById: true } });
    if (!c) throw new ConsultError(404, "Consult not found");
    const from: ConsultStatus[] = status === "EXPIRED" ? ["WAITING"] : status === "IN_VISIT" ? ["CLAIMED"] : ["CLAIMED", "IN_VISIT"];
    if (status !== "EXPIRED" && c.claimedById !== caller.id) {
      if (!from.includes(c.status)) throw new ConsultError(409, `Cannot move a ${c.status} consult to ${status}`);
      throw new ConsultError(403, "Only the clinician who claimed this consult can change it");
    }
    const updated = await prisma.$transaction(async (tx) => {
      const u = await tx.consultRequest.updateMany({
        where: { id, status: { in: from }, ...(status === "EXPIRED" ? {} : { claimedById: caller.id }) },
        data: { status, ...(visitExternalId ? { visitExternalId } : {}) },
      });
      if (!u.count) throw new ConsultError(409, `Cannot move a ${c.status} consult to ${status}`);
      const row = await tx.consultRequest.findUniqueOrThrow({ where: { id }, select: { id: true, status: true, visitExternalId: true } });
      await emitSeamEvent("consult.status", statusData(row), tx);
      return row;
    });
    kickSeamWebhookSender();
    emitConsultStatus(id, updated.status);
    // The consult ended: so does any call in it.
    if (updated.status !== "IN_VISIT") await import("./consultCall.model").then((m) => m.ConsultCallService.endLive(id)).catch((e) => console.warn("[consults] ending the call failed", (e as Error)?.message));
    // The doctor finished the visit: the check-in it came from closes as seen by a doctor.
    if (updated.status === "DONE") await closeCheckinSeen(id);
    if (updated.status === "EXPIRED") {
      // Never silent (Dec 16 2026): the request screen shows the next steps for its urgency.
      await push({ userId: c.patientId, kind: "consult_expired", title: "No doctor was free in time", body: "Open Ollo for your next steps.", route: `consults/${id}`, dedupeKey: `consult:${id}:expired` });
    }
    return this.loadWire(id);
  }

  /**
   * #19 (Dec 16 2026) — the clinician service's wait updates for an UNCLAIMED
   * consult (any active clinician, like EXPIRED): `replyBy` (ROUTINE: when a
   * doctor will reply) and a patient `notice` ("options": same-day, still
   * looking — here are the other options; "overdue": past replyBy, still open).
   * Only while WAITING (409 otherwise). A notice pushes the patient once (no
   * clinical text) and reaches the open screen live.
   */
  static async setWait(id: string, body: { replyBy?: Date | null; notice?: "options" | "overdue" }) {
    const c = await prisma.consultRequest.findUnique({ where: { id }, select: { id: true, patientId: true, status: true, waitNotice: true } });
    if (!c) throw new ConsultError(404, "Consult not found");
    const data = { ...(body.replyBy !== undefined ? { replyBy: body.replyBy } : {}), ...(body.notice ? { waitNotice: body.notice, waitNoticeAt: new Date() } : {}) };
    const u = await prisma.consultRequest.updateMany({ where: { id, status: "WAITING" }, data });
    if (!u.count) throw new ConsultError(409, `Cannot change the wait of a ${c.status} consult`);
    if (body.notice && body.notice !== c.waitNotice) {
      const copy =
        body.notice === "options"
          ? { title: "Still looking for a doctor", body: "Open Ollo to see your options." }
          : { title: "A doctor hasn't replied yet", body: "Your request is still open. Open Ollo for your options." };
      await push({ userId: c.patientId, kind: "consult_waiting", ...copy, route: `consults/${id}`, dedupeKey: `consult:${id}:${body.notice}` });
    }
    emitConsultStatus(id, "WAITING");
    return { ok: true as const, patientId: c.patientId };
  }

  private static async loadWire(id: string) {
    const row = await prisma.consultRequest.findUniqueOrThrow({ where: { id }, include: consultInclude });
    return toSeamConsult(row as ConsultRow);
  }
}

/** Never throws into the status change: the consult is DONE either way; a failed close is caught by the next sweep. */
const closeCheckinSeen = async (consultId: string) => {
  try {
    const c = await prisma.consultRequest.findUnique({ where: { id: consultId }, select: { encounterId: true } });
    if (!c?.encounterId) return;
    const { default: EncounterService } = await import("../../encounter/model/encounter.model");
    await EncounterService.closeSeenByDoctor(c.encounterId);
  } catch (e) {
    console.warn("[consults] closing the check-in failed", (e as Error)?.message);
  }
};

/* -------------------------------- creation ---------------------------------- */

type FlagRow = { level?: string };

/**
 * "Not better" after the doctor's follow-up (Dec 10 2026): the doctor who saw
 * them. A FOLLOW_UP the patient confirmed and Ollie asked in the last 14 days
 * → that visit's claimer, when still active. Patient-scoped.
 */
export const preferredFromFollowUp = async (tx: Prisma.TransactionClient, patientId: string, now = new Date()) => {
  const rows = await tx.carePlanAction.findMany({
    where: { patientId, type: "FOLLOW_UP", status: "DONE" },
    orderBy: { updatedAt: "desc" },
    take: 10,
    select: { data: true, record: { select: { consult: { select: { claimedBy: { select: { id: true, externalId: true, isActive: true } } } } } } },
  });
  for (const r of rows) {
    const askedAt = (r.data as { askedAt?: string } | null)?.askedAt;
    const doc = r.record.consult.claimedBy;
    if (askedAt && now.getTime() - new Date(askedAt).getTime() < 14 * 86_400_000 && doc?.isActive) return { id: doc.id, externalId: doc.externalId };
  }
  return null;
};

/**
 * CREATION rule: when a check-in's route becomes OLLO_DOCTOR, open ONE consult
 * unless one is already open for it. URGENT on a SEEK_CARE_NOW warning sign, an
 * assessed next step of SEE_SOMEONE_TODAY, or same-day advice Ollie gave
 * (`advised_same_day` event), else ROUTINE. Never for an
 * EMERGENCY or CRISIS outcome (those keep their own scripts). The preferred
 * clinician is the patient's active PRIMARY. Best effort: never throws to the
 * caller, so a consult problem never breaks the check-in.
 */
export const requestConsultForEncounter = async (encounterId: string): Promise<ConsultRequest | null> => {
  try {
    const e = await prisma.encounter.findUnique({ where: { id: encounterId }, select: { id: true, patientId: true, route: true, redFlags: true } });
    if (!e || e.route !== "OLLO_DOCTOR") return null;
    const flags = (Array.isArray(e.redFlags) ? e.redFlags : []) as FlagRow[];
    const assessment = await prisma.encounterEvent.findFirst({ where: { encounterId, kind: "assessment" }, orderBy: { seq: "desc" }, select: { payload: true } });
    const nextStep = ((assessment?.payload as { nextStep?: { kind?: string } } | null)?.nextStep?.kind ?? null) as string | null;
    if (flags.some((f) => f.level === "EMERGENCY") || nextStep === "EMERGENCY") return null;
    // Every same-day path is URGENT: a SEEK_CARE_NOW criterion (a), an assessed SEE_SOMEONE_TODAY (b), or same-day advice in Ollie's reply (c).
    const advisedSameDay = await prisma.encounterEvent.findFirst({ where: { encounterId, kind: "advised_same_day" }, select: { id: true } });
    const urgency = flags.some((f) => f.level === "SEEK_CARE_NOW") || nextStep === "SEE_SOMEONE_TODAY" || advisedSameDay ? "URGENT" : "ROUTINE";

    const created = await prisma.$transaction(async (tx) => {
      // One open consult per check-in, even when two triggers race.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`consult:${encounterId}`}))`;
      const open = await tx.consultRequest.findFirst({ where: { encounterId, status: { in: OPEN_STATUSES } }, select: { id: true } });
      if (open) return null;
      // A doctor's follow-up asked in the last 14 days points back at that visit's doctor (Dec 10 2026), else the PRIMARY.
      const sameDoctor = await preferredFromFollowUp(tx, e.patientId);
      const primary = sameDoctor
        ? { clinician: sameDoctor }
        : await tx.careTeamMember.findFirst({
            where: { patientId: e.patientId, role: "PRIMARY", ...activeGrant(), clinician: { isActive: true } },
            select: { clinician: { select: { id: true, externalId: true } } },
          });
      const patient = await tx.patient.findUnique({ where: { id: e.patientId }, select: { state: true } });
      const c = await tx.consultRequest.create({
        data: { patientId: e.patientId, encounterId, urgency, preferredClinicianId: primary?.clinician.id ?? null },
      });
      await emitSeamEvent(
        "consult.requested",
        {
          consultId: c.id,
          patientId: e.patientId,
          encounterId,
          urgency,
          preferredClinicianExternalId: primary?.clinician.externalId ?? null,
          patientState: patient?.state ?? null,
        },
        tx
      );
      return c;
    });
    if (created) kickSeamWebhookSender();
    return created;
  } catch (err) {
    console.error("[consults] could not open a consult for a check-in", (err as Error)?.message);
    return null;
  }
};

/* -------------------------------- patient side ------------------------------- */

type LiveCallRow = { id: string; state: "RINGING" | "ACTIVE" | "ENDED"; createdAt: Date; transcribed: boolean };
const RING_FRESH_MS = 2 * 60_000; // = RING_TIMEOUT_MS (consultCall.model): older and still ringing is about to be marked missed

const patientView = (c: ConsultRequest & { claimedBy: { firstName: string; lastName: string } | null; record?: { id: string } | null; calls?: LiveCallRow[]; _count?: { messages: number } }) => ({
  id: c.id,
  encounterId: c.encounterId,
  urgency: c.urgency,
  status: c.status,
  clinicianName: c.claimedBy ? `${c.claimedBy.firstName} ${c.claimedBy.lastName}`.trim() : null,
  /** The doctor shared the finished visit (summary, note, referrals). */
  hasRecord: !!c.record,
  /** ROUTINE: "A doctor will reply by …" (Dec 16 2026); null until the clinician service sets it. */
  replyBy: c.replyBy ? c.replyBy.toISOString() : null,
  /** Unclaimed and told: "options" (same-day: show urgent care / keep waiting) | "overdue" (routine: past replyBy). */
  waitNotice: c.status === "WAITING" ? c.waitNotice ?? null : null,
  /** The doctor's messages the patient hasn't opened the chat to see (Dec 9 2026; opening the chat reads them). */
  unreadCount: c._count?.messages ?? 0,
  /**
   * The doctor's call that is ringing or under way (Dec 9 2026) — so the app's
   * incoming-call sheet can find it without reading the thread (reading marks
   * the doctor's messages read). null when none.
   */
  liveCall: (() => {
    const k = (c.calls ?? []).find((x) => x.state === "ACTIVE" || (x.state === "RINGING" && Date.now() - x.createdAt.getTime() < RING_FRESH_MS));
    return k ? { id: k.id, state: k.state, createdAt: k.createdAt.toISOString(), transcribed: k.transcribed } : null;
  })(),
  createdAt: c.createdAt,
  updatedAt: c.updatedAt,
});

const claimerName = {
  claimedBy: { select: { firstName: true, lastName: true } },
  record: { select: { id: true } },
  calls: { where: { state: { in: ["RINGING", "ACTIVE"] as CallState[] } }, orderBy: { createdAt: "desc" as const }, take: 1, select: { id: true, state: true, createdAt: true, transcribed: true } },
  _count: { select: { messages: { where: { senderType: "CLINICIAN" as const, readAt: null } } } },
} satisfies Prisma.ConsultRequestInclude;

export class PatientConsultService {
  static async list(patientId: string) {
    const rows = await prisma.consultRequest.findMany({ where: { patientId }, orderBy: { createdAt: "desc" }, take: 50, include: claimerName });
    return rows.map(patientView);
  }

  static async get(patientId: string, id: string) {
    const row = await prisma.consultRequest.findFirst({ where: { id, patientId }, include: claimerName });
    return row ? patientView(row) : null;
  }

  /** Only WAITING → CANCELLED. null = not found; ConsultError 409 = no longer waiting. */
  static async cancel(patientId: string, id: string) {
    const c = await prisma.consultRequest.findFirst({ where: { id, patientId }, select: { id: true, status: true } });
    if (!c) return null;
    await prisma.$transaction(async (tx) => {
      const u = await tx.consultRequest.updateMany({ where: { id, patientId, status: "WAITING" }, data: { status: "CANCELLED" } });
      if (!u.count) throw new ConsultError(409, "This request can no longer be cancelled");
      await emitSeamEvent("consult.status", { consultId: id, status: "CANCELLED", visitExternalId: null }, tx);
    });
    kickSeamWebhookSender();
    emitConsultStatus(id, "CANCELLED");
    return this.get(patientId, id);
  }
}
