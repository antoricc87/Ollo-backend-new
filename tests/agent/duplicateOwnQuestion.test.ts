/** Dec 14 2026: Ollie's own question that is really an open protocol question records into that question. */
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
  hasAssessment: jest.fn(),
};
const mockThread = { getWithMessages: jest.fn() };
jest.mock("../../src/services/encounter/model/encounter.model", () => ({ __esModule: true, default: enc }));
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: {} }));
jest.mock("../../src/services/agent/memory/thread.store", () => ({ __esModule: true, default: mockThread }));
jest.mock("../../src/services/signals/model/findings.store", () => ({ linkEncounter: jest.fn() }));

import { recordCheckin } from "../../src/services/agent/tools/checkin.tools";
import { resolveProtocol } from "../../src/services/encounter/domain/protocols";
import { emptyState } from "../../src/services/encounter/domain/types";

const head = resolveProtocol("headache");
const row = { id: "e-1" };
const ctx: any = { patientId: "p-1", threadId: "t-1" };
const st = (slots: Record<string, any>) => ({ ...emptyState("headache", "I've been having headaches", head.version), slots, askedKeys: Object.keys(slots), redFlags: [] });

beforeEach(() => {
  jest.clearAllMocks();
  enc.recordAnswers.mockResolvedValue({ unplaced: [] });
  enc.escalationHeld.mockResolvedValue(false);
  enc.askingFor.mockResolvedValue(null);
  enc.recordOwnQuestions.mockResolvedValue({ added: 1 });
});

it("'When did the headaches first start?' answered as a follow-up goes into onset, not beside it", async () => {
  const s = st({ associated: ["none_of_these"] });
  enc.activeForThread.mockResolvedValue({ row, state: s, protocol: head });
  enc.stateFor.mockResolvedValue({ row, state: s, protocol: head, region: "US" });
  mockThread.getWithMessages.mockResolvedValue({ messages: [{ role: "ASSISTANT", content: "Thanks. When did the headaches first start?" }] });
  await recordCheckin.run(ctx, { followUp: { answer: "2 days ago" } } as any);
  expect(enc.recordAnswers).toHaveBeenLastCalledWith("p-1", "e-1", [{ slotKey: "onset", text: "2 days ago" }]);
  expect(enc.recordOwnQuestions).not.toHaveBeenCalled();
});

it("a genuinely new question stays Ollie's own (once the protocol is covered)", async () => {
  const s = st({ associated: ["none_of_these"], onset: "today", pattern: "constant", location: "one_side", character: ["throbbing"], severity: 8, worse_with: ["light"], anything_else: "no" });
  enc.activeForThread.mockResolvedValue({ row, state: s, protocol: head });
  enc.stateFor.mockResolvedValue({ row, state: s, protocol: head, region: "US" });
  mockThread.getWithMessages.mockResolvedValue({ messages: [{ role: "ASSISTANT", content: "Have you had a headache like this before?" }] });
  await recordCheckin.run(ctx, { followUp: { answer: "Never" } } as any);
  expect(enc.recordOwnQuestions).toHaveBeenCalledWith("p-1", "e-1", [{ question: "Have you had a headache like this before?", answer: "Never" }]);
});
