/**
 * VIDEO PROVIDER — Daily (https://docs.daily.co/reference/rest-api). The only
 * file that talks to Daily: swap providers by reimplementing these three
 * functions. Server key `DAILY_API_KEY` (env only, never in files); without it
 * every call answers 503 "Video calls aren't set up".
 *
 * Rooms are private (a meeting token is required to enter), hold two people,
 * expire, eject everyone at expiry, and have recording, chat and screen share
 * off. Room names are random — never a patient or clinician detail.
 * Real patients need Daily's HIPAA add-on (BAA) first.
 */
import { randomBytes } from "crypto";

const API = "https://api.daily.co/v1";

export class VideoNotConfigured extends Error {
  constructor() {
    super("Video calls aren't set up on this server");
  }
}

export class VideoProviderError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const key = () => {
  const k = process.env.DAILY_API_KEY;
  if (!k) throw new VideoNotConfigured();
  return k;
};

const call = async <T>(path: string, init: { method: string; body?: unknown }): Promise<T> => {
  const res = await fetch(`${API}${path}`, {
    method: init.method,
    headers: { Authorization: `Bearer ${key()}`, "Content-Type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) throw new VideoProviderError(res.status, `Daily ${init.method} ${path.split("/")[1]}: ${json?.info ?? json?.error ?? res.status}`);
  return json as T;
};

export const isVideoConfigured = () => !!process.env.DAILY_API_KEY;

/**
 * CALL TRANSCRIPTION (test mode, Dec 8 2026). On only with CALL_TRANSCRIPTION=1,
 * and never in production unless DAILY_HIPAA=1 says the Healthcare add-on (BAA)
 * is active: a transcript of a real patient's call is PHI processed by Daily
 * and its transcription provider (Deepgram).
 */
export const transcriptionOn = () => {
  if (process.env.CALL_TRANSCRIPTION !== "1") return false;
  if (process.env.NODE_ENV === "production" && process.env.DAILY_HIPAA !== "1") {
    console.warn("[video] CALL_TRANSCRIPTION ignored: production without DAILY_HIPAA=1");
    return false;
  }
  return isVideoConfigured();
};

/** A private two-person room that expires at `exp` (unix seconds). `transcribe`: stored transcript, started by the owner's token. */
export const createRoom = async (exp: number, opts: { transcribe?: boolean } = {}) => {
  const name = `ollo-${randomBytes(9).toString("hex")}`;
  const transcription = opts.transcribe
    ? {
        enable_transcription_storage: true,
        auto_transcription_settings: { language: "en", punctuate: true, ...(process.env.CALL_TRANSCRIPTION_MODEL ? { model: process.env.CALL_TRANSCRIPTION_MODEL } : {}) },
      }
    : {};
  const r = await call<{ id: string; name: string; url: string }>("/rooms", {
    method: "POST",
    body: {
      name,
      privacy: "private",
      properties: {
        exp,
        eject_at_room_exp: true,
        max_participants: 2,
        enable_chat: false,
        enable_screenshare: false,
        enable_recording: false,
        enable_prejoin_ui: false,
        ...transcription,
      },
    },
  });
  return { id: r.id, name: r.name, url: r.url };
};

/** A token for one person in one room, valid until `exp`. `owner` = the clinician (can end the call for everyone). */
export const meetingToken = async (room: string, opts: { userName: string; owner: boolean; exp: number; startTranscription?: boolean }) => {
  // user_id = the role, never a name or a record id: transcripts label speakers by it.
  const r = await call<{ token: string }>("/meeting-tokens", {
    method: "POST",
    body: {
      properties: {
        room_name: room,
        user_name: opts.userName,
        is_owner: opts.owner,
        user_id: opts.owner ? "doctor" : "patient",
        exp: opts.exp,
        eject_at_token_exp: true,
        ...(opts.startTranscription ? { auto_start_transcription: true } : {}),
      },
    },
  });
  return r.token;
};

/** Best effort: the room also expires on its own. */
export const deleteRoom = async (room: string) => {
  try {
    await call(`/rooms/${encodeURIComponent(room)}`, { method: "DELETE" });
  } catch (e) {
    if (!(e instanceof VideoNotConfigured)) console.warn("[video] room delete failed", (e as Error)?.message);
  }
};

/* -------------------------------- transcripts ------------------------------- */

export type DailyTranscript = { transcriptId: string; status: "t_in_progress" | "t_finished" | "t_error" | "t_deleted"; mtgSessionId: string; isVttAvailable?: boolean; duration?: number; created_at?: string };

/** A room's transcripts (one per transcription session), oldest first. */
export const roomTranscripts = async (roomId: string) => {
  const r = await call<{ data: DailyTranscript[] }>(`/transcript?roomId=${encodeURIComponent(roomId)}&limit=20`, { method: "GET" });
  return [...(r.data ?? [])].sort((a, b) => String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")));
};

/** The WebVTT text of one transcript, through its short-lived signed link (never stored). */
export const transcriptVtt = async (transcriptId: string) => {
  const r = await call<{ link?: string; download_link?: string }>(`/transcript/${encodeURIComponent(transcriptId)}/access-link`, { method: "GET" });
  const link = r.link ?? r.download_link;
  if (!link) throw new VideoProviderError(502, "Daily transcript: no access link");
  const res = await fetch(link, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new VideoProviderError(res.status, `Daily transcript download: ${res.status}`);
  return res.text();
};

/**
 * Who spoke in a meeting session, as ROLES: participant (session) id and
 * display name → "Doctor" / "Patient" (from the token's user_id). Names never
 * reach the transcript. Best effort: {} on failure.
 */
export const meetingRoles = async (mtgSessionId: string): Promise<Record<string, "Doctor" | "Patient">> => {
  try {
    const r = await call<{ data?: { participant_id?: string; user_id?: string | null; user_name?: string | null }[] }>(`/meetings/${encodeURIComponent(mtgSessionId)}/participants`, { method: "GET" });
    const out: Record<string, "Doctor" | "Patient"> = {};
    for (const p of r.data ?? []) {
      const role = p.user_id === "doctor" ? "Doctor" : p.user_id === "patient" ? "Patient" : null;
      if (!role) continue;
      if (p.participant_id) out[p.participant_id] = role;
      if (p.user_name) out[p.user_name] = role;
    }
    return out;
  } catch (e) {
    console.warn("[video] meeting participants failed", (e as Error)?.message);
    return {};
  }
};

/** Best effort: once we hold the text, Daily's copy goes. */
export const deleteTranscript = async (transcriptId: string) => {
  try {
    await call(`/transcript/${encodeURIComponent(transcriptId)}`, { method: "DELETE" });
  } catch (e) {
    console.warn("[video] transcript delete failed", (e as Error)?.message);
  }
};
