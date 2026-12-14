/**
 * Handout seen Dec 14 2026: "When did this start? → I've been having
 * headaches" — the opening sentence stored as the onset in the patient's own
 * words; the real answer ("2 days ago") went under Ollie's own duplicate
 * question ("When did the headaches first start?").
 */
const mockPrisma: any = {
  encounter: { findFirst: jest.fn(), update: jest.fn(async () => ({})) },
  encounterEvent: { count: jest.fn(async () => 0), create: jest.fn(async () => ({})), findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  patient: { findUnique: jest.fn(async () => ({ timeZone: "UTC" })) },
};
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: mockPrisma }));
const mockFill = jest.fn(async () => null);
jest.mock("../../src/services/encounter/llm/slotFill", () => ({ ...jest.requireActual("../../src/services/encounter/llm/slotFill"), fillSlot: (...a: any[]) => (mockFill as any)(...a) }));
jest.mock("../../src/services/agent/llm/openai.client", () => ({ getLLM: () => ({}) }));

import { isComplaintEcho, ownWordsFit, TIME_EXPRESSION } from "../../src/services/encounter/domain/ownWords";
import { resolveProtocol } from "../../src/services/encounter/domain/protocols";
import { open } from "../../src/services/encounter/domain/stateMachine";
import { handout } from "../../src/services/encounter/domain/summary";
import { emptyState } from "../../src/services/encounter/domain/types";
import EncounterService from "../../src/services/encounter/model/encounter.model";

const head = resolveProtocol("headache");
const onset = head.slots.find((s) => s.key === "onset")!;
const COMPLAINT = "I've been having headaches";
const row = () => ({ id: "e-1", patientId: "p-1", status: "OPEN", route: null, bookingId: null, createdAt: new Date(), ...open(emptyState("headache", COMPLAINT, head.version), head) });

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.encounter.findFirst.mockResolvedValue(row());
});

describe("own words for a slot", () => {
  it("never the complaint sentence; a 'when' question only with a time in it", () => {
    expect(isComplaintEcho("I've been having headaches", COMPLAINT)).toBe(true);
    expect(isComplaintEcho("i've been having HEADACHES!", COMPLAINT)).toBe(true);
    expect(isComplaintEcho("I've been having headaches", "I've been having headaches for 2 days")).toBe(true);
    expect(ownWordsFit(onset, "I've been having headaches", COMPLAINT)).toBe(false);
    expect(ownWordsFit(onset, "they come and go", COMPLAINT)).toBe(true);
    expect(ownWordsFit(onset, "2 days ago", COMPLAINT)).toBe(true);
    expect(ownWordsFit(onset, "it's really bad", COMPLAINT)).toBe(false);
    for (const t of ["2 days ago", "since Monday", "this morning", "last week", "a couple of weeks", "yesterday"]) expect(TIME_EXPRESSION.test(t)).toBe(true);
    for (const t of ["it hurts", "behind my eyes", "really bad"]) expect(TIME_EXPRESSION.test(t)).toBe(false);
  });

  it("the opening sentence sent as the onset is not stored (the question stays), and the model is not asked to map it", async () => {
    const v: any = await EncounterService.answer("p-1", "e-1", "onset", undefined, COMPLAINT);
    expect(v.unplaced).toBe(true);
    expect(mockFill).not.toHaveBeenCalled();
    expect(mockPrisma.encounter.update.mock.calls[0][0].data.slots.onset).toBeUndefined();
  });

  it("'2 days ago' is stored as the onset in their words", async () => {
    const v: any = await EncounterService.answer("p-1", "e-1", "onset", undefined, "2 days ago");
    expect(v.unplaced).toBe(false);
    expect(mockPrisma.encounter.update.mock.calls[0][0].data.slots.onset).toBe("2 days ago");
  });
});

describe("handout: the warning signs they did not pick are named", () => {
  it("'None of these' → asked about and not reported: …", () => {
    const s = { ...open(emptyState("headache", COMPLAINT, head.version), head), slots: { associated: ["none_of_these"] }, askedKeys: ["associated"] };
    const text = handout(s, head);
    expect(text).toMatch(/Asked about and not reported: Sudden and the worst headache of my life — full strength within a minute; Fever and a stiff neck; Change in my vision; Weakness or numbness on one side; Confusion; Rash that doesn't fade when pressed\./);
  });
});
