/**
 * SEAM EVENTS (Phase 1) — the outbox of events for the clinician service.
 *
 * Every event is a `SeamEvent` row first (ids and enums only: no names,
 * symptoms or free text). Two ways out:
 *   - the feed  `GET /api/seam/events?after=<seq>` (always works);
 *   - the webhook: each row is POSTed, signed, to
 *     `${CLINICIAN_SERVICE_URL}/api/seam-events`, retried with exponential
 *     backoff (5 s doubling, cap 10 min, max 20 attempts). Without
 *     CLINICIAN_SERVICE_URL or SEAM_WEBHOOK_SECRET nothing is delivered.
 * Contract: Ollo-Clinician-Service/docs/phase1-seam-contract.md (EVENTS, WEBHOOK).
 */
import { createHmac } from "crypto";
import type { Prisma, PrismaClient, SeamEvent } from "@prisma/client";
import prisma from "../../../utility/prismaClient";

export type SeamEventType = "consult.requested" | "consult.claimed" | "consult.status" | "careteam.primary_changed" | "consult.message";

type Tx = Prisma.TransactionClient | PrismaClient;

export const BACKOFF_START_MS = 5_000;
export const BACKOFF_CAP_MS = 10 * 60_000;
export const MAX_ATTEMPTS = 20;
const SWEEP_MS = 5_000;
const BATCH = 50;

/** Append one event. Pass the transaction client when the change it describes is in one. */
export const emitSeamEvent = (type: SeamEventType, data: Record<string, string | null>, tx: Tx = prisma) =>
  tx.seamEvent.create({ data: { type, data } });

/** The wire shape (contract: SeamEvent = {id, seq, type, occurredAt, data}). */
export const toWire = (e: Pick<SeamEvent, "id" | "seq" | "type" | "occurredAt" | "data">) => ({
  id: e.id,
  seq: e.seq,
  type: e.type,
  occurredAt: e.occurredAt.toISOString(),
  data: e.data,
});

/** Feed #11: events after `after`, oldest first. lastSeq = the last one returned (or `after` when none). */
export const feed = async (after: number, limit: number) => {
  const rows = await prisma.seamEvent.findMany({ where: { seq: { gt: after } }, orderBy: { seq: "asc" }, take: limit });
  return { events: rows.map(toWire), lastSeq: rows.length ? rows[rows.length - 1].seq : after };
};

/** `t=<unix seconds>,v1=<hex HMAC-SHA256 over "<t>.<raw body>">` — the receiver checks it within 300 s. */
export const signPayload = (raw: string, secret: string, t = Math.floor(Date.now() / 1000)) =>
  `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex")}`;

/** Delay before attempt n+1, after n failed attempts (n ≥ 1): 5 s, 10 s, 20 s … capped at 10 min. */
export const backoffMs = (failedAttempts: number) => Math.min(BACKOFF_CAP_MS, BACKOFF_START_MS * 2 ** Math.max(0, failedAttempts - 1));

const webhookConfig = () => {
  const url = (process.env.CLINICIAN_SERVICE_URL ?? "").trim().replace(/\/+$/, "");
  const secret = (process.env.SEAM_WEBHOOK_SECRET ?? "").trim();
  if (!url || secret.length < 32) return null;
  return { url: `${url}/api/seam-events`, secret };
};

/** POST one event. Resolves true on 2xx. */
const post = async (e: SeamEvent, cfg: { url: string; secret: string }) => {
  const body = JSON.stringify(toWire(e));
  const res = await fetch(cfg.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Seam-Event-Id": e.id, "X-Seam-Signature": signPayload(body, cfg.secret) },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  if (res.ok) return { ok: true as const };
  return { ok: false as const, error: `HTTP ${res.status}` };
};

/**
 * Deliver what is due, oldest first. Each row is claimed by pushing its
 * nextAttemptAt forward before the POST, so two instances never send the same
 * row at the same moment (the receiver dedupes by id anyway).
 */
export const deliverDue = async (now = new Date()) => {
  const cfg = webhookConfig();
  if (!cfg) return { configured: false, sent: 0, failed: 0 };
  const due = await prisma.seamEvent.findMany({
    where: { deliveredAt: null, attempts: { lt: MAX_ATTEMPTS }, nextAttemptAt: { lte: now } },
    orderBy: { seq: "asc" },
    take: BATCH,
  });
  let sent = 0;
  let failed = 0;
  for (const e of due) {
    const attempts = e.attempts + 1;
    const lease = await prisma.seamEvent.updateMany({
      where: { id: e.id, deliveredAt: null, attempts: e.attempts },
      data: { attempts, nextAttemptAt: new Date(now.getTime() + backoffMs(attempts)) },
    });
    if (!lease.count) continue; // another instance took it
    let result: { ok: boolean; error?: string };
    try {
      result = await post(e, cfg);
    } catch (err) {
      result = { ok: false, error: (err as Error)?.message ?? String(err) };
    }
    if (result.ok) {
      await prisma.seamEvent.update({ where: { id: e.id }, data: { deliveredAt: new Date(), lastError: null } });
      sent++;
    } else {
      await prisma.seamEvent.update({ where: { id: e.id }, data: { lastError: (result.error ?? "failed").slice(0, 300) } });
      failed++;
      if (attempts >= MAX_ATTEMPTS) console.warn(`[seam] webhook gave up on event seq ${e.seq} (${e.type}) after ${attempts} attempts; the feed still has it`);
    }
  }
  return { configured: true, sent, failed };
};

let timer: NodeJS.Timeout | null = null;
let running = false;

/** In-process sweep every 5 s. Idempotent; started at boot. */
export const startSeamWebhookSender = () => {
  if (timer) return;
  if (!webhookConfig()) {
    console.log("[seam] webhook sender off (CLINICIAN_SERVICE_URL or SEAM_WEBHOOK_SECRET unset); the event feed still works");
  }
  timer = setInterval(() => {
    if (running) return;
    running = true;
    deliverDue()
      .catch((e) => console.warn("[seam] webhook sweep failed", (e as Error)?.message))
      .finally(() => {
        running = false;
      });
  }, SWEEP_MS);
  timer.unref?.();
};

/** Wake the sender now (after an emit) instead of waiting for the next sweep. Best effort. */
export const kickSeamWebhookSender = () => {
  if (running || !webhookConfig()) return;
  running = true;
  deliverDue()
    .catch((e) => console.warn("[seam] webhook send failed", (e as Error)?.message))
    .finally(() => {
      running = false;
    });
};
