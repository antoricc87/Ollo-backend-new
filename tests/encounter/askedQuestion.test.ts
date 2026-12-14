/**
 * Simulator run, Dec 14 2026: after severity, Ollie asked its OWN question
 * ("Have you had a headache like this before?") and the app drew the chips of
 * the pending optional slot `worse_with` under it; the header said "6 of 6
 * covered" above them; every `asking` event had slotKey null.
 */
const events: any[] = [];
const mockPrisma: any = {
  encounter: { findFirst: jest.fn(), update: jest.fn() },
  encounterEvent: {
    count: jest.fn(async () => events.length),
    create: jest.fn(async ({ data }: any) => (events.push({ ...data }), data)),
    findFirst: jest.fn(async ({ where, orderBy }: any) => {
      const kinds = typeof where.kind === "string" ? [where.kind] : where.kind?.in ?? [];
      const hits = events.filter((e) => kinds.indexOf(e.kind) >= 0);
      return (orderBy?.seq === "desc" ? hits.reverse() : hits)[0] ?? null;
    }),
  },
  agentMessage: { findFirst: jest.fn(async () => null) },
  patient: { findUnique: jest.fn(async () => ({ timeZone: "UTC" })) },
};
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: mockPrisma }));

import { replyAsks } from "../../src/services/encounter/domain/asked";
import { resolveProtocol } from "../../src/services/encounter/domain/protocols";
import { applyAnswer, nextStep, open } from "../../src/services/encounter/domain/stateMachine";
import { emptyState, EncounterState } from "../../src/services/encounter/domain/types";
import EncounterService from "../../src/services/encounter/model/encounter.model";

const head = resolveProtocol("headache");
const slot = (k: string) => head.slots.find((s) => s.key === k)!;
// Every required headache question answered; the optional `worse_with` is the one left.
const required = (): EncounterState => {
  let s = open(emptyState("headache", "headache since this morning", head.version), head);
  s = applyAnswer(s, head, "associated", ["none_of_these"]);
  for (const sl of head.slots.filter((x) => x.required && x.key !== "associated")) {
    const v = sl.kind === "scale" ? 8 : sl.kind === "freetext" ? "no" : sl.kind === "multi" ? [sl.options![0].value] : sl.options![0].value;
    s = applyAnswer(s, head, sl.key, v);
  }
  return s;
};

describe("replyAsks — did the reply ask this question?", () => {
  it("its own question is not the pending slot's", () => {
    expect(replyAsks("8 out of 10, noted. Have you had a headache like this before?", slot("worse_with"))).toBe(false);
  });
  it("the slot's own words, with the symptom named or a lead-in, or two of its options named", () => {
    expect(replyAsks("Thanks. Does anything make it worse?", slot("worse_with"))).toBe(true);
    expect(replyAsks("Got it. Does anything make the headache worse?", slot("worse_with"))).toBe(true);
    expect(replyAsks("Is it worse with light, noise or movement?", slot("worse_with"))).toBe(true);
    expect(replyAsks("Okay. When did the headache start?", head.slots.find((s) => s.key === "onset")!)).toBe(true);
    expect(replyAsks("Where is the headache?", slot("location"))).toBe(true);
  });
  it("the LAST question counts; no question → false", () => {
    expect(replyAsks("Does anything make it worse? Also, have you had one like this before?", slot("worse_with"))).toBe(false);
    expect(replyAsks("Thanks, that's noted.", slot("worse_with"))).toBe(false);
  });
});

describe("the chips follow the question really asked (model + thread view)", () => {
  const rowOf = (s: EncounterState) => ({ id: "e-1", patientId: "p-1", threadId: "t-1", status: "OPEN", route: null, bookingId: null, createdAt: new Date(), ...s });
  beforeEach(() => {
    events.length = 0;
    jest.clearAllMocks();
    const s = required();
    expect(nextStep(s, head)).toMatchObject({ kind: "ask", slot: { key: "worse_with" } });
    mockPrisma.encounter.findFirst.mockResolvedValue(rowOf(s));
  });

  it("its own question: `asking` records null + own, and the thread view offers NO chips", async () => {
    await EncounterService.setAsking("e-1", null); // record_checkin's (model) hint
    const asked = await EncounterService.recordAsked("p-1", "t-1", "8 out of 10, noted. Have you had a headache like this before?");
    expect(asked).toEqual({ slotKey: null, source: "reply", own: true, none: false, pending: "worse_with" });
    const v = await EncounterService.threadView("p-1", "t-1");
    expect(v!.question).toBeNull();
  });

  it("the pending question asked: `asking` records its slotKey and the chips are that question's", async () => {
    const asked = await EncounterService.recordAsked("p-1", "t-1", "Thanks. Does anything make the headache worse?");
    expect(asked).toMatchObject({ slotKey: "worse_with", own: false });
    expect(events[events.length - 1]).toMatchObject({ kind: "asking", slotKey: "worse_with" });
    const v = await EncounterService.threadView("p-1", "t-1");
    expect(v!.question).toMatchObject({ slotKey: "worse_with" });
  });

  it("the header counts the optional question too: not '6 of 6' while one is offered", async () => {
    const v = await EncounterService.threadView("p-1", "t-1");
    expect(v!.progress.total).toBe(head.slots.length);
    // Required all done, the optional ones (worse_with, anything else) still open: e.g. 6 of 8, never "6 of 6".
    const optional = head.slots.filter((x) => !x.required).length;
    expect(optional).toBeGreaterThan(0);
    expect(v!.progress.covered).toBe(head.slots.length - optional);
  });
});
