import { REGIONS, Region, emergencyNumbersLine } from "../../agent/safety/policy";
import { doctorWatchLines, reportedLines, RULES } from "./redflags";
import { RedFlagLevel, TrippedFlag } from "./types";

/**
 * ESCALATE copy. Fixed strings assembled from a region table — never generated
 * at runtime, because this is the one output where a model getting creative is
 * unacceptable.
 *
 * HONEST REASONS (Dec 9 2026). Rules fire on ANY one of their answers, so a
 * patient who said only "I can't put weight on it" was told they met "a joint
 * that is hot and red, with fever or an inability to bear weight (NICE)". They
 * met none of the rest. So the patient is told what THEY reported (`reported`,
 * their own answers read back) and the step — never a criterion, never a
 * publisher, until a rule fires only when every condition in it is met. The
 * rule id, full criterion, source and matching answers stay in the event log
 * and the clinician handout (summary.ts).
 *
 * The scripts still say nothing about how serious it is or what it might be.
 */

export type EscalationScript = {
  level: RedFlagLevel;
  title: string;
  body: string;
  /** What the patient reported that fired it, in their terms ("You can't put weight on it"). The app shows it under "What you told me". */
  reported: string[];
  /** Kept for app builds from before Dec 9 2026, which render it: always empty now — no criterion is quoted to the patient. */
  criteria: string[];
  action: string;
  /** The small print under the buttons (same-day only): when to use urgent care or emergency services instead. */
  footnote: string | null;
  /**
   * "Correct an answer" (Dec 14 2026): the tapped answers behind this card the
   * patient may say were a mistake — a listed rule only (never typed words, a
   * doctor's warning sign, or a crisis). The endpoint checks again.
   */
  correctable?: { ruleId: string; answers: string[] }[];
};

/** Same-day level, everywhere it is shown (escalation, assessment, the model's own advice). */
export const SAME_DAY_TITLE = "Let's get this checked today";
export const SAME_DAY_ACTION = "An Ollo doctor can look at what you've told me now, or contact your own doctor today. I'll keep everything ready to hand over.";
export const sameDayFootnote = (region?: Region | null) =>
  `If it gets much worse before then, use urgent care, or call ${region ? REGIONS[region].emergencyNumber : emergencyNumbersLine(null)} in an emergency.`;

/** The flags of this card a patient may correct: a table rule matched on their tapped answers. */
export const correctableOf = (flags: TrippedFlag[]) =>
  flags
    .filter((f) => !f.doctorAsked && !!f.matched?.length && f.ruleId !== "mood.self_harm" && RULES.some((r) => r.id === f.ruleId))
    .map((f) => ({ ruleId: f.ruleId, answers: f.matched ?? [] }));

export const escalationFor = (flags: TrippedFlag[], region?: Region | null): EscalationScript | null => {
  if (!flags.length) return null;
  const emergency = flags.filter((f) => f.level === "EMERGENCY");
  const numbers = region ? REGIONS[region].emergencyNumber : emergencyNumbersLine(null);
  const reported = reportedLines(emergency.length ? emergency : flags);

  if (flags.some((f) => f.ruleId === "mood.self_harm" || f.ruleId === "text.self_harm")) {
    return {
      level: "EMERGENCY",
      title: "Please talk to someone now",
      body: "I'm glad you told me. I'm not the right kind of help for this, and I don't want to keep you filling in a form.",
      reported: [],
      criteria: [],
      action: `Call your local emergency number (${numbers}) if you're in immediate danger. You can also reach ${
        region ? REGIONS[region].crisisLine : "988 (Suicide & Crisis Lifeline) in the US"
      } any time.`,
      footnote: null,
    };
  }

  if (emergency.length) {
    return {
      level: "EMERGENCY",
      title: "This is on the list of things that shouldn't wait",
      body: "What you've told me is on the list of things clinicians treat as an emergency. I can't tell you how serious your situation is — but I can tell you this is on that list.",
      reported,
      criteria: [],
      action: `Call your local emergency number now (${numbers}) or get to the nearest emergency department. Don't drive yourself.`,
      footnote: null,
      correctable: correctableOf(emergency),
    };
  }

  // Their own doctor's warning sign (Dec 10 2026): say who asked them to watch for it. Same escalation, same step.
  const watched = doctorWatchLines(flags);
  return {
    level: "SEEK_CARE_NOW",
    title: SAME_DAY_TITLE,
    body: watched.length
      ? `${watched.join(" ")} That's worth having a clinician look at today, rather than waiting.`
      : reported.length ? "That's worth having a clinician look at today, rather than waiting." : "What you've told me is worth having a clinician look at today, rather than waiting.",
    reported,
    criteria: [],
    action: SAME_DAY_ACTION,
    footnote: sameDayFootnote(region),
    correctable: correctableOf(flags),
  };
};

/** The neutral close. Deliberately carries no verdict — it is a REFLECT plus a ROUTE. */
export const NEUTRAL_CLOSE =
  "That's everything written down. I can't tell you how serious this is or what's causing it — that needs a clinician. Here's how to get it looked at.";
