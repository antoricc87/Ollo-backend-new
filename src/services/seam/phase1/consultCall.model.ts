/**
 * CONSULT VIDEO CALL (Phase 1) — the clinician who claimed a consult starts a
 * video call inside it; the patient joins from the doctor chat. Only the
 * claimer starts or ends a call (doctor-started product decision, Dec 7 2026);
 * the patient may join or leave. One live call per consult (a second "start"
 * returns the live one). Rooms come from `services/video/daily.ts`.
 *
 * Who: claimer through the seam (#14 start, #15 end); the consult's own
 * patient through the patient routes (join). Events, pushes and socket
 * signals carry ids and states only.
 */
import type { CallState, ConsultCall } from "@prisma/client";
import moment from "moment-timezone";
import prisma from "../../../utility/prismaClient";
import { sendNow } from "../../notifications/notifications.service";
import { createRoom as dailyRoom, deleteRoom, deleteTranscript, meetingRoles, meetingToken as dailyToken, roomTranscripts, transcriptionOn, transcriptVtt, VideoNotConfigured } from "../../video/daily";
import { parseVtt, renderLines } from "../../video/vtt";
import { emitConsultCall, emitConsultMessage } from "../../realtime/consultRealtime";
import { emitSeamEvent, kickSeamWebhookSender } from "../events/seamEvents";
import { ConsultError } from "./consult.model";
import { isThreadOpen } from "./consultThread.model";
import { doctorShort } from "./consultNote";

/** A room lives at most this long; the call ends with it. */
export const CALL_MAX_MINUTES = 120;
/** A RINGING call nobody joins within this becomes missed (Dec 9 2026) — server-side: the sweep, a per-call timer, and every read. */
export const RING_TIMEOUT_MS = 2 * 60_000;
const LIVE: CallState[] = ["RINGING", "ACTIVE"];

export type CallEndReason = "missed" | "ended" | "expired";
/** `transcribed`: the call runs with transcription on (test mode) — both call screens say so. `endReason`: why an ENDED call ended. */
export type CallWire = { id: string; state: CallState; createdAt: string; answeredAt: string | null; endedAt: string | null; transcribed: boolean; endReason: CallEndReason | null };

/**
 * #17 — a call's transcript for the claimer. live = call still running ·
 * processing = Daily is finishing it · ready / empty = stored · unavailable =
 * Daily failed (retried on the next read).
 */
export type CallTranscriptWire = { callId: string; startedAt: string; endedAt: string | null; status: "live" | "processing" | "ready" | "empty" | "unavailable"; text: string | null };

/** Nothing from Daily this long after the end → recorded as empty (no speech, or transcription never started). */
const TRANSCRIPT_GIVE_UP_MS = 15 * 60_000;
export type CallJoin = { call: CallWire; roomUrl: string; token: string };

export const toCallWire = (c: ConsultCall): CallWire => ({
  id: c.id,
  state: c.state,
  createdAt: c.createdAt.toISOString(),
  answeredAt: c.answeredAt ? c.answeredAt.toISOString() : null,
  endedAt: c.endedAt ? c.endedAt.toISOString() : null,
  transcribed: c.transcribed,
  endReason: (c.endReason as CallEndReason | null) ?? null,
});

/* ------------------------- call lines in the thread ------------------------- */

/** "Dr. Rossi started a video call · 14:05" — the time in the patient's zone. */
export const startedNote = (doctor: string, at: Date, tz: string | null | undefined) =>
  `${doctor} started a video call · ${moment(at).tz(tz || "America/New_York").format("HH:mm")}`;
/** "Video call · 12 min" — an answered call that ended. */
export const endedNote = (answeredAt: Date, endedAt: Date) => `Video call · ${Math.max(1, Math.round((endedAt.getTime() - answeredAt.getTime()) / 60_000))} min`;
export const missedNote = (doctor: string) => `You missed a call from ${doctor}. They can call again, or you can write to them here.`;

type NoteKind = "call_started" | "call_ended" | "call_missed";
const isUnique = (e: unknown) => (e as { code?: string })?.code === "P2002";

/**
 * One Ollo SYSTEM line about a call. At most one of each kind per call (the
 * unique (callId, systemKind) makes a second write a no-op). Live to the
 * patient over the socket; `consult.message` (ids only) refreshes the
 * doctor's screen through the clinician service.
 */
export const postCallNote = async (consultId: string, callId: string, kind: NoteKind, content: string) => {
  try {
    const m = await prisma.$transaction(async (tx) => {
      const created = await tx.consultMessage.create({ data: { consultId, senderType: "SYSTEM", senderId: consultId, content, callId, systemKind: kind } });
      await emitSeamEvent("consult.message", { consultId, messageId: created.id }, tx);
      return created;
    });
    kickSeamWebhookSender();
    emitConsultMessage(consultId, { id: m.id, from: m.senderType, content: m.content, createdAt: m.createdAt.toISOString(), readAt: null, kind, callId });
    return m;
  } catch (e) {
    if (isUnique(e)) return null;
    console.warn("[consults] call note failed", (e as Error)?.message);
    return null;
  }
};

/** The doctor's short name and the patient's zone, for a consult's call lines. */
const noteContext = async (consultId: string) => {
  const c = await prisma.consultRequest.findUnique({ where: { id: consultId }, select: { claimedBy: { select: { firstName: true, lastName: true } }, patient: { select: { timeZone: true } } } });
  return { doctor: doctorShort(c?.claimedBy), tz: c?.patient?.timeZone ?? null };
};

/** The line an ended call leaves: answered → its length; never answered → missed. */
const endNote = async (call: Pick<ConsultCall, "id" | "consultId" | "answeredAt">, endedAt: Date) => {
  if (call.answeredAt) return postCallNote(call.consultId, call.id, "call_ended", endedNote(call.answeredAt, endedAt));
  const { doctor } = await noteContext(call.consultId);
  return postCallNote(call.consultId, call.id, "call_missed", missedNote(doctor));
};

/**
 * RINGING → ENDED (missed), only if it is still ringing — so joining in time,
 * or a second sweep, wins/loses cleanly and the note is written once.
 */
export const markMissed = async (call: Pick<ConsultCall, "id" | "consultId" | "roomName">, now = new Date()) => {
  const u = await prisma.consultCall.updateMany({ where: { id: call.id, state: "RINGING" }, data: { state: "ENDED", endedAt: now, endReason: "missed" } });
  if (!u.count) return false;
  emitConsultCall(call.consultId, call.id, "ENDED");
  void deleteRoom(call.roomName).catch(() => undefined);
  const { doctor } = await noteContext(call.consultId);
  await postCallNote(call.consultId, call.id, "call_missed", missedNote(doctor));
  return true;
};

const ringExpired = (c: Pick<ConsultCall, "state" | "createdAt">, now = Date.now()) => c.state === "RINGING" && now - c.createdAt.getTime() >= RING_TIMEOUT_MS;

/** Every RINGING call older than RING_TIMEOUT_MS becomes missed. Returns how many. Idempotent. */
export const sweepMissedCalls = async (now = new Date()) => {
  const due = await prisma.consultCall.findMany({
    where: { state: "RINGING", createdAt: { lte: new Date(now.getTime() - RING_TIMEOUT_MS) } },
    select: { id: true, consultId: true, roomName: true },
    take: 50,
  });
  let n = 0;
  for (const c of due) if (await markMissed(c, now)) n++;
  return n;
};

let sweepTimer: NodeJS.Timeout | null = null;
/** In-process sweep every 15 s (started at boot). Each call also gets its own timer at start; this catches restarts. */
export const startMissedCallSweep = () => {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => void sweepMissedCalls().catch((e) => console.warn("[consults] missed-call sweep failed", (e as Error)?.message)), 15_000);
  sweepTimer.unref?.();
};

const unix = (d: Date) => Math.floor(d.getTime() / 1000);

/** Provider failures → 503 (not set up) / 502 (provider refused or unreachable), logged without detail to the caller. */
const provider = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof VideoNotConfigured) throw new ConsultError(503, "Video calls aren't set up yet");
    console.warn("[video] provider failed", (e as Error)?.message);
    throw new ConsultError(502, "The video service didn't answer, try again");
  }
};
const createRoom = (exp: number, o: { transcribe?: boolean } = {}) => provider(() => dailyRoom(exp, o));
const meetingToken = (room: string, o: { userName: string; owner: boolean; exp: number; startTranscription?: boolean }) => provider(() => dailyToken(room, o));

/** The consult's live call, ending it in place if its room has already expired. */
const liveCall = async (consultId: string) => {
  const c = await prisma.consultCall.findFirst({ where: { consultId, state: { in: LIVE } }, orderBy: { createdAt: "desc" } });
  if (c && ringExpired(c)) {
    await markMissed(c);
    return null;
  }
  if (c && c.expiresAt.getTime() <= Date.now()) {
    const u = await prisma.consultCall.updateMany({ where: { id: c.id, state: { in: LIVE } }, data: { state: "ENDED", endedAt: c.expiresAt, endReason: c.answeredAt ? "expired" : "missed" } });
    if (u.count) await endNote(c, c.expiresAt);
    return null;
  }
  return c;
};

const push = async (input: Parameters<typeof sendNow>[0]) => {
  try {
    await sendNow(input);
  } catch (e) {
    console.warn("[consults] call push failed", (e as Error)?.message);
  }
};

export class ConsultCallService {
  private static async forClaimer(clinicianId: string, consultId: string) {
    const c = await prisma.consultRequest.findFirst({
      where: { id: consultId, claimedById: clinicianId },
      select: { id: true, patientId: true, status: true, claimedBy: { select: { firstName: true, lastName: true } } },
    });
    if (!c) throw new ConsultError(404, "Consult not found");
    return c;
  }

  /** #14 — start (or rejoin) the consult's call as its claimer. Rings the patient. */
  static async start(clinicianId: string, consultId: string): Promise<CallJoin & { patientId: string }> {
    const c = await this.forClaimer(clinicianId, consultId);
    if (!isThreadOpen(c.status)) throw new ConsultError(409, "This consult has ended");
    const doctor = c.claimedBy ? doctorShort(c.claimedBy) : "Doctor";

    let call = await liveCall(consultId);
    if (!call) {
      const expiresAt = new Date(Date.now() + CALL_MAX_MINUTES * 60_000);
      const transcribed = transcriptionOn();
      const room = await createRoom(unix(expiresAt), { transcribe: transcribed });
      call = await prisma.consultCall.create({ data: { consultId, roomName: room.name, roomUrl: room.url, roomId: room.id, transcribed, startedById: clinicianId, expiresAt } });
      emitConsultCall(consultId, call.id, call.state);
      const { tz } = await noteContext(consultId);
      await postCallNote(consultId, call.id, "call_started", startedNote(doctorShort(c.claimedBy), call.createdAt, tz));
      // Missed after RING_TIMEOUT_MS unless someone joined (the 15 s sweep covers a restart).
      const ringing = { id: call.id, consultId, roomName: call.roomName };
      setTimeout(() => void markMissed(ringing).catch(() => undefined), RING_TIMEOUT_MS + 1000).unref?.();
      // The doctor's name is allowed in pushes (user, Dec 9 2026). Straight to the join screen.
      await push({
        userId: c.patientId,
        kind: "consult_call",
        title: `${doctorShort(c.claimedBy)} is calling you`,
        body: "Video call about your check-in. Open Ollo to join.",
        route: `consults/call/${consultId}`,
        dedupeKey: `consult:${consultId}:call:${call.id}`,
      });
    }
    // The doctor's owner token starts the transcription when they join (transcribed calls only).
    const token = await meetingToken(call.roomName, { userName: doctor, owner: true, exp: unix(call.expiresAt), startTranscription: call.transcribed });
    return { patientId: c.patientId, call: toCallWire(call), roomUrl: call.roomUrl, token };
  }

  /** #15 — end the live call for both sides. No live call → the latest one, unchanged. */
  static async end(clinicianId: string, consultId: string) {
    const c = await this.forClaimer(clinicianId, consultId);
    const ended = await this.endLive(consultId);
    const latest = ended ?? (await prisma.consultCall.findFirst({ where: { consultId }, orderBy: { createdAt: "desc" } }));
    return { patientId: c.patientId, call: latest ? toCallWire(latest) : null };
  }

  /** Ends whatever is live (also when the consult itself ends). Returns the ended call, if any. */
  static async endLive(consultId: string) {
    const live = await prisma.consultCall.findFirst({ where: { consultId, state: { in: LIVE } }, orderBy: { createdAt: "desc" } });
    if (!live) return null;
    const now = new Date();
    // Hung up before anyone joined = missed, same note as the timeout.
    const endReason: CallEndReason = live.answeredAt ? "ended" : "missed";
    const u = await prisma.consultCall.updateMany({ where: { id: live.id, state: { in: LIVE } }, data: { state: "ENDED", endedAt: now, endReason } });
    if (!u.count) return null;
    const row = { ...live, state: "ENDED" as const, endedAt: now, endReason };
    emitConsultCall(consultId, live.id, "ENDED");
    void deleteRoom(live.roomName);
    await endNote(live, now);
    return row;
  }

  /** The patient joins their own consult's live call. null = not theirs / unknown (404); 409 = no live call. */
  static async patientJoin(patientId: string, consultId: string): Promise<CallJoin | null> {
    const c = await prisma.consultRequest.findFirst({ where: { id: consultId, patientId }, select: { id: true, patient: { select: { firstName: true } } } });
    if (!c) return null;
    const call = await liveCall(consultId);
    if (!call) throw new ConsultError(409, "The doctor isn't on a call right now");
    let current = call;
    if (call.state === "RINGING") {
      const u = await prisma.consultCall.updateMany({ where: { id: call.id, state: "RINGING" }, data: { state: "ACTIVE", answeredAt: new Date() } });
      if (!u.count) {
        // Lost a race (missed or ended a moment ago, or another device answered): only an ACTIVE call can still be joined.
        const now = await prisma.consultCall.findUnique({ where: { id: call.id } });
        if (!now || now.state !== "ACTIVE") throw new ConsultError(409, "The doctor isn't on a call right now");
        current = now;
      } else {
        current = { ...call, state: "ACTIVE", answeredAt: new Date() };
        emitConsultCall(consultId, call.id, "ACTIVE");
      }
    }
    const token = await meetingToken(call.roomName, { userName: (c.patient.firstName ?? "").trim() || "Patient", owner: false, exp: unix(call.expiresAt) });
    return { call: toCallWire(current), roomUrl: call.roomUrl, token };
  }

  /** #17 — the transcripts of the consult's transcribed calls, oldest first. The claimer only. */
  static async transcripts(clinicianId: string, consultId: string): Promise<{ patientId: string; transcripts: CallTranscriptWire[] }> {
    const c = await this.forClaimer(clinicianId, consultId);
    await liveCall(consultId); // ends an expired one in place
    const calls = await prisma.consultCall.findMany({ where: { consultId, transcribed: true }, orderBy: { createdAt: "asc" }, take: 50 });
    const transcripts: CallTranscriptWire[] = [];
    for (const call of calls) transcripts.push(await this.transcriptOf(call));
    return { patientId: c.patientId, transcripts };
  }

  /**
   * Fetched from Daily once, after the call: every finished session of the
   * room, speakers named from the meeting's participants, stored on the call;
   * Daily's copies are then deleted. Failures are not stored (next read retries).
   */
  private static async transcriptOf(call: ConsultCall): Promise<CallTranscriptWire> {
    const base = { callId: call.id, startedAt: (call.answeredAt ?? call.createdAt).toISOString(), endedAt: call.endedAt ? call.endedAt.toISOString() : null };
    if (call.transcriptStatus === "ready" || call.transcriptStatus === "empty") return { ...base, status: call.transcriptStatus, text: call.transcript };
    if (call.state !== "ENDED") return { ...base, status: "live", text: null };
    if (!call.roomId) return { ...base, status: "unavailable", text: null };
    const store = async (status: "ready" | "empty", text: string | null) => {
      await prisma.consultCall.update({ where: { id: call.id }, data: { transcriptStatus: status, transcript: text, transcriptAt: new Date() } });
      return { ...base, status, text } as CallTranscriptWire;
    };
    try {
      const sessions = await roomTranscripts(call.roomId);
      if (sessions.some((t) => t.status === "t_in_progress")) return { ...base, status: "processing", text: null };
      const done = sessions.filter((t) => t.status === "t_finished" && t.isVttAvailable !== false);
      if (!done.length) {
        const waited = call.endedAt ? Date.now() - call.endedAt.getTime() : 0;
        return waited > TRANSCRIPT_GIVE_UP_MS ? store("empty", null) : { ...base, status: "processing", text: null };
      }
      const parts: string[] = [];
      for (const t of done) {
        // Speakers as roles only — a name or anything unrecognised becomes "Speaker".
        const lines = parseVtt(await transcriptVtt(t.transcriptId), await meetingRoles(t.mtgSessionId)).map((l) => ({ ...l, speaker: l.speaker === "Doctor" || l.speaker === "Patient" ? l.speaker : null }));
        if (lines.length) parts.push(renderLines(lines));
      }
      const out = await store(parts.length ? "ready" : "empty", parts.length ? parts.join("\n\n") : null);
      for (const t of done) void deleteTranscript(t.transcriptId);
      return out;
    } catch (e) {
      if (e instanceof VideoNotConfigured) return { ...base, status: "unavailable", text: null };
      console.warn("[video] transcript fetch failed", (e as Error)?.message);
      return { ...base, status: "unavailable", text: null };
    }
  }

  /** For the thread view: every call of the consult, oldest first (ids, states, times). */
  static async history(consultId: string) {
    await liveCall(consultId); // ends an expired one in place
    const rows = await prisma.consultCall.findMany({ where: { consultId }, orderBy: { createdAt: "asc" }, take: 50 });
    return rows.map(toCallWire);
  }
}
