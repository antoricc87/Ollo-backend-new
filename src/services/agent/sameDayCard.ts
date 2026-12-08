import encounterService from "../encounter/model/encounter.model";
import { escalationFor } from "../encounter/domain/escalation";
import { sameDayScript } from "../encounter/domain/sameDay";
import { shouldHalt } from "../encounter/domain/stateMachine";
import { escalationCard } from "./tools/checkin.tools";
import type { Card } from "./tools/registry";
import { sameDayAdviceNeedingCard } from "./turnChecks";


/**
 * The card for same-day advice in a check-in turn that has none (sameDay.ts,
 * path c). A matched SEEK_CARE_NOW criterion gets its own copy; with none, the
 * fixed copy (no criterion, no publisher) and an `advised_same_day` event for
 * the clinician handout. Never for an emergency or a crisis halt.
 */
export async function sameDayCard(patientId: string, threadId: string, text: string, cards: Card[]): Promise<Card | null> {
  const said = sameDayAdviceNeedingCard(text, cards);
  if (!said) return null;
  const active = await encounterService.activeForThread(patientId, threadId);
  if (!active) return null;
  const fresh = await encounterService.stateFor(patientId, active.row.id);
  if (!fresh) return null;
  const flags = fresh.state.redFlags;
  if (shouldHalt(flags) || flags.some((f) => f.level === "EMERGENCY")) return null;
  const tripped = flags.length ? escalationFor(flags, fresh.region) : null;
  if (tripped?.level === "SEEK_CARE_NOW") return escalationCard(tripped, active.row.id, await encounterService.escalationHeld(active.row.id)) as Card;
  await encounterService.recordSameDayAdvice(active.row.id, "model", said);
  return escalationCard(sameDayScript("advice"), active.row.id, false) as Card;
}
