import { SAME_DAY_ACTION, SAME_DAY_TITLE, sameDayFootnote, type EscalationScript } from "./escalation";
import type { Region } from "../../agent/safety/policy";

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

/** "I can help you write a message to your care team" — the card replaces that offer. */
const CARE_TEAM_OFFER =
  /\b(?:(?:write|draft|send|compose)\b[^.?!]*\b(?:message|note)\b|(?:help you|I can|I could|want me to|shall I)\b[^.?!]*\b(?:message|write to|contact|email)\b)[^.?!]*\b(?:care team|doctor)\b/i;
/** Emergency direction that is not conditional or negated ("go to the emergency department"). */
const directsToEmergency = (s: string) => EMERGENCY.test(s) && !NEGATED.test(s) && !conditional(s);

/**
 * While a same-day criterion waits for the assessment (finish first, Dec 8
 * 2026): the model's own urgency lines — same-day advice, emergency direction,
 * the care-team offer — are cut; the assessment's card carries the criterion.
 * Only for text the model wrote: copy the safety rewrite added stays.
 */
const urgent = (s: string) => advises(s) || directsToEmergency(s);
export const withoutUrgency = (text: string) => dropSentences(text, (s) => urgent(s) || CARE_TEAM_OFFER.test(s));

/** The first sentence where the model itself urges care (same-day or emergency), or null. For the handout and the assessment floor. */
export const firstUrgentSentence = (text: string): string | null => {
  const s = text
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s+|\s*[\n•·]\s*/)
    .map((x) => x.trim())
    .find((x) => x && urgent(x));
  return s ? (s.length > 200 ? `${s.slice(0, 197)}…` : s) : null;
};

/** The model wrote the same message twice in a row (seen Dec 8 2026, "…none of these?Is any of this…"): keep one. */
export const collapseRepeat = (text: string) => {
  const m = text.trim().match(/^([\s\S]{20,}?)\s*\1$/);
  return m ? m[1].trim() : text;
};

export const endsWithQuestion = (text: string) => /\?["')\]]*\s*$/.test(text.trim());
export const withoutQuestions = (text: string) => dropSentences(text, (s) => /\?["')\]]*$/.test(s));

/** The card's copy for (b) and (c): same level and look as (a), nothing reported by a rule, nobody named as a source. */
export const sameDayScript = (from: "assessment" | "advice", region: Region | null = null): EscalationScript => ({
  level: "SEEK_CARE_NOW",
  title: SAME_DAY_TITLE,
  body:
    from === "assessment"
      ? "From everything you've told me, the next step is to have a clinician look at this today."
      : "I suggested having this looked at today. An Ollo doctor can look at what you've told me now.",
  reported: [],
  criteria: [],
  action: SAME_DAY_ACTION,
  footnote: sameDayFootnote(region),
});

/** What the clinician handout says about it (summary.ts). */
export type SameDayAdvice = { at: string; source: "model" | "assessment"; said: string };
