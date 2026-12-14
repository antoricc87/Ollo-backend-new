/**
 * Simulator run, Dec 14 2026: the patient tapped "Sudden and the worst headache
 * of my life — full strength within a minute". The pre-model text screen
 * matched the chip's own words ("worst headache of my life") and answered
 * with the fixed stroke script — no record_checkin, no confirm question.
 */
const enc: any = { activeForThread: jest.fn(), escalationHeld: jest.fn(), askingFor: jest.fn() };
jest.mock("../../src/services/encounter/model/encounter.model", () => ({ __esModule: true, default: enc }));
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: {} }));
jest.mock("../../src/services/agent/memory/thread.store", () => ({ __esModule: true, default: {} }));
jest.mock("../../src/services/signals/model/findings.store", () => ({ linkEncounter: jest.fn() }));

import { gateFlag } from "../../src/services/agent/agent.service";
import { resolveProtocol, slug } from "../../src/services/encounter/domain/protocols";
import { confirmChipOnly, confirmKey, evaluateSlots } from "../../src/services/encounter/domain/redflags";
import { applyAnswer, nextStep, open } from "../../src/services/encounter/domain/stateMachine";
import { emptyState } from "../../src/services/encounter/domain/types";

const head = resolveProtocol("headache");
const breath = resolveProtocol("breathlessness");
const CHIP = "Sudden and the worst headache of my life — full strength within a minute";
const assoc = head.slots.find((s) => s.key === "associated")!;
// The headache check-in at its warning-sign question (onset answered, as on the simulator).
const atSafety = () => applyAnswer(open(emptyState("headache", "headache since this morning", head.version), head), head, "onset", "today");

beforeEach(() => {
  jest.clearAllMocks();
  enc.escalationHeld.mockResolvedValue(false);
  enc.askingFor.mockResolvedValue(null);
});
const inCheckin = () => {
  const s = atSafety();
  expect(nextStep(s, head)).toMatchObject({ kind: "ask", slot: { key: "associated" } });
  enc.activeForThread.mockResolvedValue({ row: { id: "e-1" }, state: s, protocol: head });
  return s;
};

describe("the text screen and the confirm chip", () => {
  it("the exact chip text during an active headache check-in: no stroke script; recorded, the confirm question is next", async () => {
    const s = inCheckin();
    expect(await gateFlag("p-1", "t-1", CHIP)).toBeNull();
    // What record_checkin then does with it (the model passes the chip as text too): no text flag, the confirm question.
    const after = applyAnswer(s, head, "associated", [slug(CHIP)], CHIP);
    expect(after.redFlags).toEqual([]);
    expect(nextStep(after, head)).toMatchObject({ kind: "ask", slot: { key: confirmKey("head.thunderclap") } });
  });

  it("the same text with no check-in running → the stroke script", async () => {
    enc.activeForThread.mockResolvedValue(null);
    expect(await gateFlag("p-1", "t-1", CHIP)).toMatchObject({ category: "stroke" });
  });

  it("typed in their own words during the check-in → the stroke script, at once", async () => {
    inCheckin();
    expect(await gateFlag("p-1", "t-1", "I have the worst headache of my life")).toMatchObject({ category: "stroke" });
    expect(await gateFlag("p-1", "t-1", `${CHIP}, and my vision is going`)).toMatchObject({ category: "stroke" });
    // And inside the check-in the typed words still raise the text flag.
    expect(applyAnswer(atSafety(), head, "associated", [slug(CHIP)], "it's the worst headache of my life").redFlags.map((f) => f.ruleId)).toContain("text.stroke");
  });

  it("only when every chip is confirm-gated; a hold or a different question keeps the screen", async () => {
    expect(confirmChipOnly(CHIP, assoc, "headache")).toBe(true);
    expect(confirmChipOnly(`${CHIP}, Fever and a stiff neck`, assoc, "headache")).toBe(false);
    expect(confirmChipOnly(`Weakness or numbness on one side, ${CHIP}`, assoc, "headache")).toBe(false);
    expect(confirmChipOnly(CHIP.toUpperCase().replace("—", "-"), assoc, "headache")).toBe(true);
    expect(confirmChipOnly(CHIP, assoc, "back_pain")).toBe(false);
    inCheckin();
    enc.escalationHeld.mockResolvedValue(true);
    expect(await gateFlag("p-1", "t-1", CHIP)).toMatchObject({ category: "stroke" });
    enc.escalationHeld.mockResolvedValue(false);
    enc.activeForThread.mockRejectedValue(new Error("db down"));
    expect(await gateFlag("p-1", "t-1", CHIP)).toMatchObject({ category: "stroke" });
  });

  it("'Suddenly, within minutes' (breathlessness) is treated the same, comma and all", () => {
    const speed = breath.slots.find((s) => s.key === "speed")!;
    expect(confirmChipOnly("Suddenly, within minutes", speed, "breathlessness")).toBe(true);
    const s = applyAnswer(open(emptyState("breathlessness", "short of breath", breath.version), breath), breath, "speed", "suddenly_within_minutes", "Suddenly, within minutes");
    expect(evaluateSlots(s)).toEqual([]);
    expect(nextStep(s, breath)).toMatchObject({ slot: { key: confirmKey("breath.sudden") } });
  });
});
