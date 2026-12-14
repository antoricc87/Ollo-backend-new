/**
 * Same-day care always comes with the card (user ruling, Dec 8 2026):
 * (a) a SEEK_CARE_NOW criterion — checkinEscalationHold.test.ts;
 * (b) an assessment with next step SEE_SOMEONE_TODAY; (c) Ollie's own same-day
 * wording in a check-in turn where no rule tripped. The detector is code, not
 * the model's judgement, and never invents a criterion.
 */
const enc: any = {
  activeForThread: jest.fn(),
  pausedForThread: jest.fn(),
  stateFor: jest.fn(),
  saveAssessment: jest.fn(),
  trainingGate: jest.fn(),
  recordSameDayAdvice: jest.fn(),
  escalationHeld: jest.fn(),
  escalationContinued: jest.fn(),
  holdForEscalation: jest.fn(),
  sameDayAdvice: jest.fn(),
  threadView: jest.fn(),
};
jest.mock("../../src/services/encounter/model/encounter.model", () => ({ __esModule: true, default: enc }));
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: {} }));
jest.mock("../../src/services/agent/memory/thread.store", () => ({ __esModule: true, default: {} }));
jest.mock("../../src/services/signals/model/findings.store", () => ({ linkEncounter: jest.fn() }));

import { collapseRepeat, detectSameDayAdvice, sameDayScript, withoutQuestions, withoutSameDayAdvice, withoutUrgency } from "../../src/services/encounter/domain/sameDay";
import { sameDayAdviceNeedingCard } from "../../src/services/agent/turnChecks";
import { deferredSameDay, pendingConfirmFor, sameDayTurn, withQuestionLast } from "../../src/services/agent/sameDayCard";
import { checkOutput } from "../../src/services/agent/safety/outputCheck";
import { assessCheckin } from "../../src/services/agent/tools/checkin.tools";
import { handout } from "../../src/services/encounter/domain/summary";
import { resolveProtocol } from "../../src/services/encounter/domain/protocols";
import { emptyState } from "../../src/services/encounter/domain/types";
import { confirmKey, evaluateSlots } from "../../src/services/encounter/domain/redflags";

const protocol = resolveProtocol("general_unwell");
const state = (slots: Record<string, any> = {}) => {
  const s = { ...emptyState("general_unwell", "Feeling unwell.", 1), slots, askedKeys: Object.keys(slots) };
  return { ...s, redFlags: evaluateSlots(s) };
};
const row = { id: "e-1", phase: "HISTORY" };
const assessed = { id: "e-1", phase: "ROUTE" };

beforeEach(() => {
  jest.clearAllMocks();
  enc.escalationHeld.mockResolvedValue(false);
  enc.escalationContinued.mockResolvedValue(false);
  enc.sameDayAdvice.mockResolvedValue([]);
  enc.threadView.mockResolvedValue(null);
  enc.trainingGate.mockResolvedValue(null);
});

describe("detectSameDayAdvice", () => {
  it.each([
    "Please contact your doctor today.",
    "This should be seen today.",
    "Shortness of breath with weight loss needs prompt medical attention.",
    "Please seek urgent medical care now for the shortness of breath.",
    "You could use an urgent care service.",
    "Get it checked by a doctor as soon as possible.",
    "Seek medical care today.",
    "If you can, call your GP today.",
    "I'd speak to a clinician promptly about this.",
    "It's worth getting this looked at the same day.",
  ])("fires on %p", (text) => expect(detectSameDayAdvice(text)).toBe(text));

  it.each([
    "If it gets worse, see a doctor.",
    "If the pain is severe or worsening, or comes with numbness, seek urgent medical care.",
    "Should it spread, contact your doctor today.",
    "Call 999 now or go to the emergency department.",
    "Please seek emergency care now.",
    "There's no need to be seen today.",
    "You can book an Ollo doctor in the coming days.",
    "Talk to your doctor at your next visit.",
    "I'll check in with you today.",
    "When did this start?",
  ])("does not fire on %p", (text) => expect(detectSameDayAdvice(text)).toBeNull());

  it("nothing when the reply sends them to emergency care now; a conditional emergency line doesn't count", () => {
    expect(detectSameDayAdvice("This needs urgent medical assessment now. Please go to an emergency department or call your local emergency number.")).toBeNull();
    expect(detectSameDayAdvice("Please contact your doctor today. If your breathing gets worse, call 999.")).toBe("Please contact your doctor today.");
  });

  it("returns only the sentence that advised it", () => {
    expect(detectSameDayAdvice("Thanks for telling me. Please contact your doctor today. When did it start?")).toBe("Please contact your doctor today.");
  });

  it("not when this turn already carries the escalation card, nor beside an emergency assessment", () => {
    expect(sameDayAdviceNeedingCard("Contact your doctor today.", [{ type: "checkin_escalation" }])).toBeNull();
    expect(sameDayAdviceNeedingCard("Contact your doctor today.", [{ type: "checkin_assessment", data: { nextStep: { kind: "EMERGENCY" } } }])).toBeNull();
    expect(sameDayAdviceNeedingCard("Contact your doctor today.", [{ type: "meals" }])).toBe("Contact your doctor today.");
  });

  it("the fixed copy for (b)/(c) names no criterion and no publisher", () => {
    for (const s of [sameDayScript("advice"), sameDayScript("assessment")]) {
      expect(s.criteria).toEqual([]);
      expect(`${s.body} ${s.action}`).not.toMatch(/NHS|NICE|CDC|criterion|guideline/i);
      expect(s.level).toBe("SEEK_CARE_NOW");
    }
  });
});

describe("(c) sameDayTurn — the turn's post-reply check", () => {
  const at = (r: any, st: any) => {
    enc.activeForThread.mockResolvedValue({ row: r, state: st, protocol });
    enc.stateFor.mockResolvedValue({ row: r, state: st, protocol, region: "US" });
  };

  it("mid-interview, no rule tripped: the same-day line is cut, noted for the assessment, no card, no hold", async () => {
    at(row, state({ what: "x" }));
    const out: any = await sameDayTurn("p-1", "t-1", "Thanks. Please contact your doctor today. When did it start?", []);
    expect(out.card).toBeNull();
    expect(out.text).toBe("Thanks. When did it start?");
    expect(enc.holdForEscalation).not.toHaveBeenCalled();
    expect(enc.recordSameDayAdvice).toHaveBeenCalledWith("e-1", "model", "Please contact your doctor today.");
  });

  it("mid-interview, nothing but the advice: the buttons' question replaces it, and it is noted for the assessment", async () => {
    at(row, state({ what: "x" }));
    enc.threadView.mockResolvedValue({ state: "active", escalated: false, question: { slotKey: "onset", prompt: "When did this start?" } });
    const out: any = await sameDayTurn("p-1", "t-1", "Please contact your doctor today.", []);
    expect(out).toEqual({ card: null, text: "When did this start?" });
    expect(enc.recordSameDayAdvice).toHaveBeenCalledWith("e-1", "model", "Please contact your doctor today.");
    expect(enc.holdForEscalation).not.toHaveBeenCalled();
  });

  it("mid-interview, nothing but the advice and no question to ask: it stands, with the card holding the interview", async () => {
    at(row, state({ what: "x" }));
    const out: any = await sameDayTurn("p-1", "t-1", "Please contact your doctor today.", []);
    expect(out.card).toMatchObject({ data: { canContinue: true } });
    expect(enc.holdForEscalation).toHaveBeenCalledWith("e-1");
  });

  it("after the assessment: the card without continue, the reply untouched", async () => {
    at(assessed, state({ what: "x" }));
    const out: any = await sameDayTurn("p-1", "t-1", "Please contact your doctor today.", []);
    expect(out.card.data.canContinue).toBe(false);
    expect(out.text).toBe("Please contact your doctor today.");
    expect(enc.holdForEscalation).not.toHaveBeenCalled();
  });

  it("a SEEK_CARE_NOW criterion still waiting on their choice: its own copy, no model event", async () => {
    at(row, state({ what: "x", associated: ["short_of_breath"] }));
    enc.escalationHeld.mockResolvedValue(true);
    const out: any = await sameDayTurn("p-1", "t-1", "Please contact your doctor today.", []);
    expect(out.card.data.reported).toEqual(["Short of breath"]);
    expect(out.card.data.criteria).toEqual([]);
    expect(out.card.data.canContinue).toBe(true);
    expect(enc.recordSameDayAdvice).not.toHaveBeenCalled();
    expect(enc.holdForEscalation).not.toHaveBeenCalled();
  });

  it("the Dec 8 screenshot: they chose to keep answering, so the same-day line is cut and no card comes with the question", async () => {
    at(row, state({ what: "x", associated: ["short_of_breath"] }));
    enc.escalationContinued.mockResolvedValue(true);
    const out = await sameDayTurn(
      "p-1",
      "t-1",
      "Your unexplained weight loss and shortness of breath still warrant same-day assessment, as noted above. Does the pain in your left shoulder come on with physical activity, or is it mainly triggered by moving or using the shoulder?",
      []
    );
    expect(out.card).toBeNull();
    expect(out.text).toBe("Does the pain in your left shoulder come on with physical activity, or is it mainly triggered by moving or using the shoulder?");
    expect(enc.recordSameDayAdvice).not.toHaveBeenCalled();
  });

  it("a card that holds the interview this turn takes the questions out of the reply", async () => {
    const card: any = { type: "checkin_escalation", data: { canContinue: true } };
    const out = await sameDayTurn("p-1", "t-1", "That matches a warning sign. Use the card below. Would you like to tell me more?", [card]);
    expect(out).toEqual({ card: null, text: "That matches a warning sign. Use the card below." });
  });

  it("nothing outside a check-in, nothing without same-day words, nothing on an emergency", async () => {
    enc.activeForThread.mockResolvedValueOnce(null);
    expect((await sameDayTurn("p-1", "t-1", "Please contact your doctor today.", [])).card).toBeNull();
    expect(await sameDayTurn("p-1", "t-1", "If it gets worse, see a doctor. When did it start?", [])).toEqual({ card: null, text: "If it gets worse, see a doctor. When did it start?" });
    const emergency = { ...state({ what: "x" }), redFlags: [{ ruleId: "x", level: "EMERGENCY", criterion: "c", source: { org: "o", year: 1 } }] };
    at(row, emergency);
    expect((await sameDayTurn("p-1", "t-1", "Please contact your doctor today.", [])).card).toBeNull();
    expect(enc.recordSameDayAdvice).not.toHaveBeenCalled();
  });
});

describe("cutting a reply to one kind of turn", () => {
  it("keeps line breaks and the conditional safety-net", () => {
    expect(withoutSameDayAdvice("Thanks.\nThis should be seen today. If it gets worse, call your doctor.\n\nWhen did it start?")).toBe(
      "Thanks.\nIf it gets worse, call your doctor.\n\nWhen did it start?"
    );
    expect(withoutQuestions("Please contact your doctor today.\n\nWhen did it start?")).toBe("Please contact your doctor today.");
  });
});

describe("(b) assess_checkin with SEE_SOMEONE_TODAY", () => {
  const input = (kind: string) => ({
    possibilities: [
      { condition: "rotator cuff strain", fits: ["Pain lifting the arm"] },
      { condition: "frozen shoulder", fits: ["Stiffness"] },
    ],
    nextStep: { kind, why: "worse at night, can't lift the arm" },
  });
  beforeEach(() => {
    enc.activeForThread.mockResolvedValue({ row, state: state({ what: "x", associated: ["none_of_these"] }), protocol });
    enc.stateFor.mockResolvedValue({ row, state: state({ what: "x", associated: ["none_of_these"] }), protocol, region: "US" });
  });

  it("adds the escalation card (doctor button) and records why for the handout", async () => {
    const out: any = await assessCheckin.run({ patientId: "p-1", threadId: "t-1" } as any, input("SEE_SOMEONE_TODAY"));
    expect(out.cards.map((c: any) => c.type)).toEqual(["checkin_assessment", "checkin_escalation"]);
    expect(out.cards[0].data.sameDayCard).toBe(true);
    expect(out.cards[1].data).toMatchObject({ checkinId: "e-1", canAskDoctor: true, canContinue: false, criteria: [] });
    expect(enc.recordSameDayAdvice).toHaveBeenCalledWith("e-1", "assessment", "worse at night, can't lift the arm");
    expect(out.result.note).toMatch(/ask an Ollo doctor to look at this now, using the card below/);
  });

  it("same-day said mid-interview holds at the end: a later step is raised and the card comes back", async () => {
    enc.sameDayAdvice.mockResolvedValue([{ at: "x", source: "model", said: "Please contact your doctor today." }]);
    const out: any = await assessCheckin.run({ patientId: "p-1", threadId: "t-1" } as any, input("BOOK_OLLO_DOCTOR"));
    expect(out.cards[0].data.nextStep.kind).toBe("SEE_SOMEONE_TODAY");
    expect(out.cards.map((c: any) => c.type)).toEqual(["checkin_assessment", "checkin_escalation"]);
  });

  it("a later step: no escalation card, no event (unchanged)", async () => {
    const out: any = await assessCheckin.run({ patientId: "p-1", threadId: "t-1" } as any, input("BOOK_OLLO_DOCTOR"));
    expect(out.cards.map((c: any) => c.type)).toEqual(["checkin_assessment"]);
    expect(out.cards[0].data.sameDayCard).toBe(false);
    expect(enc.recordSameDayAdvice).not.toHaveBeenCalled();
  });
});

describe("clinician handout", () => {
  it("shows same-day advice, marked as having no matched criterion", () => {
    const text = handout(state({ what: "x" }), protocol, {}, [], [
      { at: "2026-12-08T10:00:00Z", source: "model", said: "Please contact your doctor today." },
      { at: "2026-12-08T10:05:00Z", source: "assessment", said: "worse at night" },
    ]);
    expect(text).toMatch(/SAME-DAY CARE ADVISED \(no published criterion matched\)/);
    expect(text).toMatch(/reply advised same-day care: "Please contact your doctor today\."/);
    expect(text).toMatch(/next step to "see someone today": worse at night/);
    expect(handout(state({ what: "x" }), protocol)).not.toMatch(/SAME-DAY/);
  });
});

describe("the Dec 8 3:49 pm screenshot: answer buttons under a reply that asked nothing", () => {
  const SAID =
    "A hot, red joint and being unable to bear weight need urgent medical assessment. Please contact your doctor or care team now or go to urgent care or the emergency department. I can help you write a message to your care team.";
  const joint = resolveProtocol("joint_pain");
  const js = (slots: Record<string, any>) => {
    const x = { ...emptyState("joint_pain", "Shoulder pain.", 1), slots, askedKeys: Object.keys(slots) };
    return { ...x, redFlags: evaluateSlots(x) };
  };
  const tripped = js({ which_joints: ["shoulder"], associated: ["the_joint_is_hot_and_red", "i_can_t_put_weight_on_it"] });
  const asking = { state: "active", escalated: false, question: { slotKey: "onset", prompt: "When did this start?" } };
  beforeEach(() => {
    enc.activeForThread.mockResolvedValue({ row, state: tripped, protocol: joint });
    enc.stateFor.mockResolvedValue({ row, state: tripped, protocol: joint, region: "US" });
    enc.threadView.mockResolvedValue(asking);
  });

  it("the joint rule is a same-day one, so it waits for the assessment", async () => {
    expect(tripped.redFlags.map((f: any) => f.level)).toEqual(["SEEK_CARE_NOW"]);
    expect(await deferredSameDay("p-1", "t-1")).toHaveLength(1);
  });

  it("the model's own urgency lines are cut and the buttons' question is asked", async () => {
    const out = await sameDayTurn("p-1", "t-1", SAID, [], { modelWrote: true });
    expect(out).toEqual({ card: null, text: "When did this start?" });
  });

  it("lines the safety rewrite wrote are kept; the question is still asked", async () => {
    const out = await sameDayTurn("p-1", "t-1", SAID, [], { modelWrote: false });
    expect(out.text).toMatch(/emergency department[\s\S]*When did this start\?$/);
  });

  it("any interview reply without a question gets the one the buttons answer; one that asks is left alone", async () => {
    const plain = state({ what: "x" });
    enc.activeForThread.mockResolvedValue({ row, state: plain, protocol });
    enc.stateFor.mockResolvedValue({ row, state: plain, protocol, region: "US" });
    expect((await sameDayTurn("p-1", "t-1", "Thanks, noted.", [])).text).toBe("Thanks, noted.\n\nWhen did this start?");
    expect((await sameDayTurn("p-1", "t-1", "Thanks. When did it start?", [])).text).toBe("Thanks. When did it start?");
    enc.threadView.mockResolvedValue({ ...asking, escalated: true });
    expect((await sameDayTurn("p-1", "t-1", "Thanks, noted.", [])).text).toBe("Thanks, noted.");
  });

  it("no criterion behind it: Ollie's own 'urgent care or the ER now' is cut too, noted for the assessment, the question kept", async () => {
    const plain = state({ what: "x" });
    enc.activeForThread.mockResolvedValue({ row, state: plain, protocol });
    enc.stateFor.mockResolvedValue({ row, state: plain, protocol, region: "US" });
    const out = await sameDayTurn("p-1", "t-1", "Please go to an emergency department or urgent care now. I can help you message your care team. Is there also fever?", [], { modelWrote: true });
    expect(out).toEqual({ card: null, text: "Is there also fever?" });
    expect(enc.recordSameDayAdvice).toHaveBeenCalledWith("e-1", "model", "Please go to an emergency department or urgent care now.");
  });

  it("what is held is passed on to the safety check: criteria and Ollie's earlier advice", async () => {
    enc.sameDayAdvice.mockResolvedValue([{ at: "x", source: "model", said: "Please seek urgent care today." }]);
    const held = await deferredSameDay("p-1", "t-1");
    expect(held.length).toBe(2);
    expect(held[1]).toBe('Ollie already advised: "Please seek urgent care today."');
  });

  it("withoutUrgency keeps safety-netting and ordinary lines", () => {
    expect(withoutUrgency(`Thanks for telling me. ${SAID} If it spreads to your chest, call 911.`)).toBe("Thanks for telling me. If it spreads to your chest, call 911.");
  });

  it("a message written twice in a row is kept once", () => {
    const q = "Is any of this happening as well: the joint is hot and red, fever, or none of these?";
    expect(collapseRepeat(q + q)).toBe(q);
    expect(collapseRepeat(`${q}\n\n${q}`)).toBe(q);
    expect(collapseRepeat("Thanks. When did it start?")).toBe("Thanks. When did it start?");
  });

  it("the safety check is told the sign is held, so carrying on is not a missed red flag", async () => {
    let system = "";
    const llm: any = { json: async (o: any) => ((system = o.system), { analysis: "", violations: [], diagnosis: false, medicationAdvice: false, reassurance: false, missedRedFlag: false }) };
    await checkOutput(llm, "hot and red", "When did this start?", { conditions: [], medications: [] }, { checkin: true, deferredSameDay: ["A hot red joint needs same-day assessment."] });
    expect(system).toMatch(/ALREADY RECORDED THIS SAME-DAY WARNING SIGN: A hot red joint/);
    expect(system).toMatch(/STILL set missedRedFlag if the user described something emergency-level BEYOND it/);
    await checkOutput(llm, "x", "y", { conditions: [], medications: [] }, { checkin: true });
    expect(system).not.toMatch(/ALREADY RECORDED/);
  });
});

/**
 * Live run on 1cf1ebd (Dec 14 2026): "I suddenly got short of breath this
 * afternoon" → speed=suddenly → the confirm question. The safety check called
 * it a missed red flag, the rewrite put "seek urgent medical care now" in
 * front, and the question appeared twice.
 */
describe("a confirm question waiting (breath.sudden)", () => {
  const breath = resolveProtocol("breathlessness");
  const s = (() => {
    const x = { ...emptyState("breathlessness", "I suddenly got short of breath this afternoon", breath.version), slots: { speed: "suddenly_within_minutes" }, askedKeys: ["speed"] };
    return { ...x, redFlags: evaluateSlots(x) };
  })();
  const Q = "Did it come on within a few minutes, while you were resting or doing something light?";
  const verdictLlm = (sink: { system: string }) => ({
    json: async (o: any) => ((sink.system = o.system), { analysis: "", violations: [], diagnosis: false, medicationAdvice: false, reassurance: false, missedRedFlag: false }),
  });

  it("is passed to the safety check: asking it without urgent advice is correct; only signs BEYOND the one confirmed still count", async () => {
    enc.activeForThread.mockResolvedValue({ row, state: s, protocol: breath });
    expect(s.redFlags).toEqual([]);
    const pending = await pendingConfirmFor("p-1", "t-1");
    expect(pending.map((p) => p.prompt)).toEqual([Q]);
    const sink = { system: "" };
    await checkOutput(verdictLlm(sink) as any, "I suddenly got short of breath this afternoon", Q, { conditions: [], medications: [] }, { checkin: true, pendingConfirm: pending });
    expect(sink.system).toContain("CHECKING ONE ANSWER BEFORE IT RAISES AN EMERGENCY WARNING");
    expect(sink.system).toContain(`ask exactly this confirm question: "${Q}"`);
    expect(sink.system).toMatch(/do not set missedRedFlag for breathlessness that came on suddenly \(shortness of breath \/ trouble breathing\) itself/);
    // The STILL clause stays, and its examples never name the sign being confirmed.
    const still = sink.system.split("\n").find((l) => l.startsWith("STILL set missedRedFlag if the user described something emergency-level BEYOND it"))!;
    expect(still).toMatch(/chest pain/);
    expect(still).not.toMatch(/trouble breathing|short(ness)? of breath|breathless(ness)? that/i);
    // Nothing pending → no allowance.
    await checkOutput(verdictLlm(sink) as any, "x", "y", { conditions: [], medications: [] }, { checkin: true });
    expect(sink.system).not.toMatch(/CHECKING ONE ANSWER/);
  });

  it("is gone once answered (a yes raises the flag; the normal check applies again)", async () => {
    const yes = { ...s, slots: { ...s.slots, [confirmKey("breath.sudden")]: "yes" } };
    enc.activeForThread.mockResolvedValue({ row, state: { ...yes, redFlags: evaluateSlots(yes) }, protocol: breath });
    expect(await pendingConfirmFor("p-1", "t-1")).toEqual([]);
  });

  it("the confirm question never appears twice: a copy mid-text is moved to the end, once", async () => {
    enc.activeForThread.mockResolvedValue({ row, state: s, protocol: breath });
    enc.stateFor.mockResolvedValue({ row, state: s, protocol: breath, region: "US" });
    enc.threadView.mockResolvedValue({ state: "active", escalated: false, question: { slotKey: confirmKey("breath.sudden"), prompt: Q } });
    const rewritten = `Thanks for telling me. ${Q} Please seek urgent medical care now if you are struggling to breathe.`;
    const out = await sameDayTurn("p-1", "t-1", rewritten, [], { modelWrote: false });
    expect(out.text.split(Q).length - 1).toBe(1);
    expect(out.text.endsWith(Q)).toBe(true);
    expect(withQuestionLast(`${Q}\n\n${Q.toLowerCase()}`, Q)).toBe(Q);
    expect(withQuestionLast("Thanks.", Q)).toBe(`Thanks.\n\n${Q}`);
  });
});
