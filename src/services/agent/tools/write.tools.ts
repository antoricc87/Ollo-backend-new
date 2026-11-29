import moment from "moment-timezone";
import { z } from "zod";
import prisma from "../../../utility/prismaClient";
import {
  analyzeNarration,
  analyzeUsualDays,
  applyMealEdits,
  buildMealPreview,
  entrySource,
  fillDates,
  markDuplicates,
  MEAL_ORDER,
  missingSlots,
  normalizePreview,
  planFills,
  USUAL_ON,
  type BatchMeal,
  type ExistingEntry,
  type MealPreview,
  type UsualDay,
} from "../../meal_analysis/mealBatch";
import { PORTION_STOPS, type AnalyzedIngredient } from "../../meal_analysis/mealAnalysis.schema";
import { glycemicLoad } from "../../meal_analysis/mealAnalysis.rules";
import { DEFAULT_PORTION_STOP } from "../../meal_analysis/mealPortion";
import { analyzeMeal } from "../../meal_analysis/mealAnalysis.service";
import { copiedMeal, CopyRefSchema, favoriteMeal, FavoriteRefSchema, type CopyRef, type FavoriteRef, type StoredFavorite } from "../../meal_analysis/mealFavorite";
import { ingredientsFromFoodEntries } from "../../nutrition/model/favMealIngredients";
import { FAV_MEAL_INCLUDE } from "../../nutrition/model/favMealIngredients";
import CaloriesService from "../../calories_tracker/model/calories.model";
import WeightService from "../../weight_tracker/model/weight.model";
import BFPService from "../../bodyFatPercentage/model/bfp.model";
import BloodPressureService from "../../bp_tracker/model/bloodpressure.model";
import GlucoseService from "../../glucose_tracker/model/glucose.model";
import MessagingService from "../../messaging/model/messaging.model";
import ClinicianService from "../../clinicians/model/clinicians.model";
import BookingService from "../../bookings/model/bookings.model";
import { dayString, defineTool, subjectField, type ToolContext } from "./registry";

/**
 * Confirm-gated write tools. `run` prepares a proposal (what will happen,
 * with a preview the app can show and edit); `commit` performs it through the
 * same service functions the app's own screens call, so trackers, summaries
 * and notifications stay consistent.
 */

const sum = (xs: (number | null | undefined)[]) => xs.reduce<number>((a, b) => a + (b ?? 0), 0);

/* ------------------------------- log_meal -------------------------------- */

const MEAL_TYPES = ["BREAKFAST", "LUNCH", "DINNER", "SNACK"] as const;

/** Typical local time per meal type, used when the user didn't say when they
 *  ate. Mirrors the Nutrition page (dinner slot shows 19:00). A default that
 *  would land in the future today is clamped to "now". */
const MEAL_DEFAULT_TIME: Record<string, [number, number]> = { BREAKFAST: [8, 0], LUNCH: [13, 0], SNACK: [16, 0], DINNER: [19, 0] };
export const mealTime = (date: string, mealType: string | null | undefined, tz: string) => {
  const [h, m] = MEAL_DEFAULT_TIME[mealType ?? ""] ?? [12, 0];
  const at = moment.tz(date, "YYYY-MM-DD", tz).hour(h).minute(m).second(0);
  const now = moment.tz(tz);
  return at.isAfter(now) && at.isSame(now, "day") ? now : at;
};

/** What is already logged on each of `dates` (for duplicate notes and gap questions). */
const existingMealsByDay = async (userId: string, dates: string[]): Promise<Record<string, ExistingEntry[]>> => {
  if (!dates.length) return {};
  const days = await prisma.dailyFood.findMany({
    where: { userId, OR: dates.map((d) => ({ date: { startsWith: d } })) },
    select: { date: true, foodEntries: { select: { mealType: true, description: true, calories: true, createdAt: true } } },
  });
  const out: Record<string, ExistingEntry[]> = {};
  for (const d of days) (out[d.date.slice(0, 10)] ??= []).push(...d.foodEntries);
  return out;
};

// Usual days are the same meals over and over — the model gets one line each.
const modelDays = (preview: MealPreview) =>
  preview.days.map((d) =>
    d.usual
      ? { date: d.date, label: d.label, usualDay: true, calories: d.calories }
      : {
          date: d.date,
          label: d.label,
          meals: d.meals.map((m) => ({ mealType: m.mealType, name: m.name, calories: m.calories, included: m.included, ...(m.usual ? { usualDay: true } : {}), ...(m.duplicateOf ? { alreadyLogged: m.duplicateOf } : {}) })),
        }
  );

const LogMealSchema = z
  .object({
    description: z
      .string()
      .max(4000)
      .optional()
      .describe("What was eaten, verbatim from the user, incl. portions and day references. In a catch-up: only the days they described; omit when every day was 'normal'"),
    mealType: z.enum(MEAL_TYPES).optional().describe("Only for a single meal, if the user said or it is obvious from time of day"),
    date: dayString.optional().describe("Day ALL meals in `description` were eaten. Omit when the description carries its own day words ('yesterday', 'Monday', 'the 2nd'); set it when re-sending a held-back meal after the user said which day"),
    fill: z
      .object({
        from: dayString.describe("First day of the catch-up window (get_logging_gaps fillWindow.from)"),
        to: dayString.describe("Last day of the window (fillWindow.to)"),
        usual: z
          .array(
            z.object({
              description: z.string().min(3).max(1500).describe("A normal day, breakfast to dinner: the user's words, or — when they only said 'normal' — what their logged history shows they usually eat"),
              on: z.enum(USUAL_ON).optional().describe("Which days it applies to; default all. Use two entries when weekends looked different"),
              portion: z.enum(PORTION_STOPS).optional().describe("Compared with that day: 'a bit more' → hearty, 'a lot more' → lots, 'less' → light"),
            })
          )
          .min(1)
          .max(2),
      })
      .optional()
      .describe("Catch-up only: put the usual day on every empty meal slot from→to (at most 21 days; never today — today is logged as it happens). Meals in `description` and meals already logged keep their slots."),
    favorites: z
      .array(FavoriteRefSchema)
      .max(10)
      .optional()
      .describe("Saved meals the user named ('my usual breakfast', a saved meal's name) — one entry each, with what was different this time. Leave those meals OUT of `description`."),
    copies: z
      .array(CopyRefSchema)
      .max(10)
      .optional()
      .describe("Meals they ALREADY LOGGED and ate again ('the same as lunch', 'same as yesterday's breakfast', 'same as last time'): the logged meal's id from get_meals, with the day / meal it is for now and what was different. Its logged numbers are copied as-is — never re-describe it. Leave it OUT of `description`."),
    subjectId: subjectField,
  })
  .refine((v) => (v.description?.trim().length ?? 0) >= 3 || !!v.fill || !!v.favorites?.length || !!v.copies?.length, { message: "describe what was eaten, pass favorites or copies, or pass fill" });

type LogMealInput = z.infer<typeof LogMealSchema>;

/**
 * Saved meals the agent named, expanded from their stored rows. Only an `add`
 * ("plus a banana") costs a model call. Unknown ids and removals that name no
 * ingredient come back as notes — never guessed.
 */
async function expandFavorites(refs: FavoriteRef[], subjectId: string, today: string) {
  if (!refs.length) return { meals: [] as BatchMeal[], notes: [] as string[] };
  const ids = [...new Set(refs.map((r) => r.favoriteId))];
  const stored = await prisma.favMeal.findMany({ where: { id: { in: ids }, userId: subjectId }, include: FAV_MEAL_INCLUDE });
  const byId = new Map(stored.map((f) => [f.id, f as unknown as StoredFavorite]));
  const notes: string[] = [];
  const meals: BatchMeal[] = [];
  await Promise.all(
    refs.map(async (ref) => {
      const fav = byId.get(ref.favoriteId);
      if (!fav) return void notes.push(`No saved meal with id ${ref.favoriteId} — use an id from the snapshot's saved meals (or get_favorites).`);
      if (!fav.ingredients?.length) return void notes.push(`"${fav.description}" has no ingredients saved — describe it instead.`);
      if (ref.date && ref.date > today) return void notes.push(`"${fav.description}": ${ref.date} is in the future.`);
      const mealType = ref.mealType ?? fav.slot ?? fav.mealType;
      const added = ref.add
        ? (await analyzeMeal({ text: ref.add, mealTypeHint: mealType, todayLocal: today }, { patientId: subjectId })).meals.flatMap((m) => m.ingredients ?? [])
        : [];
      if (ref.add && !added.length) notes.push(`Couldn't identify any food in "${ref.add}" — ask what they added.`);
      const { meal, unmatched } = favoriteMeal(fav, ref, today, added);
      if (unmatched.length) notes.push(`"${fav.description}" has no ${unmatched.map((u) => `"${u}"`).join(", ")} to leave out — its ingredients: ${fav.ingredients.map((i: any) => i.name).join(", ")}.`);
      meals.push(meal);
    })
  );
  return { meals, notes };
}

/**
 * Logged meals the agent named to copy, from their stored rows (copiedMeal). Only entries of this
 * subject are read; unknown ids come back as notes — never guessed.
 */
async function expandCopies(refs: CopyRef[], subjectId: string, today: string) {
  if (!refs.length) return { meals: [] as BatchMeal[], notes: [] as string[] };
  const ids = [...new Set(refs.map((r) => r.entryId))];
  const rows = await prisma.foodEntry.findMany({ where: { id: { in: ids }, dailyFood: { userId: subjectId } }, include: { ingredients: { orderBy: { sortOrder: "asc" } } } });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const notes: string[] = [];
  const meals: BatchMeal[] = [];
  await Promise.all(
    refs.map(async (ref) => {
      const entry = byId.get(ref.entryId);
      if (!entry) return void notes.push(`No logged meal with id ${ref.entryId} for them — call get_meals for the day and use one of its ids.`);
      if (ref.date && ref.date > today) return void notes.push(`"${entry.description}": ${ref.date} is in the future.`);
      const ingredientRows = ingredientsFromFoodEntries([entry as any]);
      if (!ingredientRows.length) return void notes.push(`"${entry.description}" has nothing stored to copy — describe it instead.`);
      const mealType = ref.mealType ?? entry.mealType ?? undefined;
      const added = ref.add
        ? (await analyzeMeal({ text: ref.add, mealTypeHint: mealType, todayLocal: today }, { patientId: subjectId })).meals.flatMap((m) => m.ingredients ?? [])
        : [];
      if (ref.add && !added.length) notes.push(`Couldn't identify any food in "${ref.add}" — ask what they added.`);
      const { meal, unmatched } = copiedMeal(entry, ingredientRows, ref, today, added);
      if (unmatched.length) notes.push(`"${entry.description}" has no ${unmatched.map((u) => `"${u}"`).join(", ")} to leave out — its ingredients: ${ingredientRows.map((i: any) => i.name).join(", ")}.`);
      meals.push(meal);
    })
  );
  return { meals, notes };
}

/** The day question for meals whose day the words did not pin down — asked back through ToolOutcome.question. */
export const heldBackQuestion = (held: { name: string; whenSaid: string }[]) => ({
  text: `Which day did you have ${held.map((h) => `the ${h.name.toLowerCase()}${h.whenSaid ? ` ("${h.whenSaid}")` : ""}`).join(" and ")}?`,
  resumeWith: "call log_meal again for those meals only, with `date` set and the same description.",
});

/** The meal the lock-screen card asked about, when this turn answers it and the log is for today (a hint: a named meal still wins). */
const answeredSlot = (ctx: ToolContext, input: LogMealInput) =>
  ctx.answering?.kind === "meal_check" && (!input.date || input.date === ctx.today) ? ctx.answering.slot : undefined;

/** Analyse, date, de-duplicate and fill — shared by run and the no-preview commit path. */
async function prepareMeals(ctx: ToolContext, input: LogMealInput, subjectId: string) {
  const text = input.description?.trim() ?? "";
  const fillDays = input.fill ? fillDates(input.fill.from, input.fill.to, ctx.today) : [];
  const [analysis, usual, saved] = await Promise.all([
    text.length >= 3
      ? analyzeNarration(text, { patientId: subjectId, today: ctx.today, timeZone: ctx.timeZone, mealTypeHint: input.mealType ?? answeredSlot(ctx, input), dateOverride: input.date })
      : Promise.resolve({ meals: [] as BatchMeal[], heldBack: [], model: "", segments: 0 }),
    input.fill
      ? analyzeUsualDays(
          input.fill.usual.map((u) => ({ description: u.description, on: u.on ?? "all", portion: u.portion })),
          { patientId: subjectId, today: ctx.today }
        )
      : Promise.resolve([] as UsualDay[]),
    expandFavorites(input.favorites ?? [], subjectId, ctx.today),
  ]);
  const copied = await expandCopies(input.copies ?? [], subjectId, ctx.today);
  const named = [...analysis.meals, ...saved.meals, ...copied.meals];
  const existing = await existingMealsByDay(subjectId, [...new Set([...named.map((m) => m.date), ...fillDays])]);
  const described = markDuplicates(named, existing);
  const fills = planFills(usual, fillDays, existing, described);
  const meals = [...described, ...fills].sort((a, b) => (a.date === b.date ? MEAL_ORDER[a.mealType] - MEAL_ORDER[b.mealType] : a.date < b.date ? -1 : 1));
  return { analysis, usual, fillDays, fills, existing, meals, favoriteNotes: [...saved.notes, ...copied.notes], model: analysis.model || (saved.meals.length ? "saved-meal" : copied.meals.length ? "copied" : "") };
}

export const logMeal = defineTool({
  name: "log_meal",
  description:
    "Log food the user ate (their own or a family member's) — a single meal, several days ('yesterday I had…, Tuesday dinner was…'), or a catch-up over days they never logged. Pass the user's words verbatim in ONE call: foods, portions, brand names and every day/time reference. For a catch-up, `fill` puts their normal day on every empty slot in the window, so they only describe the days that were different. The tool analyses everything into dated meals with calories and macros and returns a PREVIEW the user confirms in the app (ticking meals or whole days on/off, editing portions) before anything is saved. Meals whose day it cannot pin down come back as heldBack: ask the user which day and call the tool again for those with `date` set. When they name a SAVED meal (snapshot 'saved meals': its name, an alias, or 'my usual <meal>' for one saved as usual), pass it in `favorites` instead of describing it — its stored numbers are logged as-is, with `remove` / `add` / `portion` for what was different this time; anything else they ate goes in `description` in the same call. When they ate something they ALREADY LOGGED again ('the same as lunch', 'same as yesterday'), pass it in `copies` with its id from get_meals — copied as-is, same options. Do not call it for hypothetical meals or meal ideas.",
  schema: LogMealSchema,
  risk: "write",
  applyPreviewEdits: applyMealEdits,
  async run(ctx, input) {
    const subject = await ctx.resolveSubject(input.subjectId);
    if (input.date && input.date > ctx.today) return { result: { error: "That day is in the future — meals can only be logged for today or earlier." } };
    if (input.fill && input.fill.from > input.fill.to) return { result: { error: "fill.from is after fill.to." } };
    const { analysis, usual, fillDays, fills, existing, meals, favoriteNotes, model } = await prepareMeals(ctx, input, subject.id);
    if (!meals.length && !analysis.heldBack.length) {
      if (input.fill && usual.some((u) => u.meals.length) && fillDays.length)
        return { result: { proposed: false, note: "Every meal slot in that window is already logged or described — nothing to fill." } };
      if (favoriteNotes.length) return { result: { error: favoriteNotes.join(" ") } };
      return { result: { error: "I couldn't identify any food in that description — could you describe the meal again with the main items?" } };
    }

    const preview = buildMealPreview(meals, { today: ctx.today, timeZone: ctx.timeZone, subject: subject.name, subjectId: subject.id, model, heldBack: analysis.heldBack });
    const missing = input.fill ? {} : missingSlots(meals, existing);

    if (!meals.length) {
      return {
        result: { proposed: false, heldBack: analysis.heldBack },
        question: heldBackQuestion(analysis.heldBack),
      };
    }
    const forWhom = subject.isSelf ? "" : ` for ${subject.name}`;
    const usualDays = preview.days.filter((d) => d.usual).length;
    const span = `${preview.days[0].date} → ${preview.days[preview.days.length - 1].date}`;
    const summary =
      fills.length
        ? `Catch-up ${span}: ${preview.days.length - usualDays} described day(s), ${usualDays} usual day(s) — ${preview.totals.included} meals${forWhom}`
        : preview.days.length === 1
        ? `${preview.days[0].meals.map((m) => `${m.mealType.toLowerCase()}: ${m.name} (${m.calories} kcal)`).join("; ")} on ${preview.days[0].date}${forWhom}`
        : `${preview.totals.included} meals over ${preview.days.length} days (${span})${forWhom}`;
    const title = fills.length
      ? `Catch up · ${preview.days.length} days`
      : preview.days.length > 1
      ? `Log ${preview.totals.meals} meals · ${preview.days.length} days`
      : preview.totals.meals === 1
      ? `Log ${preview.days[0].meals[0].mealType.toLowerCase()}`
      : `Log ${preview.totals.meals} meals`;
    const duplicates = meals.filter((m) => m.duplicateOf).length;
    const kcalOf = (ms: { ingredients: { calories?: number | null }[] }[]) => Math.round(sum(ms.flatMap((m) => m.ingredients.map((i) => i.calories))));
    return {
      result: {
        previewFor: subject.name,
        days: modelDays(preview),
        totalCalories: preview.totals.calories,
        ...(input.fill
          ? {
              usualDay: usual.map((u) => ({ on: u.on, portion: u.portion, calories: kcalOf(u.meals), meals: u.meals.map((m) => `${m.mealType.toLowerCase()}: ${m.mealName} (${kcalOf([m])} kcal)`) })),
              filled: { days: new Set(fills.map((f) => f.date)).size, meals: fills.length, windowDays: fillDays.length },
              fillNote: "Nothing is saved yet: say what you PREPARED (never 'I logged'), in one line which usual day you used and its kcal so they can correct it; the card folds usual days and each can be unticked.",
            }
          : {}),
        ...(duplicates ? { note: `${duplicates} meal(s) look already logged for that slot and are unticked by default — mention it briefly; the user can tick them back.` } : {}),
        ...(analysis.heldBack.length ? { heldBack: analysis.heldBack, heldBackNote: "Not in the card: the day is the question asked back (askThis)." } : {}),
        ...(Object.keys(missing).length ? { missingSlots: missing, missingNote: "Slots with nothing logged or proposed. You may offer to log one at the end — an offer, not a question that holds the log; never invent meals." } : {}),
        ...(favoriteNotes.length ? { savedMealNotes: favoriteNotes } : {}),
      },
      proposal: { title, summary, preview },
      ...(analysis.heldBack.length ? { question: heldBackQuestion(analysis.heldBack) } : {}),
    };
  },
  async commit(ctx, input, rawPreview: any) {
    // Re-analyse only if the stored preview is missing (edited input) — the
    // preview the user confirmed is the one that gets saved.
    let preview: MealPreview | null = rawPreview?.analysis?.meals?.length ? normalizePreview(rawPreview) : null;
    let subjectId: string = preview?.subjectId ?? (await ctx.resolveSubject(input.subjectId)).id;
    if (!preview) {
      const subject = await ctx.resolveSubject(input.subjectId);
      subjectId = subject.id;
      const prepared = await prepareMeals(ctx, input, subject.id);
      preview = buildMealPreview(prepared.meals, { today: ctx.today, timeZone: ctx.timeZone, subject: subject.name, subjectId, model: prepared.model, heldBack: prepared.analysis.heldBack });
    }
    const toSave = preview.analysis.meals.filter((m) => m.included && m.ingredients?.length);
    if (!toSave.length) throw new Error("Nothing is ticked — tick at least one meal on the card before confirming");
    const byDay = new Map<string, BatchMeal[]>();
    for (const m of toSave) (byDay.get(m.date) ?? byDay.set(m.date, []).get(m.date)!).push(m);
    const days: { date: string; meals: { id: string; description: string; mealType: string; calories: number; ingredients: number }[] }[] = [];
    for (const [date, meals] of [...byDay.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      // One create per meal so each carries a plausible time for its type
      // (the day view lists entries by time; a shared noon made them all "12:00").
      const rows: any[] = [];
      for (const m of meals) {
        const when = mealTime(date, m.mealType, ctx.timeZone);
        const saved = await CaloriesService.createFoodEntry(
          subjectId,
          [
            {
              description: m.mealName || "Meal",
              quantity: "1",
              calories: Math.round(sum(m.ingredients.map((i: any) => i.calories))),
              mealType: m.mealType,
              ingredients: m.ingredients, // server recomputes totals from these
              nutrients: {},
              glycemicLoad: m.glycemicLoad ?? 0,
              portionStop: m.portion ?? null, // which stop of the dial this was logged at
              source: entrySource(m, ctx.today), // recall / usual_day — so the agent knows the day is an estimate
            },
          ],
          when,
          ctx.timeZone
        );
        if (Array.isArray(saved)) rows.push(...saved);
      }
      days.push({ date, meals: rows.map((e: any) => ({ id: e.id, description: e.description, mealType: e.mealType, calories: e.calories, ingredients: e.ingredients?.length ?? 0 })) });
    }
    // Most-used saved meals come first in the snapshot.
    const favIds = toSave.map((m) => m.favorite?.id).filter((id): id is string => !!id);
    for (const id of new Set(favIds)) {
      await prisma.favMeal
        .updateMany({ where: { id, userId: subjectId }, data: { useCount: { increment: favIds.filter((x) => x === id).length }, lastUsedAt: new Date() } })
        .catch((e) => console.error("log_meal: favourite use count", e));
    }
    const logged = days.flatMap((d) => d.meals.map((m) => ({ ...m, date: d.date })));
    const result = { logged, days, date: days.length === 1 ? days[0].date : undefined, totalCalories: logged.reduce((a, m) => a + (m.calories ?? 0), 0) };
    return { result, cards: [{ type: "meal_logged", title: "Logged", data: result }] };
  },
  /** Removes every entry the commit created (daily totals are recomputed by the delete). */
  async undo(ctx, input, result: any) {
    const subject = await ctx.resolveSubject(input.subjectId);
    const ids: string[] = (result?.days ?? []).flatMap((d: any) => (d.meals ?? []).map((m: any) => m.id)).filter(Boolean);
    let removed = 0;
    for (const id of ids) {
      try {
        await CaloriesService.deleteFoodEntry(subject.id, id);
        removed++;
      } catch (e) {
        console.error("log_meal undo", id, e);
      }
    }
    if (!removed) throw new Error("Those meals are no longer there to remove");
    const kcal = Number(result?.totalCalories ?? 0);
    return { undone: `${removed} meal${removed === 1 ? "" : "s"}${kcal ? ` (${Math.round(kcal)} kcal)` : ""} removed` };
  },
});

/**
 * A log_meal proposal built from ingredients a card has ALREADY grounded
 * (suggest_meal, portion_check): the card's "Log it" confirms exactly these
 * numbers with one tap — no second analysis, no second card. Returned as the
 * tool's `prepared` (see ToolOutcome.prepared); `description` is kept on the
 * input so an edited-input commit can still re-analyse.
 */
export const preparedMealLog = (
  ctx: ToolContext,
  subject: { id: string; name: string; isSelf: boolean },
  meal: { name: string; mealType: (typeof MEAL_TYPES)[number]; ingredients: AnalyzedIngredient[]; description: string }
) => {
  const ingredients = meal.ingredients.filter((i) => i.grams > 0).map((i) => ({ ...i, nutrients: { ...i.nutrients } }));
  if (!ingredients.length) return undefined;
  const batch: BatchMeal = {
    mealName: meal.name,
    mealType: meal.mealType,
    mealDate: ctx.today,
    ingredients,
    glycemicLoad: glycemicLoad(ingredients),
    date: ctx.today,
    datePhrase: "today",
    included: true,
    portion: DEFAULT_PORTION_STOP,
    duplicateOf: null,
  };
  const preview = buildMealPreview([batch], { today: ctx.today, timeZone: ctx.timeZone, subject: subject.name, subjectId: subject.id, model: "card", heldBack: [] });
  const slot = meal.mealType.toLowerCase();
  return {
    toolName: "log_meal",
    input: { description: meal.description, mealType: meal.mealType, ...(subject.isSelf ? {} : { subjectId: subject.id }) },
    proposal: { title: `Log ${slot}`, summary: `${slot}: ${meal.name} (${preview.totals.calories} kcal) on ${ctx.today}${subject.isSelf ? "" : ` for ${subject.name}`}`, preview },
  };
};

/* ------------------------------- log_vital ------------------------------- */

export const logVital = defineTool({
  name: "log_vital",
  description:
    "Record a vital the user reports: weight, body_fat, blood_pressure (systolic/diastolic, optional pulse) or glucose. Returns a preview; the user confirms in the app. Weight/body fat are saved for today; BP/glucose take an optional time.",
  schema: z
    .object({
      kind: z.enum(["weight", "body_fat", "blood_pressure", "glucose"]),
      value: z.number().optional().describe("weight, body fat %, or glucose value"),
      unit: z.enum(["kg", "lb", "%", "mg/dL", "mmol/L"]).optional(),
      systolic: z.number().int().min(50).max(300).optional(),
      diastolic: z.number().int().min(30).max(200).optional(),
      pulse: z.number().int().min(20).max(250).optional(),
      at: z.string().optional().describe("ISO date-time for BP/glucose, e.g. 2026-08-24T07:30. Omit for now."),
    })
    .superRefine((v, ctx) => {
      if (v.kind === "blood_pressure" && (v.systolic === undefined || v.diastolic === undefined))
        ctx.addIssue({ code: "custom", message: "systolic and diastolic are required for blood_pressure" });
      if (v.kind !== "blood_pressure" && v.value === undefined) ctx.addIssue({ code: "custom", message: `value is required for ${v.kind}` });
    }),
  risk: "write",
  async run(ctx, input) {
    const at = input.at ? moment.tz(input.at, ctx.timeZone) : moment.tz(ctx.timeZone);
    if (!at.isValid()) return { result: { error: "unreadable time; use ISO like 2026-08-24T07:30" } };
    const label =
      input.kind === "blood_pressure"
        ? `${input.systolic}/${input.diastolic}${input.pulse ? ` (pulse ${input.pulse})` : ""}`
        : `${input.value} ${input.unit ?? (input.kind === "weight" ? "kg" : input.kind === "body_fat" ? "%" : "mg/dL")}`;
    const preview = { kind: input.kind, label, at: at.toISOString(), atLocal: at.format("YYYY-MM-DD HH:mm") };
    return { result: { previewOf: preview }, proposal: { title: `Log ${input.kind.replace("_", " ")}`, summary: `${input.kind.replace("_", " ")} ${label} at ${preview.atLocal}`, preview } };
  },
  async commit(ctx, input) {
    const at = input.at ? moment.tz(input.at, ctx.timeZone) : moment.tz(ctx.timeZone);
    let saved: unknown;
    switch (input.kind) {
      case "weight":
        saved = await WeightService.createWeightEntry(ctx.patientId, input.value!, input.unit === "lb" ? "lb" : "kg");
        break;
      case "body_fat":
        saved = await BFPService.createBFPEntry(ctx.patientId, input.value!);
        break;
      case "blood_pressure":
        saved = await BloodPressureService.createBPEntry(ctx.patientId, at.toISOString(), input.systolic!, input.diastolic!, input.pulse);
        break;
      case "glucose":
        saved = await GlucoseService.createGlucoseEntry(ctx.patientId, at.toISOString(), input.value!);
        break;
    }
    const result = { saved: true, kind: input.kind, id: (saved as any)?.id ?? null };
    return { result, cards: [{ type: "vital_logged", title: "Saved", data: { ...result, at: at.toISOString() } }] };
  },
});

/* --------------------------- message_care_team --------------------------- */

const careTeamOf = async (patientId: string) => {
  const patient = await prisma.patient.findUnique({ where: { id: patientId }, select: { firstName: true, lastName: true } });
  const clinicians = await ClinicianService.careTeamOf(patientId);
  return { patient, clinicians: clinicians.map((c) => ({ id: c.id, firstName: c.firstName, lastName: c.lastName, specialty: c.specialty })) };
};

export const messageCareTeam = defineTool({
  name: "message_care_team",
  description:
    "Send a message from the user to one of their clinicians on Ollo (e.g. share flagged labs, ask a medication question you cannot answer, report a symptom pattern). Draft the message in the user's voice with the relevant data; they confirm before it is sent. If the user has no care team yet, the tool says so.",
  schema: z.object({
    clinicianId: z.string().optional().describe("From get_care_team. Omit if the user has exactly one clinician."),
    subject: z.string().min(3).max(120),
    body: z.string().min(10).max(2000).describe("The message, first person, plain text, with the data points"),
  }),
  risk: "write",
  async run(ctx, input) {
    const { clinicians } = await careTeamOf(ctx.patientId);
    if (!clinicians.length) return { result: { error: "no clinician linked to this account yet — the user can add one from the Care Team screen" } };
    const clinician = input.clinicianId ? clinicians.find((d) => d.id === input.clinicianId) : clinicians.length === 1 ? clinicians[0] : null;
    if (!clinician) return { result: { error: "specify clinicianId", clinicians: clinicians.map((d) => ({ id: d.id, name: `${d.firstName} ${d.lastName}`, specialty: d.specialty })) } };
    const preview = { clinicianId: clinician.id, clinicianName: `${clinician.firstName} ${clinician.lastName}`, subject: input.subject, body: input.body };
    return { result: { previewOf: preview }, proposal: { title: `Message Dr. ${clinician.lastName}`, summary: `"${input.subject}" to Dr. ${clinician.lastName}`, preview } };
  },
  async commit(ctx, input, preview: any) {
    const { clinicians } = await careTeamOf(ctx.patientId);
    const clinicianId = preview?.clinicianId ?? input.clinicianId ?? (clinicians.length === 1 ? clinicians[0].id : null);
    if (!clinicianId || !clinicians.some((d) => d.id === clinicianId)) throw new Error("clinician not on this user's care team");
    const chat = await MessagingService.createChat(clinicianId, ctx.patientId);
    const msg = await MessagingService.sendMessage(`${input.subject}\n\n${input.body}`, chat.id, ctx.patientId, "PATIENT");
    const result = { sent: true, chatId: chat.id, messageId: msg.id, clinicianId };
    return { result, cards: [{ type: "message_sent", title: "Sent to your care team", data: result }] };
  },
});

/* ---------------------------- book_appointment --------------------------- */

export const bookAppointment = defineTool({
  name: "book_appointment",
  description:
    "Request an appointment with one of the user's clinicians on Ollo at a specific date and time (local). Creates a PENDING booking the clinic confirms. The user confirms in the app first.",
  schema: z.object({
    clinicianId: z.string().optional().describe("From get_care_team. Omit if the user has exactly one clinician."),
    at: z.string().describe("Local date-time, ISO, e.g. 2026-09-02T10:30"),
    durationMinutes: z.number().int().min(10).max(120).optional(),
    reason: z.string().min(3).max(300),
  }),
  risk: "write",
  async run(ctx, input) {
    const { clinicians } = await careTeamOf(ctx.patientId);
    if (!clinicians.length) return { result: { error: "no clinician linked to this account yet — the user can add one from the Care Team screen" } };
    const clinician = input.clinicianId ? clinicians.find((d) => d.id === input.clinicianId) : clinicians.length === 1 ? clinicians[0] : null;
    if (!clinician) return { result: { error: "specify clinicianId", clinicians: clinicians.map((d) => ({ id: d.id, name: `${d.firstName} ${d.lastName}` })) } };
    const at = moment.tz(input.at, ctx.timeZone);
    if (!at.isValid() || at.isBefore(moment())) return { result: { error: "time must be a valid future local date-time" } };
    const preview = { clinicianId: clinician.id, clinicianName: `${clinician.firstName} ${clinician.lastName}`, at: at.toISOString(), atLocal: at.format("ddd D MMM YYYY, HH:mm"), durationMinutes: input.durationMinutes ?? 30, reason: input.reason };
    return { result: { previewOf: preview }, proposal: { title: `Book Dr. ${clinician.lastName}`, summary: `${preview.atLocal} — ${input.reason}`, preview } };
  },
  async commit(ctx, input, preview: any) {
    const { patient, clinicians } = await careTeamOf(ctx.patientId);
    const clinicianId = preview?.clinicianId ?? input.clinicianId ?? (clinicians.length === 1 ? clinicians[0].id : null);
    const clinician = clinicians.find((d) => d.id === clinicianId);
    if (!clinician) throw new Error("clinician not on this user's care team");
    const at = moment.tz(input.at, ctx.timeZone);
    const appointmentDate = at.format("MM-DD-YYYYTHH:mm:ss.SSS[+00:00]"); // the app's booking date shape
    const data = {
      clinicianId: clinician.id,
      patientId: ctx.patientId,
      patientName: [patient?.firstName, patient?.lastName].filter(Boolean).join(" "),
      clinicianName: `${clinician.firstName} ${clinician.lastName}`,
      appointmentDate,
      durationMinutes: input.durationMinutes ?? 30,
      reason: input.reason,
      status: "PENDING" as const,
    };
    let booking: any;
    try {
      booking = await BookingService.createBooking(data);
    } catch (e) {
      // createBooking also emails the parties; a mail failure must not hide a saved booking.
      booking = await prisma.booking.findFirst({ where: { patientId: ctx.patientId, clinicianId: clinician.id, appointmentDate } });
      if (!booking) throw e;
    }
    const result = { requested: true, bookingId: booking.id, status: booking.status, at: at.toISOString() };
    return { result, cards: [{ type: "appointment_requested", title: "Appointment requested", data: { ...result, clinicianName: data.clinicianName } }] };
  },
});
