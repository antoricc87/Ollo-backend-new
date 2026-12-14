/**
 * THE CLAIM NOTE (Dec 9 2026). When a doctor claims a check-in the app opens
 * the consult chat — which used to be empty, so the patient didn't know
 * whether to wait or to write. On WAITING → CLAIMED (seam #9) Ollo posts one
 * message into the consult's thread, sender SYSTEM (Ollo, not the doctor):
 * who has it, that they're reading it, that nothing is needed, and that they
 * can add anything that changed. URGENT (every same-day path) adds the
 * urgent-care / emergency line. "Shortly", never a time.
 *
 * A SYSTEM message is not the doctor's: it never counts as their first reply
 * (`doctorStarted`), is never marked read, and the clinician service leaves
 * it out of the SOAP chat lines. One per consult (checked before writing).
 */
import type { ConsultMessage, ConsultUrgency, Prisma } from "@prisma/client";
import prisma from "../../../utility/prismaClient";
import { emitConsultMessage } from "../../realtime/consultRealtime";
import { emitSeamEvent, kickSeamWebhookSender } from "../events/seamEvents";

/** "Dr. Rossi" — the name the app uses for the claimer (last word of the name). */
export const doctorShort = (c: { firstName?: string | null; lastName?: string | null } | null | undefined) => {
  const last = (c?.lastName ?? "").trim().split(/\s+/).slice(-1)[0] || (c?.firstName ?? "").trim();
  return last ? `Dr. ${last}` : "Your Ollo doctor";
};

export const URGENT_NOTE_LINE = "If you feel worse while you wait, use urgent care, or call 911 in an emergency.";

export const claimNoteText = (doctor: string, urgency: ConsultUrgency) =>
  [
    `${doctor} has your check-in. They're reading everything you told Ollie and will write to you here shortly. You don't need to do anything for now. If something has changed, you can add it below.`,
    urgency === "URGENT" ? URGENT_NOTE_LINE : null,
  ]
    .filter(Boolean)
    .join("\n");

/** Has the doctor started — a message of theirs or a call? Ollo's own SYSTEM lines never count. */
export const doctorStarted = (messages: { from?: string; senderType?: string }[], calls: unknown[] = []) =>
  calls.length > 0 || messages.some((m) => (m.from ?? m.senderType) === "CLINICIAN");

/**
 * Write the note inside the claim's transaction; returns it, or null when the
 * consult already has one (a retried claim never posts a second).
 */
export const postClaimNote = async (
  tx: Prisma.TransactionClient,
  consultId: string,
  clinicianId: string,
  urgency: ConsultUrgency
): Promise<ConsultMessage | null> => {
  // Call lines are SYSTEM too (they carry a callId); the claim note is the one without.
  // Other SYSTEM lines without a call (e.g. "Patient corrected an answer", Dec 14 2026) are not the claim note.
  const existing = await tx.consultMessage.findFirst({ where: { consultId, senderType: "SYSTEM", callId: null, OR: [{ systemKind: "claim" }, { systemKind: null }] }, select: { id: true } });
  if (existing) return null;
  const doc = await tx.clinician.findUnique({ where: { id: clinicianId }, select: { firstName: true, lastName: true } });
  // senderId = the consult (the sender is Ollo, not a person).
  return tx.consultMessage.create({ data: { consultId, senderType: "SYSTEM", senderId: consultId, systemKind: "claim", content: claimNoteText(doctorShort(doc), urgency) } });
};

/**
 * "Patient corrected an answer" (Dec 14 2026): an Ollo SYSTEM line in the
 * consult's thread when the patient clears a warning-sign answer after a
 * doctor has the check-in. Live to the patient; `consult.message` (ids only)
 * refreshes the doctor's screen. A failure is logged, never thrown — the
 * correction itself is already recorded on the check-in.
 */
export const postCorrectionNote = async (consultId: string, content: string) => {
  try {
    const m = await prisma.$transaction(async (tx) => {
      const created = await tx.consultMessage.create({ data: { consultId, senderType: "SYSTEM", senderId: consultId, systemKind: "answer_corrected", content } });
      await emitSeamEvent("consult.message", { consultId, messageId: created.id }, tx);
      return created;
    });
    kickSeamWebhookSender();
    emitConsultMessage(consultId, { id: m.id, from: m.senderType, content: m.content, createdAt: m.createdAt.toISOString(), readAt: null, kind: "answer_corrected" });
    return m;
  } catch (e) {
    console.warn("[consults] correction note failed", (e as Error)?.message);
    return null;
  }
};
