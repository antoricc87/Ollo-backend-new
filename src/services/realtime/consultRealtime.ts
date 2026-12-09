/**
 * CONSULT REALTIME — WebSockets (Socket.IO, path `/realtime`) for the patient
 * app's doctor chat. The patient authenticates with the same JWT as the REST
 * API (`auth: { token }`), then joins one consult at a time with
 * `consult:join {consultId}`; the join is checked against the token's patient
 * (their own consult only). Rooms are `consult:<id>`.
 *
 * Server → client events (consult room only):
 *   consult:message {consultId, message}     — a new message (either side; clients dedupe by id)
 *   consult:read    {consultId, from}         — `from`'s messages were read by the other side
 *   consult:status  {consultId, status}       — claimed / in visit / done / expired / cancelled
 *   consult:call    {consultId, callId, state} — the doctor started (RINGING), the patient joined (ACTIVE), it ended
 * Clients still fetch over REST on (re)connect — the socket only says "something changed".
 *
 * SINGLE-INSTANCE ONLY: rooms live in this process. A second backend instance
 * needs the Socket.IO Redis adapter before scaling out.
 * A future video call signals over this same connection.
 */
import type http from "http";
import jwt from "jsonwebtoken";
import { Server, type Socket } from "socket.io";
import type { CallState, ConsultStatus, MessageSenderType } from "@prisma/client";
import prisma from "../../utility/prismaClient";

let io: Server | null = null;

const room = (consultId: string) => `consult:${consultId}`;
const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 100;

/** The patient id in a valid token, else null (same secret and payload as verifyToken). */
export const patientFromToken = (token: unknown): string | null => {
  if (typeof token !== "string" || !token) return null;
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET || "") as { user?: { id?: unknown } };
    return isId(decoded?.user?.id) ? decoded.user!.id : null;
  } catch {
    return null;
  }
};

/** Join check: only the patient's own consult. */
export const canJoin = async (patientId: string, consultId: unknown) =>
  isId(consultId) && !!(await prisma.consultRequest.findFirst({ where: { id: consultId, patientId }, select: { id: true } }));

export const initConsultRealtime = (server: http.Server) => {
  if (io) return io;
  io = new Server(server, { path: "/realtime", cors: { origin: true, credentials: false }, serveClient: false });

  io.use((socket, next) => {
    const patientId = patientFromToken(socket.handshake.auth?.token);
    if (!patientId) return next(new Error("unauthorized"));
    socket.data.patientId = patientId;
    next();
  });

  io.on("connection", (socket: Socket) => {
    socket.on("consult:join", async (payload: { consultId?: unknown }, ack?: (r: { ok: boolean }) => void) => {
      try {
        const ok = await canJoin(socket.data.patientId, payload?.consultId);
        if (ok) await socket.join(room(String(payload.consultId)));
        ack?.({ ok });
      } catch (e) {
        console.warn("[realtime] join failed", (e as Error)?.message);
        ack?.({ ok: false });
      }
    });
    socket.on("consult:leave", (payload: { consultId?: unknown }) => {
      if (isId(payload?.consultId)) void socket.leave(room(payload.consultId));
    });
  });
  return io;
};

/* --------------------------------- emitters --------------------------------- */
// Never throw into the caller: the REST write already succeeded; a missed signal is caught on the next fetch.

const emit = (consultId: string, event: string, data: Record<string, unknown>) => {
  try {
    io?.to(room(consultId)).emit(event, { consultId, ...data });
  } catch (e) {
    console.warn("[realtime] emit failed", (e as Error)?.message);
  }
};

export const emitConsultMessage = (consultId: string, message: { id: string; from: MessageSenderType; content: string; createdAt: string; readAt: string | null; kind?: string | null; callId?: string | null }) =>
  emit(consultId, "consult:message", { message });

export const emitConsultRead = (consultId: string, from: MessageSenderType) => emit(consultId, "consult:read", { from });

export const emitConsultStatus = (consultId: string, status: ConsultStatus) => emit(consultId, "consult:status", { status });

export const emitConsultCall = (consultId: string, callId: string, state: CallState) => emit(consultId, "consult:call", { callId, state });
