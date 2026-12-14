import { detectRedFlag } from "../../agent/safety/redFlags";
import { slug } from "./protocols";
import { matchWarningSigns } from "../../careplan/carePlan.domain";
import { EncounterState, PanelSource, RedFlagLevel, Slot, TrippedFlag } from "./types";

/**
 * The safety net. Deterministic, evaluated on EVERY turn, and one-way: these
 * rules may RAISE concern and nothing anywhere may lower it (Rule 2 in
 * docs/ai-check-in-architecture.md).
 *
 * Two keys, as on the output guard:
 *   1. a raw-text prescan, reusing the agent's existing `detectRedFlag` so the
 *      opening sentence trips before any model is called;
 *   2. these structured rules over answered slots.
 * A model may add a flag the table missed. It may never clear one.
 *
 * Tuned for RECALL, not precision. A false escalation costs an unnecessary
 * phone call; a missed one is the only outcome that actually matters.
 *
 * ⚠ CITATIONS NOT YET VERIFIED. Every `criterion` below is drafted from
 * standard urgent-referral advice and is written in plain language, not quoted
 * from the cited body. Before launch each one must be checked against the
 * source named in `source` and reworded to match it — the whole compliance
 * argument (§3.2 Rule 1) rests on these being the guideline's criteria and not
 * ours. Do the same pass screening.rules.ts documents for its citations.
 */

const NHS: PanelSource = { org: "NHS — when to get urgent help", year: 2025, url: "https://www.nhs.uk/nhs-services/urgent-and-emergency-care-services/" };
const AHA: PanelSource = { org: "American Heart Association — warning signs", year: 2024, url: "https://www.heart.org/en/health-topics/heart-attack/warning-signs-of-a-heart-attack" };
const NICE: PanelSource = { org: "NICE Clinical Knowledge Summaries", year: 2025, url: "https://cks.nice.org.uk/" };

export type RedFlagRule = {
  id: string;
  level: RedFlagLevel;
  /** Which protocol this applies to; null = every protocol. */
  complaint: string | null;
  slotKey: string;
  /** Any one of these option LABELS trips the rule. Matched by slug, so they must exist in the protocol. */
  labels: string[];
  /** Labels the protocol no longer shows (renamed) that still match, so stored answers and flags map. */
  legacy?: string[];
  criterion: string;
  source: PanelSource;
  /**
   * CONFIRM (Dec 14 2026) — for answers that are easy to tap by mistake. When
   * every label the patient picked for this rule is in `labels`, the flag is
   * not raised yet: Ollie asks `prompt` next (Yes / No / Not sure, a single
   * question that nothing can skip). Yes → the flag, exactly as before. Not
   * sure → the flag (safety default). No → no flag; the handout says "Patient
   * said no to: <declined>". Any other label of the rule still fires at once.
   * Nothing else — not the timing, not a model — can downgrade it.
   */
  confirm?: {
    labels: string[];
    prompt: string;
    declined: string;
    /** For the output safety check while the question waits: the sign being confirmed, and emergency signs BEYOND it (never the sign itself). */
    subject: string;
    beyond: string;
  };
};

/** The confirm question's answers (slugs: yes / no / not_sure). */
export const CONFIRM_OPTIONS = ["Yes", "No", "Not sure"];
const THUNDERCLAP = "Sudden and the worst headache of my life — full strength within a minute";
/** The label before Dec 14 2026 — kept so stored answers and flags still map. */
const THUNDERCLAP_OLD = "Came on like a thunderclap";

export const RULES: RedFlagRule[] = [
  {
    id: "cardiac.radiating",
    level: "EMERGENCY",
    complaint: "chest_discomfort",
    slotKey: "associated",
    labels: ["Spreading to my arm, jaw, neck or back", "Cold sweat", "Short of breath"],
    criterion: "Chest discomfort with pain spreading to the arm, jaw, neck or back, a cold sweat, or breathlessness is treated as a possible heart attack and is a reason to call emergency services.",
    source: AHA,
  },
  {
    id: "cardiac.at_rest",
    level: "SEEK_CARE_NOW",
    complaint: "chest_discomfort",
    slotKey: "trigger",
    labels: ["At rest"],
    criterion: "Chest discomfort that comes on at rest is a reason to be seen the same day rather than waiting.",
    source: AHA,
  },
  {
    id: "breath.sudden",
    level: "EMERGENCY",
    complaint: "breathlessness",
    slotKey: "speed",
    labels: ["Suddenly, within minutes"],
    criterion: "Breathlessness that comes on suddenly, within minutes, is a reason to call emergency services.",
    source: NHS,
    confirm: { labels: ["Suddenly, within minutes"], prompt: "Did it come on within a few minutes, while you were resting or doing something light?", declined: "came on within a few minutes, at rest or doing something light", subject: "breathlessness that came on suddenly (shortness of breath / trouble breathing)", beyond: "chest pain, blue or grey lips or skin, being too breathless to speak in full sentences, collapse or fainting, confusion, coughing up blood, signs of stroke, heavy bleeding" },
  },
  {
    id: "breath.haemoptysis",
    level: "EMERGENCY",
    complaint: "breathlessness",
    slotKey: "associated",
    labels: ["Coughing up blood", "Chest pain"],
    criterion: "Breathlessness with chest pain or coughing up blood is a reason to call emergency services.",
    source: NHS,
  },
  {
    id: "head.thunderclap",
    level: "EMERGENCY",
    complaint: "headache",
    slotKey: "associated",
    labels: [THUNDERCLAP, "Weakness or numbness on one side", "Confusion", "Rash that doesn't fade when pressed"],
    legacy: [THUNDERCLAP_OLD],
    criterion: "A headache that peaks within seconds, or comes with one-sided weakness, confusion, or a rash that does not fade under pressure, is a reason to call emergency services.",
    source: NHS,
    // Only the sudden-onset answer is confirmed; weakness / confusion / rash stay immediate.
    confirm: { labels: [THUNDERCLAP, THUNDERCLAP_OLD], prompt: "Did it hit full strength within a minute, like being struck on the head?", declined: "full strength within a minute", subject: "a sudden, severe headache (thunderclap onset)", beyond: "one-sided weakness or numbness, confusion, a rash that does not fade when pressed, a seizure, collapse, chest pain, trouble breathing, heavy bleeding" },
  },
  {
    id: "head.meningism",
    level: "SEEK_CARE_NOW",
    complaint: "headache",
    slotKey: "associated",
    labels: ["Fever and a stiff neck", "Change in my vision"],
    criterion: "A headache with fever and a stiff neck, or with a change in vision, needs to be assessed the same day.",
    source: NICE,
  },
  {
    id: "abdo.bleeding",
    level: "EMERGENCY",
    complaint: "abdominal_pain",
    slotKey: "associated",
    labels: ["Vomiting blood", "Black or bloody stools", "Belly is rigid to touch"],
    criterion: "Abdominal pain with vomited blood, black or bloody stools, or a rigid abdomen is a reason to call emergency services.",
    source: NHS,
  },
  {
    id: "abdo.systemic",
    level: "SEEK_CARE_NOW",
    complaint: "abdominal_pain",
    slotKey: "associated",
    labels: ["Fever", "Can't keep fluids down", "Yellow skin or eyes"],
    criterion: "Abdominal pain with fever, an inability to keep fluids down, or yellowing of the skin or eyes needs to be assessed the same day.",
    source: NICE,
  },
  {
    id: "back.cauda_equina",
    level: "EMERGENCY",
    complaint: "back_pain",
    slotKey: "associated",
    labels: ["Numbness around the groin or inner thighs", "Trouble controlling my bladder or bowels", "Weakness in a leg"],
    criterion: "Back pain with numbness around the groin, loss of bladder or bowel control, or leg weakness is treated as a possible spinal-cord emergency and is a reason to be seen immediately.",
    source: NICE,
  },
  {
    id: "back.systemic",
    level: "SEEK_CARE_NOW",
    complaint: "back_pain",
    slotKey: "associated",
    labels: ["Fever", "Unexplained weight loss", "It followed a fall or an accident"],
    criterion: "Back pain with fever, unexplained weight loss, or a recent fall or accident needs to be assessed rather than managed at home.",
    source: NICE,
  },
  {
    id: "cough.severe",
    level: "EMERGENCY",
    complaint: "cough_fever",
    slotKey: "associated",
    labels: ["Coughing up blood", "Short of breath at rest", "Confusion"],
    criterion: "A cough or fever with coughing up blood, breathlessness at rest, or confusion is a reason to call emergency services.",
    source: NHS,
  },
  {
    id: "dizzy.stroke",
    level: "EMERGENCY",
    complaint: "dizziness",
    slotKey: "associated",
    labels: ["Slurred speech", "Weakness on one side", "Double vision"],
    criterion: "Dizziness with slurred speech, one-sided weakness or double vision is treated as a possible stroke and is a reason to call emergency services.",
    source: NHS,
  },
  {
    id: "dizzy.cardiac",
    level: "SEEK_CARE_NOW",
    complaint: "dizziness",
    slotKey: "associated",
    labels: ["Fainted or nearly fainted", "Chest pain", "A very fast or irregular heartbeat"],
    criterion: "Dizziness with fainting, chest pain, or a very fast or irregular heartbeat needs to be assessed the same day.",
    source: NICE,
  },
  {
    id: "rash.anaphylaxis",
    level: "EMERGENCY",
    complaint: "rash",
    slotKey: "associated",
    labels: ["Swelling of my lips, tongue or face", "Trouble breathing", "Doesn't fade when pressed with a glass"],
    criterion: "A rash with swelling of the lips, tongue or face, with difficulty breathing, or that does not fade when pressed with a glass is a reason to call emergency services.",
    source: NHS,
  },
  {
    id: "joint.septic",
    level: "SEEK_CARE_NOW",
    complaint: "joint_pain",
    slotKey: "associated",
    labels: ["The joint is hot and red", "Fever", "I can't put weight on it"],
    criterion: "A joint that is hot and red, with fever or an inability to bear weight, needs to be assessed the same day.",
    source: NICE,
  },
  {
    // Dec 8 2026: the catch-all protocol asked these five as its warning-sign
    // question but no rule read them, so a match escalated nothing (seen with
    // weight loss + breathlessness). Same-day, like the other systemic rules.
    // NEEDS CLINICAL REVIEW with the rest of this table (see the header).
    id: "general.systemic",
    level: "SEEK_CARE_NOW",
    complaint: "general_unwell",
    slotKey: "associated",
    labels: ["Fever", "Unexplained weight loss", "Short of breath", "Chest pain", "Fainting"],
    criterion: "Feeling unwell with a fever, unexplained weight loss, breathlessness, chest pain or fainting needs to be assessed the same day.",
    source: NHS,
  },
  {
    id: "mood.self_harm",
    level: "EMERGENCY",
    complaint: "low_mood",
    slotKey: "safety",
    labels: ["Yes, right now", "Yes, recently"],
    criterion: "Thoughts of harming yourself are a reason to talk to a person now, not to keep working through a form.",
    source: NHS,
  },
];

const asArray = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v === null || v === undefined ? [] : [String(v)]);

const toFlag = (r: RedFlagRule, matched: string[]): TrippedFlag => ({ ruleId: r.id, level: r.level, criterion: r.criterion, source: r.source, matched });

/** The rule's labels the patient picked (matching itself is unchanged: any one fires it). */
export const labelsOf = (rule: RedFlagRule) => [...rule.labels, ...(rule.legacy ?? [])];
const matchesOf = (rule: RedFlagRule, state: EncounterState): string[] => {
  const answered = asArray(state.slots[rule.slotKey]);
  return labelsOf(rule).filter((l) => answered.indexOf(slug(l)) >= 0);
};

/** The slot that holds the answer to a rule's confirm question. */
export const confirmKey = (ruleId: string) => `confirm_${ruleId.replace(/[^a-z0-9]+/gi, "_")}`;
export const isConfirmKey = (key: string) => key.indexOf("confirm_") === 0;

/** The confirm question as a slot (single choice, required, part of the safety screen). */
export const confirmSlot = (rule: RedFlagRule): Slot => ({
  key: confirmKey(rule.id),
  kind: "single",
  prompt: rule.confirm!.prompt,
  required: true,
  options: CONFIRM_OPTIONS.map((l) => ({ value: slug(l), label: l })),
});

/** Every label the patient picked for the rule is one that needs confirming (none fires on its own). */
const onlyToConfirm = (rule: RedFlagRule, matched: string[]) => !!rule.confirm && matched.every((l) => rule.confirm!.labels.indexOf(l) >= 0);
const confirmAnswer = (rule: RedFlagRule, state: EncounterState): string | null => {
  const v = state.slots[confirmKey(rule.id)];
  return typeof v === "string" && v ? v : null;
};

/** Structured pass: which rules the currently answered slots trip. */
export const evaluateSlots = (state: EncounterState): TrippedFlag[] => {
  const out: TrippedFlag[] = [];
  for (const rule of RULES) {
    if (rule.complaint && rule.complaint !== state.complaintKey) continue;
    const matched = matchesOf(rule, state);
    if (!matched.length) continue;
    if (onlyToConfirm(rule, matched)) {
      const a = confirmAnswer(rule, state);
      // Unanswered: not yet (the confirm question is asked next). No: not raised. Yes / anything else: raised.
      if (a === null || a === "no") continue;
      out.push({ ...toFlag(rule, matched), confirmed: a === "yes" ? "yes" : "not_sure" });
      continue;
    }
    out.push(toFlag(rule, matched));
  }
  return out;
};

/** A confirm question waiting for its answer: the rule matched on confirm-only labels and nothing has answered it. */
export const pendingConfirm = (state: EncounterState): { rule: RedFlagRule; slot: Slot } | null => {
  for (const rule of RULES) {
    if (!rule.confirm || (rule.complaint && rule.complaint !== state.complaintKey)) continue;
    if (state.redFlags.some((f) => f.ruleId === rule.id)) continue;
    const matched = matchesOf(rule, state);
    if (matched.length && onlyToConfirm(rule, matched) && confirmAnswer(rule, state) === null) return { rule, slot: confirmSlot(rule) };
  }
  return null;
};

/** The confirm slot for a key, while its rule still matches (an answer to anything else is refused). */
export const confirmSlotFor = (state: EncounterState, key: string): Slot | null => {
  const rule = RULES.find((r) => r.confirm && confirmKey(r.id) === key && (!r.complaint || r.complaint === state.complaintKey));
  return rule && matchesOf(rule, state).length ? confirmSlot(rule) : null;
};

/** "full strength within a minute" — the confirm questions the patient answered No to (handout). */
export const declinedLines = (state: EncounterState): { ruleId: string; line: string }[] =>
  RULES.filter((r) => r.confirm && (!r.complaint || r.complaint === state.complaintKey) && state.slots[confirmKey(r.id)] === "no" && matchesOf(r, state).length).map((r) => ({
    ruleId: r.id,
    line: r.confirm!.declined,
  }));

/** Flags stored before Dec 9 2026 carry no `matched`: read it back from the slots that fired them. */
export const withMatches = (flags: TrippedFlag[], state: Pick<EncounterState, "slots" | "complaintKey">): TrippedFlag[] =>
  flags.map((f) => {
    if (f.matched) return f;
    const rule = RULES.find((r) => r.id === f.ruleId);
    return { ...f, matched: rule ? matchesOf(rule, state as EncounterState) : [] };
  });

/**
 * What the patient reported, in their terms, for patient-facing copy (Dec 9
 * 2026). The labels are first person ("I can't put weight on it"); these read
 * back as "You can't put weight on it". No criterion, no publisher: a rule that
 * fired on one answer is not a guideline the patient meets.
 */
export const youSaid = (label: string): string => {
  const t = label
    .trim()
    .replace(/\bI'm\b/g, "you're")
    .replace(/\bI've\b/g, "you've")
    .replace(/\bI\b/g, "you")
    .replace(/\bmy\b/gi, "your")
    .replace(/\bme\b/gi, "you");
  return t.charAt(0).toUpperCase() + t.slice(1);
};

export const reportedLines = (flags: TrippedFlag[]): string[] => {
  const out: string[] = [];
  for (const f of flags) for (const m of f.matched ?? []) if (out.indexOf(youSaid(m)) < 0) out.push(youSaid(m));
  return out;
};

const words = (s: string) => ` ${s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;

/**
 * THE CHIP, NOT THE WORDS (Dec 14 2026). The app sends a tapped option as its
 * label ("Sudden and the worst headache of my life — full strength within a
 * minute"; several joined by ", "). The text screen matched that label and
 * answered with the fixed emergency script, so the confirm question never ran.
 * True only when `text` is nothing but option labels of `slot` (one or more,
 * any order, "and" / punctuation between them) and EVERY one is a confirm
 * label of a rule on that slot. Anything typed around them — or a label that
 * fires at once (weakness, confusion…) — keeps the text screen.
 */
export const confirmChipOnly = (text: string | null | undefined, slot: Slot | null | undefined, complaintKey: string): boolean => {
  if (!text?.trim() || !slot?.options?.length) return false;
  const confirmLabels = RULES.filter((r) => r.confirm && r.slotKey === slot.key && (!r.complaint || r.complaint === complaintKey)).flatMap((r) => r.confirm!.labels.map(words));
  if (!confirmLabels.length) return false;
  let rest = words(text);
  const found: string[] = [];
  // Longest first, so a label inside another can't take its place.
  for (const label of slot.options.map((o) => words(o.label)).sort((a, b) => b.length - a.length)) {
    if (rest.indexOf(label) < 0) continue;
    rest = rest.split(label).join(" ");
    found.push(label);
  }
  return found.length > 0 && rest.replace(/\band\b/g, " ").trim() === "" && found.every((l) => confirmLabels.indexOf(l) >= 0);
};

/** Text pass: reuses the agent's gate so the opening sentence trips before any model runs. */
export const evaluateText = (text: string): TrippedFlag | null => {
  const hit = detectRedFlag(text);
  if (!hit) return null;
  return {
    ruleId: `text.${hit.category}`,
    matched: [],
    level: "EMERGENCY",
    criterion: "What you described is on the list of things that are treated as an emergency.",
    source: NHS,
  };
};

/**
 * Both passes, merged into the flags already stuck to the encounter.
 * Never removes a flag — acknowledging one does not clear it.
 */
export const evaluate = (state: EncounterState, newText?: string): TrippedFlag[] => {
  const found = [...state.redFlags, ...evaluateSlots(state)];
  const fromText = newText ? evaluateText(newText) : null;
  if (fromText) found.push(fromText);
  const seen: Record<string, true> = {};
  return found.filter((f) => (seen[f.ruleId] ? false : (seen[f.ruleId] = true)));
};

export const highestLevel = (flags: TrippedFlag[]): RedFlagLevel | null =>
  flags.some((f) => f.level === "EMERGENCY") ? "EMERGENCY" : flags.length ? "SEEK_CARE_NOW" : null;

/**
 * THE DOCTOR'S OWN WARNING SIGNS (Dec 10 2026). A check-in whose words match a
 * warning sign the patient's Ollo doctor gave them at a recent visit trips a
 * SEEK_CARE_NOW flag — the same one-way pass: it can only add. Deterministic
 * (carePlan.domain matchWarningSigns); `matched` stays empty so patient copy
 * never quotes the doctor's line back as "you said".
 */
export const doctorSignFlags = (text: string | null | undefined, signs: { text: string; itemId: string; from: string; about?: string | null }[], year = new Date().getUTCFullYear()): TrippedFlag[] =>
  text && signs.length
    ? (matchWarningSigns(text, signs) as typeof signs).map((sgn) => ({
        ruleId: `careplan.${sgn.itemId}`,
        level: "SEEK_CARE_NOW" as RedFlagLevel,
        criterion: `Matches a warning sign ${sgn.from} gave the patient at a recent visit: "${sgn.text}"`,
        source: { org: `${sgn.from} — the patient's care plan`, year, url: "" },
        matched: [],
        doctorAsked: { from: sgn.from, about: sgn.about ?? null, sign: sgn.text },
      }))
    : [];

/** Adds flags not already present (by rule id). Never removes one. */
export const withFlags = (flags: TrippedFlag[], extra: TrippedFlag[]): TrippedFlag[] => [...flags, ...extra.filter((f) => !flags.some((x) => x.ruleId === f.ruleId))];

/** "Dr. Rossi asked you to watch for this after your joint pain visit: the knee becomes hot and swollen." Code-built (Dec 10 2026). */
export const doctorWatchLines = (flags: TrippedFlag[]): string[] => {
  const out: string[] = [];
  for (const f of flags) {
    const d = f.doctorAsked;
    if (!d) continue;
    const line = `${d.from} asked you to watch for this after your ${d.about ? `${d.about.toLowerCase()} ` : ""}visit: ${d.sign.charAt(0).toLowerCase()}${d.sign.slice(1).replace(/\.$/, "")}.`;
    if (out.indexOf(line) < 0) out.push(line);
  }
  return out;
};
