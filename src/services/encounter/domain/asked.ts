import { questionAsked } from "./ownQuestions";
import type { Slot } from "./types";

/**
 * WHICH QUESTION THE REPLY ACTUALLY ASKED (Dec 14 2026). Seen: after
 * severity, Ollie asked its own "Have you had a headache like this before?"
 * and the app drew the chips of the pending protocol slot (`worse_with`:
 * Light / Noise / Movement…) under it. The chips must belong to the question
 * in the message, so this is decided in code from the text that was sent —
 * not from what the model says it asked.
 *
 * The reply's LAST question asks `slot` when it contains the slot's prompt,
 * or most of the prompt's content words (the tool asks the model to keep the
 * prompt's own words, naming the symptom if it likes), or names two or more
 * of its options. Anything else is the model's own question: no chips (a miss
 * only costs the tap — they can still type the answer).
 */

const STOP = new Set(
  "a an the is are was were be been do does did you your yours it its this that these those of to in on at for with and or any anything as well there have has had i my me so now far just still ever been can could would will about from into up out".split(" ")
);
// "anything" stays meaningful in a prompt like "Does anything make it worse?" only through its other words.
const norm = (s: string) => s.toLowerCase().replace(/[’']/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const stem = (w: string) => (w.length > 4 ? w.replace(/(ing|ed|es|s)$/, "") : w);
const contentWords = (s: string) => norm(s).split(" ").filter((w) => w && !STOP.has(w)).map(stem);

export const replyAsks = (reply: string | null | undefined, slot: Slot | null | undefined): boolean => {
  if (!slot) return false;
  const q = questionAsked(reply);
  if (!q) return false;
  const nq = ` ${norm(q)} `;
  if (nq.indexOf(` ${norm(slot.prompt)} `) >= 0) return true;
  const qw = new Set(contentWords(q));
  const pw = contentWords(slot.prompt);
  if (pw.length && pw.filter((w) => qw.has(w)).length / pw.length >= 0.6) return true;
  const named = (slot.options ?? []).filter((o) => o.value !== "none_of_these" && nq.indexOf(` ${norm(o.label)} `) >= 0).length;
  return named >= 2;
};
