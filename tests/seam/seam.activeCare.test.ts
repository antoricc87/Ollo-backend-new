const mockPrisma: any = {
  consultRequest: { findMany: jest.fn(), findFirst: jest.fn() },
  encounter: { findMany: jest.fn() },
  consultRecord: { updateMany: jest.fn() },
};
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: mockPrisma }));
jest.mock("../../src/services/notifications/notifications.service", () => ({ sendNow: jest.fn() }));

const { buildActiveCare, ActiveCareService, aboutOf } = require("../../src/services/seam/phase1/activeCare.model");
const { ConsultRecordService } = require("../../src/services/seam/phase1/consultRecord.model");

const NOW = new Date("2026-12-09T15:00:00Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);
const consult = (over: any = {}) => ({
  id: "c-1", status: "CLAIMED", urgency: "ROUTINE", encounterId: "e-1", createdAt: ago(60),
  claimedBy: { firstName: "Giulia", lastName: "Rossi" }, encounter: { complaintKey: "headache", complaintText: "my head hurts" },
  record: null, calls: [], _count: { messages: 0 }, ...over,
});
const enc = (over: any = {}) => ({ id: "e-9", complaintKey: "general_unwell", complaintText: "Sore throat and a fever since last night", createdAt: ago(30), route: "UNDECIDED", redFlags: [{ level: "SEEK_CARE_NOW" }], events: [], ...over });

beforeEach(() => jest.clearAllMocks());

describe("active care strip (Dec 9 2026)", () => {
  it("orders: a live call, unread doctor messages, same-day advice, in a visit, with a doctor, waiting, an unopened summary", () => {
    const r = buildActiveCare(
      [
        consult({ id: "waiting", status: "WAITING", claimedBy: null }),
        consult({ id: "summary", status: "DONE", record: { signedAt: ago(120), patientViewedAt: null } }),
        consult({ id: "claimed" }),
        consult({ id: "visit", status: "IN_VISIT" }),
        consult({ id: "unread", _count: { messages: 2 } }),
        consult({ id: "calling", calls: [{ id: "k-1", state: "RINGING", createdAt: ago(0.5) }] }),
      ],
      [enc()],
      NOW
    );
    expect(r.items.map((i: any) => i.consultId ?? i.kind)).toEqual(["calling", "unread", "same_day", "visit", "claimed", "waiting", "summary"]);
    expect(r.items[0]).toMatchObject({ kind: "call", callId: "k-1", state: "RINGING", clinicianName: "Giulia Rossi" });
    expect(r.items[1]).toMatchObject({ kind: "consult", unread: 2 });
    expect(r.items[2]).toMatchObject({ kind: "same_day", encounterId: "e-9", signalKey: "checkin:e-9" });
    expect(r.unread).toBe(2);
    expect(r.encounterIds).toEqual(["e-1", "e-9"]);
  });

  it("a call ringing past 2 minutes is not a call row; urgent requests come first within a rank", () => {
    const r = buildActiveCare([consult({ id: "a", calls: [{ id: "k", state: "RINGING", createdAt: ago(3) }] }), consult({ id: "b", urgency: "URGENT", createdAt: ago(600) })], [], NOW);
    expect(r.items.map((i: any) => [i.kind, i.consultId])).toEqual([["consult", "b"], ["consult", "a"]]);
  });

  it("a summary shows for 7 days or until opened", () => {
    const rows = [
      consult({ id: "fresh", status: "DONE", record: { signedAt: ago(60 * 24 * 6), patientViewedAt: null } }),
      consult({ id: "old", status: "DONE", record: { signedAt: ago(60 * 24 * 8), patientViewedAt: null } }),
      consult({ id: "seen", status: "DONE", record: { signedAt: ago(60), patientViewedAt: ago(30) } }),
      consult({ id: "nodoc", status: "DONE", record: null }),
    ];
    expect(buildActiveCare(rows, [], NOW).items.map((i: any) => i.consultId)).toEqual(["fresh"]);
  });

  it("same-day advice: a sign, an assessed SEE_SOMEONE_TODAY or Ollie's advice — never an emergency, own-doctor choice, or past 48 h", () => {
    const r = buildActiveCare(
      [],
      [
        enc({ id: "sign" }),
        enc({ id: "assessed", redFlags: [], events: [{ kind: "assessment", payload: { nextStep: { kind: "SEE_SOMEONE_TODAY" } } }] }),
        enc({ id: "advised", redFlags: [], events: [{ kind: "advised_same_day", payload: null }] }),
        enc({ id: "emergency", redFlags: [{ level: "EMERGENCY" }, { level: "SEEK_CARE_NOW" }] }),
        enc({ id: "assessed-emergency", redFlags: [], events: [{ kind: "assessment", payload: { nextStep: { kind: "EMERGENCY" } } }, { kind: "advised_same_day", payload: null }] }),
        enc({ id: "own", route: "OWN_DOCTOR" }),
        enc({ id: "stale", createdAt: ago(60 * 49) }),
        enc({ id: "tracking", redFlags: [], events: [{ kind: "assessment", payload: { nextStep: { kind: "WATCH_AND_CHECK_BACK" } } }] }),
      ],
      NOW
    );
    expect(r.items.map((i: any) => i.encounterId).sort()).toEqual(["advised", "assessed", "sign"]);
  });

  it("names the check-in by its protocol, or by the patient's words (shortened) for the catch-all", () => {
    expect(aboutOf({ complaintKey: "general_unwell", complaintText: "Sore throat and a fever since last night, and more words" })).toBe("Sore throat and a fever since last nigh…");
    expect(aboutOf(null)).toBeNull();
  });

  it("every query is scoped to the patient; reading never marks anything read", async () => {
    mockPrisma.consultRequest.findMany.mockResolvedValueOnce([consult({ _count: { messages: 1 } })]);
    mockPrisma.encounter.findMany.mockResolvedValueOnce([]);
    const r = await ActiveCareService.forPatient("p-1", NOW);
    expect(r.items).toHaveLength(1);
    expect(mockPrisma.consultRequest.findMany.mock.calls[0][0].where.patientId).toBe("p-1");
    expect(mockPrisma.encounter.findMany.mock.calls[0][0].where.patientId).toBe("p-1");
    expect(mockPrisma.consultRequest.findMany.mock.calls[0][0].select._count.select.messages.where).toEqual({ senderType: "CLINICIAN", readAt: null });
    expect(mockPrisma.consultRecord.updateMany).not.toHaveBeenCalled();
  });
});

describe("the visit summary is marked opened once", () => {
  const record = { id: "r-1", consultId: "c-1", visitExternalId: "v", clinicianId: "cl", clinicianName: "Giulia Rossi", clinicName: null, signedAt: NOW, diagnoses: [], afterVisitSummary: "x", soapNote: "y", referrals: [], version: 1, createdAt: NOW, updatedAt: NOW };
  it("first open stamps patientViewedAt (scoped to the patient's consult); later opens don't", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce({ id: "c-1", record: { ...record, patientViewedAt: null } });
    await ConsultRecordService.forPatient("p-1", "c-1");
    expect(mockPrisma.consultRequest.findFirst.mock.calls[0][0].where).toEqual({ id: "c-1", patientId: "p-1" });
    expect(mockPrisma.consultRecord.updateMany).toHaveBeenCalledWith({ where: { consultId: "c-1", patientViewedAt: null }, data: { patientViewedAt: expect.any(Date) } });
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce({ id: "c-1", record: { ...record, patientViewedAt: NOW } });
    await ConsultRecordService.forPatient("p-1", "c-1");
    expect(mockPrisma.consultRecord.updateMany).toHaveBeenCalledTimes(1);
  });
});
