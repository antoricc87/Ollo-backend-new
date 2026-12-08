import encounterService from "../encounter/model/encounter.model";
import { escalationFor } from "../encounter/domain/escalation";
import { sameDayScript, withoutQuestions, withoutSameDayAdvice } from "../encounter/domain/sameDay";
import { shouldHalt } from "../encounter/domain/stateMachine";
import { escalationCard } from "./tools/checkin.tools";
import type { Card } from "./tools/registry";
import { sameDayAdviceNeedingCard } from "./turnChecks";

/** A cut that leaves nothing keeps the original: the card turn still needs words. */
const cut = (text: string, f: (t: string) => string) => f(text) || text;

/**
 * The post-reply check of a check-in turn (sameDay.ts). Same-day advice always
 * comes with the card (path c), and a reply is either a card turn or a
 * question turn, never both, and same-day care waits for the end of the
 * interview (Dec 8 2026):
 *  - a card that holds the interview (this turn's, or the one added here)
 *    takes the questions out of the reply: they choose on the card first;
 *  - mid-interview, same-day wording is cut, not carded — the card comes with
 *    the assessment, which cannot step down from same-day (assess_checkin), or
 *    when they stop early (sameDayCardOnEnd). Only a reply that would be empty
 *    without it still gets the card, holding the interview.
 * A matched SEEK_CARE_NOW criterion gets its own copy; with none, the fixed
 * copy and an `advised_same_day` event for the clinician handout. Never for an
 * emergency or a crisis halt.
 */
export async function sameDayTurn(patientId: string, threadId: string, text: string, cards: Card[]): Promise<{ card: Card | null; text: string }> {
  if (cards.some((c) => c.type === "checkin_escalation" && (c.data as any)?.canContinue)) return { card: null, text: cut(text, withoutQuestions) };
  const said = sameDayAdviceNeedingCard(text, cards);
  const none = { card: null, text };
  if (!said) return none;
  const active = await encounterService.activeForThread(patientId, threadId);
  if (!active) return none;
  const fresh = await encounterService.stateFor(patientId, active.row.id);
  if (!fresh) return none;
  const flags = fresh.state.redFlags;
  if (shouldHalt(flags) || flags.some((f) => f.level === "EMERGENCY")) return none;
  const id = active.row.id;
  const tripped = flags.length ? escalationFor(flags, fresh.region) : null;
  const script = tripped?.level === "SEEK_CARE_NOW" ? tripped : sameDayScript("advice");
  const interviewing = !["ROUTE", "CLOSED"].includes(String((fresh.row as any).phase));
  if (!interviewing) {
    if (script !== tripped) await encounterService.recordSameDayAdvice(id, "model", said);
    return { card: escalationCard(script, id, false) as Card, text };
  }
  // Finish first (Dec 8 2026): mid-interview, same-day wording waits for the assessment.
  // It is cut from the reply and, with no criterion behind it, noted — the assessment
  // cannot step down from it, so its card brings it back with "Ask an Ollo doctor now".
  const held = await encounterService.escalationHeld(id);
  if (script !== tripped) await encounterService.recordSameDayAdvice(id, "model", said);
  if (!held) {
    const rest = withoutSameDayAdvice(text);
    if (rest) return { card: null, text: rest };
  }
  if (!held) await encounterService.holdForEscalation(id);
  return { card: escalationCard(script, id, true) as Card, text: cut(text, withoutQuestions) };
}
