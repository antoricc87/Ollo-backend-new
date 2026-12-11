import { z } from "zod";

/**
 * CARE PLAN, patient side (Dec 10 2026). The doctor's ACCEPTED next steps, as
 * typed items published with the visit record (seam #16 `carePlan`; the
 * clinician service drafts and the doctor reviews them). The app shows each
 * as a recommendation and NOTHING changes until the patient confirms — the
 * per-item, per-patient state lives in CarePlanAction. Actions never come from
 * the free-text summary, SOAP or letters. Pure: no I/O here.
 */
export const NUTRITION_TAGS = ["low_sodium", "weight_loss", "anti_inflammatory", "diabetic", "heart_healthy", "high_fiber", "low_fat"] as const;
const s = (max: number) => z.string().trim().min(1).max(max);
const opt = (max: number) => z.string().trim().max(max).nullable().default(null);

/**
 * Dec 11 2026: plain words for a test or a clinic / pickup medication, only
 * ever doctor-accepted ones (the clinician service sends null otherwise). The
 * app shows them instead of the name; null = the name.
 */
const patientText = { patientText: z.string().trim().max(400).nullable().default(null) };

/**
 * Suspected / provisional diagnoses (Dec 11 2026) are shown under "What Dr. X
 * found" but NEVER offered as "Add to your conditions". The record carries a
 * `provisional` flag; records published before it are read from the wording.
 * Mirrors the clinician service's `isProvisionalText`.
 */
const PROVISIONAL = /(^|[^a-z])(suspect(ed)?|possible|possibly|probable|probably|likely|presumed|presumptive|query|provisional|working diagnosis|rule[ -]?out|r\/o|differential|vs\.?|versus)([^a-z]|$)|\?/i;
export const isProvisionalText = (text: string) => PROVISIONAL.test(text);
export const isProvisional = (d: { text: string; provisional?: boolean | null }) => (typeof d.provisional === "boolean" ? d.provisional : isProvisionalText(d.text));

/** Dec 11 2026: same_day = go today (place: hospital / emergency / urgent_care). */
export const REFERRAL_URGENCY = ["routine", "soon", "same_day"] as const;
export const SAME_DAY_PLACES = ["hospital", "emergency", "urgent_care"] as const;
/** home = they take it themselves; clinic = given at the clinic or hospital (e.g. IV); pickup = collect at the pharmacy. null = not set (older records). */
export const MED_SETTINGS = ["home", "clinic", "pickup"] as const;

export const carePlanItemSchema = z.discriminatedUnion("type", [
  z.object({ id: s(64), type: z.literal("REFERRAL"), specialty: s(120), urgency: z.enum(REFERRAL_URGENCY), place: z.enum(SAME_DAY_PLACES).nullable().default(null), reason: s(500) }),
  z.object({ id: s(64), type: z.literal("MEDICATION"), name: s(200), dose: opt(120), frequency: opt(120), duration: opt(120), notes: opt(500), setting: z.enum(MED_SETTINGS).nullable().default(null), ...patientText }),
  z.object({ id: s(64), type: z.literal("TEST"), kind: z.enum(["lab", "imaging", "other"]), name: s(200), reason: opt(500), forReferralId: z.string().trim().min(1).max(64).nullable().default(null), ...patientText }),
  z.object({ id: s(64), type: z.literal("NUTRITION"), instruction: s(500), tags: z.array(z.enum(NUTRITION_TAGS)).max(7).default([]) }),
  z.object({ id: s(64), type: z.literal("ACTIVITY"), instruction: s(500), avoid: z.array(s(120)).max(10).default([]), durationDays: z.number().int().min(1).max(365).nullable().default(null) }),
  z.object({ id: s(64), type: z.literal("FOLLOW_UP"), inDays: z.number().int().min(1).max(365), reason: s(300) }),
  z.object({ id: s(64), type: z.literal("WARNING_SIGN"), text: s(300) }),
]);
/** Written out (the backend's tsconfig is not strict, so z.infer would make every field optional). */
export type CarePlanItem =
  | { id: string; type: "REFERRAL"; specialty: string; urgency: "routine" | "soon" | "same_day"; place: "hospital" | "emergency" | "urgent_care" | null; reason: string }
  | { id: string; type: "MEDICATION"; name: string; dose: string | null; frequency: string | null; duration: string | null; notes: string | null; setting: "home" | "clinic" | "pickup" | null; patientText?: string | null }
  | { id: string; type: "TEST"; kind: "lab" | "imaging" | "other"; name: string; reason: string | null; forReferralId: string | null; patientText?: string | null }
  | { id: string; type: "NUTRITION"; instruction: string; tags: string[] }
  | { id: string; type: "ACTIVITY"; instruction: string; avoid: string[]; durationDays: number | null }
  | { id: string; type: "FOLLOW_UP"; inDays: number; reason: string }
  | { id: string; type: "WARNING_SIGN"; text: string };

/** Seam input: a list; unique ids. Older senders omit it. */
export const carePlanInputSchema = z
  .array(carePlanItemSchema)
  .max(40)
  .default([])
  .refine((xs) => new Set(xs.map((x) => x.id)).size === xs.length, "carePlan item ids must be unique");

/** Stored JSON read back defensively: a row that no longer parses is dropped, never guessed. */
export const itemsOf = (json: unknown): CarePlanItem[] =>
  Array.isArray(json) ? json.flatMap((x) => { const p = carePlanItemSchema.safeParse(x); return p.success ? [p.data as CarePlanItem] : []; }) : [];

/** Items the patient is asked about (warning signs are a pinned list, never an action). */
export const isActionable = (i: { type: string }) => i.type !== "WARNING_SIGN";

/* ------------------------ after-visit groups (Dec 11 2026) ------------------------ */

/**
 * Where an item sits on the after-visit screen:
 *   plan  — the app can set it up (pre-ticked, ONE "Set this up"): a condition,
 *           a HOME medication, workout limits, meals, Ollie's follow-up
 *   today — happens at the place a same-day referral sends them: the referral
 *           itself, clinic medications, tests folded into it
 *   todo  — outside the app: a routine / soon referral, a test not done under
 *           a same-day referral
 *   later — a to-do while a same-day referral is on the visit: it waits,
 *           collapsed under "After your emergency visit", so nothing competes
 *           with going today
 *   info  — shown, never offered: pickup medications, clinic medications
 *           without a same-day referral, medications whose setting the doctor
 *           has not set
 * A clinic medication is NEVER a plan row. A provisional diagnosis is not a
 * step at all (stepItemsOf leaves it out).
 */
export type Group = "plan" | "today" | "todo" | "later" | "info";
export const groupOf = (i: { type: string; setting?: string | null; urgency?: string; forReferralId?: string | null }, items: { id: string; type: string; urgency?: string }[]): Group | null => {
  const sameDay = items.filter((x) => x.type === "REFERRAL" && x.urgency === "same_day");
  switch (i.type) {
    case "DIAGNOSIS":
    case "NUTRITION":
    case "ACTIVITY":
    case "FOLLOW_UP":
      return "plan";
    case "MEDICATION":
      return i.setting === "home" ? "plan" : i.setting === "clinic" && sameDay.length ? "today" : "info";
    case "REFERRAL":
      return i.urgency === "same_day" ? "today" : sameDay.length ? "later" : "todo";
    case "TEST":
      return i.forReferralId && sameDay.some((r) => r.id === i.forReferralId) ? "today" : sameDay.length ? "later" : "todo";
    default:
      return null;
  }
};

/* ------------------------------ lab catalog mapping ------------------------------ */

/**
 * The doctor's lab name → the bookable catalog key (booking offerings), or
 * null. Exact, conservative synonyms only: plain CRP is NOT hs-CRP (a
 * different assay), so it stays "bring the letter". Pure.
 */
const LAB_SYNONYMS: [string, RegExp][] = [
  ["cbc", /^(cbc|complete blood count|full blood count|fbc)( with diff(erential)?)?$/],
  ["metabolic_panel", /^(cmp|bmp|comprehensive metabolic panel|basic metabolic panel|metabolic panel|chem(istry)? ?(7|14)?)$/],
  ["lipid_panel", /^(lipid panel|lipid profile|lipids|cholesterol panel|fasting lipids)$/],
  ["hba1c_glucose", /^(hba1c|a1c|hemoglobin a1c|haemoglobin a1c|glycated hemoglobin)$/],
  ["tsh", /^(tsh|thyroid stimulating hormone)$/],
  ["thyroid_full", /^(thyroid panel|full thyroid panel|tsh (and|\+) free t4)$/],
  ["vitamin_d", /^(vitamin d|25 oh vitamin d|25 hydroxy vitamin d|vit d)$/],
  ["hscrp", /^(hs crp|hscrp|high sensitivity crp|high sensitivity c reactive protein)$/],
  ["uric_acid", /^(uric acid|serum urate|urate)$/],
  ["iron_panel", /^(iron panel|iron studies|ferritin and iron)$/],
  ["b12_folate", /^(b12 and folate|vitamin b12 and folate)$/],
  ["psa", /^(psa|prostate specific antigen)$/],
  ["hiv", /^(hiv|hiv test|hiv screen)$/],
  ["hepatitis_c", /^(hepatitis c|hep c|hcv antibody)$/],
  ["urine_acr", /^(urine acr|urine albumin|albumin creatinine ratio)$/],
];
const labNorm = (t: string) => t.toLowerCase().normalize("NFKD").replace(/[^a-z0-9+]+/g, " ").replace(/\s+/g, " ").trim();
export const labKeyFor = (name: string): string | null => {
  const n = labNorm(name);
  return LAB_SYNONYMS.find(([, re]) => re.test(n))?.[0] ?? null;
};

/* ------------------------------- active advice ------------------------------ */

/** How long advice without its own period stays in force for Ollie (meal plans, workouts). */
export const ADVICE_DAYS = 90;
const DAY_MS = 86_400_000;

export type RecordItems = { consultId: string; clinicianName: string; signedAt: Date; items: CarePlanItem[]; dismissed: Set<string>; /** The check-in the visit came from, e.g. "Joint pain" (warning-sign wording). */ about?: string | null };
export type ActiveAdvice = {
  nutrition: { from: string; instruction: string; tags: string[] }[];
  /** HARD constraints for workout design: never an exercise that involves any `avoid` entry. */
  restrictions: { from: string; instruction: string; avoid: string[]; until: string | null }[];
  warningSigns: { from: string; text: string; itemId: string; about?: string | null }[];
};

/**
 * NUTRITION and ACTIVITY advice still in force, and the warning signs, from the
 * patient's finished visits. An ACTIVITY item with a period ends after it;
 * other advice lasts ADVICE_DAYS. What the patient dismissed ("Not now") is not
 * applied to plans — EXCEPT a restriction: what the doctor said to avoid stays
 * a hard limit for its period whatever the patient tapped.
 */
export const activeAdvice = (records: RecordItems[], now: Date): ActiveAdvice => {
  const out: ActiveAdvice = { nutrition: [], restrictions: [], warningSigns: [] };
  for (const r of records) {
    const from = r.clinicianName.trim() ? `Dr. ${r.clinicianName.trim().split(/\s+/).slice(-1)[0]}` : "Your doctor";
    const age = now.getTime() - r.signedAt.getTime();
    for (const i of r.items) {
      if (i.type === "ACTIVITY") {
        const end = new Date(r.signedAt.getTime() + (i.durationDays ?? ADVICE_DAYS) * DAY_MS);
        if (end.getTime() > now.getTime()) out.restrictions.push({ from, instruction: i.instruction, avoid: i.avoid, until: i.durationDays ? end.toISOString().slice(0, 10) : null });
      } else if (i.type === "NUTRITION" && age < ADVICE_DAYS * DAY_MS && !r.dismissed.has(i.id)) {
        out.nutrition.push({ from, instruction: i.instruction, tags: i.tags });
      } else if (i.type === "WARNING_SIGN" && age < ADVICE_DAYS * DAY_MS) {
        out.warningSigns.push({ from, text: i.text, itemId: i.id, about: r.about ?? null });
      }
    }
  }
  return out;
};

/* ------------------------------ avoid matching ------------------------------ */

const norm = (t: string) => t.toLowerCase().normalize("NFKD").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
const stem = (w: string) => w.replace(/(ning|ing|ed|es|s)$/, "");

/**
 * What a restriction word also covers in an exercise name. Deliberately broad
 * (recall over precision): a doctor's "no running" must also keep out sprints
 * and treadmill intervals. Unknown words match on their own stem.
 */
const AVOID_FAMILIES: Record<string, string[]> = {
  run: ["run", "sprint", "jog", "treadmill", "shuttle", "high knee"],
  jump: ["jump", "plyo", "box jump", "burpee", "skip", "bound", "hop", "jumping jack", "jack"],
  squat: ["squat", "pistol", "wall sit", "thruster"],
  lunge: ["lunge", "split squat", "step up", "step-up", "bulgarian"],
  kneel: ["kneel", "kneeling", "half kneeling", "tall kneeling"],
  impact: ["jump", "plyo", "sprint", "run", "jog", "burpee", "skip", "bound", "hop", "box jump"],
  lift: ["deadlift", "clean", "snatch", "press", "row", "squat", "lift"],
  heavy: ["deadlift", "squat", "clean", "snatch"],
  twist: ["twist", "russian", "woodchop", "rotation"],
  overhead: ["overhead", "military press", "shoulder press", "snatch", "jerk", "handstand"],
  bend: ["deadlift", "good morning", "toe touch", "forward fold"],
  pivot: ["pivot", "cut", "agility", "shuttle", "lateral shuffle"],
  climb: ["climb", "stair", "step up", "step-up", "stepmill"],
  cycl: ["cycl", "bike", "spin"],
  swim: ["swim"],
};

/** The words an avoid entry stands for (its own stem plus its family). */
export const avoidTerms = (entry: string): string[] => {
  const words = norm(entry).split(" ").filter((w) => w.length >= 3 && !["the", "and", "any", "all", "for", "with", "too", "much", "heavy"].includes(w) || w === "heavy");
  const out = new Set<string>();
  for (const w of words) {
    const st = stem(w);
    out.add(st);
    for (const [k, fam] of Object.entries(AVOID_FAMILIES)) if (st.startsWith(k) || k.startsWith(st)) fam.forEach((f) => out.add(norm(f)));
  }
  return [...out].filter((t) => t.length >= 3);
};

/** Does this exercise (name / catalog key) involve anything the doctor said to avoid? Returns the entry it breaks. */
export const breaksAvoid = (exercise: string, avoid: string[]): string | null => {
  const hay = ` ${norm(exercise.replace(/[_:-]/g, " "))} `;
  for (const entry of avoid) for (const t of avoidTerms(entry)) if (hay.includes(` ${t}`)) return entry;
  return null;
};

/**
 * The hard limit on a designed session: every exercise — main work, warm-up
 * and cool-down items, and their written lines — that breaks a restriction is
 * taken out (not swapped: the designer already had the rule and a revision
 * pass). Returns what was removed so the card and reply can say so. A session
 * whose own activity is avoided (a "run") is reported as a whole.
 */
type Named = { name?: string; exerciseKey?: string | null };
type Designed = { title?: string | null; activityKey?: string | null; exercises?: Named[]; warmupItems?: Named[]; cooldownItems?: Named[]; warmup?: string[]; cooldown?: string[] };
export const enforceAvoid = <S extends Designed>(
  session: S,
  restrictions: { avoid: string[]; from: string }[]
): { session: S; removed: { name: string; because: string; from: string }[]; sessionBreaks: string | null } => {
  const all = restrictions.flatMap((r) => r.avoid.map((a) => ({ a, from: r.from })));
  if (!all.length) return { session, removed: [], sessionBreaks: null };
  const removed: { name: string; because: string; from: string }[] = [];
  const hitOf = (text: string) => all.find((x) => breaksAvoid(text, [x.a]));
  const keep = <T extends Named>(xs: T[] | undefined): T[] | undefined =>
    xs?.filter((e) => {
      const hit = hitOf(`${e.name ?? ""} ${e.exerciseKey ?? ""}`);
      if (hit) removed.push({ name: e.name ?? e.exerciseKey ?? "an exercise", because: hit.a, from: hit.from });
      return !hit;
    });
  const lines = (xs: string[] | undefined) => xs?.filter((l) => !hitOf(l));
  const out: S = { ...session };
  if (session.exercises) out.exercises = keep(session.exercises);
  if (session.warmupItems) out.warmupItems = keep(session.warmupItems);
  if (session.cooldownItems) out.cooldownItems = keep(session.cooldownItems);
  if (session.warmup) out.warmup = lines(session.warmup);
  if (session.cooldown) out.cooldown = lines(session.cooldown);
  const whole = hitOf(`${session.title ?? ""} ${session.activityKey ?? ""}`);
  return { session: out, removed, sessionBreaks: whole ? whole.a : null };
};

/* ----------------------------- warning-sign match ---------------------------- */

const STOP = new Set(["the", "and", "you", "your", "for", "with", "that", "this", "gets", "get", "very", "more", "than", "into", "from", "have", "has", "had", "are", "was", "were", "not", "any", "can", "cant", "when", "what", "then", "turn", "turns", "becomes", "become", "lot", "much", "feel", "feels", "start", "starts", "suddenly", "sudden", "new"]);
const content = (t: string) => [...new Set(norm(t).split(" ").filter((w) => w.length >= 3 && !STOP.has(w)).map(stem))];

/**
 * A check-in that describes something the doctor told the patient to watch for
 * (Dec 10 2026). Deterministic, recall-leaning, raise-only: a sign with one
 * content word matches on it; with more, on two of them. Feeds the red-flag
 * pass as a SEEK_CARE_NOW flag (never lowers anything).
 */
export const matchWarningSigns = (text: string, signs: { text: string; itemId: string }[]): { text: string; itemId: string }[] => {
  const words = new Set(content(text));
  return signs.filter((sgn) => {
    const need = content(sgn.text);
    if (!need.length) return false;
    const hits = need.filter((w) => words.has(w)).length;
    return need.length === 1 ? hits === 1 : hits >= 2;
  });
};
