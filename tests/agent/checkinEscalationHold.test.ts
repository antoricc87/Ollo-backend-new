/**
 * Dec 8 2026 bug: under Ollie's escalation the app showed answer buttons for a
 * question it never asked (the onset slot). On the turn a criterion trips the
 * interview holds: no askNext, an escalation card with the two choices, and
 * nothing asked until the patient chooses (continue_after_escalation).
 */
const enc: any = {
  activeForThread: jest.fn(),
  pausedForThread: jest.fn(),
  recordAnswers: jest.fn(),
  recordOwnQuestions: jest.fn(),
  stateFor: jest.fn(),
  setAsking: jest.fn(),
  askingFor: jest.fn(),
  holdForEscalation: jest.fn(),
  escalationHeld: jest.fn(),
  continueAfterEscalation: jest.fn(),
};
jest.mock("../../src/services/encounter/model/encounter.model", () => ({ __esModule: true, default: enc }));
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: {} }));
jest.mock("../../src/services/agent/memory/thread.store", () => ({ __esModule: true, default: {} }));
jest.mock("../../src/services/signals/model/findings.store", () => ({ linkEncounter: jest.fn() }));

import { continueAfterEscalation, recordCheckin } from "../../src/services/agent/tools/checkin.tools";
import { resolveProtocol } from "../../src/services/encounter/domain/protocols";
import { emptyState } from "../../src/services/encounter/domain/types";
import { evaluateSlots } from "../../src/services/encounter/domain/redflags";

const protocol = resolveProtocol("general_unwell");
const ctx: any = { patientId: "p-1", threadId: "t-1" };
const row = { id: "e-1" };
const state = (slots: Record<string, any>) => {
  const s = { ...emptyState("general_unwell", "Pain in my right shoulder.", 1), slots, askedKeys: Object.keys(slots) };
  return { ...s, redFlags: evaluateSlots(s) };
};
const run = (tool: any, input: any) => tool.run(ctx, input);

beforeEach(() => {
  jest.clearAllMocks();
  enc.recordAnswers.mockResolvedValue({ unplaced: [] });
  enc.askingFor.mockResolvedValue(null);
  enc.escalationHeld.mockResolvedValue(false);
});

describe("record_checkin — a criterion trips", () => {
  beforeEach(() => {
    enc.activeForThread.mockResolvedValue({ row, state: state({ what: "Pain in my right shoulder." }), protocol });
    enc.stateFor.mockResolvedValue({ row, state: state({ what: "Pain in my right shoulder.", associated: ["unexplained_weight_loss", "short_of_breath"] }), protocol, region: "US" });
  });

  it("the catch-all protocol's warning signs now trip a same-day rule (they tripped nothing before)", () => {
    expect(evaluateSlots(state({ associated: ["unexplained_weight_loss", "short_of_breath"] })).map((f) => [f.ruleId, f.level])).toEqual([["general.systemic", "SEEK_CARE_NOW"]]);
    expect(evaluateSlots(state({ associated: ["none_of_these"] }))).toEqual([]);
  });

  it("returns no askNext, holds the interview, and sends the card with both choices", async () => {
    const out = await run(recordCheckin, { answers: [{ slotKey: "associated", value: ["unexplained_weight_loss", "short_of_breath"] }] });
    expect(out.result.askNext).toBeNull();
    expect(out.result.escalation).toMatchObject({ level: "SEEK_CARE_NOW", title: "Worth being seen today" });
    expect(enc.holdForEscalation).toHaveBeenCalledWith("e-1");
    expect(out.cards).toHaveLength(1);
    expect(out.cards[0]).toMatchObject({ type: "checkin_escalation", data: { checkinId: "e-1", canAskDoctor: true, canContinue: true, level: "SEEK_CARE_NOW" } });
    // The escalation copy itself is unchanged (the emergency / seek-care line as given).
    expect(out.cards[0].data.action).toBe("Contact your doctor today, or use an urgent care service. I'll keep everything you've told me ready to hand over.");
  });

  it("the note asks for no question and offers an Ollo doctor, not a care-team message", async () => {
    const { result } = await run(recordCheckin, { answers: [{ slotKey: "associated", value: ["short_of_breath"] }] });
    expect(result.note).toMatch(/criterion, who publishes it/);
    expect(result.note).toMatch(/ask an Ollo doctor now/);
    expect(result.note).toMatch(/Do not offer to write a message to their care team/);
    expect(result.note).toMatch(/Ask NO interview question this turn/);
  });

  it("while they haven't chosen, later answers are recorded but still nothing is asked", async () => {
    enc.stateFor.mockResolvedValueOnce({ row, state: state({ what: "x", associated: ["short_of_breath"], onset: "today" }), protocol, region: "US" });
    enc.activeForThread.mockResolvedValueOnce({ row, state: state({ what: "x", associated: ["short_of_breath"] }), protocol });
    enc.escalationHeld.mockResolvedValue(true);
    const out = await run(recordCheckin, { answers: [{ slotKey: "onset", value: "today" }] });
    expect(out.result.askNext).toBeNull();
    expect(out.cards).toEqual([]);
    expect(enc.holdForEscalation).not.toHaveBeenCalled();
    expect(out.result.note).toMatch(/have not chosen yet/);
  });
});

describe("record_checkin — nothing trips (unchanged)", () => {
  it("asks the next question as before, no card, no hold", async () => {
    enc.activeForThread.mockResolvedValue({ row, state: state({ what: "x" }), protocol });
    enc.stateFor.mockResolvedValue({ row, state: state({ what: "x", associated: ["none_of_these"] }), protocol, region: "US" });
    const out = await run(recordCheckin, { answers: [{ slotKey: "associated", value: ["none_of_these"] }] });
    expect(out.result.askNext).toMatchObject({ slotKey: "onset" });
    expect(out.result.escalation).toBeNull();
    expect(out.cards).toEqual([]);
    expect(enc.holdForEscalation).not.toHaveBeenCalled();
    expect(out.result.note).toMatch(/Ask ONE question in this reply/);
  });
});

describe("continue_after_escalation", () => {
  it("clears the hold and hands back the next question; the warning sign still stands", async () => {
    enc.activeForThread.mockResolvedValue({ row, state: state({ what: "x", associated: ["short_of_breath"] }), protocol });
    const out = await run(continueAfterEscalation, {});
    expect(enc.continueAfterEscalation).toHaveBeenCalledWith("p-1", "e-1");
    expect(out.result.askNext).toMatchObject({ slotKey: "onset" });
    expect(out.result.note).toMatch(/still stands/);
  });
});

describe("catch-all warning-sign question", () => {
  it("lists 'None of these' once (the helper adds it)", () => {
    const slot = protocol.slots.find((s) => s.key === "associated")!;
    expect(slot.options!.filter((o) => o.value === "none_of_these")).toHaveLength(1);
  });
});
