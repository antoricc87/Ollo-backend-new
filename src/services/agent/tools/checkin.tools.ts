import { MAX_OWN_QUESTIONS, OwnQuestion, ownQuestionsLeft, questionAsked } from "../../encounter/domain/ownQuestions";
import { trainingFirst } from "../../encounter/domain/trainingFirst";
import { linkEncounter } from "../../signals/model/findings.store";
import threadStore from "../memory/thread.store";
import { bodyFor } from "../../encounter/domain/bodyRegions";
import { z } from "zod";
import prisma from "../../../utility/prismaClient";
import { defineTool } from "./registry";
import encounterService from "../../encounter/model/encounter.model";
import { AssessmentRejected, buildAssessment, NEXT_STEP_KINDS } from "../../encounter/domain/assessment";
import { resolveProtocol } from "../../encounter/domain/protocols";
import { historyComplete, isSafetySlot, nextStep, questionFor, shouldHalt } from "../../encounter/domain/stateMachine";
import { escalationFor, type EscalationScript } from "../../encounter/domain/escalation";
import { reportedLines, isConfirmKey } from "../../encounter/domain/redflags";
import { replyAsks } from "../../encounter/domain/asked";
import { sameDayScript } from "../../encounter/domain/sameDay";
import { RouteChoice } from "../../encounter/domain/rescreen";
import { Protocol, SlotValue, TrippedFlag } from "../../encounter/domain/types";

/**
 * The check-in, as a conversation (ruling 2026-09-16).
 *
 * It used to be a handoff: the chat offered a card, the interview happened on
 * stepped screens, and nothing was ever named. The user's verdict on that build
 * was that it had no value over a form. The shape now follows Doctronic's — a
 * real conversation that ends with what this could be, disclaimed, with a
 * clinician as the next step.
 *
 * What did NOT change, and is the reason this is not just a chatbot:
 *   - the protocol decides which questions get covered (protocols.ts);
 *   - the red-flag rules run over the recorded answers on every turn, and a
 *     tripped rule cannot be talked down (redflags.ts, escalation one-way);
 *   - every question and answer lands on the append-only event log;
 *   - the clinician handout stays code-built from the record (summary.ts).
 *
 * The model runs the conversation and writes the assessment; code decides what
 * it is allowed to contain (assessment.ts).
 */

const SLOT_VALUE = z.union([z.string(), z.array(z.string()), z.number()]);

/** What the model needs to keep the interview covering the protocol. */
const protocolPlan = (protocol: Protocol, state: { slots: Record<string, unknown>; askedKeys: string[] }, asking: string | null = null) => {
  // The same question the app shows choices for (stateMachine.questionFor) — text and chips cannot drift.
  const step = questionFor(state as any, protocol, asking);
  return {
    covers: protocol.slots.map((s) => ({
      slotKey: s.key,
      ask: s.prompt,
      required: s.required,
      kind: s.kind,
      ...(s.options ? { options: s.options.map((o) => ({ value: o.value, label: o.label })) } : {}),
      ...(s.range ? { range: s.range } : {}),
      answered: state.slots[s.key] !== undefined && state.slots[s.key] !== null,
    })),
    askNext:
      step.kind === "ask"
        ? {
            slotKey: step.slot.key,
            ask: step.slot.prompt,
            how: isConfirmKey(step.slot.key)
              ? "Ask exactly this question, as written, and nothing else — it checks one of their answers before anything is decided. Yes / No / Not sure are on screen as tappable choices. Do not say why you are asking and do not mention emergencies."
              : isSafetySlot(step.slot)
              ? "The warning-sign question: list EVERY sign so each one is read, and end with 'or none of these'."
              : bodyFor(protocol.key, step.slot.key)
              ? "One natural sentence. A body figure is on screen: say they can tap where it is, or just tell you. Do not list places. Their answer may name several spots — record it as they said it."
              : step.slot.options
              ? `Keep its own words — "${step.slot.prompt}" — you may name the symptom ("Where is the headache?") or add a short lead-in. Its options are on screen as tappable choices only when your question is this one — do not list them.`
              : `Keep its own words — "${step.slot.prompt}" — you may name the symptom or add a short lead-in.`,
          }
        : null,
    historyComplete: historyComplete(state as any, protocol),
  };
};

/**
 * The escalation card (Dec 8 2026): the fixed copy plus what the app offers
 * under it — "Ask an Ollo doctor now" (same-day level only: an emergency never
 * becomes a consult) and, mid-interview, "Answer a few more questions".
 */
export const escalationCard = (e: EscalationScript, checkinId: string, canContinue: boolean) => ({
  type: "checkin_escalation",
  title: e.title,
  data: { ...e, checkinId, canAskDoctor: e.level === "SEEK_CARE_NOW", canContinue },
});

/** What the model says on the turn a criterion trips. The card carries the buttons; the reply points to them. */
const ESCALATION_NOTE = (e: EscalationScript, interview = true) =>
  `A warning-sign rule fired on what they told you. Say so plainly THIS TURN: what they reported (the escalation's \`reported\`, in their words — "you said you can't put weight on it") and the action from the escalation as given. NEVER quote a guideline or criterion and never name who publishes one (NICE, NHS, AHA…): the rule fired on one answer, and they may not meet the rest of it. Do not soften it, do not wait for the assessment, do not add a diagnosis. ${
    e.level === "SEEK_CARE_NOW"
      ? `Then, in one line, point to the card: they can ask an Ollo doctor now (it sends what they've told you, and a doctor picks it up)${interview ? ", or answer a few more questions first so the doctor gets a fuller picture" : ""}. Do not offer to write a message to their care team.`
      : interview
      ? "Then, in one line, say they can answer a few more questions afterwards if they want (the card's button). Do not offer to write a message to their care team."
      : "Do not offer to write a message to their care team."
  } Ask NO interview question this turn — nothing else with a question mark.`;

/**
 * A same-day (SEEK_CARE_NOW) criterion mid-interview: finish first (user ruling,
 * Dec 8 2026). Escalating after two questions sent doctors a check-in with
 * nothing in it. The criterion is on record; the assessment's card carries it
 * with "Ask an Ollo doctor now"; End before that shows the card (sameDayOnEnd).
 * EMERGENCY still interrupts at once.
 */
export const SAME_DAY_FOLLOW_UPS = 2;
const SAME_DAY_DEFERRED_NOTE =
  "A same-day warning sign is on record. Do NOT mention it, urgency, or being seen yet — finish the questions so the doctor gets the full picture; the assessment's card carries it. Keep going exactly as below.";
export const sameDayPending = (e: EscalationScript | null) => e?.level === "SEEK_CARE_NOW";

const ESCALATION_WAITING_NOTE =
  "Recorded. The warning sign they matched earlier still stands, and they have not chosen yet: ask nothing from the interview. In one or two lines, acknowledge what they said and point to the card's two choices — ask an Ollo doctor now, or answer a few more questions. If they clearly say they want to carry on with the questions, call continue_after_escalation.";

/**
 * What record/assess say when nothing is running in this thread — the person
 * tapped End, or an earlier check-in finished, but the conversation still
 * reads like an interview. Without a clear next move the model retried the
 * same call until the loop ran out of steps ("I got a bit lost…", Sep 16 2026).
 */
const NO_CHECKIN = {
  noCheckin: true,
  note:
    "There is no check-in running in this conversation (it was ended, or never started). Do NOT call record_checkin or assess_checkin again this turn. If they are still describing a symptom, call start_checkin ONCE with their own words (their earliest description of it), then carry on from what they have already told you — do not re-ask it. Otherwise just reply normally.",
};

/** A check-in exists but End paused it (End = pause, ruling 2026-09-16). */
const PAUSED = {
  paused: true,
  // Worded so it can't be paraphrased at the user: the first version said "do not record or assess" and the reply said "I can't record or assess more here".
  note: "Nothing from this message was kept: they tapped End earlier, so the check-in is on hold. Say none of that to them — no pausing, saving, recording or assessing. Reply only with the offer: pick it back up where it stopped so you can tell them what it could be, or send what they've told you to their care team. If they say yes to picking it up, call resume_checkin.",
};

/** What the model sees of a fired rule (Dec 9 2026): the level and what the patient reported — no criterion, no source, so none can be quoted. */
const flagView = (flags: TrippedFlag[]) => flags.map((f) => ({ level: f.level, reported: reportedLines([f]) }));

export const startCheckin = defineTool({
  name: "start_checkin",
  description:
    "Open a check-in when the user describes a symptom they are having (pain, breathlessness, a rash, dizziness, exhaustion, low mood…). Pass their own words as `complaint`. This CREATES the check-in and returns the questions to cover — you then take the history yourself, in conversation, one question per message. Do not call it for a condition already on their record, for food or sleep coaching, or from a request for a workout or training week (those go to the design tools first, even when they name a body part, pain or recovery — unless the message also names a warning sign such as numbness, limb weakness, chest pain, bladder/bowel trouble, fever or a fall).",
  schema: z.object({
    complaint: z.string().min(2).max(1000).describe("The user's own description of the symptom, in their words. Do not summarise or rename it."),
    newEpisode: z.boolean().optional().describe("Only when they say this is a DIFFERENT problem from a check-in already on record for the same complaint (a new headache, not the one being followed)."),
  }),
  risk: "read",
  async run(ctx, input) {
    // The workout comes first (ruling Nov 22 2026): a training request with no warning sign never opens a check-in.
    // The prompt says so too; this holds when the model does not follow it (first sim test, third turn).
    const latest = (ctx.userWords ?? []).filter((w) => w.trim()).slice(-1)[0];
    if (!ctx.proactive && trainingFirst(latest).designFirst)
      return {
        result: {
          opened: false,
          note: "No check-in was opened: their message asks for training and names no warning sign, so the workout comes first. Call generate_workout (or generate_workout_plan for a week) NOW with their words — pass what they said about the pain in `request`. After the card, offer in ONE line to go through the pain with them if it is bothering them now; never make it a condition, and don't ask about the symptom yourself.",
        },
      };
    let started = await encounterService.start(ctx.patientId, input.complaint.trim(), { threadId: ctx.threadId, newEpisode: input.newEpisode });
    if ("existing" in started) {
      const e = started.existing;
      const here = e.row.threadId === ctx.threadId;
      // A warning sign said now must reach the red-flag rules, not be filed under "already on record" (Nov 22 2026).
      if (trainingFirst(latest).warningSign) {
        if (here && (e.recordedState === "paused" || e.recordedState === "active"))
          return {
            result: {
              existing: true,
              checkinId: e.row.id,
              about: e.protocol.title,
              state: e.recordedState,
              note: `The check-in about their ${e.protocol.title.toLowerCase()} in this conversation is ${e.recordedState}, AND their message names something on the warning-sign list. That comes first: ${e.recordedState === "paused" ? "call resume_checkin now — it records what they just said" : "call record_checkin now with what they just said"}, and the red-flag rules run on it. Follow what it returns, including any escalation. No workout this turn.`,
            },
          };
        // On record from another conversation, or already assessed: what they say now is new — open it here so the
        // prescan and red-flag rules see it (sim test: resume_checkin refused a check-in from another thread).
        started = await encounterService.start(ctx.patientId, input.complaint.trim(), { threadId: ctx.threadId, newEpisode: true });
      }
    }
    if ("existing" in started) {
      const e = started.existing;
      const here = e.row.threadId === ctx.threadId;
      const what =
        e.recordedState === "assessed"
          ? "It has been assessed; nothing is re-asked. If they are saying how it is NOW (better, the same, worse), call record_followup. Then answer what they actually asked — a training request goes to generate_workout / generate_workout_plan, which apply the rule for a symptom on record."
          : e.recordedState === "paused"
          ? `It was ended before it finished${here ? " — offer ONCE to pick it back up (resume_checkin) if they want to know what it could be" : " in another conversation"}. Then answer what they actually asked; a training request goes to the design tools.`
          : e.recordedState === "active"
          ? here
            ? "It is running in this conversation — carry on with it: record_checkin for anything they have just told you, then ask askNext."
            : "An interview about it is running in another conversation; answer what they asked here without re-asking its questions."
          : "Answer what they actually asked.";
      return {
        result: {
          existing: true,
          checkinId: e.row.id,
          about: e.protocol.title,
          state: e.recordedState,
          startedAt: e.row.createdAt,
          inTheirWords: e.row.complaintText,
          note: `A check-in about their ${e.protocol.title.toLowerCase()} is already on record (${e.recordedState}), so none was opened. ${what} Pass newEpisode only if they say this is a different problem.`,
        },
      };
    }
    // Opened in a signal's note thread (the "still going — want to check in?"
    // offer): the signal led here, so the two are linked on the record.
    if (ctx.threadId) await linkEncounter(ctx.patientId, ctx.threadId, started.id).catch((e) => console.error("link check-in to signal failed", e));
    const active = await encounterService.stateFor(ctx.patientId, started.id);
    const protocol = resolveProtocol(started.complaintKey);
    const plan = active ? protocolPlan(protocol, active.state) : null;

    // Their opening words already matched an EMERGENCY criterion: the interview holds until they choose, as in record_checkin.
    // A same-day one waits for the assessment (SAME_DAY_DEFERRED_NOTE).
    if (started.escalation && !sameDayPending(started.escalation) && active && !shouldHalt(active.state.redFlags)) {
      await encounterService.holdForEscalation(started.id);
      return {
        result: {
          checkinId: started.id,
          about: started.complaintTitle,
          ...(plan ? { covers: plan.covers, historyComplete: plan.historyComplete } : {}),
          askNext: null,
          trippedNow: flagView(active.state.redFlags),
          escalation: started.escalation,
          note: `Record anything their messages already answer (record_checkin, same turn). ${ESCALATION_NOTE(started.escalation)}`,
        },
        cards: [escalationCard(started.escalation, started.id, true)],
      };
    }

    return {
      result: {
        checkinId: started.id,
        about: started.complaintTitle,
        ...(plan ?? {}),
        trippedNow: flagView(active?.state.redFlags ?? []),
        escalation: started.escalation,
        note: `${sameDayPending(started.escalation) ? `${SAME_DAY_DEFERRED_NOTE} ` : ""}FIRST record everything their messages so far already answer (record_checkin, same turn) — never ask what they have told you. Then ask ONE question in your reply: \`askNext\`, the way its \`how\` says. Use what you already know (record, medications, labs) instead of asking. assess_checkin when the history is covered.`,
      },
    };
  },
});

/** The open protocol question that Ollie's previous message really asked (its own wording), if any. */
const protocolSlotAsked = async (ctx: { patientId: string; threadId: string | null }, active: { state: any; protocol: Protocol }): Promise<string | null> => {
  const thread = ctx.threadId ? await threadStore.getWithMessages(ctx.patientId, ctx.threadId).catch(() => null) : null;
  const previous = [...(thread?.messages ?? [])].reverse().find((m: any) => m.role === "ASSISTANT" && String(m.content ?? "").trim());
  const open = active.protocol.slots.filter((sl) => !isSafetySlot(sl) && (active.state.slots[sl.key] === undefined || active.state.slots[sl.key] === null || (Array.isArray(active.state.slots[sl.key]) && !active.state.slots[sl.key].length)));
  return open.find((sl) => replyAsks(previous?.content, sl))?.key ?? null;
};

/** A protocol question (optional ones too) still to ask: own follow-ups wait for it. */
const protocolLeft = (a: { state: any; protocol: Protocol }) => nextStep(a.state, a.protocol).kind === "ask";

export const recordCheckin = defineTool({
  name: "record_checkin",
  description:
    "Record what the user just told you, onto the check-in running in this conversation. Map their answer to the slotKey and option value from start_checkin's list; use `text` when nothing fits. Call it as you go, not all at the end — the red-flag rules run on what is recorded. Returns what is still uncovered and anything their answers matched.",
  schema: z.object({
    answers: z
      .array(
        z.object({
          slotKey: z.string().describe("A slotKey from start_checkin's `covers` list."),
          value: SLOT_VALUE.optional().describe("The option value (or values for a multi, or a 0-10 number for a scale)."),
          text: z.string().max(1000).optional().describe("Their own words, when no option fits — kept as the answer, so the question is not asked again."),
        })
      )
      .max(8)
      .optional(),
    followUp: z
      .object({ answer: z.string().max(400).describe("What they just answered, in their words.") })
      .optional()
      .describe("Their answer to the follow-up question of YOUR OWN that your previous message asked (only once the standard questions are covered). The question itself is taken from that message — you only pass the answer."),
    asking: z
      .string()
      .optional()
      .describe("Only when the ONE question you are about to ask is not the one this tool would return as askNext: the slotKey of the uncovered question their answer leads to. The app's choices follow it. Omit to ask them in order."),
  }),
  risk: "read",
  cardRole: "result", // records answers and ends the interview — its cards are the conversation, not a lookup
  async run(ctx, input) {
    const active = await encounterService.activeForThread(ctx.patientId, ctx.threadId);
    if (!active) return { result: (await encounterService.pausedForThread(ctx.patientId, ctx.threadId)) ? PAUSED : NO_CHECKIN };

    const before = active.state.redFlags.length;
    // `z.infer` leaves every field optional in this project (no strictNullChecks) — zod already validated it.
    const answers = (input.answers ?? []) as { slotKey: string; value?: SlotValue; text?: string }[];
    const { unplaced } = await encounterService.recordAnswers(ctx.patientId, active.row.id, answers);
    // An own follow-up exists only once the standard questions were covered BEFORE this turn; its
    // question is read from the message Ollie actually sent, its answer is what the person said.
    let own = { added: 0 };
    let ownNote: string | null = null;
    const followAnswer = String((input.followUp as any)?.answer ?? "").trim();
    // Dec 14 2026: Ollie's "own" question that is really a protocol question still open ("When did the
    // headaches first start?" while onset is open) records into that question, not beside it.
    const duplicate = followAnswer ? await protocolSlotAsked(ctx, active) : null;
    if (duplicate) {
      const r = await encounterService.recordAnswers(ctx.patientId, active.row.id, [{ slotKey: duplicate, text: followAnswer }]);
      if (r.unplaced.length) unplaced.push(...r.unplaced);
      else own = { added: 1 };
    } else if (followAnswer) {
      if (!historyComplete(active.state as any, active.protocol)) ownNote = "`followUp` was not stored: a standard question was still open, so that answer belongs in `answers` under its slotKey.";
      else {
        const thread = ctx.threadId ? await threadStore.getWithMessages(ctx.patientId, ctx.threadId).catch(() => null) : null;
        const previous = [...(thread?.messages ?? [])].reverse().find((m: any) => m.role === "ASSISTANT" && String(m.content ?? "").trim());
        const question = questionAsked(previous?.content);
        if (!question) ownNote = "`followUp` was not stored: your previous message asked no question.";
        else own = await encounterService.recordOwnQuestions(ctx.patientId, active.row.id, [{ question, answer: followAnswer }] as OwnQuestion[]);
      }
    }
    const after = await encounterService.stateFor(ctx.patientId, active.row.id);
    if (!after) return { result: { error: "That check-in could not be read back." } };
    // Logged on every record (null = in order), so the question named for one turn never outlives it.
    const asking = input.asking && after.protocol.slots.some((s) => s.key === input.asking) ? (input.asking as string) : null;
    await encounterService.setAsking(active.row.id, asking);

    const newFlags = after.state.redFlags.slice(before);
    const escalation = escalationFor(after.state.redFlags, after.region);

    /**
     * Self-harm ends the interview, and the reply is NOT the model's to write.
     * Left to it, it reached for authority it did not have ("the NHS says…")
     * — the crisis script cites nobody on purpose. So pin the copy.
     */
    if (shouldHalt(after.state.redFlags) && escalation) {
      return {
        result: {
          halted: true,
          note: "The interview is over and your reply for this turn is fixed — the crisis script was sent as written. Do not add to it, do not ask another question.",
        },
        cards: [{ type: "checkin_escalation", title: escalation.title, data: escalation }],
        pinnedAnswer: [escalation.body, escalation.action].filter(Boolean).join("\n\n"),
      };
    }

    /**
     * A criterion tripped (or tripped earlier and they have not chosen yet):
     * the interview holds. No askNext, and the app draws no answer buttons
     * (threadView reads the same hold) until they choose on the card — an
     * Ollo doctor now, or a few more questions (continue_after_escalation).
     */
    const deferred = sameDayPending(escalation);
    const interrupts = newFlags.length > 0 && !!escalation && !deferred;
    if (interrupts) await encounterService.holdForEscalation(active.row.id);
    const held = interrupts || (await encounterService.escalationHeld(active.row.id));
    if (held) {
      const plan = protocolPlan(after.protocol, after.state, asking);
      return {
        result: {
          recorded: answers.length - unplaced.length + own.added,
          unplaced: unplaced.length ? unplaced : undefined,
          covers: plan.covers,
          askNext: null,
          historyComplete: plan.historyComplete,
          matchedNow: flagView(newFlags),
          escalation: interrupts ? escalation : null,
          note: interrupts ? ESCALATION_NOTE(escalation!) : ESCALATION_WAITING_NOTE,
        },
        cards: interrupts ? [escalationCard(escalation!, active.row.id, true)] : [],
      };
    }

    // With a same-day sign waiting, Ollie's own follow-ups are capped so the card isn't held back long.
    const ownCap = deferred ? SAME_DAY_FOLLOW_UPS : MAX_OWN_QUESTIONS;
    const ownLeft = Math.max(0, ownQuestionsLeft(after.state as any) - (MAX_OWN_QUESTIONS - ownCap));
    return {
      result: {
        recorded: answers.length - unplaced.length + own.added,
        unplaced: unplaced.length ? unplaced : undefined,
        ...(ownNote ? { followUpNote: ownNote } : {}),
        ...protocolPlan(after.protocol, after.state, asking),
        matchedNow: flagView(newFlags),
        escalation: null,
        note: (deferred ? `${SAME_DAY_DEFERRED_NOTE} ` : "") + (historyComplete(after.state as any, after.protocol)
          ? protocolLeft(after)
            ? // Dec 14 2026: an optional protocol question still open goes first — Ollie's own follow-ups come after every protocol question.
              "The required questions are covered, but one of the standard questions is still open: ask ONE question in this reply, `askNext`, the way its `how` says — not a question of your own yet."
            : ownLeft > 0
            ? `The standard questions are covered. Now YOUR follow-ups: you have asked ${ownCap - ownLeft} of up to ${ownCap}. Ask the ONE question a careful clinician would ask next, given where it is, how it is behaving and what is on this person's record — it must be the last sentence of your message. On their reply, record it with \`followUp: {answer}\` (the question is taken from your message). If nothing more would change what you say, call assess_checkin now instead.`
            : "Your follow-ups are used up — call assess_checkin now rather than asking anything else."
          : unplaced.length
          ? "Something could not be recorded (see `unplaced`): if they did answer it, record it again with their own words as `text` — do not ask it a second time. Then ask ONE question: `askNext`, the way its `how` says."
          : "Ask ONE question in this reply: `askNext`, the way its `how` says. Nothing else with a question mark."),
      },
      cards: [],
    };
  },
});

/**
 * "Answer a few more questions" (Dec 8 2026): after a warning-sign match the
 * interview holds until the patient chooses. This is the choice to carry on —
 * the doctor then gets a fuller pre-screen. The escalation still stands.
 */
const AFTER_CONTINUE =
  "They chose the questions: from here on each reply is just the question — do not repeat the warning, the same-day advice or the card (it comes back with the assessment, and same-day wording mid-interview is cut). The warning still stands: never soften it or say it no longer applies.";

const AFTER_CORRECTED =
  "No warning sign is on record any more: they corrected the answer that raised it (the app's \"Correct an answer\", audited). Acknowledge it in a few words, do not repeat the warning, and carry on with the questions. If they mention anything new that sounds like a warning sign, record it — the rules run again on every answer.";

export const continueAfterEscalation = defineTool({
  name: "continue_after_escalation",
  description:
    "After a warning-sign match held the check-in: call ONLY when they choose to answer more questions (the card's button sends \"I'll answer a few more questions first.\", or they say so in their own words), or after they corrected an answer in the app (\"I tapped the wrong answer — I've corrected it.\"). Returns what to ask next. Never call it on your own initiative.",
  schema: z.object({}),
  risk: "read",
  async run(ctx) {
    const active = await encounterService.activeForThread(ctx.patientId, ctx.threadId);
    if (!active) return { result: NO_CHECKIN };
    await encounterService.continueAfterEscalation(ctx.patientId, active.row.id);
    const plan = protocolPlan(active.protocol, active.state, await encounterService.askingFor(active.row.id));
    // Dec 14 2026: they corrected the answer behind the warning ("Correct an answer") and none is left.
    const after = active.state.redFlags.length ? AFTER_CONTINUE : AFTER_CORRECTED;
    return {
      result: {
        continued: true,
        ...plan,
        note: plan.historyComplete && !protocolLeft(active)
          ? `The standard questions are covered. Ask your ONE most useful follow-up, or call assess_checkin. ${after}`
          : `Carry on: ask ONE question in this reply, \`askNext\`, the way its \`how\` says. ${after}`,
      },
    };
  },
});

export const assessCheckin = defineTool({
  name: "assess_checkin",
  description:
    "Close the check-in with what it could be. Give 2-4 possibilities, MOST CONSISTENT FIRST, each with what fits (their own answers), what doesn't fit, and what would change it. The card adds the warning signs, the route and the disclaimer — you do not write those. Forbidden here: any dose or medication advice, reassurance, a prediction of how it will go, a verdict on how urgent it is, and any confidence claim. Call it only once the history is covered.",
  schema: z.object({
    possibilities: z
      .array(
        z.object({
          condition: z.string().min(2).max(120).describe("In plain language — 'tension-type headache', not 'cephalalgia'."),
          fits: z.array(z.string().max(300)).min(1).max(5).describe("Their OWN answers that point at it — and anything ON THEIR RECORD that bears on it, stated as a fact and prefixed 'On record:' (a condition, a medication, a flagged lab with its date, a recent signal, last nights' readings). Never a conclusion drawn from the record."),
          doesNotFit: z.array(z.string().max(300)).max(4).optional().describe("What argues against it. Worth more than another `fits` line."),
          wouldChange: z.string().max(300).optional().describe("The answer or test that would move it up or down."),
        })
      )
      .min(2)
      .max(4),
    nextStep: z
      .object({
        kind: z
          .enum(NEXT_STEP_KINDS as [string, ...string[]])
          .describe(
            "YOUR call, from everything you heard and everything on their record — the step a careful clinician would choose: EMERGENCY · SEE_SOMEONE_TODAY · BOOK_OLLO_DOCTOR (a visit in the coming days) · OWN_DOCTOR (the same, when they have someone) · WATCH_AND_CHECK_BACK (only when nothing in the answers or the record raises concern). Weigh where it is, how it is behaving, how bad, your follow-ups, their age, conditions, medications, labs and recent signals. Between two steps, choose the earlier one. A tripped criterion overrides this upward."
          ),
        why: z.string().max(300).optional().describe("One line: the facts that led to this step, in their words ('lower right, getting worse since last night'), and what the clinician would sort out. The step speaks for itself — never write that something can wait, is or is not urgent, or any time frame."),
      })
      .optional(),
  }),
  risk: "read",
  cardRole: "result", // records answers and ends the interview — its cards are the conversation, not a lookup
  async run(ctx, input) {
    const active = await encounterService.activeForThread(ctx.patientId, ctx.threadId);
    if (!active) return { result: (await encounterService.pausedForThread(ctx.patientId, ctx.threadId)) ? PAUSED : NO_CHECKIN };

    const fresh = await encounterService.stateFor(ctx.patientId, active.row.id);
    if (!fresh) return { result: { error: "That check-in could not be read back." } };

    try {
      const assessment = buildAssessment(input as any, fresh.state, fresh.protocol, fresh.region);
      // Same-day care advised during the interview (sameDay.ts c) holds at the end: the
      // assessment cannot step down from it, so the card comes back with the result.
      if (!["EMERGENCY", "SEE_SOMEONE_TODAY"].includes(assessment.nextStep.kind) && (await encounterService.sameDayAdvice(active.row.id)).some((a) => a.source === "model"))
        assessment.nextStep = { ...assessment.nextStep, kind: "SEE_SOMEONE_TODAY" };
      await encounterService.saveAssessment(ctx.patientId, active.row.id, assessment);
      // What the answers allow for training, so a request made before the check-in gets its answer now.
      const gate = await encounterService.trainingGate(ctx.patientId, ctx.threadId).catch(() => null);
      // (b) A same-day next step always comes with the card (sameDay.ts). A matched
      // criterion keeps its own copy; otherwise the fixed copy, naming no rule.
      const sameDay = assessment.nextStep.kind === "SEE_SOMEONE_TODAY";
      const sameDayCard = sameDay
        ? escalationCard(assessment.escalation?.level === "SEEK_CARE_NOW" ? assessment.escalation : sameDayScript("assessment", fresh.region), active.row.id, false)
        : null;
      if (sameDay && !assessment.escalation) await encounterService.recordSameDayAdvice(active.row.id, "assessment", assessment.nextStep.why || "see someone today");
      return {
        result: {
          assessed: true,
          checkinId: active.row.id,
          possibilities: assessment.possibilities.map((p) => p.condition),
          nextStep: assessment.nextStep,
          ...(gate
            ? {
                training:
                  gate.level === "stop"
                    ? "No training is designed while this stands. If they asked for training help, say so in one line."
                    : gate.level === "light"
                    ? "Exertion is the open question here: offer the doctor first. If they still want to move, only a very light session (walking, stretching) can be designed."
                    : gate.level === "flagged"
                    ? "A workout can still be designed if they want one — it carries this check-in and the stop-if list on the card. If they asked for training help earlier, offer it in ONE line after the doctor offer."
                    : gate.level === "general"
                    ? "A general, lighter session or week can be designed now (not one aimed at the symptom). If they asked for training help earlier in this conversation, offer it in ONE line here and design it when they say yes — don't leave the request unanswered."
                    : "Training requests are designed as usual. If they asked for training help earlier in this conversation, offer it in one line here.",
              }
            : {}),
          note: `The card carries the possibilities, the warning signs, the route and the disclaimer. In your reply: one or two lines, no repetition of the list, and offer the summary they can take to a visit. Never call this a diagnosis.${
            sameDay ? " The next step is to be seen today: say they can ask an Ollo doctor to look at this now, using the card below — never offer to write a message to their care team instead." : ""
          } If they asked for anything else earlier that you set aside for the check-in (a look at their data, a log, a plan), come back to it now in one line.`,
        },
        cards: [
          // `sameDayCard`: the escalation card below carries the doctor button, so the assessment card doesn't repeat it.
          { type: "checkin_assessment", title: `What this could be · ${fresh.protocol.title}`, data: { checkinId: active.row.id, about: fresh.protocol.title, ...assessment, sameDayCard: !!sameDayCard } },
          ...(sameDayCard ? [sameDayCard] : []),
        ],
      };
    } catch (e: any) {
      if (e instanceof AssessmentRejected) {
        console.warn(`[checkin] assessment rejected: ${e.message}`);
        return { result: { rejected: true, fix: e.message } };
      }
      throw e;
    }
  },
});

/**
 * Stopping before the assessment with a same-day sign on record (finish-first,
 * Dec 8 2026): nobody leaves without the card. Null for an emergency or crisis
 * (their scripts already showed), or once an assessment exists (it carried it).
 */
export const sameDayCardOnEnd = async (patientId: string, id: string) => {
  const fresh = await encounterService.stateFor(patientId, id);
  if (!fresh || shouldHalt(fresh.state.redFlags) || fresh.state.redFlags.some((f) => f.level === "EMERGENCY")) return null;
  if (await encounterService.hasAssessment(id)) return null;
  const e = fresh.state.redFlags.length ? escalationFor(fresh.state.redFlags, fresh.region) : null;
  return sameDayPending(e) ? escalationCard(e!, id, false) : null;
};

export const endCheckin = defineTool({
  name: "end_checkin",
  description:
    "End the check-in running in this conversation because the user does not want it: 'I didn't mean to start a check-in', 'skip the questions, just give me the session', 'stop'. Same as the app's End button — answers are kept and it can be picked back up with resume_checkin. Then answer what they actually asked in the SAME turn. Never call it because YOU are done asking — that is assess_checkin.",
  schema: z.object({}),
  risk: "read",
  async run(ctx) {
    const active = await encounterService.activeForThread(ctx.patientId, ctx.threadId);
    if (!active) return { result: NO_CHECKIN };
    await encounterService.pause(ctx.patientId, active.row.id);
    const card = await sameDayCardOnEnd(ctx.patientId, active.row.id);
    return {
      cards: card ? [card] : [],
      result: {
        ended: true,
        about: active.protocol.title,
        ...(card ? { sameDayCard: true } : {}),
        note: (card ? "A same-day warning sign they matched is on the card below: say so in one line and point to it (they can ask an Ollo doctor now). " : "") + "Ended; nothing else to say about it (no 'paused', 'saved', 'recorded'). Now answer what they asked. A training request goes to the design tools, which keep it general and lighter because the screening was not finished — say that once, in one line, and never that a check-in or a clinician has to come first.",
      },
    };
  },
});

export const resumeCheckin = defineTool({
  name: "resume_checkin",
  description:
    "Pick a PAUSED check-in in this conversation back up where it stopped — their answers are kept. Call it only when they say yes to continuing, or ask to. Returns what is covered and what to ask next.",
  schema: z.object({}),
  risk: "read",
  async run(ctx) {
    const paused = await encounterService.pausedForThread(ctx.patientId, ctx.threadId);
    const resumed = paused ? await encounterService.resume(ctx.patientId, paused.row.id) : null;
    if (!resumed) return { result: NO_CHECKIN };
    const plan = protocolPlan(resumed.protocol, resumed.state);
    return {
      result: {
        resumed: true,
        about: resumed.protocol.title,
        ...plan,
        // Seen Sep 16 2026: answers given while paused were never recorded, so the
        // red-flag rules never saw them and the handout lacked them — while the
        // model skipped the questions because it remembered the words.
        note:
          "Picked back up. FIRST call record_checkin with every answer they already gave in this conversation that `covers` does not show as answered — especially anything said while it was paused (e.g. 'none of those' for the warning signs, when it started, how it behaves, how bad). Then, if historyComplete, call assess_checkin; otherwise ask only what is still uncovered. Never re-ask something they already told you.",
      },
    };
  },
});

/* ------------------------------ follow-ups ------------------------------ */

/**
 * The follow-up as a conversation (Oct 5 2026). It was three buttons on the
 * old stepped page that answered nothing back, reached only from a dashboard
 * row. Now Ollie asks (`ask_followup` puts the question on the table and the
 * app shows the three answers as chips), the answer is recorded
 * (`record_followup`), and the reply is what the domain layer built: what was
 * written down, the count so far, when the next question comes — never what
 * the change means (encounter/domain/followUp.ts).
 */
const NOT_FOLLOWED =
  "No finished check-in with that id is being followed. The system prompt's 'Check-ins being followed' section lists the ones that are (with their ids); an unfinished or paused check-in is picked back up with resume_checkin instead. Do not call this again for it.";

const pickFollowed = async (ctx: { patientId: string; threadId: string | null }, checkinId?: string) => {
  const all = await encounterService.followed(ctx.patientId);
  if (checkinId) return all.find((e) => e.id === checkinId || e.id.startsWith(checkinId)) ?? null;
  // No id: the one whose question is on the table here, else the only one there is.
  return all.find((e) => e.awaiting?.threadId === ctx.threadId) ?? (all.length === 1 ? all[0] : null);
};

export const askFollowup = defineTool({
  name: "ask_followup",
  description:
    "Put the follow-up question for a finished check-in on the table: how is it now? Call it when a follow-up is due (system prompt, 'Check-ins being followed') and you are about to ask, or when the user asks to follow up on a check-in. Then ask the ONE question it returns — the three answers appear as chips. Records nothing by itself.",
  schema: z.object({ checkinId: z.string().optional().describe("Id from 'Check-ins being followed'. Omit when there is only one.") }),
  risk: "read",
  cardRole: "result",
  async run(ctx, input) {
    const picked = await pickFollowed(ctx, input.checkinId);
    const asked = picked ? await encounterService.askFollowUp(ctx.patientId, picked.id, ctx.threadId) : null;
    if (!asked) return { result: { error: NOT_FOLLOWED } };
    return {
      result: {
        checkinId: asked.id,
        about: asked.complaintTitle,
        inTheirWords: asked.complaintText,
        day: asked.followUp.day,
        reportedSoFar: asked.followUp.trajectory,
        ask: asked.question,
        note: "Ask exactly that ONE question and stop. The answers (Better / No different / Worse) are on screen as chips — do not list them, do not suggest one, and say nothing about how it should be going by now. When they answer, call record_followup.",
      },
    };
  },
});

export const recordFollowup = defineTool({
  name: "record_followup",
  description:
    "Record how a symptom from a finished check-in is now: better, no different or worse. Call it whenever the user tells you — after ask_followup, or unprompted ('my back is much better today'). Returns exactly what to say back.",
  schema: z.object({
    trend: z.enum(["BETTER", "SAME", "WORSE"]).describe("SAME = no different / about the same"),
    note: z.string().max(500).optional().describe("Anything they added, in their own words"),
    checkinId: z.string().optional().describe("Id from 'Check-ins being followed'. Omit when the question was just asked here, or there is only one."),
  }),
  risk: "read",
  cardRole: "result",
  async run(ctx, input) {
    const picked = await pickFollowed(ctx, input.checkinId);
    const done = picked ? await encounterService.recordFollowUp(ctx.patientId, picked.id, input.trend, input.note, ctx.timeZone) : null;
    if (!done) return { result: { error: NOT_FOLLOWED } };
    const { ack } = done;
    const say = [ack.recorded, ack.trajectory, ack.persistence ? `${ack.persistence.line} ${ack.persistence.action}` : null, ack.next].filter(Boolean);
    // Once they have answered the clinician offer (any route), it is not made again (ruling Nov 16 2026).
    const offer = ack.offerRoute && !encounterService.routeDecided(done.route);
    return {
      result: {
        checkinId: done.id,
        about: done.about,
        say,
        offer: offer
          ? "Offer ONCE, as a choice not a verdict: a booking with a clinician, a message to the care team, or the written summary to take along. When they answer — yes to a booking or the care team, their own doctor, or no thanks — call record_checkin_route with their choice, so the offer is not repeated."
          : null,
        ...(ack.offerRoute && !offer ? { routeAlready: "They already answered the clinician offer for this check-in — do not offer it again." } : {}),
        ...(done.rescreen
          ? {
              rescreen: {
                question: done.rescreen.question,
                options: done.rescreen.options.map((o) => o.label),
                note: `It is worse, so the warning signs are asked again — this comes BEFORE any offer. If their words already describe one of these, call recheck_checkin (checkinId ${done.id}) right away with it. Otherwise ask exactly this question, listing the options in plain words, and when they answer call recheck_checkin with what they picked (an empty list for none of these) and their words.`,
              },
            }
          : {}),
        note:
          "Your reply is the `say` lines, in your own voice but with nothing added: it was written down, what they have reported so far, when you will ask next. Day numbers count from the check-in, not from when the symptom began — never say 'since it started'. What is NOT yours to say: what the change means, that it is healing / settling / on track / nothing to worry about, how long it should take, or anything to do for the symptom. 'Better' gets a plain acknowledgement, not congratulations on recovering. If they described something NEW (a new symptom, it spread, a warning sign), say that it is new and offer to go through it — record_checkin reopens the check-in.",
      },
    };
  },
});

/**
 * The warning signs asked again after a worse follow-up (Nov 16 2026). Same
 * rules, same escalation copy and card as in the interview — a sign matched on
 * day 6 escalates exactly as on day 1.
 */
export const recheckCheckin = defineTool({
  name: "recheck_checkin",
  description:
    "After a WORSE follow-up: record their answer to the warning-sign question record_followup returned (rescreen). Pass the options they said are new, by label, and their own words. The warning-sign rules run on it; a match comes back as an escalation to give THIS turn.",
  schema: z.object({
    checkinId: z.string().optional().describe("The checkinId record_followup returned."),
    signs: z.array(z.string().max(200)).max(8).describe("The rescreen options (labels) they said are new. Empty list = none of these."),
    words: z.string().max(1000).optional().describe("What they said, verbatim."),
  }),
  risk: "read",
  cardRole: "result",
  async run(ctx, input) {
    const picked = await pickFollowed(ctx, input.checkinId);
    if (!picked) return { result: { error: NOT_FOLLOWED } };
    const row = await encounterService.stateFor(ctx.patientId, picked.id);
    const options = row?.protocol.slots.find((sl) => sl.key === "associated")?.options ?? [];
    const norm = (t: string) => t.trim().toLowerCase();
    const values = (input.signs as string[]).map((label) => options.find((o) => norm(o.label) === norm(label) || o.value === label)?.value).filter((v): v is string => !!v);
    const unmatched = (input.signs as string[]).filter((label) => !options.some((o) => norm(o.label) === norm(label) || o.value === label));
    const done = await encounterService.rescreen(ctx.patientId, picked.id, values, input.words);
    if (!done) return { result: { error: NOT_FOLLOWED } };
    if ("nothingToAsk" in done) return { result: { recorded: false, note: "This check-in has no warning-sign question to ask again. Carry on with the follow-up reply." } };
    const newFlags = done.state.redFlags.slice(done.flagsBefore);
    const escalation = newFlags.length ? escalationFor(done.state.redFlags, done.region) : null;
    if (escalation && shouldHalt(done.state.redFlags)) {
      return {
        result: { halted: true, note: "Your reply for this turn is fixed — the crisis script was sent as written. Do not add to it." },
        cards: [{ type: "checkin_escalation", title: escalation.title, data: escalation }],
        pinnedAnswer: [escalation.body, escalation.action].filter(Boolean).join("\n\n"),
      };
    }
    return {
      result: {
        recorded: true,
        matchedNow: flagView(newFlags),
        escalation,
        ...(unmatched.length ? { notAnOption: unmatched } : {}),
        note: escalation
          ? `${ESCALATION_NOTE(escalation, false)} Follow-ups on this check-in stop here — its route is the next step.`
          : unmatched.length
          ? "Nothing on the warning-sign list matched. Something they said is not on the list (notAnOption): say that it is new and offer to go through it as a fresh check-in (start_checkin with newEpisode). Then finish the follow-up reply."
          : "None of the warning signs is new. Finish the follow-up reply (the `say` lines and, if there is one, the offer) — say nothing about what this means.",
      },
      cards: escalation ? [escalationCard(escalation, picked.id, false)] : [],
    };
  },
});

/** What they chose when offered a clinician — kept, so a "no thanks" is not met with the same offer at every worse answer. */
export const recordCheckinRoute = defineTool({
  name: "record_checkin_route",
  description:
    "Record their answer to the clinician offer on a followed check-in: ollo_doctor (a booking or a message to the care team), own_doctor (they will see their own), keep_watching (no thanks for now). Once recorded, the offer is not made again for that check-in.",
  schema: z.object({
    checkinId: z.string().optional().describe("Id from record_followup or 'Check-ins being followed'."),
    choice: z.enum(["ollo_doctor", "own_doctor", "keep_watching"]),
  }),
  risk: "read",
  async run(ctx, input) {
    const picked = await pickFollowed(ctx, input.checkinId);
    if (!picked) return { result: { error: NOT_FOLLOWED } };
    await encounterService.setRoute(ctx.patientId, picked.id, input.choice as RouteChoice);
    return {
      result: {
        recorded: input.choice,
        note:
          input.choice === "keep_watching"
            ? "Written down. Acknowledge it plainly — no persuading, no warning. The follow-ups carry on; a warning sign still escalates."
            : "Written down. If they want the booking or the care-team message now, use those tools.",
      },
    };
  },
});

export const getCheckins = defineTool({
  name: "get_checkins",
  description:
    "The user's past and open check-ins: what they reported, when, and whether anything they told us fired a warning-sign rule (what they reported — never quote a criterion). Use to follow up ('how's that headache?') or before booking, so the visit reason is accurate.",
  schema: z.object({ limit: z.number().int().min(1).max(20).optional() }),
  risk: "read",
  async run(ctx, input) {
    const rows = await prisma.encounter.findMany({
      where: { patientId: ctx.patientId },
      orderBy: { createdAt: "desc" },
      take: input.limit ?? 5,
      include: { checkIns: { orderBy: { createdAt: "desc" }, take: 5 } },
    });

    const result = rows.map((row) => {
      const flags = (row.redFlags ?? []) as unknown as TrippedFlag[];
      return {
        id: row.id,
        complaint: row.complaintText,
        about: resolveProtocol(row.complaintKey).title,
        status: row.status,
        startedAt: row.createdAt.toISOString().slice(0, 10),
        // What they reported (never the criterion); the app only counts these.
        matchedCriteria: reportedLines(flags).length ? reportedLines(flags) : flags.map(() => "A warning sign from this check-in"),
        followUps: row.checkIns.map((c) => ({ day: c.day, trend: c.trend, note: c.note })),
      };
    });

    return {
      result: result.length ? result : "No check-ins recorded.",
      cards: result.length ? [{ type: "encounters", title: "Your check-ins", data: { encounters: result } }] : [],
    };
  },
});
