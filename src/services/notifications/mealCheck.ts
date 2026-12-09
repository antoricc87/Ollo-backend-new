import moment from "moment-timezone";
import prisma from "../../utility/prismaClient";
import { safeTz } from "../agent/memory/dates";
import { getPreference } from "../agent/proactive/proactive.service";
import { inQuietHours } from "./gate";
import { endLiveActivityCard, sendNow } from "./notifications.service";
import { guessEnv } from "./devices.store";
import { MEAL_CHECK_ACTIVE_DAYS, MEAL_CHECK_ACTIVITY, MEAL_CHECK_KIND, MEAL_CHECK_STALE_SECONDS, decideMealCheck, mealCheckContent, mealCheckEndPayload, pickUsuals, slotDueAt, type CardCloseReason, type CardUsual, type MealCheckDecision, type MealSlot } from "./mealCheck.content";

/**
 * The meal-check runner, called by the hourly agent tick (Nov 28 2026). See
 * mealCheck.content.ts for the rules. Not Ollie's agent work — no model call,
 * no note in the app — so it is not in the gate's allowances: at most three a
 * day, one per meal, each only when that meal is missing, never in quiet hours.
 */

export type MealCheckOutcome = { patientId: string; decision: MealCheckDecision; sent?: number; status?: string };

/** The saved meals the card offers for this meal (see pickUsuals). kcal = the ingredients' sum, what a log writes. */
async function usualsFor(userId: string, slot: MealSlot): Promise<CardUsual[]> {
  const saved = await prisma.favMeal.findMany({
    where: { userId, OR: [{ slot: slot as any }, { mealType: slot as any }], ingredients: { some: {} } },
    select: { id: true, description: true, slot: true, mealType: true, useCount: true, lastUsedAt: true, calories: true, ingredients: { select: { calories: true } } },
  });
  return pickUsuals(
    slot,
    saved.map((f) => ({ ...f, slot: f.slot as string | null, mealType: f.mealType as string, kcal: f.ingredients.length ? f.ingredients.reduce((a, i) => a + (i.calories ?? 0), 0) : f.calories }))
  );
}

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
  // One card at a time: an unanswered earlier card leaves when the next meal's comes.
  await closeCards({ userId: patient.id }, "next_meal");
  const content = mealCheckContent(decision.slot, await usualsFor(patient.id, decision.slot));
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
  // Unanswered for two hours: off the lock screen (everyone, not just this hour's).
  await closeCards({ createdAt: { lt: new Date(now.getTime() - MEAL_CHECK_STALE_SECONDS * 1000) } }, "stale").catch((e) => console.warn("[meal-check] stale close failed", (e as Error).message));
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

/* ------------------------- the card on each phone ------------------------- */

/**
 * The phone reports the update token of a card the server started (the card
 * carries the meal check's id as `checkId`). Only the owner's own meal check.
 */
export async function registerCard(userId: string, checkId: string, input: { token: string; bundleId: string }) {
  const check = await prisma.notification.findFirst({ where: { id: checkId, userId, kind: MEAL_CHECK_KIND }, select: { id: true } });
  if (!check) return null;
  const token = input.token.trim().toLowerCase();
  return prisma.liveActivityCard.upsert({
    where: { token },
    create: { notificationId: check.id, userId, token, bundleId: input.bundleId, apnsEnv: guessEnv(input.bundleId) },
    update: { notificationId: check.id, userId, bundleId: input.bundleId, endedAt: null },
  });
}

/** Close every open card matching `where` (one end push each). Returns how many were closed. */
export async function closeCards(where: { userId?: string; createdAt?: { lt: Date }; slots?: string[] }, reason: CardCloseReason): Promise<number> {
  const open = await prisma.liveActivityCard.findMany({
    where: {
      endedAt: null,
      ...(where.userId ? { userId: where.userId } : {}),
      ...(where.createdAt ? { createdAt: where.createdAt } : {}),
      ...(where.slots ? { notification: { OR: where.slots.map((slot) => ({ data: { path: ["slot"], equals: slot } })) } } : {}),
    },
    take: 500,
  });
  let closed = 0;
  for (const card of open) {
    const r = await endLiveActivityCard(card, mealCheckEndPayload(reason));
    if (r.ok) closed += 1;
    else console.warn(`[meal-check] close ${card.id} (${reason}) failed: ${r.status} ${r.reason}`);
  }
  return closed;
}

/**
 * A meal got logged — in the app, through Ollie, from the widget, or with the
 * card's own buttons: today's card for that meal goes away. Called by
 * CaloriesService.createFoodEntry, the one place food entries are written.
 */
export async function closeCardsForLoggedMeals(userId: string, mealTypes: (string | null | undefined)[], date: unknown, timeZone: string | null | undefined): Promise<number> {
  const tz = safeTz(timeZone ?? null);
  if (moment(date as any).tz(tz).format("YYYY-MM-DD") !== moment().tz(tz).format("YYYY-MM-DD")) return 0;
  const slots = [...new Set(mealTypes.map((m) => (m ?? "").toUpperCase()).filter((m) => m === "BREAKFAST" || m === "LUNCH" || m === "DINNER"))];
  if (!slots.length) return 0;
  return closeCards({ userId, slots }, "logged");
}
