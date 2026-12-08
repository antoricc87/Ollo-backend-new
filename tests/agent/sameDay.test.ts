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
};
jest.mock("../../src/services/encounter/model/encounter.model", () => ({ __esModule: true, default: enc }));
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: {} }));
jest.mock("../../src/services/agent/memory/thread.store", () => ({ __esModule: true, default: {} }));
jest.mock("../../src/services/signals/model/findings.store", () => ({ linkEncounter: jest.fn() }));

import { detectSameDayAdvice, sameDayScript } from "../../src/services/encounter/domain/sameDay";
import { sameDayAdviceNeedingCard } from "../../src/services/agent/turnChecks";
import { sameDayCard } from "../../src/services/agent/sameDayCard";
import { assessCheckin } from "../../src/services/agent/tools/checkin.tools";
import { handout } from "../../src/services/encounter/domain/summary";
import { resolveProtocol } from "../../src/services/encounter/domain/protocols";
import { emptyState } from "../../src/services/encounter/domain/types";
import { evaluateSlots } from "../../src/services/encounter/domain/redflags";

const protocol = resolveProtocol("general_unwell");
const state = (slots: Record<string, any> = {}) => {
  const s = { ...emptyState("general_unwell", "Feeling unwell.", 1), slots, askedKeys: Object.keys(slots) };
  return { ...s, redFlags: evaluateSlots(s) };
};
const row = { id: "e-1" };

beforeEach(() => {
  jest.clearAllMocks();
  enc.escalationHeld.mockResolvedValue(false);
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

describe("(c) sameDayCard — the turn's post-reply check", () => {
  it("no rule tripped: the card (doctor button, no continue) + an advised_same_day event", async () => {
    enc.activeForThread.mockResolvedValue({ row, state: state({ what: "x" }), protocol });
    enc.stateFor.mockResolvedValue({ row, state: state({ what: "x" }), protocol, region: "US" });
    const card: any = await sameDayCard("p-1", "t-1", "Thanks. Please contact your doctor today. When did it start?", []);
    expect(card).toMatchObject({ type: "checkin_escalation", data: { checkinId: "e-1", canAskDoctor: true, canContinue: false, criteria: [] } });
    expect(enc.recordSameDayAdvice).toHaveBeenCalledWith("e-1", "model", "Please contact your doctor today.");
  });

  it("a SEEK_CARE_NOW criterion already on record: its own copy, no model event", async () => {
    const tripped = state({ what: "x", associated: ["short_of_breath"] });
    enc.activeForThread.mockResolvedValue({ row, state: tripped, protocol });
    enc.stateFor.mockResolvedValue({ row, state: tripped, protocol, region: "US" });
    enc.escalationHeld.mockResolvedValue(true);
    const card: any = await sameDayCard("p-1", "t-1", "Please contact your doctor today.", []);
    expect(card.data.criteria.length).toBe(1);
    expect(card.data.canContinue).toBe(true);
    expect(enc.recordSameDayAdvice).not.toHaveBeenCalled();
  });

  it("nothing outside a check-in, nothing without same-day words, nothing on an emergency", async () => {
    enc.activeForThread.mockResolvedValueOnce(null);
    expect(await sameDayCard("p-1", "t-1", "Please contact your doctor today.", [])).toBeNull();
    expect(await sameDayCard("p-1", "t-1", "If it gets worse, see a doctor.", [])).toBeNull();
    const emergency = { ...state({ what: "x" }), redFlags: [{ ruleId: "x", level: "EMERGENCY", criterion: "c", source: { org: "o", year: 1 } }] };
    enc.activeForThread.mockResolvedValue({ row, state: emergency, protocol });
    enc.stateFor.mockResolvedValue({ row, state: emergency, protocol, region: "US" });
    expect(await sameDayCard("p-1", "t-1", "Please contact your doctor today.", [])).toBeNull();
    expect(enc.recordSameDayAdvice).not.toHaveBeenCalled();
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
