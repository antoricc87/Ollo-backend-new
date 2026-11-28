import moment from "moment-timezone";
import prisma from "../../../utility/prismaClient";
import { queueNotification } from "../../notifications/notifications.service";
import { SINGLE_LINES, type DeliveryMode } from "../../notifications/gate";
import { ProactiveKind, runProactiveCollect } from "../agent.service";
import { audit } from "../memory/audit";
import { isoWeekRange, safeTz } from "../memory/dates";
import { lastSavedWeek } from "../../workouts/model/plan.model";
import type { Yardstick } from "../../signals/domain/types";

/**
 * Proactive runs: the same agent, opened by a job instead of a message.
 *   weekly_review  Sunday evening (was Monday 08:00) — the week that is ending
 *                  vs the plan, in the same thread and push as plan_week
 *   signal         a detector cleared its bar (services/signals) — explain it
 *   watch_out      event-driven — a new lab report changed something on record
 *                  (services/signals/labs.service decides; was "every upload")
 *   plan_week      Sunday evening — lay out next week's training (a draft card)
 *
 * `daily_checkin` was retired on 2026-09-25 (ruling): it ran on the clock, so
 * it had to say something every day whether or not anything had happened.
 * Signals replace it. `AgentPreference.dailyCheckinHour` / `lastDailyCheckinAt`
 * are left on the table on purpose — dropping columns on Railway is a
 * destructive migration for no gain.
 * Each run creates (or reuses) a PROACTIVE thread and pushes a notification
 * that deep-links to it. Eligibility is decided here, not in the worker.
 */

/** Sunday 18:00 local: the week in review and next week's plan, one thread, one push (Nov 20 2026, his ruling). */
export const WEEK_WRAP_HOUR = 18;
/** Local hour the signal scan runs — morning, after the night's data has synced. */
export const SIGNAL_SCAN_HOUR = 9;
export const PLAN_WEEK_HOUR = WEEK_WRAP_HOUR; // local, Sunday
const INACTIVE_AFTER_DAYS = 14;

export type Preference = {
  proactiveEnabled: boolean;
  /** Retired with `daily_checkin` (2026-09-25); the column stays, unread. */
  dailyCheckinHour: number | null;
  weeklyReviewEnabled: boolean;
  watchOutsEnabled: boolean;
  planWeekEnabled: boolean;
  /** The missed-meal card (Nov 28 2026). On by default. */
  mealChecksEnabled: boolean;
  lastDailyCheckinAt: Date | null;
  lastWeeklyReviewAt: Date | null;
  lastPlanWeekAt: Date | null;
};

export const DEFAULT_PREFERENCE: Preference = {
  proactiveEnabled: true,
  dailyCheckinHour: null,
  weeklyReviewEnabled: true,
  watchOutsEnabled: true,
  planWeekEnabled: true,
  mealChecksEnabled: true,
  lastDailyCheckinAt: null,
  lastWeeklyReviewAt: null,
  lastPlanWeekAt: null,
};

export const getPreference = async (patientId: string): Promise<Preference> =>
  (await prisma.agentPreference.findUnique({ where: { patientId } })) ?? DEFAULT_PREFERENCE;

export const setPreference = (patientId: string, patch: Partial<Pick<Preference, "proactiveEnabled" | "weeklyReviewEnabled" | "watchOutsEnabled" | "planWeekEnabled" | "mealChecksEnabled">>) =>
  prisma.agentPreference.upsert({ where: { patientId }, create: { patientId, ...patch }, update: patch });

/** Logged anything in the last N days? Keeps jobs from nagging dormant accounts. */
const recentlyActive = async (patientId: string) => {
  const since = moment().subtract(INACTIVE_AFTER_DAYS, "days").format("YYYY-MM-DD");
  const [food, threads] = await Promise.all([
    prisma.dailyFood.count({ where: { userId: patientId, date: { gte: since } } }),
    prisma.agentThread.count({ where: { patientId, source: "CHAT", lastMessageAt: { gte: new Date(since) } } }),
  ]);
  return food > 0 || threads > 0;
};

/* ------------------------------- instructions ---------------------------- */

/** The week being reviewed: on Sunday the one ending today, otherwise the last finished one. */
const reviewWeek = (tz: string) => {
  const now = moment().tz(tz);
  return isoWeekRange(tz, now.isoWeekday() === 7 ? now : now.clone().subtract(1, "week"));
};

const weeklyInstruction = (tz: string) => {
  const week = reviewWeek(tz);
  return `[Weekly review for the week ${week.start} → ${week.end}. First call get_week_review with weekOf=${week.start}: it returns that week against the one before, row by row, and shows the review card. Only if you need detail the card does not carry, call get_nutrition_summary or get_workouts for that exact range (from=${week.start}, to=${week.end}). If they have a plan with targets, compare against them, and if a target should change call update_plan_targets with the full new target list; with no plan, just say how the week went. Short: the card carries the numbers — at most three sentences around it.]`;
};

/**
 * Next week starts from the last week they CHOSE (Oct 18 2026): with nothing
 * logged this week, the run designed "three full-body sessions" — back squats,
 * Mon/Wed/Sat, 35 min — for someone whose last saved week was a 60-minute
 * Mon/Wed/Thu back-recovery week. Its request, days and length are handed
 * over verbatim; the check-in on record is applied by the tool itself.
 */
const planWeekInstruction = async (patientId: string, tz: string) => {
  const thisWeek = isoWeekRange(tz, moment().tz(tz));
  const nextMonday = thisWeek.next;
  const last = await lastSavedWeek(patientId).catch(() => null);
  const days = last?.days.length ? last.days.map((d) => d.charAt(0).toUpperCase() + d.slice(1)).join(", ") : null;
  const carry = last
    ? ` Their last saved week, "${last.title}", was asked for as: "${last.request ?? "(no words saved)"}"${days ? `, trained ${days}` : ""}${last.sessionMinutes ? `, ${last.sessionMinutes} min a session` : ""}. Start from it: pass request="${[last.request, days ? `Train on ${days}.` : null].filter(Boolean).join(" ").replace(/"/g, "'")}"${last.sessionMinutes ? ` and sessionMinutes=${last.sessionMinutes}` : ""}, and change only what this week's sessions give a reason to change.`
    : "";
  return `[Sunday planning for the week starting ${nextMonday}. First call get_workouts with status=all from=${thisWeek.start} to=${thisWeek.end} to see what was planned and done this week. Then call generate_workout_plan with startDate=${nextMonday}, days=7 (sessionsPerWeek from the plan target; keep what worked, adjust what was missed).${carry} If nothing was planned or recorded this week, say nothing about it — unrecorded is not the same as not done. Present the split in a few lines and say the card has Save. Do NOT call save_workout_plan.]`;
};

/**
 * A signal's instruction carries the detector's finding verbatim. The agent is
 * explaining a result, not looking for one — so the numbers are handed to it
 * rather than left to a tool call that might return something else.
 */
/** A fixed rule (the same for everyone) is NOT handed over: shown a "3", the
 *  model wrote "you typically go about 3 days between logs", and told it was a
 *  rule it explained the rule. What it cannot see it cannot misdescribe. */
const yardstick = (against: Yardstick, baseline: unknown) =>
  against === "usual"
    ? ` Their own usual: ${JSON.stringify(baseline)}.`
    : against === "plan"
      ? ` Their plan's target (a target, not what they usually do): ${JSON.stringify(baseline)}.`
      : "";

export const signalInstruction = (finding: { detectorKey: string; label: string; severity: number; evidence: unknown; baseline: unknown; against: Yardstick }) =>
  `[A signal fired: ${finding.detectorKey} — ${finding.label}. Evidence: ${JSON.stringify(finding.evidence)}.${yardstick(finding.against, finding.baseline)} Explain THIS and nothing else. Do not call tools to look for other findings.]`;

/**
 * FOLLOW-UPS on a signal already explained (Nov 16 2026). They are written
 * into the ORIGINAL note's thread, so the model sees what it said before and
 * the person reads one conversation per signal. Each is said once.
 *   still_going    a week on and still firing → say so, offer a check-in
 *   back_to_usual  closed on fresh data → say so; never why, never "you're fine"
 */
export const stillGoingInstruction = (f: { title: string; line: string; since: string; days: number; evidence: unknown; baseline: unknown; against: Yardstick }) =>
  `[FOLLOW-UP — still going. Earlier in this conversation you explained this signal: "${f.title}". It started ${f.since} and is still there today, ${f.days} days on: ${f.line}. Latest evidence: ${JSON.stringify(f.evidence)}.${yardstick(f.against, f.baseline)} Say in one or two sentences that it is still there, in their numbers. Then offer ONE thing: a check-in about how they are feeling — if they want it, they only have to tell you how they feel and you will open it (start_checkin with their words when they do). Do not open it now. No new advice, no reason why. Under 70 words. End with that offer as the question.]`;

export const backToUsualInstruction = (f: { title: string; since: string; until: string; against: Yardstick }) =>
  `[FOLLOW-UP — back ${f.against === "usual" ? "to their usual" : "inside the bar"}. Earlier in this conversation you explained this signal: "${f.title}" (first seen ${f.since}). New data since ${f.until} no longer shows it. Say that in one or two sentences. Never say why it passed, never say it means they are fine or healthy, no advice. Under 50 words. No question.]`;

/**
 * A lab delta brings the rows that changed, with the previous value for each.
 * The old version said "use get_labs flaggedOnly" — that tool reads the merged
 * picture across EVERY report, so the note kept reciting values flagged years
 * ago. Now the model gets exactly this report's news and nothing to go fetch.
 */
export const labsInstruction = (finding: { label: string; evidence: unknown; baseline: unknown }) =>
  `[A new lab report changed something on record: ${finding.label}. The rows that changed, each with its previous value: ${JSON.stringify(finding.evidence)}. Prior reports: ${JSON.stringify(finding.baseline)}. Explain THESE rows and nothing else. Do not call get_labs — older values outside the range that this report did not change are not news.]`;

/* ------------------------------- run + notify ---------------------------- */

const TITLES: Record<ProactiveKind, string> = {
  weekly_review: "Your weekly review",
  signal: "Something changed",
  watch_out: "Something new in your labs",
  plan_week: "Next week's training",
  missed_session: "This week, adjusted",
  lighter_today: "A lighter option for today",
};

/**
 * How each kind's work is announced (ruling Oct 16 2026, the digest): most
 * wait for the morning digest; a push of its own only for work that would be
 * stale by then. The gate still applies quiet hours and the caps to those.
 */
export const DELIVERY: Record<ProactiveKind, DeliveryMode> = {
  weekly_review: "digest",
  signal: "digest",
  missed_session: "digest",
  plan_week: "now", // Sunday evening — the week starts before the next digest
  watch_out: "now", // they just uploaded the report
  lighter_today: "now", // today's session is today
};

export async function runProactiveFor(patientId: string, kind: ProactiveKind, opts: { notify?: boolean; threadId?: string | null; instruction?: string; title?: string; pushBody?: string } = {}) {
  const patient = await prisma.patient.findUnique({ where: { id: patientId }, select: { timeZone: true, firstName: true } });
  if (!patient) return { skipped: "no patient" as const };
  const tz = safeTz(patient.timeZone);
  // A signal brings its own instruction (the detector's finding); the scheduled
  // kinds write theirs from the calendar.
  const instruction =
    opts.instruction ?? (kind === "weekly_review" ? weeklyInstruction(tz) : kind === "plan_week" ? await planWeekInstruction(patientId, tz) : null);
  if (!instruction) throw new Error(`proactive ${kind} needs an instruction — the finding is written by code, never looked for by the model`);
  const title = opts.title ?? (kind === "weekly_review" ? `Your week · ${reviewWeek(tz).start}` : TITLES[kind]);

  const r = await runProactiveCollect({ patientId, kind, title, instruction, threadId: opts.threadId ?? null });
  const stamp = kind === "weekly_review" ? { lastWeeklyReviewAt: new Date() } : kind === "plan_week" ? { lastPlanWeekAt: new Date() } : {};
  if (Object.keys(stamp).length)
    await prisma.agentPreference.upsert({ where: { patientId }, create: { patientId, ...stamp }, update: stamp });
  if (!r.done) {
    void audit(patientId, "error", { threadId: r.threadId, payload: { stage: "proactive", kind, error: r.error } });
    return { skipped: "failed" as const, threadId: r.threadId, error: r.error };
  }

  // The push is a row in the notification outbox; the gate (notifications/gate.ts)
  // holds it for the morning digest or lets it through. The words name the work
  // done, never the finding, so no health detail reaches a lock screen.
  let notified = false;
  if (opts.notify !== false) {
    try {
      const row = await queueNotification({
        userId: patientId,
        kind,
        title: "Ollie",
        body: opts.pushBody ?? SINGLE_LINES[kind] ?? TITLES[kind],
        route: r.threadId ? `ollie?threadId=${r.threadId}` : "ollie",
        threadId: r.threadId ?? null,
        dedupeKey: `${kind}:${r.threadId ?? "none"}`,
        mode: DELIVERY[kind],
      });
      notified = row.status === "queued" || row.status === "held";
    } catch (e) {
      console.error("proactive notify failed", e);
    }
  }
  return { threadId: r.threadId, messageId: r.done.messageId, text: r.done.text, cards: r.done.cards, notified };
}

/* ------------------------------- eligibility ----------------------------- */

/**
 * Patients whose LOCAL clock is at the given hour right now and who are due.
 * Called once per UTC hour by the worker; cheap enough to scan all patients.
 */
export type ScheduledKind = "weekly_review" | "plan_week";

export async function duePatients(kind: ScheduledKind, now = new Date()) {
  const patients = await prisma.patient.findMany({
    where: { subAccountOf: null, onBoardingComplete: true },
    select: { id: true, timeZone: true, agentPreference: true, trainingProfile: { select: { patientId: true } }, workoutPlans: { where: { status: { in: ["ACTIVE", "COMPLETED", "REPLACED"] } }, select: { id: true }, take: 1 }, healthPlans: { where: { status: "ACTIVE" }, select: { id: true }, take: 1 } },
  });
  const due: string[] = [];
  for (const p of patients) {
    const pref: Preference = p.agentPreference ?? DEFAULT_PREFERENCE;
    if (!pref.proactiveEnabled) continue;
    const local = moment(now).tz(safeTz(p.timeZone));
    if (kind === "weekly_review") {
      // Everyone active gets their week back — a health plan was required and
      // nobody without one ever got a review (Nov 20 2026). The card says what
      // was not recorded instead of judging it.
      if (!pref.weeklyReviewEnabled || local.isoWeekday() !== 7 || local.hour() !== WEEK_WRAP_HOUR) continue;
      if (pref.lastWeeklyReviewAt && moment(pref.lastWeeklyReviewAt).isAfter(local.clone().startOf("isoWeek"))) continue;
    } else if (kind === "plan_week") {
      // Sunday evening, for people who train with Ollie: a saved week, a training profile, or a plan with an exercise target.
      if (!pref.planWeekEnabled || local.isoWeekday() !== 7 || local.hour() !== PLAN_WEEK_HOUR) continue;
      if (!p.workoutPlans.length && !p.trainingProfile && !p.healthPlans.length) continue;
      if (pref.lastPlanWeekAt && moment(pref.lastPlanWeekAt).isAfter(local.clone().startOf("isoWeek"))) continue;
    }
    if (!(await recentlyActive(p.id))) continue;
    due.push(p.id);
  }
  return due;
}

/** The Sunday push, by what was made. Names the work, never a number. */
export const weekWrapLine = (review: boolean, plan: boolean) =>
  review && plan ? "Your week in review, and next week's plan" : review ? "Your week in review is ready" : SINGLE_LINES.plan_week;

/**
 * SUNDAY 18:00 — the week in review and next week's plan in ONE thread with
 * ONE push (Nov 20 2026, his ruling: a weekly overview without the flood).
 * The review runs first so the plan run sees it; either can run alone
 * (review switched off, or no training with Ollie). Sequential, one model at
 * a time, like every scheduled run.
 */
export async function runWeekWrapDue(now = new Date()) {
  const reviewIds = await duePatients("weekly_review", now);
  const planIds = await duePatients("plan_week", now);
  const ids = [...new Set([...reviewIds, ...planIds])];
  const results: { patientId: string; review: boolean; plan: boolean; notified: boolean }[] = [];
  for (const patientId of ids) {
    let threadId: string | null = null;
    let review = false;
    let plan = false;
    try {
      if (reviewIds.includes(patientId)) {
        const r = await runProactiveFor(patientId, "weekly_review", { notify: false });
        review = !("skipped" in r);
        threadId = r.threadId ?? null;
      }
      if (planIds.includes(patientId)) {
        const r = await runProactiveFor(patientId, "plan_week", { notify: false, threadId });
        plan = !("skipped" in r);
        threadId = threadId ?? r.threadId ?? null;
      }
    } catch (e) {
      console.error(`week wrap failed for ${patientId}`, e);
    }
    let notified = false;
    if (review || plan) {
      const row = await queueNotification({
        userId: patientId,
        kind: "plan_week",
        title: "Ollie",
        body: weekWrapLine(review, plan),
        route: threadId ? `ollie?threadId=${threadId}` : "ollie",
        threadId,
        dedupeKey: `week_wrap:${threadId ?? patientId}`,
        mode: "now",
      }).catch((e) => (console.error("week wrap notify failed", e), null));
      notified = row?.status === "queued";
    }
    results.push({ patientId, review, plan, notified });
  }
  return results;
}

/** Run every due patient for this hour, sequentially (one model at a time). */
export async function runDue(kind: ScheduledKind) {
  const ids = await duePatients(kind);
  const results: { patientId: string; ok: boolean }[] = [];
  for (const patientId of ids) {
    try {
      const r = await runProactiveFor(patientId, kind);
      results.push({ patientId, ok: !("skipped" in r) });
    } catch (e) {
      console.error(`proactive ${kind} failed for ${patientId}`, e);
      results.push({ patientId, ok: false });
    }
  }
  return results;
}
