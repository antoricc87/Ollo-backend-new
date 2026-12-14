import type { Slot } from "./types";

/**
 * WHEN THEIR OWN WORDS MAY STAND AS AN ANSWER (Dec 14 2026). Seen on a
 * handout: "When did this start? → I've been having headaches" — the opening
 * sentence was stored as the onset in the patient's own words, and the real
 * answer ("2 days ago") went under Ollie's own duplicate question.
 *
 * - Never the complaint sentence itself (or most of it) as a slot's answer.
 * - A "when" question only with a time expression in it.
 */
const norm = (s: string) => s.toLowerCase().replace(/[’']/g, "").replace(/[^a-z0-9]+/g, " ").trim();

/** Words like "2 days ago", "since Monday", "this morning", "last week", "for a month", "yesterday". */
export const TIME_EXPRESSION =
  /\b(\d+|a|an|one|two|three|four|five|six|seven|few|couple|several)\s+(of\s+)?(minutes?|hours?|days?|nights?|weeks?|months?|years?)\b|\b(today|tonight|yesterday|this (morning|afternoon|evening|week|month)|last (night|week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|since\b|ago\b|(on|since) (monday|tuesday|wednesday|thursday|friday|saturday|sunday)|weeks?\b|months?\b|years?\b|days?\b|recently|just now|this week|forever|always|on and off|comes and goes|come and go|keeps coming back)/i;

const TIME_SLOTS = new Set(["onset"]);

/** Most of the words of `text` come from the complaint sentence (or the reverse): it is the complaint, not an answer. */
export const isComplaintEcho = (text: string, complaint: string): boolean => {
  const t = norm(text);
  const c = norm(complaint);
  if (!t || !c) return false;
  if (t === c || c.indexOf(t) >= 0 || t.indexOf(c) >= 0) return true;
  const tw = t.split(" ");
  const cw = new Set(c.split(" "));
  return tw.length >= 3 && tw.filter((w) => cw.has(w)).length / tw.length >= 0.8;
};

/** May `text` stand as the answer to `slot`, in the patient's own words? */
export const ownWordsFit = (slot: Slot, text: string, complaint: string): boolean => {
  if (isComplaintEcho(text, complaint)) return false;
  if (TIME_SLOTS.has(slot.key) && !TIME_EXPRESSION.test(text)) return false;
  return true;
};
