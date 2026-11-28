import moment from "moment-timezone";
import prisma from "../../utility/prismaClient";
import { safeTz } from "../agent/memory/dates";
import { getPreference } from "../agent/proactive/proactive.service";
import { inQuietHours } from "./gate";
import { sendNow } from "./notifications.service";
import { MEAL_CHECK_ACTIVE_DAYS, MEAL_CHECK_ACTIVITY, MEAL_CHECK_KIND, decideMealCheck, mealCheckContent, slotDueAt, type MealCheckDecision } from "./mealCheck.content";

/**
 * The meal-check runner, called by the hourly agent tick (Nov 28 2026). See
 * mealCheck.content.ts for the rules. Not Ollie's agent work — no model call,
 * no note in the app — so it is not in the gate's allowances: at most three a
 * day, one per meal, each only when that meal is missing, never in quiet hours.
 */

export type MealCheckOutcome = { patientId: string; decision: MealCheckDecision; sent?: number; status?: string };

/** "My usual breakfast": the saved meal holding that slot. */
const usualFor = (userId: string, slot: string) => prisma.favMeal.findFirst({ where: { userId, slot: slot as any }, select: { id: true } });

/** Meal types with at least one entry on the person's local day. DailyFood.date starts with the local day. */
async function loggedSlotsToday(userId: string, tz: string, now: Date): Promise<string[]> {
  const today = moment(now).tz(tz).format("YYYY-MM-DD");
  const days = await prisma.dailyFood.findMany({ where: { userId, date: { startsWith: today } }, select: { foodEntries: { select: { mealType: true } } } });
  return days.flatMap((d) => d.foodEntries.map((e) => (e.mealType ?? "").toUpperCase()));
}

export async function runMealCheckFor(patient: { id: string; timeZone: string | null }, now = new Date()): Promise<MealCheckOutcome> {
  const tz = safeTz(patient.timeZone);
  const local = moment(now).tz(tz);
  if (!slotDueAt(local.hour())) return { patientId: patient.id, decision: { due: false, reason: "no check this hour" } };
  const pref = await getPreference(patient.id);
  const decision = decideMealCheck({
    localHour: local.hour(),
    enabled: pref.proactiveEnabled && (pref.mealChecksEnabled ?? true),
    quiet: inQuietHours(local),
    loggedSlots: await loggedSlotsToday(patient.id, tz, now),
  });
  if (!decision.due) return { patientId: patient.id, decision };
  const content = mealCheckContent(decision.slot, await usualFor(patient.id, decision.slot));
  const r = await sendNow({
    userId: patient.id,
    kind: MEAL_CHECK_KIND,
    title: content.title,
    body: content.body,
    data: content.data,
    // One per meal per day, even if the tick runs twice.
    dedupeKey: `${MEAL_CHECK_KIND}:${decision.slot}`,
  });
  return { patientId: patient.id, decision, sent: r.sent, status: r.row.status };
}

/** Everyone whose phone can show the card and who logged food lately. */
export async function runMealChecksDue(now = new Date()): Promise<MealCheckOutcome[]> {
  const since = moment(now).subtract(MEAL_CHECK_ACTIVE_DAYS, "days").format("YYYY-MM-DD");
  const withCard = await prisma.patient.findMany({
    where: { subAccountOf: null, liveActivityTokens: { some: { disabledAt: null, activity: MEAL_CHECK_ACTIVITY } } },
    select: { id: true, timeZone: true },
  });
  if (!withCard.length) return [];
  // DailyFood has no relation to Patient: a second query for who logged lately.
  const logged = await prisma.dailyFood.findMany({
    where: { userId: { in: withCard.map((p) => p.id) }, date: { gte: since }, foodEntries: { some: {} } },
    select: { userId: true },
    distinct: ["userId"],
  });
  const active = new Set(logged.map((d) => d.userId));
  const patients = withCard.filter((p) => active.has(p.id));
  const out: MealCheckOutcome[] = [];
  for (const p of patients) {
    // Cheap hour filter first: most of the world is not at 10, 14 or 20 this tick.
    if (!slotDueAt(moment(now).tz(safeTz(p.timeZone)).hour())) continue;
    out.push(await runMealCheckFor(p, now).catch((e): MealCheckOutcome => ({ patientId: p.id, decision: { due: false, reason: `error: ${(e as Error).message}` } })));
  }
  return out;
}
