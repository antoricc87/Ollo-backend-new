/**
 * Ruling Dec 10 2026 — the gate query (EncounterService.trainingGates) and the
 * doctor handover follow-up (CarePlanService.ensureHandoverFollowUps / dueFollowUps).
 */
const mockPrisma: any = {
  encounter: { findMany: jest.fn() },
  encounterEvent: { findMany: jest.fn() },
  consultRequest: { findMany: jest.fn() },
  agentMessage: { findFirst: jest.fn() },
  consultRecord: { findMany: jest.fn() },
  carePlanAction: { createMany: jest.fn(), findMany: jest.fn() },
};
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: mockPrisma }));
jest.mock("../../src/services/notifications/notifications.service", () => ({ sendNow: jest.fn(), queueNotification: jest.fn() }));

const EncounterService = require("../../src/services/encounter/model/encounter.model").default;
const { CarePlanService, HANDOVER_ITEM, handoverDue } = require("../../src/services/careplan/carePlan.service");

const flag = { ruleId: "joint.septic", level: "SEEK_CARE_NOW", criterion: "x", source: { org: "NICE", year: 2025 }, matched: ["I can't put weight on it"] };
const row = (over: any = {}) => ({
  id: "e1",
  patientId: "p1",
  threadId: "t-other",
  status: "OPEN",
  outcome: null,
  complaintKey: "joint_pain",
  complaintText: "right knee pain after running",
  protocolVersion: 1,
  phase: "ROUTE",
  slots: {},
  askedKeys: [],
  redFlags: [flag],
  turns: 0,
  route: "OLLO_DOCTOR",
  createdAt: new Date("2026-12-08T18:00:00Z"),
  updatedAt: new Date("2026-12-08T18:00:00Z"),
  closedAt: null,
  checkIns: [],
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.encounterEvent.findMany.mockResolvedValue([]);
  mockPrisma.agentMessage.findFirst.mockResolvedValue(null);
  mockPrisma.consultRequest.findMany.mockResolvedValue([]);
});

describe("trainingGates (the query)", () => {
  it("no GATE_DAYS lapse while a doctor has the case: the window includes a live consult", async () => {
    mockPrisma.encounter.findMany.mockResolvedValue([]);
    await EncounterService.trainingGates("p1", null);
    const where = mockPrisma.encounter.findMany.mock.calls[0][0].where;
    expect(where.patientId).toBe("p1");
    const open = where.OR.find((o: any) => o.status?.in);
    expect(open.OR).toContainEqual({ consults: { some: { status: { in: ["WAITING", "CLAIMED", "IN_VISIT"] } } } });
    expect(where.OR).toContainEqual(expect.objectContaining({ status: "CLOSED", outcome: "seen_by_doctor" }));
  });

  it("a doctor with it: flagged, the doctor named, no one-tap", async () => {
    mockPrisma.encounter.findMany.mockResolvedValue([row()]);
    mockPrisma.consultRequest.findMany.mockImplementation(async (q: any) =>
      q.where.status === "DONE" ? [] : [{ id: "c1", encounterId: "e1", status: "IN_VISIT", claimedById: "d1", claimedBy: { lastName: "Rossi" }, record: null, calls: [] }]
    );
    const [g] = await EncounterService.trainingGates("p1", "t-here");
    expect(g).toMatchObject({ level: "flagged", doctor: { status: "with", name: "Dr. Rossi" }, followable: false, mentioned: false, openedOn: "2026-12-08", area: "knee" });
  });

  it("mentioned in an earlier turn of this thread → mentioned", async () => {
    mockPrisma.encounter.findMany.mockResolvedValue([row({ route: null })]);
    mockPrisma.encounterEvent.findMany.mockImplementation(async (q: any) => (q.where.kind === "training_mention" ? [{ encounterId: "e1", createdAt: new Date("2026-12-10T10:00:00Z") }] : []));
    mockPrisma.agentMessage.findFirst.mockResolvedValue({ createdAt: new Date("2026-12-10T10:02:00Z") });
    const [g] = await EncounterService.trainingGates("p1", "t-here");
    expect(g.mentioned).toBe(true);
    expect(mockPrisma.agentMessage.findFirst.mock.calls[0][0].where).toMatchObject({ threadId: "t-here", role: "USER", thread: { patientId: "p1" } });
  });

  it("seen by an Ollo doctor, no ACTIVITY advice → flagged for the handover; with ACTIVITY advice → no gate (the advice shapes it)", async () => {
    const closed = row({ status: "CLOSED", outcome: "seen_by_doctor", closedAt: new Date("2026-12-10T11:00:00Z") });
    mockPrisma.encounter.findMany.mockResolvedValue([closed]);
    const rec = (carePlan: any[]) => [{ encounterId: "e1", record: { clinicianName: "Giulia Rossi", signedAt: new Date("2026-12-10T11:00:00Z"), carePlan } }];
    mockPrisma.consultRequest.findMany.mockImplementation(async (q: any) => (q.where.status === "DONE" ? rec([{ id: "n", type: "NUTRITION", instruction: "Less salt", tags: [] }]) : []));
    const [g] = await EncounterService.trainingGates("p1", null);
    expect(g).toMatchObject({ level: "normal", doctor: { status: "seen", name: "Dr. Rossi", on: "2026-12-10" } });
    mockPrisma.consultRequest.findMany.mockImplementation(async (q: any) => (q.where.status === "DONE" ? rec([{ id: "a", type: "ACTIVITY", instruction: "No running", avoid: ["running"], durationDays: 21 }]) : []));
    expect(await EncounterService.trainingGates("p1", null)).toEqual([]);
  });
});

describe("doctor handover follow-up", () => {
  it("a visit with no FOLLOW_UP gets one auto follow-up a week after signing; one with a FOLLOW_UP does not", async () => {
    const signedAt = new Date("2026-12-10T11:00:00Z");
    mockPrisma.consultRecord.findMany.mockResolvedValue([
      { id: "r1", consultId: "c1", signedAt, carePlan: [{ id: "n", type: "NUTRITION", instruction: "x", tags: [] }] },
      { id: "r2", consultId: "c2", signedAt, carePlan: [{ id: "f", type: "FOLLOW_UP", inDays: 10, reason: "knee" }] },
    ]);
    mockPrisma.carePlanAction.createMany.mockResolvedValue({ count: 1 });
    await CarePlanService.ensureHandoverFollowUps("p1", new Date("2026-12-10T12:00:00Z"));
    expect(mockPrisma.consultRecord.findMany.mock.calls[0][0].where).toMatchObject({ consult: { patientId: "p1", status: "DONE" } });
    const { data, skipDuplicates } = mockPrisma.carePlanAction.createMany.mock.calls[0][0];
    expect(skipDuplicates).toBe(true);
    expect(data).toEqual([expect.objectContaining({ patientId: "p1", recordId: "r1", itemId: HANDOVER_ITEM, type: "FOLLOW_UP", status: "DONE", data: { dueOn: "2026-12-17", auto: true } })]);
    expect(handoverDue(signedAt)).toBe("2026-12-17");
  });

  it("due on day 7, asked as the handover question with the visit's area", async () => {
    mockPrisma.carePlanAction.findMany.mockResolvedValue([
      { id: "a1", consultId: "c1", itemId: HANDOVER_ITEM, data: { dueOn: "2026-12-17", auto: true }, record: { clinicianName: "Giulia Rossi", carePlan: [], consult: { claimedById: "d1", encounter: { complaintKey: "joint_pain" } } } },
    ]);
    expect(await CarePlanService.dueFollowUps("p1", "2026-12-16")).toEqual([]);
    expect(await CarePlanService.dueFollowUps("p1", "2026-12-17")).toEqual([expect.objectContaining({ actionId: "a1", handover: true, from: "Dr. Rossi", about: "Joint pain", reason: null })]);
  });
});
