import type { EscalationScript } from "./escalation";

/**
 * SAME-DAY CARE ALWAYS COMES WITH THE CARD (user ruling, Dec 8 2026).
 *
 * Whenever Ollie tells a patient to be seen today, the patient gets the
 * escalation card with "Ask an Ollo doctor now". Three paths lead there:
 *   (a) a SEEK_CARE_NOW criterion trips (escalation.ts, the interview holds);
 *   (b) the assessment's next step is SEE_SOMEONE_TODAY;
 *   (c) no rule tripped but Ollie's reply still advises same-day care — found
 *       here, in code, from the reply text (`detectSameDayAdvice`).
 * (b) and (c) carry no criterion: their copy below names no rule and no
 * publisher, because none matched. EMERGENCY and crisis keep their own scripts
 * and never become a consult.
 */

/** When to act: the time words that make advice same-day. */
const WHEN = String.raw`(?:today|the same day|same[- ]day|right away|straight away|promptly|as soon as possible|asap|urgently|now|this (?:morning|afternoon|evening))`;
const WHO = String.raw`(?:your|a|an)\s+(?:own\s+)?(?:doctor|gp|clinician|physician|care team|nurse|health ?care (?:provider|professional|team)|medical professional)`;

const ADVICE: RegExp[] = [
  // "contact your doctor today", "call your GP as soon as possible"
  new RegExp(String.raw`\b(?:contact|call|see|ring|phone|speak (?:to|with)|talk (?:to|with)|get in touch with|reach out to|visit)\s+${WHO}\b[^.;]*?\b${WHEN}\b`, "i"),
  // "be seen today", "get it checked as soon as possible", "should be looked at the same day"
  new RegExp(String.raw`\b(?:be|get|getting|being|have|having)\s+(?:it\s+|this\s+|that\s+|them\s+|yourself\s+)?(?:seen|checked(?: out)?|looked at|assessed|evaluated|examined)\b[^.;]*?\b${WHEN}\b`, "i"),
  // "prompt medical attention", "urgent medical care", "same-day assessment"
  /\b(?:prompt|urgent|same[- ]day|immediate)\s+(?:medical\s+)?(?:attention|care|assessment|evaluation|review)\b/i,
  // "an urgent care service / centre / clinic"
  /\burgent care\b/i,
  // "seek medical care today", "get help promptly"
  new RegExp(String.raw`\b(?:seek|get)\s+(?:medical\s+)?(?:care|attention|help|advice)\s+${WHEN}\b`, "i"),
];

/** Safety-netting ("if it gets worse…") is not same-day advice. "If you can" / "if possible" are not conditions. */
const CONDITIONAL = /\b(?:if|unless|in case|whenever|should (?:it|this|that|they|the|things|symptoms?|anything|you (?:notice|develop|get|feel|start)))\b/i;
const NOT_A_CONDITION = /\bif (?:you can|possible|you're able|you are able|you'd like|you want|you prefer)\b/gi;
const NEGATED = /\b(?:no need|(?:don't|do not|doesn't|does not|won't|will not) need|not necessary|isn't necessary|not urgent|no rush|nothing urgent)\b/i;
/** Emergency advice belongs to the emergency script — never a consult. */
const EMERGENCY = /\b(?:emergency|999|911|112|000|ambulance|a&e|\ber\b|emergency department)\b/i;

/**
 * The sentence of `text` that advises same-day care, or null. Deterministic:
 * sentence by sentence, conditional, negated and emergency sentences skipped;
 * nothing at all when the reply sends them to emergency care now.
 */
export const detectSameDayAdvice = (text: string): string | null => {
  const sentences = text
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s+|\s*[\n•·]\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  // A reply that sends them to emergency care now is past same-day: no consult beside it.
  if (sentences.some((s) => EMERGENCY.test(s) && !NEGATED.test(s) && !conditional(s))) return null;
  const s = sentences.find(advises);
  return s ? (s.length > 200 ? `${s.slice(0, 197)}…` : s) : null;
};

const conditional = (s: string) => CONDITIONAL.test(s.replace(NOT_A_CONDITION, ""));
/** One sentence that advises same-day care (not conditional, negated or emergency). */
const advises = (s: string) => !EMERGENCY.test(s) && !NEGATED.test(s) && !conditional(s) && ADVICE.some((re) => re.test(s));

/** `text` without the sentences `drop` matches; line breaks kept, emptied lines collapsed. */
const dropSentences = (text: string, drop: (sentence: string) => boolean): string =>
  text
    .split("\n")
    .map((line) => {
      const parts = line.split(/(?<=[.!?])\s+/);
      const kept = parts.filter((p) => !p.trim() || !drop(p.trim().replace(/^[•·*-]\s*/, "")));
      return kept.length === parts.length ? line : kept.join(" ").trim();
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

/**
 * A reply is either a card turn or a question turn, never both (Dec 8 2026:
 * "Worth being seen today" under "Does the pain come on with activity?" read
 * as two instructions at once). These two cut the half that doesn't belong.
 */
export const withoutSameDayAdvice = (text: string) => dropSentences(text, advises);
export const withoutQuestions = (text: string) => dropSentences(text, (s) => /\?["')\]]*$/.test(s));

const ACTION = "Contact your doctor today, or use an urgent care service. I'll keep everything you've told me ready to hand over.";

/** The card's fixed copy for (b) and (c): same level as (a), no criterion, nobody named as the source. */
export const sameDayScript = (from: "assessment" | "advice"): EscalationScript => ({
  level: "SEEK_CARE_NOW",
  title: "Worth being seen today",
  body:
    from === "assessment"
      ? "From everything you've told me, the next step is to have a clinician look at this today."
      : "I suggested having this looked at today. An Ollo doctor can look at what you've told me now.",
  criteria: [],
  action: ACTION,
});

/** What the clinician handout says about it (summary.ts). */
export type SameDayAdvice = { at: string; source: "model" | "assessment"; said: string };
