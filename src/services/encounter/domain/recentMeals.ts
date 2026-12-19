import moment from "moment-timezone";
import { findAllergen } from "../../../utils/allergens";
import { findHiddenSource } from "../../../utils/hiddenAllergens";

/**
 * Recent meals for the clinician's differential (Dec 19 2026). The meals the
 * patient logged in the 24 h before the check-in started, each with any match
 * against their allergies (record + nutrition food allergies). Food data only.
 *
 * Exposed on the clinician handout as its own field (`recentMeals`), never as
 * handout lines: the check-in summary does not show meals, and the check-in
 * does not ask about them. Certainty:
 *  - "listed"   — a logged ingredient names the allergen ("150 g peanuts");
 *  - "possible" — the dish often contains it (hiddenAllergens.ts), or only the
 *                 free-text description names it. Never worded as "contains".
 * Pure — tests in tests/encounter/recentMeals.test.ts.
 */

/** `what` — the ingredient to ask about ("peanuts or peanut sauce"), for a "possible" match. */
export type AllergenMatch = { allergy: string; term: string; certainty: "listed" | "possible"; note: string; what: string };
export type RecentMeal = {
  at: string;
  /** "19:10" in the patient's time zone. */
  localTime: string;
  /** True when only the day and meal type were known (the time is the meal's usual hour). */
  timeApprox: boolean;
  mealType: string | null;
  description: string;
  ingredients: string[];
  hoursBeforeCheckIn: number;
  allergenMatches: AllergenMatch[];
};

export type LoggedEntry = { description: string; mealType: string | null; createdAt: string | null; day: string; ingredients: string[] };

export const WINDOW_HOURS = 24;
const DEFAULT_TIME: Record<string, [number, number]> = { BREAKFAST: [8, 0], LUNCH: [13, 0], SNACK: [16, 0], DINNER: [19, 0] };

/** When the entry was eaten: its own timestamp, else the day + the meal type's usual hour in the patient's zone. */
export const entryTime = (e: LoggedEntry, tz: string): { at: Date; approx: boolean } | null => {
  if (e.createdAt && /T\d{2}:\d{2}/.test(e.createdAt)) {
    const m = moment(e.createdAt, moment.ISO_8601, true);
    const midnightUtc = /T00:00:00(\.000)?(Z|\+00:00)$/.test(e.createdAt);
    if (m.isValid() && !midnightUtc) return { at: m.toDate(), approx: false };
  }
  const day = (e.day || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const [h, min] = DEFAULT_TIME[e.mealType ?? ""] ?? [12, 0];
  return { at: moment.tz(day, "YYYY-MM-DD", tz).hour(h).minute(min).second(0).toDate(), approx: true };
};

export const allergenMatches = (description: string, ingredients: string[], allergies: string[]): AllergenMatch[] => {
  const out: AllergenMatch[] = [];
  for (const allergy of allergies) {
    const inList = ingredients.map((i) => findAllergen(i, allergy)).find((t) => t != null);
    if (inList) {
      out.push({ allergy, term: inList, certainty: "listed", note: `the logged ingredients include ${inList}`, what: inList });
      continue;
    }
    const hidden = findHiddenSource([description, ...ingredients].join(" · "), allergy);
    if (hidden) {
      out.push({ allergy, term: hidden.term, certainty: "possible", note: hidden.note, what: hidden.what });
      continue;
    }
    const named = findAllergen(description, allergy);
    if (named) out.push({ allergy, term: named, certainty: "possible", note: `the description mentions ${named}`, what: named });
  }
  return out;
};

/** The meals in the 24 h before `checkInAt`, oldest first. */
export const recentMeals = (entries: LoggedEntry[], checkInAt: Date, tz: string, allergies: string[]): RecentMeal[] => {
  const end = checkInAt.getTime();
  const start = end - WINDOW_HOURS * 3600_000;
  // Record first, then the food profile; the same allergy (any case) once, as first spelled.
  const seen = new Map<string, string>();
  for (const a of allergies) if (a && a.trim() && !seen.has(a.trim().toLowerCase())) seen.set(a.trim().toLowerCase(), a.trim());
  const uniqAllergies = [...seen.values()];
  return entries
    .map((e) => ({ e, t: entryTime(e, tz) }))
    .filter((x): x is { e: LoggedEntry; t: { at: Date; approx: boolean } } => !!x.t && x.t.at.getTime() >= start && x.t.at.getTime() <= end)
    .sort((a, b) => a.t.at.getTime() - b.t.at.getTime())
    .map(({ e, t }) => ({
      at: t.at.toISOString(),
      localTime: moment.tz(t.at, tz).format("HH:mm"),
      timeApprox: t.approx,
      mealType: e.mealType,
      description: e.description,
      ingredients: e.ingredients,
      hoursBeforeCheckIn: Math.round(((end - t.at.getTime()) / 3600_000) * 10) / 10,
      allergenMatches: allergenMatches(e.description, e.ingredients, uniqAllergies),
    }));
};

/** The local days the window touches (DailyFood.date starts with the local day). */
export const windowDays = (checkInAt: Date, tz: string): { from: string; dayAfter: string } => {
  const end = moment.tz(checkInAt, tz);
  return { from: end.clone().subtract(WINDOW_HOURS + 1, "hours").format("YYYY-MM-DD"), dayAfter: end.clone().add(1, "day").format("YYYY-MM-DD") };
};
