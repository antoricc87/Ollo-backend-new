const mockPrisma: any = {
  consultRequest: { findMany: jest.fn(), findFirst: jest.fn() },
  consultMessage: { groupBy: jest.fn() },
};
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: mockPrisma }));
jest.mock("../../src/services/notifications/notifications.service", () => ({ sendNow: jest.fn() }));

const { ConsultService, combineUnread } = require("../../src/services/seam/phase1/consult.model");

const caller = { id: "cl-1", licensedStates: [] };
const row = (id: string, claimedById: string | null) => ({
  id, patientId: "p-1", patient: { firstName: "Ada", lastName: "L", dob: null, gender: null, state: null }, encounterId: null, encounter: null,
  urgency: "ROUTINE", status: claimedById ? "CLAIMED" : "WAITING", preferredClinician: null, claimedById, claimedBy: claimedById ? { externalId: claimedById } : null,
  claimedAt: null, visitExternalId: null, createdAt: new Date("2026-12-22T10:00:00Z"), updatedAt: new Date("2026-12-22T10:00:00Z"),
});

beforeEach(() => jest.clearAllMocks());

describe("unread for the claimer (Dec 22 2026)", () => {
  it("combines counts; claimed consults with nothing unread get 0", () => {
    const m = combineUnread(["a", "b"], [{ consultId: "a", _count: { _all: 2 } }], [{ consultId: "a", _count: { _all: 1 } }], [{ consultId: "a", _max: { createdAt: new Date("2026-12-22T11:00:00Z") } }]);
    expect(m.get("a")).toEqual({ unread: 2, unreadAnswers: 1, lastPatientMessageAt: "2026-12-22T11:00:00.000Z" });
    expect(m.get("b")).toEqual({ unread: 0, unreadAnswers: 0, lastPatientMessageAt: null });
  });

  it("counts only unread PATIENT messages of consults the caller claimed; others get nulls", async () => {
    mockPrisma.consultRequest.findMany.mockResolvedValue([row("mine", "cl-1"), row("theirs", "cl-2"), row("pool", null)]);
    mockPrisma.consultMessage.groupBy
      .mockResolvedValueOnce([{ consultId: "mine", _count: { _all: 3 } }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ consultId: "mine", _max: { createdAt: new Date("2026-12-22T12:00:00Z") } }]);
    const out = await ConsultService.list(caller, ["WAITING", "CLAIMED"]);
    const wheres = mockPrisma.consultMessage.groupBy.mock.calls.map((c: any[]) => c[0].where);
    for (const w of wheres) expect(w).toMatchObject({ consultId: { in: ["mine"] }, senderType: "PATIENT" });
    expect(wheres[0]).toMatchObject({ readAt: null });
    expect(wheres[1]).toMatchObject({ readAt: null, replyTo: { not: null } });
    const by = Object.fromEntries(out.map((c: any) => [c.id, c]));
    expect(by.mine).toMatchObject({ unread: 3, unreadAnswers: 0, lastPatientMessageAt: "2026-12-22T12:00:00.000Z" });
    expect(by.theirs).toMatchObject({ unread: null, unreadAnswers: null, lastPatientMessageAt: null });
    expect(by.pool.unread).toBeNull();
  });

  it("no claimed rows → no message queries", async () => {
    mockPrisma.consultRequest.findMany.mockResolvedValue([row("pool", null)]);
    await ConsultService.list(caller, ["WAITING"]);
    expect(mockPrisma.consultMessage.groupBy).not.toHaveBeenCalled();
  });
});
