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
  const existing = await tx.consultMessage.findFirst({ where: { consultId, senderType: "SYSTEM", callId: null }, select: { id: true } });
  if (existing) return null;
  const doc = await tx.clinician.findUnique({ where: { id: clinicianId }, select: { firstName: true, lastName: true } });
  // senderId = the consult (the sender is Ollo, not a person).
  return tx.consultMessage.create({ data: { consultId, senderType: "SYSTEM", senderId: consultId, systemKind: "claim", content: claimNoteText(doctorShort(doc), urgency) } });
};
