import type { ApnsPayload } from "./apns/client";

/**
 * THE MEAL CHECK — what the card says and when it is due (Nov 28 2026).
 *
 * His rulings: when breakfast, lunch or dinner isn't logged, a lock-screen
 * card asks "Breakfast?" with two answers visible at once — "Yes, the usual"
 * (logs the saved usual meal, no model call) and "Something else" (records
 * what they ate by voice). No "Skipped": ignoring it is the answer. On by
 * default. The lock screen never names the dish: "Your usual breakfast".
 *
 * It is a Live Activity, not a notification: a notification's buttons need a
 * long press, and iOS refuses the microphone from a notification button in
 * the background (spike, Nov 28 2026). Pure: the runner (mealCheck.ts) reads
 * the data, this decides.
 */

export const MEAL_CHECK_KIND = "meal_check";

export type MealSlot = "BREAKFAST" | "LUNCH" | "DINNER";

/**
 * Local hour each check runs (the agent tick is hourly). Late enough that the
 * meal is normally over, early enough that it is still remembered. Dinner at
 * 20:00 stays clear of quiet hours (21:30).
 */
export const MEAL_CHECK_HOURS: { slot: MealSlot; hour: number }[] = [
  { slot: "BREAKFAST", hour: 10 },
  { slot: "LUNCH", hour: 14 },
  { slot: "DINNER", hour: 20 },
];

/** How long the card stays fresh on the lock screen; the hourly tick closes it after this. */
export const MEAL_CHECK_STALE_SECONDS = 2 * 3600;

/** Only people who logged food at least once in this many days get checks — the card helps someone who logs and forgets, not someone who never started. */
export const MEAL_CHECK_ACTIVE_DAYS = 14;

/** The ActivityAttributes type the app declares for the card and the voice log. */
export const MEAL_CHECK_ACTIVITY = "VoiceLogAttributes";

const WORD: Record<MealSlot, string> = { BREAKFAST: "breakfast", LUNCH: "lunch", DINNER: "dinner" };

/** The slot whose check runs at this local hour, if any. */
export const slotDueAt = (localHour: number): MealSlot | null => MEAL_CHECK_HOURS.find((c) => c.hour === localHour)?.slot ?? null;

export type MealCheckDecision = { due: true; slot: MealSlot } | { due: false; reason: string };

/**
 * Pure verdict for one person at one tick. `loggedSlots` are the meal types
 * already logged today (any entry counts — a partial breakfast is still a
 * logged breakfast).
 */
export const decideMealCheck = (input: { localHour: number; enabled: boolean; quiet: boolean; loggedSlots: Iterable<string> }): MealCheckDecision => {
  const slot = slotDueAt(input.localHour);
  if (!slot) return { due: false, reason: "no check this hour" };
  if (!input.enabled) return { due: false, reason: "turned off" };
  if (input.quiet) return { due: false, reason: "quiet hours" };
  if (new Set(input.loggedSlots).has(slot)) return { due: false, reason: `${WORD[slot]} already logged` };
  return { due: true, slot };
};

export type MealCheckData = { slot?: MealSlot; favoriteId?: string | null };

/** Title and line on the card. With a saved usual, it offers it; without one, the card has only "Something else". */
export const mealCheckContent = (slot: MealSlot, usual: { id: string } | null) => {
  const word = WORD[slot];
  return {
    title: `${word[0].toUpperCase()}${word.slice(1)}?`,
    body: usual ? `Your usual ${word}` : "Tell Ollie what you had",
    data: { slot, favoriteId: usual?.id ?? null } as MealCheckData,
  };
};

/**
 * The APNs push-to-start payload. `attributes` and `content-state` must decode
 * as the app's VoiceLogAttributes / ContentState (Swift Codable: keys match,
 * optional fields may be absent). The alert makes it arrive like a
 * notification (sound, screen lights) the first time.
 */
export const mealCheckStartPayload = (n: { id?: string; title: string; body: string; data: MealCheckData }, nowSeconds = Math.floor(Date.now() / 1000)): ApnsPayload => ({
  aps: {
    timestamp: nowSeconds,
    event: "start",
    "attributes-type": MEAL_CHECK_ACTIVITY,
    attributes: {
      source: "meal check",
      ...(n.data.slot ? { meal: n.data.slot } : {}),
      ...(n.data.favoriteId ? { favoriteId: n.data.favoriteId } : {}),
      // The phone sends the card's own update token back under this id, so the server can close it.
      ...(n.id ? { checkId: n.id } : {}),
    },
    "content-state": { phase: "ask", title: n.title, detail: n.body },
    "stale-date": nowSeconds + MEAL_CHECK_STALE_SECONDS,
    alert: { title: n.title, body: n.body },
    sound: "default",
  },
});

/** Why the server closes a card — the card's last line, if it is seen at all (it is dismissed at once). */
export type CardCloseReason = "logged" | "next_meal" | "stale";

/** APNs Live Activity "end": the card leaves the lock screen now. */
export const mealCheckEndPayload = (reason: CardCloseReason, nowSeconds = Math.floor(Date.now() / 1000)): ApnsPayload => ({
  aps: {
    timestamp: nowSeconds,
    event: "end",
    "content-state": { phase: "done", detail: reason === "logged" ? "Logged" : "No answer" },
    "dismissal-date": nowSeconds,
  },
});
