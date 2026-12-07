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

/** A private two-person room that expires at `exp` (unix seconds). */
export const createRoom = async (exp: number) => {
  const name = `ollo-${randomBytes(9).toString("hex")}`;
  const r = await call<{ name: string; url: string }>("/rooms", {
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
      },
    },
  });
  return { name: r.name, url: r.url };
};

/** A token for one person in one room, valid until `exp`. `owner` = the clinician (can end the call for everyone). */
export const meetingToken = async (room: string, opts: { userName: string; owner: boolean; exp: number }) => {
  const r = await call<{ token: string }>("/meeting-tokens", {
    method: "POST",
    body: { properties: { room_name: room, user_name: opts.userName, is_owner: opts.owner, exp: opts.exp, eject_at_token_exp: true } },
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
