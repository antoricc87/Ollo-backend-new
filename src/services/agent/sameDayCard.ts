import encounterService from "../encounter/model/encounter.model";
import { escalationFor } from "../encounter/domain/escalation";
import { endsWithQuestion, firstUrgentSentence, sameDayScript, withoutQuestions, withoutSameDayAdvice, withoutUrgency } from "../encounter/domain/sameDay";
import { shouldHalt } from "../encounter/domain/stateMachine";
import { pendingConfirm } from "../encounter/domain/redflags";
import type { PendingConfirm } from "./safety/outputCheck";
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
/**
 * This thread's interview while it is still asking (finish first, Dec 8 2026):
 * not assessed, no emergency or crisis criterion, not held for a choice. Null
 * otherwise. `criteria`: same-day ones waiting for the assessment; `advised`:
 * same-day care Ollie itself already urged (cut from its replies, kept here).
 */
async function askingInterview(patientId: string, threadId: string | null) {
  if (!threadId) return null;
  const active = await encounterService.activeForThread(patientId, threadId);
  if (!active) return null;
  const fresh = await encounterService.stateFor(patientId, active.row.id);
  if (!fresh || ["ROUTE", "CLOSED"].includes(String((fresh.row as any).phase))) return null;
  const flags = fresh.state.redFlags;
  if (shouldHalt(flags) || flags.some((f) => f.level === "EMERGENCY")) return null;
  if (await encounterService.escalationHeld(active.row.id)) return null;
  const advised = (await encounterService.sameDayAdvice(active.row.id)).filter((a) => a.source === "model").map((a) => a.said);
  return { id: active.row.id, criteria: flags.map((f) => f.criterion), advised };
}

/**
 * What is waiting for the assessment, for the output safety check: not
 * mentioning it again mid-interview is not a "missed red flag".
 */
export async function deferredSameDay(patientId: string, threadId: string | null): Promise<string[]> {
  const i = await askingInterview(patientId, threadId);
  return i ? [...i.criteria, ...i.advised.map((a) => `Ollie already advised: "${a}"`)] : [];
}

/** The confirm question this thread's check-in is about to ask (Dec 14 2026), for the output safety check. */
export async function pendingConfirmFor(patientId: string, threadId: string | null): Promise<PendingConfirm[]> {
  const active = threadId ? await encounterService.activeForThread(patientId, threadId) : null;
  const c = active ? pendingConfirm(active.state) : null;
  return c ? [{ prompt: c.rule.confirm!.prompt, subject: c.rule.confirm!.subject, beyond: c.rule.confirm!.beyond }] : [];
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
/**
 * `ask` as the reply's last sentence, exactly once (Dec 14 2026: a rewrite put
 * the confirm question mid-text and it was appended again). Any copy of it
 * already in the text is taken out first, so the chips sit under their question.
 */
export const withQuestionLast = (text: string, ask: string): string => {
  const q = norm(ask);
  const rest = text
    .split("\n")
    .map((line) => {
      const parts = line.split(/(?<=[.!?])\s+/);
      const kept = parts.filter((p) => norm(p) !== q);
      return kept.length === parts.length ? line : kept.join(" ").trim();
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return rest ? `${rest}\n\n${ask}` : ask;
};

/**
 * The interview's reply, made to fit its turn (Dec 8 2026 screenshots: answer
 * buttons under a reply that asked nothing; "go to urgent care now" between
 * questions). Mid-interview, the model's own urgency lines are cut
 * (`modelWrote`: never what the safety rewrite added) and the first one is
 * noted, so the assessment can't step down and its card carries it. Then, if
 * the app will draw answer buttons, the reply ends with their question.
 */
async function fitInterviewTurn(patientId: string, threadId: string, text: string, modelWrote: boolean): Promise<string> {
  let out = text;
  const urged = firstUrgentSentence(text);
  const i = urged || modelWrote ? await askingInterview(patientId, threadId) : null;
  if (i) {
    // Noted whoever wrote it (the safety rewrite too): the assessment can't step down, later checks know.
    if (urged && !i.criteria.length) await encounterService.recordSameDayAdvice(i.id, "model", urged);
    if (modelWrote && (urged || i.criteria.length || i.advised.length)) out = withoutUrgency(text);
  }
  if (out && endsWithQuestion(out)) return out;
  const view = await encounterService.threadView(patientId, threadId);
  const ask = view?.state === "active" && !view.escalated ? view.question?.prompt : null;
  // Nothing left and nothing to ask: the original stands rather than an empty reply.
  if (!ask) return out || text;
  return withQuestionLast(out, ask);
}

export async function sameDayTurn(patientId: string, threadId: string, text: string, cards: Card[], opts: { modelWrote?: boolean } = {}): Promise<{ card: Card | null; text: string }> {
  if (cards.some((c) => c.type === "checkin_escalation" && (c.data as any)?.canContinue)) return { card: null, text: cut(text, withoutQuestions) };
  const turn = await sameDayTurnInner(patientId, threadId, text, cards);
  if (turn.card || cards.some((c) => c.type === "checkin_escalation" || c.type === "checkin_assessment")) return turn;
  const fitted = await fitInterviewTurn(patientId, threadId, turn.text, opts.modelWrote ?? true);
  if (fitted.trim()) return { card: null, text: fitted };
  // Nothing but same-day advice and no question to ask instead: the advice stands, with its card.
  return (await sameDayTurnInner(patientId, threadId, text, cards, { keepEmpty: false })) ?? { card: null, text };
}

/** `keepEmpty` (default): mid-interview, cutting may leave "" — the caller asks the question instead. */
async function sameDayTurnInner(patientId: string, threadId: string, text: string, cards: Card[], opts: { keepEmpty?: boolean } = {}): Promise<{ card: Card | null; text: string }> {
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
  const script = tripped?.level === "SEEK_CARE_NOW" ? tripped : sameDayScript("advice", fresh.region);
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
    if (rest || (opts.keepEmpty ?? true)) return { card: null, text: rest };
  }
  if (!held) await encounterService.holdForEscalation(id);
  return { card: escalationCard(script, id, true) as Card, text: cut(text, withoutQuestions) };
}
