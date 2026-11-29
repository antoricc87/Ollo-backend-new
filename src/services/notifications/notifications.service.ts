import moment from "moment-timezone";
import prisma from "../../utility/prismaClient";
import { safeTz } from "../agent/memory/dates";
import { AGENT_KINDS, classOf, decideDelivery, isAgentKind, sendTimeFor, type DeliveryMode, type PushClass } from "./gate";
import { apnsConfigured, sendApns, type ApnsEnv, type ApnsPayload, type ApnsResult } from "./apns/client";
import { activeDevices, activeLiveActivityTokens, disableDevice, disableLiveActivityToken, setDeviceEnv, setLiveActivityTokenEnv } from "./devices.store";
import { MEAL_CHECK_KIND, mealCheckStartPayload, type MealCheckData } from "./mealCheck.content";

/**
 * The notification outbox (docs/notifications-plan.md §3).
 *
 *   trigger → queueNotification() → Notification row (status queued)
 *          → sendDue() sweep (every minute) → APNs → device(s) → row sent/failed
 *
 * Nothing else in the backend talks to APNs. Ollie's own work passes the gate
 * (gate.ts: digest, quiet hours, daily and weekly caps) on its way into the
 * table — a held row waits for the morning digest (digest.ts), which merges
 * everything held into one push. Messages from people only get the dedupe.
 *
 * `kind` is free text here (the catalogue is still open) — callers pass a
 * stable snake_case name; the enum arrives with the gate.
 */

export type QueueInput = {
  userId: string;
  kind: string;
  title: string;
  body: string;
  /** In-app path the tap opens, without scheme, e.g. "ollie?threadId=abc" or "mylabs". */
  route?: string | null;
  threadId?: string | null;
  /** Default: now. */
  scheduledFor?: Date;
  /** Same key already queued/sent today for this user → row is suppressed as a duplicate. */
  dedupeKey?: string | null;
  /**
   * Ollie's own work only (gate.ts AGENT_KINDS): `digest` holds the row for
   * the morning digest, `now` pushes it subject to quiet hours and the caps.
   * Default `now`. Ignored for every other kind.
   */
  mode?: DeliveryMode;
  /** Extra content for kinds that need it (a meal check: { slot, favoriteId }). */
  data?: Record<string, unknown> | null;
};

export type NotificationRow = Awaited<ReturnType<typeof prisma.notification.create>>;

/** Ollie's pushes of one class already out (or about to go) on that day and its week, in the person's own days. */
export async function agentPushCounts(userId: string, at: Date, timeZone: string, pushClass: PushClass = "note") {
  const local = moment(at).tz(timeZone);
  const rows = await prisma.notification.findMany({
    where: { userId, kind: { in: [...AGENT_KINDS] }, status: { in: ["queued", "sent"] }, scheduledFor: { gte: local.clone().startOf("isoWeek").toDate(), lt: local.clone().endOf("isoWeek").toDate() } },
    select: { scheduledFor: true, kind: true },
  });
  const mine = rows.filter((r) => classOf(r.kind) === pushClass);
  const day = local.format("YYYY-MM-DD");
  return { pushedThisWeek: mine.length, pushedToday: mine.filter((r) => moment(r.scheduledFor).tz(timeZone).format("YYYY-MM-DD") === day).length };
}

export async function queueNotification(input: QueueInput): Promise<NotificationRow> {
  let scheduledFor = input.scheduledFor ?? new Date();
  let status = "queued";
  let suppressedReason: string | null = null;
  const patient = await prisma.patient.findUnique({ where: { id: input.userId }, select: { timeZone: true } });
  const timeZone = safeTz(patient?.timeZone);
  // Ollie's own work goes through the gate; a person's message never does.
  if (isAgentKind(input.kind) && input.kind !== "digest") {
    const pushClass = classOf(input.kind);
    // Counted for the day it would go out: at 22:00 that is tomorrow 07:30.
    const goesAt = sendTimeFor(scheduledFor, timeZone).at;
    const verdict = decideDelivery({ mode: input.mode ?? "now", now: scheduledFor, timeZone, pushClass, ...(await agentPushCounts(input.userId, goesAt, timeZone, pushClass)) });
    status = verdict.status;
    scheduledFor = verdict.scheduledFor;
    suppressedReason = verdict.reason;
  }
  if (input.dedupeKey) {
    const dup = await prisma.notification.findFirst({
      where: {
        userId: input.userId,
        dedupeKey: input.dedupeKey,
        status: { in: ["queued", "sent", "held", "merged"] },
        // The person's own day, not UTC's (a 20:00 push in New York is tomorrow in UTC).
        createdAt: { gte: moment(scheduledFor).tz(timeZone).startOf("day").toDate() },
      },
      select: { id: true },
    });
    if (dup) {
      status = "suppressed";
      suppressedReason = "duplicate";
    }
  }
  return prisma.notification.create({
    data: {
      userId: input.userId,
      kind: input.kind,
      title: input.title,
      body: input.body,
      route: input.route ?? null,
      threadId: input.threadId ?? null,
      scheduledFor,
      dedupeKey: input.dedupeKey ?? null,
      status,
      suppressedReason,
      ...(input.data ? { data: input.data as object } : {}),
    },
  });
}

/** Injectable for tests; production uses the real HTTP/2 client. */
type Sender = typeof sendApns;
let sender: Sender = sendApns;
export const _setApnsSender = (s: Sender | null) => {
  sender = s ?? sendApns;
};

/**
 * The custom keys ride twice: at the top level (what any native reader sees)
 * and under `body`, because expo-notifications on iOS exposes
 * `userInfo["body"]` as `notification.request.content.data` for a REMOTE
 * push (EXNotificationSerializer.m) — the tap handler read nothing until
 * this was nested (found on the first phone test, Oct 7 2026).
 */
const payloadFor = (n: { id: string; kind: string; title: string; body: string; route: string | null; threadId: string | null }) => {
  const data = {
    notificationId: n.id,
    kind: n.kind,
    ...(n.route ? { route: n.route } : {}),
    ...(n.threadId ? { threadId: n.threadId } : {}),
  };
  return { aps: { alert: { title: n.title, body: n.body }, sound: "default", "thread-id": n.kind }, ...data, body: data };
};

const otherEnv = (e: string): ApnsEnv => (e === "sandbox" ? "production" : "sandbox");

type Attempt = { deviceToken: string; topic: string; payload: ApnsPayload; collapseId?: string; pushType?: "alert" | "liveactivity"; expiresInSeconds?: number };
type TokenHooks = { flipped: (env: ApnsEnv) => Promise<unknown>; dead: () => Promise<unknown> };
const deviceHooks = (id: string): TokenHooks => ({ flipped: (env) => setDeviceEnv(id, env), dead: () => disableDevice(id) });
const liveActivityHooks = (id: string): TokenHooks => ({ flipped: (env) => setLiveActivityTokenEnv(id, env), dead: () => disableLiveActivityToken(id) });

/** One token: send, flip environment once on BadDeviceToken, disable on a dead token. */
async function attempt(hooks: TokenHooks, env: ApnsEnv, base: Attempt): Promise<ApnsResult> {
  try {
    const first = await sender({ env, ...base });
    if (first.ok) return first;
    if (first.wrongEnv) {
      const flipped = otherEnv(env);
      const retry = await sender({ env: flipped, ...base });
      if (retry.ok) await hooks.flipped(flipped);
      else if (retry.wrongEnv) await hooks.dead(); // bad on both: the token is garbage
      return retry;
    }
    if (first.unregistered) await hooks.dead();
    return first;
  } catch (e) {
    return { ok: false, status: 0, reason: (e as Error).message, unregistered: false, wrongEnv: false };
  }
}

/**
 * Deliver one row to every active device of its user. A device whose token
 * fails with BadDeviceToken is retried once on the other environment and the
 * row remembers which one worked; 410 disables the device. The row is `sent`
 * if at least one device took it.
 */
export async function deliver(n: NotificationRow): Promise<{ sent: number; failed: number }> {
  if (!apnsConfigured()) {
    await prisma.notification.update({ where: { id: n.id }, data: { status: "failed", suppressedReason: "no_transport", error: "APNs not configured" } });
    return { sent: 0, failed: 0 };
  }
  if (n.kind === MEAL_CHECK_KIND) return deliverMealCheck(n);
  const devices = await activeDevices(n.userId);
  if (devices.length === 0) {
    await prisma.notification.update({ where: { id: n.id }, data: { status: "suppressed", suppressedReason: "no_device" } });
    return { sent: 0, failed: 0 };
  }
  let sent = 0;
  let failed = 0;
  let apnsId: string | null = null;
  const errors: string[] = [];
  for (const d of devices) {
    const base = { deviceToken: d.token, topic: d.bundleId, payload: payloadFor(n), collapseId: n.dedupeKey ?? undefined };
    const r = await attempt(deviceHooks(d.id), d.apnsEnv as ApnsEnv, base);
    if (r.ok) {
      sent += 1;
      apnsId = apnsId ?? r.apnsId ?? null;
    } else {
      failed += 1;
      errors.push(`${d.bundleId}/${d.apnsEnv}: ${r.status} ${r.reason}`);
    }
  }
  await prisma.notification.update({
    where: { id: n.id },
    data: sent > 0 ? { status: "sent", sentAt: new Date(), apnsId, error: errors.length ? errors.join("; ") : null } : { status: "failed", error: errors.join("; ") || "no delivery" },
  });
  return { sent, failed };
}

/**
 * The meal-check card (Nov 28 2026): not a notification but a Live Activity
 * the server starts on the lock screen ("push to start"), so its two buttons
 * show without a long press and "Something else" may start the microphone.
 * Only phones that sent a push-to-start token get one — there is no plain
 * notification fallback (an app without the card would get three bare
 * "Breakfast?" pushes a day).
 */
async function deliverMealCheck(n: NotificationRow): Promise<{ sent: number; failed: number }> {
  const tokens = await activeLiveActivityTokens(n.userId);
  if (tokens.length === 0) {
    await prisma.notification.update({ where: { id: n.id }, data: { status: "suppressed", suppressedReason: "no_live_activity_token" } });
    return { sent: 0, failed: 0 };
  }
  const payload = mealCheckStartPayload({ id: n.id, title: n.title, body: n.body, data: (n.data ?? {}) as MealCheckData });
  let sent = 0;
  let failed = 0;
  let apnsId: string | null = null;
  const errors: string[] = [];
  for (const t of tokens) {
    const r = await attempt(liveActivityHooks(t.id), t.apnsEnv as ApnsEnv, {
      deviceToken: t.token,
      topic: `${t.bundleId}.push-type.liveactivity`,
      payload,
      pushType: "liveactivity",
      // A breakfast card arriving at lunch is worse than none.
      expiresInSeconds: 30 * 60,
    });
    if (r.ok) {
      sent += 1;
      apnsId = apnsId ?? r.apnsId ?? null;
    } else {
      failed += 1;
      errors.push(`${t.bundleId}/${t.apnsEnv}: ${r.status} ${r.reason}`);
    }
  }
  await prisma.notification.update({
    where: { id: n.id },
    data: sent > 0 ? { status: "sent", sentAt: new Date(), apnsId, error: errors.length ? errors.join("; ") : null } : { status: "failed", error: errors.join("; ") || "no delivery" },
  });
  return { sent, failed };
}

/**
 * Close one meal-check card on one phone (APNs Live Activity "end" to the
 * card's own update token). A token APNs no longer knows means the card is
 * gone already — marked ended either way.
 */
export async function endLiveActivityCard(card: { id: string; token: string; bundleId: string; apnsEnv: string }, payload: ApnsPayload): Promise<ApnsResult> {
  const ended = () => prisma.liveActivityCard.update({ where: { id: card.id }, data: { endedAt: new Date() } });
  const r = await attempt(
    { flipped: (env) => prisma.liveActivityCard.update({ where: { id: card.id }, data: { apnsEnv: env } }), dead: ended },
    card.apnsEnv as ApnsEnv,
    { deviceToken: card.token, topic: `${card.bundleId}.push-type.liveactivity`, payload, pushType: "liveactivity", expiresInSeconds: 3600 },
  );
  if (r.ok) await ended();
  return r;
}

/** The sweep: deliver every queued row whose time has come. Oldest first, bounded per run. */
export async function sendDue(now = new Date(), limit = 200): Promise<{ picked: number; sent: number; failed: number }> {
  const due = await prisma.notification.findMany({ where: { status: "queued", scheduledFor: { lte: now } }, orderBy: { scheduledFor: "asc" }, take: limit });
  let sent = 0;
  let failed = 0;
  for (const n of due) {
    const r = await deliver(n);
    sent += r.sent;
    failed += r.failed;
  }
  return { picked: due.length, sent, failed };
}

/** Queue and deliver at once — for events that should not wait for the next sweep, and for the dev test route. */
export async function sendNow(input: QueueInput) {
  const row = await queueNotification(input);
  if (row.status !== "queued") return { row, sent: 0, failed: 0 };
  const r = await deliver(row);
  const fresh = await prisma.notification.findUnique({ where: { id: row.id } });
  return { row: fresh ?? row, ...r };
}

export const listNotifications = (userId: string, limit = 30) => prisma.notification.findMany({ where: { userId }, orderBy: { createdAt: "desc" }, take: limit });

export async function markOpened(userId: string, id: string) {
  const r = await prisma.notification.updateMany({ where: { id, userId, openedAt: null }, data: { openedAt: new Date() } });
  return r.count > 0;
}
