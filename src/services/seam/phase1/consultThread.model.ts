/**
 * CONSULT CONVERSATION (Phase 1) — the patient and the clinician who claimed
 * the consult write to each other here. Separate from the care-team `Chat`
 * (long-lived, per clinician–patient pair) and from Ollie: it belongs to the
 * escalation, opens at claim and becomes read-only when the consult ends. A
 * video call will attach to the same consult later.
 *
 * Who: the claimer (clinician side, seam #12/#13) and the consult's patient
 * (patient routes). Nobody else — not the preferred doctor, not the pool.
 * Events and pushes carry ids only, never message text.
 */
import type { ConsultMessage, ConsultStatus, MessageSenderType } from "@prisma/client";
import prisma from "../../../utility/prismaClient";
import { sendNow } from "../../notifications/notifications.service";
import { emitSeamEvent, kickSeamWebhookSender } from "../events/seamEvents";
import { ConsultError } from "./consult.model";
import { emitConsultMessage, emitConsultRead } from "../../realtime/consultRealtime";
import { ConsultCallService, type CallWire } from "./consultCall.model";
import { doctorStarted } from "./consultNote";
import { detectRedFlag } from "../../agent/safety/redFlags";

export const MAX_MESSAGE_CHARS = 4000;

/** Writable while a clinician holds it; read-only before the claim and after the end. */
export const isThreadOpen = (status: ConsultStatus) => status === "CLAIMED" || status === "IN_VISIT";

/** Trimmed text, or null when empty / too long. */
export const cleanContent = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  return t && t.length <= MAX_MESSAGE_CHARS ? t : null;
};

/** `kind` / `callId`: a SYSTEM line about a call (call_started · call_ended · call_missed); null for everything else. */
/** `question`: the doctor's message is a question asked from the visit (quick answers in `options`); `replyTo`: a patient message answering one. `redFlag`: the text screen's category on a patient message. */
export type ThreadMessage = {
  id: string;
  from: MessageSenderType;
  content: string;
  createdAt: string;
  readAt: string | null;
  kind: string | null;
  callId: string | null;
  question: QuestionMeta | null;
  replyTo: string | null;
  redFlag: string | null;
};

/** A question the doctor sends from the visit (Dec 14 2026). `questionId` is the clinician service's id; `options` ≤4 quick answers. */
export type QuestionMeta = { questionId: string; options?: string[] };

/** Valid question meta, or null (an unusable one is refused with 400 by the caller). */
export const cleanQuestion = (raw: unknown): QuestionMeta | null => {
  if (!raw || typeof raw !== "object") return null;
  const q = raw as { questionId?: unknown; options?: unknown };
  if (typeof q.questionId !== "string" || !/^[A-Za-z0-9_-]{6,64}$/.test(q.questionId)) return null;
  if (q.options === undefined || q.options === null) return { questionId: q.questionId };
  if (!Array.isArray(q.options) || q.options.length > 4) return null;
  const options = q.options.map((o) => (typeof o === "string" ? o.trim() : "")).filter((o) => o && o.length <= 60);
  if (options.length !== q.options.length) return null;
  return options.length ? { questionId: q.questionId, options } : { questionId: q.questionId };
};
/** `calls`: the consult's video calls (the live one, if any, is RINGING / ACTIVE). */
/** `doctorStarted`: the doctor wrote or called (Ollo's SYSTEM note never counts). `from: "SYSTEM"` = Ollo's own line. */
export type Thread = { consultId: string; status: ConsultStatus; open: boolean; clinicianName: string | null; doctorStarted: boolean; messages: ThreadMessage[]; calls: CallWire[] };

const toWire = (m: ConsultMessage): ThreadMessage => ({
  id: m.id,
  from: m.senderType,
  content: m.content,
  createdAt: m.createdAt.toISOString(),
  readAt: m.readAt ? m.readAt.toISOString() : null,
  kind: m.systemKind ?? null,
  callId: m.callId ?? null,
  question: (m.question as QuestionMeta | null) ?? null,
  replyTo: m.replyTo ?? null,
  redFlag: m.redFlag ?? null,
});

const threadSelect = { id: true, patientId: true, status: true, claimedById: true, claimedBy: { select: { firstName: true, lastName: true } } } as const;
type ThreadRow = { id: string; patientId: string; status: ConsultStatus; claimedById: string | null; claimedBy: { firstName: string; lastName: string } | null };

/** Read the thread and mark the other side's messages read (fetching = seeing them). */
/** `markRead: false` (seam #12 `?markRead=0`, Dec 14 2026): the clinician service reading an answer in the background — the doctor hasn't seen it. */
const readThread = async (c: ThreadRow, viewer: MessageSenderType, markRead = true): Promise<Thread> => {
  const other: MessageSenderType = viewer === "CLINICIAN" ? "PATIENT" : "CLINICIAN";
  if (markRead) {
    const read = await prisma.consultMessage.updateMany({ where: { consultId: c.id, senderType: other, readAt: null }, data: { readAt: new Date() } });
    if (read?.count) emitConsultRead(c.id, other);
  }
  const [rows, calls] = await Promise.all([
    prisma.consultMessage.findMany({ where: { consultId: c.id }, orderBy: { createdAt: "asc" }, take: 500 }),
    ConsultCallService.history(c.id),
  ]);
  return {
    consultId: c.id,
    status: c.status,
    open: isThreadOpen(c.status),
    clinicianName: c.claimedBy ? `${c.claimedBy.firstName} ${c.claimedBy.lastName}`.trim() : null,
    doctorStarted: doctorStarted(rows, calls),
    messages: rows.map(toWire),
    calls,
  };
};

const push = async (input: Parameters<typeof sendNow>[0]) => {
  try {
    await sendNow(input);
  } catch (e) {
    console.warn("[consults] message push failed", (e as Error)?.message);
  }
};

export class ConsultThreadService {
  /** The claimer's view (seam #12). 404 for anyone but the claimer — the thread is theirs alone. */
  private static async forClaimer(clinicianId: string, consultId: string): Promise<ThreadRow> {
    const c = await prisma.consultRequest.findFirst({ where: { id: consultId, claimedById: clinicianId }, select: threadSelect });
    if (!c) throw new ConsultError(404, "Consult not found");
    return c;
  }

  /** #12 */
  static async clinicianThread(clinicianId: string, consultId: string, opts: { markRead?: boolean } = {}) {
    const c = await this.forClaimer(clinicianId, consultId);
    return { patientId: c.patientId, thread: await readThread(c, "CLINICIAN", opts.markRead ?? true) };
  }

  /** #13 — 409 once the consult has ended. Pushes the patient (no message text in the push). */
  static async clinicianSend(clinicianId: string, consultId: string, content: string, question: QuestionMeta | null = null) {
    const c = await this.forClaimer(clinicianId, consultId);
    if (!isThreadOpen(c.status)) throw new ConsultError(409, "This conversation is closed");
    // A question id is asked once per consult (a retried send must not post a second card).
    if (question && (await prisma.consultMessage.findFirst({ where: { consultId, senderType: "CLINICIAN", question: { path: ["questionId"], equals: question.questionId } }, select: { id: true } })))
      throw new ConsultError(409, "This question was already sent");
    const m = await prisma.consultMessage.create({ data: { consultId, senderType: "CLINICIAN", senderId: clinicianId, content, ...(question ? { question: question as any } : {}) } });
    emitConsultMessage(consultId, toWire(m));
    await push({
      userId: c.patientId,
      kind: "consult_message",
      title: "Your Ollo doctor sent you a message",
      body: "Open Ollo to read it.",
      route: `consults/${consultId}`,
      dedupeKey: `consult:${consultId}:message:${m.id}`,
    });
    return { patientId: c.patientId, message: toWire(m) };
  }

  /** The patient's view; null = not theirs / unknown (404). */
  static async patientThread(patientId: string, consultId: string) {
    const c = await prisma.consultRequest.findFirst({ where: { id: consultId, patientId }, select: threadSelect });
    return c ? readThread(c, "PATIENT") : null;
  }

  /**
   * Patient writes; 409 when no clinician holds it. Emits `consult.message`
   * (ids only, plus `replyTo` and the screen's `redFlag` category — never text)
   * so the clinician's screen refreshes. `replyTo` (Dec 14 2026): answering a
   * question card — it must be a question the doctor asked in THIS consult,
   * answered once (a correction is a normal message).
   */
  static async patientSend(patientId: string, consultId: string, content: string, replyTo: string | null = null) {
    const c = await prisma.consultRequest.findFirst({ where: { id: consultId, patientId }, select: threadSelect });
    if (!c) return null;
    if (!isThreadOpen(c.status)) throw new ConsultError(409, c.status === "WAITING" ? "You can write once a doctor has picked up your check-in" : "This conversation is closed");
    if (replyTo) {
      const asked = await prisma.consultMessage.findFirst({ where: { consultId, senderType: "CLINICIAN", question: { path: ["questionId"], equals: replyTo } }, select: { id: true } });
      if (!asked) throw new ConsultError(400, "That question isn't in this conversation");
      const answered = await prisma.consultMessage.findFirst({ where: { consultId, senderType: "PATIENT", replyTo }, select: { id: true } });
      if (answered) throw new ConsultError(409, "You've answered this already — write a message to add or correct anything");
    }
    // The same text screen as Ollie's, for the doctor only: a doctor is handling this consult, so no emergency script here.
    const redFlag = detectRedFlag(content)?.category ?? null;
    const m = await prisma.$transaction(async (tx) => {
      const created = await tx.consultMessage.create({ data: { consultId, senderType: "PATIENT", senderId: patientId, content, replyTo, redFlag } });
      await emitSeamEvent("consult.message", { consultId, messageId: created.id, ...(replyTo ? { replyTo } : {}), ...(redFlag ? { redFlag } : {}) }, tx);
      return created;
    });
    kickSeamWebhookSender();
    emitConsultMessage(consultId, toWire(m)); // the patient's other devices
    return toWire(m);
  }
}
