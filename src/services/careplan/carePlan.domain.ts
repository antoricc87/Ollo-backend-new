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

export const carePlanItemSchema = z.discriminatedUnion("type", [
  z.object({ id: s(64), type: z.literal("REFERRAL"), specialty: s(120), urgency: z.enum(["routine", "soon"]), reason: s(500) }),
  z.object({ id: s(64), type: z.literal("MEDICATION"), name: s(200), dose: opt(120), frequency: opt(120), duration: opt(120), notes: opt(500) }),
  z.object({ id: s(64), type: z.literal("TEST"), kind: z.enum(["lab", "imaging", "other"]), name: s(200), reason: opt(500) }),
  z.object({ id: s(64), type: z.literal("NUTRITION"), instruction: s(500), tags: z.array(z.enum(NUTRITION_TAGS)).max(7).default([]) }),
  z.object({ id: s(64), type: z.literal("ACTIVITY"), instruction: s(500), avoid: z.array(s(120)).max(10).default([]), durationDays: z.number().int().min(1).max(365).nullable().default(null) }),
  z.object({ id: s(64), type: z.literal("FOLLOW_UP"), inDays: z.number().int().min(1).max(365), reason: s(300) }),
  z.object({ id: s(64), type: z.literal("WARNING_SIGN"), text: s(300) }),
]);
/** Written out (the backend's tsconfig is not strict, so z.infer would make every field optional). */
export type CarePlanItem =
  | { id: string; type: "REFERRAL"; specialty: string; urgency: "routine" | "soon"; reason: string }
  | { id: string; type: "MEDICATION"; name: string; dose: string | null; frequency: string | null; duration: string | null; notes: string | null }
  | { id: string; type: "TEST"; kind: "lab" | "imaging" | "other"; name: string; reason: string | null }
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
