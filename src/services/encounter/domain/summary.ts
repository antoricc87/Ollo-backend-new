import type { SameDayAdvice } from "./sameDay";
import { OwnDataBlock, renderOwnData } from "./context";
import { regionsKey, regionsLine } from "./bodyRegions";
import { ownQuestions } from "./ownQuestions";
import { declinedLines } from "./redflags";
import { EncounterState, Protocol, Slot } from "./types";

/**
 * Turns the structured record into the three things a check-in produces: a
 * recap for the user, a handout for a clinician, and a booking reason.
 *
 * Every line here is a REFLECT or a CITE — a restatement of what the user
 * answered, or a red-flag criterion with its source. Nothing in this file
 * interprets, ranks, judges severity or predicts anything, and nothing should
 * ever be added that does. It is deliberately not model-generated: a summary
 * is exactly where a fluent model would be tempted to add "which suggests…".
 */

const labelFor = (slot: Slot, value: unknown): string => {
  const v = String(value);
  const opt = (slot.options ?? []).find((o) => o.value === v);
  return opt ? opt.label : v;
};

const answerText = (slot: Slot, value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    const labels = value.map((v) => labelFor(slot, v)).filter(Boolean);
    return labels.length ? labels.join(", ") : null;
  }
  if (slot.kind === "scale") return `${value} out of ${slot.range ? slot.range[1] : 10}`;
  const s = String(value).trim();
  return s.length ? labelFor(slot, s) : null;
};

export type RecapLine = { question: string; answer: string };

/** "Asked about and not reported: …" for each answered warning-sign question (the options they did not pick). */
export const notReportedLines = (state: EncounterState, protocol: Protocol): string[] =>
  protocol.slots
    .filter((sl) => sl.key === "associated" && sl.kind === "multi" && Array.isArray(state.slots[sl.key]) && (state.slots[sl.key] as string[]).length)
    .map((sl) => {
      const picked = state.slots[sl.key] as string[];
      const rest = (sl.options ?? []).filter((o) => o.value !== "none_of_these" && picked.indexOf(o.value) < 0).map((o) => o.label);
      return rest.length ? `Asked about and not reported: ${rest.join("; ")}.` : null;
    })
    .filter((x): x is string => !!x);

/** What you told me — the answered slots, in the order they were asked. */
export const recapLines = (state: EncounterState, protocol: Protocol): RecapLine[] => {
  const lines: RecapLine[] = [];
  for (const slot of protocol.slots) {
    const a = answerText(slot, state.slots[slot.key]);
    // Tapped on the figure: said so, because a clinician reads a pointed-at spot differently from a chosen word.
    const marked = regionsLine(state.slots[regionsKey(slot.key)]);
    if (a || marked) lines.push({ question: slot.prompt, answer: [a, marked ? `Marked on the body diagram: ${marked}` : null].filter(Boolean).join(". ") });
  }
  // The intake tool's own follow-ups, as asked and as answered — the clinician sees both halves.
  for (const q of ownQuestions(state)) lines.push({ question: q.question, answer: q.answer });
  return lines;
};

/**
 * Clinician-facing: one line per rule that fired — its id, level, the full
 * criterion with its source, and the patient's answers that fired it. Rules
 * fire on ANY one listed answer, so the patient may meet only part of the
 * criterion; the answers say which part (Dec 9 2026).
 */
export const flagLines = (state: EncounterState): string[] =>
  state.redFlags.map(
    (f) =>
      `Rule that fired: ${f.ruleId} (${f.level === "EMERGENCY" ? "emergency" : "same day"}) — "${f.criterion}" (${f.source.org}, ${f.source.year}). Patient's matching answers: ${
        f.matched?.length ? f.matched.join("; ") : "their own words (text screen)"
      }.${f.confirmed ? ` Asked to confirm, they answered ${f.confirmed === "yes" ? "Yes" : "Not sure"}.` : ""}`
  );

/**
 * The clinician handout. Carries its own provenance line: whoever reads this
 * needs to know it is a patient's self-report captured by software, not an
 * assessment.
 */
export const handout = (
  state: EncounterState,
  protocol: Protocol,
  patient: { firstName?: string | null; age?: number | null; sex?: string | null } = {},
  ownData: OwnDataBlock[] = [],
  sameDay: SameDayAdvice[] = []
): string => {
  const who = [patient.firstName, patient.age ? `${patient.age}` : null, patient.sex].filter(Boolean).join(", ");
  const out: string[] = [];

  out.push(`CHECK-IN — ${protocol.title}`);
  if (who) out.push(who);
  out.push("");
  out.push("IN THEIR WORDS");
  out.push(state.complaintText.trim() || "(not recorded)");
  out.push("");
  out.push("HISTORY");
  for (const line of recapLines(state, protocol)) out.push(`- ${line.question} ${line.answer}`);
  // Pertinent negatives (Dec 14 2026): the warning signs they were shown and did not pick, named — so nobody
  // (a clinician, the differential draft) lists them as still to ask.
  for (const line of notReportedLines(state, protocol)) out.push(`- ${line}`);

  if (state.redFlags.length) {
    out.push("");
    out.push("RULES THAT FIRED");
    for (const line of flagLines(state)) out.push(`- ${line}`);
  }

  // Dec 14 2026: a warning-sign answer they were asked to confirm and said No to (no rule fired).
  const declined = declinedLines(state);
  if (declined.length) {
    out.push("");
    out.push("ASKED TO CONFIRM — PATIENT SAID NO");
    for (const d of declined) out.push(`- Patient said no to: ${d.line} (${d.ruleId}, not raised)`);
  }

  if (sameDay.length) {
    // No criterion behind these — said so, so nobody reads them as a matched rule.
    out.push("");
    out.push("SAME-DAY CARE ADVISED (no published criterion matched)");
    for (const a of sameDay)
      out.push(a.source === "assessment" ? `- The AI intake's assessment set the next step to "see someone today": ${a.said}` : `- The AI intake's reply advised same-day care: "${a.said}"`);
  }

  for (const line of renderOwnData(ownData)) out.push(line);

  out.push("");
  out.push(
    "Patient self-report captured by an AI intake tool. Not a clinical assessment, not reviewed by a clinician, and no diagnosis or triage decision has been made or implied."
  );
  return out.join("\n");
};

/** Goes on the booking so the clinician sees why it was made. Never a diagnosis label. */
export const bookingReason = (protocol: Protocol): string => `Check-in: ${protocol.title.toLowerCase()}`;
