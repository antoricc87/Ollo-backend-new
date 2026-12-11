/**
 * CONSULT RECORD (Phase 1, Dec 8 2026) — what the doctor shares with the
 * patient when they finish a consult's visit: diagnoses, the after-visit
 * summary, the signed SOAP note and any referral letters. The claimer
 * publishes it through the seam (#16, idempotent PUT; republished when an
 * addendum or letter is added after signing). The patient reads it in the app
 * and downloads each document as a PDF (consults/visitDocuments.ts).
 *
 * Who: the claimer writes; the consult's own patient reads. Pushes carry no
 * clinical text.
 */
import type { ConsultRecord } from "@prisma/client";
import prisma from "../../../utility/prismaClient";
import { sendNow } from "../../notifications/notifications.service";
import { ConsultError } from "./consult.model";
import { CarePlanItem, itemsOf } from "../../careplan/carePlan.domain";

export type Diagnosis = { text: string; code: string | null; primary: boolean; provisional?: boolean | null; explanation?: string | null };
export type Referral = { specialty: string; reason: string; body: string };
export type RecordInput = {
  visitExternalId: string;
  clinicianName: string;
  clinicName?: string | null;
  signedAt: string;
  diagnoses: Diagnosis[];
  afterVisitSummary: string;
  soapNote: string;
  referrals: Referral[];
  /** Doctor-accepted next steps (Dec 10 2026); older senders omit it. */
  carePlan?: CarePlanItem[];
};

export type RecordWire = {
  consultId: string;
  clinicianName: string;
  clinicName: string | null;
  signedAt: string;
  updatedAt: string;
  diagnoses: Diagnosis[];
  afterVisitSummary: string;
  soapNote: string;
  referrals: Referral[];
  carePlan: CarePlanItem[];
};

/** A record can be written once the doctor holds the consult, and after it is done (addenda). */
const WRITABLE = ["CLAIMED", "IN_VISIT", "DONE"] as const;

const toWire = (r: ConsultRecord): RecordWire => ({
  consultId: r.consultId,
  clinicianName: r.clinicianName,
  clinicName: r.clinicName,
  signedAt: r.signedAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
  diagnoses: (r.diagnoses as unknown as Diagnosis[]) ?? [],
  afterVisitSummary: r.afterVisitSummary,
  soapNote: r.soapNote,
  referrals: (r.referrals as unknown as Referral[]) ?? [],
  carePlan: itemsOf(r.carePlan),
});

const push = async (input: Parameters<typeof sendNow>[0]) => {
  try {
    await sendNow(input);
  } catch (e) {
    console.warn("[consults] record push failed", (e as Error)?.message);
  }
};

export class ConsultRecordService {
  /** #16 — the claimer publishes (or republishes) the finished visit. Pushes the patient the first time. */
  static async publish(clinicianId: string, consultId: string, input: RecordInput) {
    const c = await prisma.consultRequest.findFirst({ where: { id: consultId, claimedById: clinicianId }, select: { id: true, patientId: true, status: true } });
    if (!c) throw new ConsultError(404, "Consult not found");
    if (!(WRITABLE as readonly string[]).includes(c.status)) throw new ConsultError(409, "This consult has no visit to share");
    const data = {
      visitExternalId: input.visitExternalId,
      clinicianId,
      clinicianName: input.clinicianName,
      clinicName: input.clinicName ?? null,
      signedAt: new Date(input.signedAt),
      diagnoses: input.diagnoses as any,
      afterVisitSummary: input.afterVisitSummary,
      soapNote: input.soapNote,
      referrals: input.referrals as any,
      // A republish replaces the plan; the patient's answers (CarePlanAction) stay keyed by item id.
      carePlan: (input.carePlan ?? []) as any,
    };
    const existing = await prisma.consultRecord.findUnique({ where: { consultId }, select: { id: true } });
    const row = existing
      ? await prisma.consultRecord.update({ where: { consultId }, data: { ...data, version: { increment: 1 } } })
      : await prisma.consultRecord.create({ data: { consultId, ...data } });
    if (!existing) {
      await push({
        userId: c.patientId,
        kind: "consult_record",
        title: "Your visit summary is ready",
        body: "Open Ollo to read what your doctor shared.",
        route: `consults/visit/${consultId}`,
        dedupeKey: `consult:${consultId}:record`,
      });
    }
    return { patientId: c.patientId, record: toWire(row), created: !existing };
  }

  /** The patient's own consult's record. undefined = not theirs / unknown (404); null = not shared yet. */
  static async forPatient(patientId: string, consultId: string): Promise<RecordWire | null | undefined> {
    const c = await prisma.consultRequest.findFirst({ where: { id: consultId, patientId }, select: { id: true, record: true } });
    if (!c) return undefined;
    if (!c.record) return null;
    // First time the patient opens it: the dashboard's "summary is ready" row goes (Dec 9 2026).
    if (!c.record.patientViewedAt) await prisma.consultRecord.updateMany({ where: { consultId: c.id, patientViewedAt: null }, data: { patientViewedAt: new Date() } });
    return toWire(c.record);
  }
}
