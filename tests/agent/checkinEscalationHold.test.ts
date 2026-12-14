/**
 * Finish first (user ruling, Dec 8 2026): a SAME-DAY criterion mid-interview no
 * longer interrupts — the questions carry on (follow-ups capped at two) and the
 * card comes with the assessment, or on End. An EMERGENCY still holds at once.
 *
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
  hasAssessment: jest.fn(),
  pause: jest.fn(),
};
jest.mock("../../src/services/encounter/model/encounter.model", () => ({ __esModule: true, default: enc }));
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: {} }));
jest.mock("../../src/services/agent/memory/thread.store", () => ({ __esModule: true, default: {} }));
jest.mock("../../src/services/signals/model/findings.store", () => ({ linkEncounter: jest.fn() }));

import { continueAfterEscalation, endCheckin, recordCheckin, sameDayCardOnEnd } from "../../src/services/agent/tools/checkin.tools";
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
  enc.hasAssessment.mockResolvedValue(false);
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

  it("same-day: no hold and no card — the next question is asked, and the note says to keep quiet about it", async () => {
    const out = await run(recordCheckin, { answers: [{ slotKey: "associated", value: ["unexplained_weight_loss", "short_of_breath"] }] });
    expect(out.result.askNext).toMatchObject({ slotKey: "onset" });
    expect(out.result.escalation).toBeNull();
    expect(out.result.matchedNow).toHaveLength(1);
    expect(enc.holdForEscalation).not.toHaveBeenCalled();
    expect(out.cards).toEqual([]);
    expect(out.result.note).toMatch(/Do NOT mention it, urgency, or being seen yet/);
    expect(out.result.note).toMatch(/Ask ONE question in this reply/);
  });

  it("same-day: Ollie's own follow-ups are capped at two", async () => {
    const full = state({ what: "x", associated: ["short_of_breath"], onset: "today", pattern: "constant", severity: 5, anything_else: "no" });
    enc.activeForThread.mockResolvedValue({ row, state: full, protocol });
    enc.stateFor.mockResolvedValue({ row, state: full, protocol, region: "US" });
    const { result } = await run(recordCheckin, { answers: [{ slotKey: "severity", value: 5 }] });
    expect(result.note).toMatch(/standard questions are covered[\s\S]*you have asked 0 of up to 2\./);
  });

  it("an EMERGENCY criterion still holds at once, with the card", async () => {
    const chest = resolveProtocol("chest_discomfort");
    const cs = (slots: Record<string, any>) => {
      const x = { ...emptyState("chest_discomfort", "Chest pain.", 1), slots, askedKeys: Object.keys(slots) };
      return { ...x, redFlags: evaluateSlots(x) };
    };
    enc.activeForThread.mockResolvedValue({ row, state: cs({ what: "x" }), protocol: chest });
    enc.stateFor.mockResolvedValue({ row, state: cs({ what: "x", associated: ["short_of_breath"] }), protocol: chest, region: "US" });
    const out = await run(recordCheckin, { answers: [{ slotKey: "associated", value: ["short_of_breath"] }] });
    expect(out.result.askNext).toBeNull();
    expect(out.result.escalation).toMatchObject({ level: "EMERGENCY" });
    expect(enc.holdForEscalation).toHaveBeenCalledWith("e-1");
    expect(out.cards[0]).toMatchObject({ type: "checkin_escalation", data: { canAskDoctor: false, canContinue: true } });
    expect(out.result.note).toMatch(/Ask NO interview question this turn/);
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

describe("stopping early with a same-day sign on record", () => {
  const tripped = state({ what: "x", associated: ["short_of_breath"] });
  beforeEach(() => {
    enc.activeForThread.mockResolvedValue({ row, state: tripped, protocol });
    enc.stateFor.mockResolvedValue({ row, state: tripped, protocol, region: "US" });
  });

  it("End gets the card (doctor button, no continue)", async () => {
    expect(await sameDayCardOnEnd("p-1", "e-1")).toMatchObject({ type: "checkin_escalation", data: { checkinId: "e-1", level: "SEEK_CARE_NOW", canAskDoctor: true, canContinue: false } });
    const out = await run(endCheckin, {});
    expect(enc.pause).toHaveBeenCalledWith("p-1", "e-1");
    expect(out.cards).toHaveLength(1);
    expect(out.result.note).toMatch(/point to it/);
  });

  it("no card once the assessment carried it, or with nothing tripped", async () => {
    enc.hasAssessment.mockResolvedValueOnce(true);
    expect(await sameDayCardOnEnd("p-1", "e-1")).toBeNull();
    enc.stateFor.mockResolvedValueOnce({ row, state: state({ what: "x", associated: ["none_of_these"] }), protocol, region: "US" });
    expect(await sameDayCardOnEnd("p-1", "e-1")).toBeNull();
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

/** Dec 14 2026: an optional protocol question still open comes before Ollie's own follow-ups. */
describe("own follow-ups wait for every protocol question", () => {
  const head = resolveProtocol("headache");
  const hs = (slots: Record<string, any>) => {
    const x = { ...emptyState("headache", "Headache.", head.version), slots, askedKeys: Object.keys(slots) };
    return { ...x, redFlags: evaluateSlots(x) };
  };
  const requiredDone = { associated: ["none_of_these"], onset: "today", pattern: "constant", location: "one_side", character: ["throbbing"], severity: 8 };

  it("required done, `worse_with` open: the note says ask askNext, not a question of your own", async () => {
    const s = hs(requiredDone);
    enc.activeForThread.mockResolvedValue({ row, state: s, protocol: head });
    enc.stateFor.mockResolvedValue({ row, state: s, protocol: head, region: "US" });
    const { result } = await run(recordCheckin, { answers: [{ slotKey: "severity", value: 8 }] });
    expect(result.historyComplete).toBe(true);
    expect(result.askNext).toMatchObject({ slotKey: "worse_with" });
    expect(result.note).toMatch(/not a question of your own yet/);
    expect(result.note).not.toMatch(/Now YOUR follow-ups/);
  });

  it("every protocol question settled: now Ollie's own follow-ups", async () => {
    const s = hs({ ...requiredDone, worse_with: ["light"], anything_else: "no" });
    enc.activeForThread.mockResolvedValue({ row, state: s, protocol: head });
    enc.stateFor.mockResolvedValue({ row, state: s, protocol: head, region: "US" });
    const { result } = await run(recordCheckin, { answers: [{ slotKey: "worse_with", value: ["light"] }] });
    expect(result.note).toMatch(/Now YOUR follow-ups/);
  });
});
