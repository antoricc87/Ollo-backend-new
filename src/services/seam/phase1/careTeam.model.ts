/**
 * PHASE 1 — care team (PRIMARY = the patient's reference doctor), a patient's
 * check-ins and the clinician handout, for Ollo-Clinician-Service (seam
 * routes #2–#6 in Ollo-Clinician-Service/docs/phase1-seam-contract.md).
 */
import prisma from "../../../utility/prismaClient";
import { sendNow } from "../../notifications/notifications.service";
import EncounterService from "../../encounter/model/encounter.model";
import { emitSeamEvent, kickSeamWebhookSender } from "../events/seamEvents";
import { activeGrant, isLicensedFor } from "../grants";
import { ConsultError } from "./consult.model";

type Caller = { id: string; licensedStates: string[] };

/** #3 shape. */
const careTeamRows = async (patientId: string) => {
  const rows = await prisma.careTeamMember.findMany({
    where: { patientId, ...activeGrant() },
    orderBy: [{ role: "desc" }, { addedAt: "asc" }], // PRIMARY before MEMBER
    include: { clinician: { select: { externalId: true, firstName: true, lastName: true } } },
  });
  return rows.map((r) => ({
    clinicianExternalId: r.clinician.externalId ?? null,
    name: `${r.clinician.firstName} ${r.clinician.lastName}`.trim(),
    role: r.role,
    source: r.source,
    addedAt: r.addedAt.toISOString(),
    expiresAt: r.expiresAt ? r.expiresAt.toISOString() : null,
  }));
};

export class SeamCareTeamService {
  static careTeam = careTeamRows;

  /**
   * #4 — make `clinicianExternalId` the PRIMARY: create the grant (ASSIGNED) if
   * missing, clear revokedAt / expiresAt, demote any other PRIMARY. At most one
   * PRIMARY per patient. The admin check is the clinician service's job.
   */
  static async setPrimary(patientId: string, clinicianExternalId: string) {
    const patient = await prisma.patient.findUnique({ where: { id: patientId }, select: { id: true } });
    if (!patient) throw new ConsultError(404, "Patient not found");
    const target = await prisma.clinician.findUnique({ where: { externalId: clinicianExternalId }, select: { id: true, isActive: true } });
    if (!target || !target.isActive) throw new ConsultError(404, "Clinician not found or inactive");
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`primary:${patientId}`}))`;
      await tx.careTeamMember.updateMany({ where: { patientId, role: "PRIMARY", clinicianId: { not: target.id } }, data: { role: "MEMBER" } });
      await tx.careTeamMember.upsert({
        where: { patientId_clinicianId: { patientId, clinicianId: target.id } },
        create: { patientId, clinicianId: target.id, role: "PRIMARY", source: "ASSIGNED" },
        update: { role: "PRIMARY", revokedAt: null, expiresAt: null },
      });
      await emitSeamEvent("careteam.primary_changed", { patientId, clinicianExternalId }, tx);
    });
    kickSeamWebhookSender();
    try {
      await sendNow({ userId: patientId, kind: "care_team_changed", title: "Your care team was updated", body: "Open Ollo for the details.", route: "careteam", dedupeKey: `careteam:${patientId}:${target.id}` });
    } catch (e) {
      console.warn("[careteam] push failed", (e as Error)?.message);
    }
    return careTeamRows(patientId);
  }

  /** #5 — the newest 20 check-ins (grant checked by the route). */
  static async encounters(patientId: string) {
    const rows = await prisma.encounter.findMany({
      where: { patientId },
      orderBy: { createdAt: "desc" },
      take: 20,
      select: { id: true, complaintKey: true, complaintText: true, status: true, route: true, redFlags: true, createdAt: true },
    });
    return rows.map(({ redFlags, createdAt, ...r }) => ({ ...r, redFlagCount: Array.isArray(redFlags) ? redFlags.length : 0, createdAt: createdAt.toISOString() }));
  }

  /**
   * #6 — allowed with an active grant on the encounter's patient, OR when a
   * WAITING consult exists for the encounter and the caller is licence-eligible.
   * Unknown encounter → 404; otherwise not allowed → 403.
   */
  static async handout(caller: Caller, encounterId: string) {
    const e = await prisma.encounter.findUnique({ where: { id: encounterId }, select: { id: true, patientId: true, patient: { select: { state: true } } } });
    if (!e) throw new ConsultError(404, "Encounter not found");
    const grant = await prisma.careTeamMember.findFirst({ where: { patientId: e.patientId, clinicianId: caller.id, ...activeGrant() }, select: { id: true } });
    if (!grant) {
      const waiting = await prisma.consultRequest.findFirst({ where: { encounterId, status: "WAITING" }, select: { id: true } });
      if (!waiting || !isLicensedFor(caller.licensedStates, e.patient.state)) throw new ConsultError(403, "No access to this check-in");
    }
    return { patientId: e.patientId, handout: await EncounterService.clinicianHandout(encounterId) };
  }
}
