/**
 * Confirm before an ambiguous emergency answer, and "correct an answer"
 * (Dec 14 2026). Seen: a 4-day headache tapped "Came on like a thunderclap"
 * and went straight to the emergency page — one question, then 911.
 */
const mockPrisma: any = {
  encounter: { findFirst: jest.fn(), update: jest.fn() },
  encounterEvent: { count: jest.fn(), create: jest.fn(), findMany: jest.fn(), findFirst: jest.fn() },
  patient: { findUnique: jest.fn() },
  consultRequest: { findFirst: jest.fn() },
};
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: mockPrisma }));
const mockNote = jest.fn();
jest.mock("../../src/services/seam/phase1/consultNote", () => ({ ...jest.requireActual("../../src/services/seam/phase1/consultNote"), postCorrectionNote: (...a: any[]) => mockNote(...a) }));

import { resolveProtocol, slug } from "../../src/services/encounter/domain/protocols";
import { confirmKey, evaluateSlots, pendingConfirm, RULES } from "../../src/services/encounter/domain/redflags";
import { applyAnswer, nextStep, open } from "../../src/services/encounter/domain/stateMachine";
import { handout } from "../../src/services/encounter/domain/summary";
import { emptyState, EncounterState } from "../../src/services/encounter/domain/types";
import EncounterService from "../../src/services/encounter/model/encounter.model";

const head = resolveProtocol("headache");
const SUDDEN = "Sudden and the worst headache of my life — full strength within a minute";
const start = (): EncounterState => open(emptyState("headache", "headaches for the last 4 days", 2), head);
const answer = (s: EncounterState, key: string, v: any) => applyAnswer(s, head, key, v);
const CK = confirmKey("head.thunderclap");

describe("plain wording", () => {
  it("the headache list says it plainly; head.thunderclap matches the new and the old label", () => {
    const assoc = head.slots.find((x) => x.key === "associated")!;
    expect(assoc.options!.map((o) => o.label)).toContain(SUDDEN);
    expect(assoc.options!.map((o) => o.label)).not.toContain("Came on like a thunderclap");
    // A stored answer with the old label still maps (no confirm asked again for an old flag; see below).
    const old = { ...start(), slots: { associated: ["came_on_like_a_thunderclap"] }, askedKeys: ["associated"] };
    expect(pendingConfirm(old)!.slot.key).toBe(CK);
  });
});

describe("confirm step (head.thunderclap, breath.sudden)", () => {
  const tapped = () => answer(answer(start(), "onset", "in_the_last_few_days"), "associated", [slug(SUDDEN)]);

  it("the sudden answer alone raises nothing yet: the confirm question is next, with Yes / No / Not sure", () => {
    const s = tapped();
    expect(s.redFlags).toEqual([]);
    const step = nextStep(s, head);
    expect(step).toMatchObject({ kind: "ask", phase: "SAFETY_SCREEN", slot: { key: CK, prompt: "Did it hit full strength within a minute, like being struck on the head?" } });
    expect((step as any).slot.options.map((o: any) => o.value)).toEqual(["yes", "no", "not_sure"]);
  });

  it("Yes → EMERGENCY as before; the onset (days ago) does not downgrade it", () => {
    const s = answer(tapped(), CK, "yes");
    expect(s.redFlags).toEqual([expect.objectContaining({ ruleId: "head.thunderclap", level: "EMERGENCY", confirmed: "yes", matched: [SUDDEN] })]);
    expect(s.slots.onset).toBe("in_the_last_few_days");
  });

  it("Not sure → EMERGENCY (safety default)", () => {
    expect(answer(tapped(), CK, "not_sure").redFlags).toEqual([expect.objectContaining({ ruleId: "head.thunderclap", level: "EMERGENCY", confirmed: "not_sure" })]);
  });

  it("No → no flag, the interview continues, and the handout says what they said no to", () => {
    const s = answer(tapped(), CK, "no");
    expect(s.redFlags).toEqual([]);
    expect(nextStep(s, head)).toMatchObject({ kind: "ask", phase: "HISTORY" });
    expect(handout(s, head)).toContain("Patient said no to: full strength within a minute (head.thunderclap, not raised)");
  });

  it("weakness / confusion / rash stay immediate — no confirm, even picked with the sudden answer", () => {
    for (const label of ["Weakness or numbness on one side", "Confusion", "Rash that doesn't fade when pressed"]) {
      const only = answer(start(), "associated", [slug(label)]);
      expect(only.redFlags.map((f) => f.ruleId)).toEqual(["head.thunderclap"]);
      expect(pendingConfirm(only)).toBeNull();
      const both = answer(start(), "associated", [slug(label), slug(SUDDEN)]);
      expect(both.redFlags).toEqual([expect.objectContaining({ ruleId: "head.thunderclap", level: "EMERGENCY" })]);
      expect(both.redFlags[0].confirmed).toBeUndefined();
    }
  });

  it("other flags in the same answer are evaluated normally while the confirm waits", () => {
    const s = answer(start(), "associated", [slug(SUDDEN), slug("Fever and a stiff neck")]);
    expect(s.redFlags.map((f) => [f.ruleId, f.level])).toEqual([["head.meningism", "SEEK_CARE_NOW"]]);
    expect(nextStep(s, head)).toMatchObject({ slot: { key: CK } });
  });

  it("breath.sudden asks its own question; Yes raises it, No doesn't", () => {
    const breath = resolveProtocol("breathlessness");
    const s = applyAnswer(open(emptyState("breathlessness", "short of breath", breath.version), breath), breath, "speed", "suddenly_within_minutes");
    expect(s.redFlags).toEqual([]);
    const step = nextStep(s, breath) as any;
    expect(step.slot.prompt).toBe("Did it come on within a few minutes, while you were resting or doing something light?");
    expect(applyAnswer(s, breath, step.slot.key, "yes").redFlags.map((f) => f.ruleId)).toEqual(["breath.sudden"]);
    expect(applyAnswer(s, breath, step.slot.key, "no").redFlags).toEqual([]);
  });

  it("only these two rules have a confirm", () => {
    expect(RULES.filter((r) => r.confirm).map((r) => r.id).sort()).toEqual(["breath.sudden", "head.thunderclap"]);
  });
});

/* ----------------------------- model: answer + correct ----------------------------- */

const rowOf = (s: EncounterState, over: any = {}) => ({ id: "e-1", patientId: "p-1", status: "OPEN", route: null, bookingId: null, createdAt: new Date(), ...s, ...over });
const events = () => mockPrisma.encounterEvent.create.mock.calls.map((c: any) => [c[0].data.kind, c[0].data.payload]);

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.encounterEvent.count.mockResolvedValue(3);
  mockPrisma.encounterEvent.create.mockResolvedValue({});
  mockPrisma.encounterEvent.findMany.mockResolvedValue([]);
  mockPrisma.encounterEvent.findFirst.mockResolvedValue(null);
  mockPrisma.encounter.update.mockResolvedValue({});
  mockPrisma.patient.findUnique.mockResolvedValue({ timeZone: "America/New_York" });
  mockPrisma.consultRequest.findFirst.mockResolvedValue(null);
});

describe("answering the confirm question (model)", () => {
  it("No is recorded as red_flag_declined with the rule id", async () => {
    const s = answer(start(), "associated", [slug(SUDDEN)]);
    mockPrisma.encounter.findFirst.mockResolvedValue(rowOf(s));
    const out: any = await EncounterService.answer("p-1", "e-1", CK, "no");
    expect(out.escalation).toBeNull();
    expect(events()).toContainEqual(["red_flag_declined", { ruleId: "head.thunderclap", declined: "full strength within a minute" }]);
    expect(mockPrisma.encounter.findFirst).toHaveBeenCalledWith({ where: { id: "e-1", patientId: "p-1" } });
  });
  it("Yes raises the emergency and logs red_flag", async () => {
    mockPrisma.encounter.findFirst.mockResolvedValue(rowOf(answer(start(), "associated", [slug(SUDDEN)])));
    const out: any = await EncounterService.answer("p-1", "e-1", CK, "yes");
    expect(out.escalation.level).toBe("EMERGENCY");
    expect(events().map((e: any) => e[0])).toContain("red_flag");
  });
  it("a confirm key for a rule that doesn't match is refused", async () => {
    mockPrisma.encounter.findFirst.mockResolvedValue(rowOf(start()));
    await expect(EncounterService.answer("p-1", "e-1", CK, "no")).rejects.toThrow(/No question/);
  });
});

describe("correct an answer", () => {
  const flagged = () => answer(answer(answer(start(), "associated", [slug(SUDDEN), slug("Change in my vision")]), CK, "yes"), "location", "one_side");

  it("clears the flag and the answer, audits it, lifts the hold when no flag remains, and tells the doctor who has it", async () => {
    const s = answer(answer(start(), "associated", [slug(SUDDEN)]), CK, "yes");
    expect(s.redFlags.length).toBe(1);
    mockPrisma.encounter.findFirst.mockResolvedValue(rowOf(s));
    mockPrisma.encounterEvent.findFirst.mockResolvedValue({ kind: "escalation_hold" });
    mockPrisma.consultRequest.findFirst.mockResolvedValue({ id: "c-1" });
    const out: any = await EncounterService.correctFlag("p-1", "e-1", "head.thunderclap");
    expect(out.escalation).toBeNull();
    const saved = mockPrisma.encounter.update.mock.calls[0][0].data;
    expect(saved.redFlags).toEqual([]);
    expect(saved.slots.associated).toEqual([]);
    expect(events()).toContainEqual(["red_flag_corrected", expect.objectContaining({ ruleId: "head.thunderclap", original: [SUDDEN], at: expect.any(String) })]);
    expect(events().map((e: any) => e[0])).toContain("escalation_lifted");
    expect(mockPrisma.consultRequest.findFirst.mock.calls[0][0].where).toMatchObject({ encounterId: "e-1", patientId: "p-1" });
    expect(mockNote).toHaveBeenCalledWith("c-1", expect.stringContaining("Patient corrected an answer"));
  });

  it("other flags stay; the hold is not lifted while one remains; no doctor → no note", async () => {
    mockPrisma.encounter.findFirst.mockResolvedValue(rowOf(flagged()));
    mockPrisma.encounterEvent.findFirst.mockResolvedValue({ kind: "escalation_hold" });
    await EncounterService.correctFlag("p-1", "e-1", "head.thunderclap");
    const saved = mockPrisma.encounter.update.mock.calls[0][0].data;
    expect(saved.redFlags.map((f: any) => f.ruleId)).toEqual(["head.meningism"]);
    expect(saved.slots.associated).toEqual([slug("Change in my vision")]);
    expect(events().map((e: any) => e[0])).not.toContain("escalation_lifted");
    expect(mockNote).not.toHaveBeenCalled();
  });

  it("refused for another patient's check-in (scoped by patientId → not found, nothing written)", async () => {
    mockPrisma.encounter.findFirst.mockResolvedValue(null);
    expect(await EncounterService.correctFlag("p-2", "e-1", "head.thunderclap")).toBeNull();
    expect(mockPrisma.encounter.findFirst).toHaveBeenCalledWith({ where: { id: "e-1", patientId: "p-2" } });
    expect(mockPrisma.encounter.update).not.toHaveBeenCalled();
    expect(mockPrisma.encounterEvent.create).not.toHaveBeenCalled();
  });

  it("never on a crisis-halted check-in, never the self-harm answer or typed words, only on the same day", async () => {
    const mood = resolveProtocol("low_mood");
    const halted = applyAnswer(open(emptyState("low_mood", "feeling low", mood.version), mood), mood, "safety", "yes_right_now");
    mockPrisma.encounter.findFirst.mockResolvedValue(rowOf(halted));
    await expect(EncounterService.correctFlag("p-1", "e-1", "mood.self_harm")).rejects.toMatchObject({ status: 409 });

    const typed = { ...start(), redFlags: [{ ruleId: "text.cardiac", level: "EMERGENCY" as const, criterion: "x", source: { org: "x", year: 1, url: "" }, matched: [] }] };
    mockPrisma.encounter.findFirst.mockResolvedValue(rowOf(typed));
    await expect(EncounterService.correctFlag("p-1", "e-1", "text.cardiac")).rejects.toMatchObject({ status: 400 });

    const s = answer(answer(start(), "associated", [slug(SUDDEN)]), CK, "yes");
    mockPrisma.encounter.findFirst.mockResolvedValue(rowOf(s));
    mockPrisma.encounterEvent.findMany.mockResolvedValue([{ payload: { flags: [{ ruleId: "head.thunderclap" }] }, createdAt: new Date("2026-12-12T15:00:00Z") }]);
    await expect(EncounterService.correctFlag("p-1", "e-1", "head.thunderclap", new Date("2026-12-14T15:00:00Z"))).rejects.toMatchObject({ status: 409 });
    expect(mockPrisma.encounter.update).not.toHaveBeenCalled();
  });
});
