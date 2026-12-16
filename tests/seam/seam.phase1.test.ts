const mockPrisma: any = {
  consultRequest: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), updateMany: jest.fn(), create: jest.fn(), findUniqueOrThrow: jest.fn() },
  careTeamMember: { findUnique: jest.fn(), findFirst: jest.fn(), upsert: jest.fn() },
  encounter: { findUnique: jest.fn() },
  encounterEvent: { findFirst: jest.fn() },
  patient: { findUnique: jest.fn() },
  seamEvent: { create: jest.fn(), findMany: jest.fn() },
  consultMessage: { findFirst: jest.fn(), create: jest.fn() },
  clinician: { findUnique: jest.fn() },
  carePlanAction: { findMany: jest.fn() },
  $executeRaw: jest.fn(),
};
mockPrisma.$transaction = jest.fn((fn: any) => fn(mockPrisma));
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: mockPrisma }));
jest.mock("../../src/services/notifications/notifications.service", () => ({ sendNow: jest.fn() }));

import { createHmac } from "crypto";
const { ConsultService, ConsultError, requestConsultForEncounter, displayName, toSeamConsult, PatientConsultService } = require("../../src/services/seam/phase1/consult.model");
const { signPayload, backoffMs, feed } = require("../../src/services/seam/events/seamEvents");
const { isLicensedFor, isGrantActive } = require("../../src/services/seam/grants");
const { sendNow } = require("../../src/services/notifications/notifications.service");

const caller = { id: "cl-1", externalId: "ext-1", licensedStates: ["NY"] };
const wireRow = (over: any = {}) => ({
  id: "c-1", patientId: "p-1", encounterId: "e-1", urgency: "ROUTINE", status: "CLAIMED", preferredClinicianId: null, claimedById: "cl-1", claimedAt: new Date("2026-12-07T10:00:00Z"),
  visitExternalId: null, createdAt: new Date("2026-12-07T09:00:00Z"), updatedAt: new Date("2026-12-07T10:00:00Z"),
  patient: { id: "p-1", firstName: "Ada", lastName: "lovelace", dob: null, gender: "female", state: "NY" },
  encounter: null, preferredClinician: null, claimedBy: { externalId: "ext-1", firstName: "G", lastName: "R" }, ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.$transaction.mockImplementation((fn: any) => fn(mockPrisma));
  mockPrisma.clinician.findUnique.mockResolvedValue({ firstName: "Giulia", lastName: "Rossi" });
  mockPrisma.consultMessage.findFirst.mockResolvedValue(null);
  mockPrisma.carePlanAction.findMany.mockResolvedValue([]);
  mockPrisma.consultMessage.create.mockImplementation(async ({ data }: any) => ({ id: "m-sys", readAt: null, createdAt: new Date("2026-12-09T12:00:00Z"), ...data }));
});

describe("grants and licence", () => {
  it("an expired or revoked grant is inactive", () => {
    expect(isGrantActive({ revokedAt: null, expiresAt: null })).toBe(true);
    expect(isGrantActive({ revokedAt: null, expiresAt: new Date(Date.now() - 1000) })).toBe(false);
    expect(isGrantActive({ revokedAt: new Date(), expiresAt: null })).toBe(false);
  });
  it("empty licensedStates or an unknown patient state is eligible", () => {
    expect(isLicensedFor([], "CA")).toBe(true);
    expect(isLicensedFor(["NY"], null)).toBe(true);
    expect(isLicensedFor(["NY"], "ny")).toBe(true);
    expect(isLicensedFor(["NY"], "CA")).toBe(false);
  });
});

describe("SeamConsult shape", () => {
  it("shows first name + last initial only, and ISO dates", () => {
    expect(displayName({ firstName: "Ada", lastName: "lovelace" })).toBe("Ada L.");
    expect(displayName({ firstName: null, lastName: null })).toBe("Patient");
    const w = toSeamConsult(wireRow());
    expect(w).toMatchObject({ id: "c-1", patientDisplayName: "Ada L.", patientState: "NY", claimedByExternalId: "ext-1", claimedAt: "2026-12-07T10:00:00.000Z", reason: null });
    expect(Object.keys(w).sort()).toEqual(
      ["claimedAt", "claimedByExternalId", "createdAt", "encounterId", "id", "patientAge", "patientDisplayName", "patientId", "patientSex", "patientState", "preferredClinicianExternalId", "reason", "status", "updatedAt", "urgency", "visitExternalId"].sort()
    );
  });
});

describe("claim (#9)", () => {
  it("404 unknown, 403 when not licensed for the patient's state", async () => {
    mockPrisma.consultRequest.findUnique.mockResolvedValueOnce(null);
    await expect(ConsultService.claim(caller, "c-x")).rejects.toMatchObject({ status: 404 });
    mockPrisma.consultRequest.findUnique.mockResolvedValueOnce({ id: "c-1", patientId: "p-1", patient: { state: "CA" } });
    await expect(ConsultService.claim(caller, "c-1")).rejects.toMatchObject({ status: 403 });
    expect(mockPrisma.consultRequest.updateMany).not.toHaveBeenCalled();
  });

  it("409 'Already claimed' when the conditional update hits nothing; no grant, no event, no push", async () => {
    mockPrisma.consultRequest.findUnique.mockResolvedValueOnce({ id: "c-1", patientId: "p-1", patient: { state: "NY" } });
    mockPrisma.consultRequest.updateMany.mockResolvedValueOnce({ count: 0 });
    const err = await ConsultService.claim(caller, "c-1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConsultError);
    expect(err).toMatchObject({ status: 409, message: "Already claimed" });
    expect(mockPrisma.consultRequest.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "c-1", status: "WAITING" } }));
    expect(mockPrisma.careTeamMember.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.seamEvent.create).not.toHaveBeenCalled();
    expect(sendNow).not.toHaveBeenCalled();
  });

  it("claims, grants 30 days as CONSULT when no active grant exists, emits consult.claimed, pushes", async () => {
    mockPrisma.consultRequest.findUnique.mockResolvedValueOnce({ id: "c-1", patientId: "p-1", patient: { state: null } });
    mockPrisma.consultRequest.updateMany.mockResolvedValueOnce({ count: 1 });
    mockPrisma.careTeamMember.findUnique.mockResolvedValueOnce(null);
    mockPrisma.consultRequest.findUniqueOrThrow.mockResolvedValueOnce(wireRow());
    const r = await ConsultService.claim(caller, "c-1");
    expect(r.status).toBe("CLAIMED");
    const up = mockPrisma.careTeamMember.upsert.mock.calls[0][0];
    expect(up.create).toMatchObject({ patientId: "p-1", clinicianId: "cl-1", role: "MEMBER", source: "CONSULT" });
    const days = (up.create.expiresAt.getTime() - Date.now()) / 86400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThan(30.1);
    expect(mockPrisma.seamEvent.create).toHaveBeenCalledWith({ data: { type: "consult.claimed", data: { consultId: "c-1", clinicianExternalId: "ext-1" } } });
    // The doctor's name is the one name a push may carry (Dec 9 2026).
    expect(sendNow).toHaveBeenCalledWith(expect.objectContaining({ userId: "p-1", kind: "consult_claimed", title: "Dr. Rossi is reviewing your check-in", route: "consults/c-1" }));
  });

  it("posts Ollo's note in the thread on claim — SYSTEM sender, the doctor's name, no time promised", async () => {
    mockPrisma.consultRequest.findUnique.mockResolvedValueOnce({ id: "c-1", patientId: "p-1", urgency: "ROUTINE", patient: { state: "NY" } });
    mockPrisma.consultRequest.updateMany.mockResolvedValueOnce({ count: 1 });
    mockPrisma.careTeamMember.findUnique.mockResolvedValueOnce({ revokedAt: null, expiresAt: null });
    mockPrisma.consultRequest.findUniqueOrThrow.mockResolvedValueOnce(wireRow());
    await ConsultService.claim(caller, "c-1");
    expect(mockPrisma.consultMessage.create).toHaveBeenCalledTimes(1);
    const { data } = mockPrisma.consultMessage.create.mock.calls[0][0];
    expect(data).toMatchObject({ consultId: "c-1", senderType: "SYSTEM" });
    expect(data.senderId).not.toBe("cl-1");
    expect(data.content).toBe(
      "Dr. Rossi has your check-in. They're reading everything you told Ollie and will write to you here shortly. You don't need to do anything for now. If something has changed, you can add it below."
    );
    expect(data.content).not.toMatch(/urgent care|911|minute/);
  });

  it("an URGENT consult's note adds the urgent-care / emergency line on its own line", async () => {
    mockPrisma.consultRequest.findUnique.mockResolvedValueOnce({ id: "c-1", patientId: "p-1", urgency: "URGENT", patient: { state: "NY" } });
    mockPrisma.consultRequest.updateMany.mockResolvedValueOnce({ count: 1 });
    mockPrisma.careTeamMember.findUnique.mockResolvedValueOnce({ revokedAt: null, expiresAt: null });
    mockPrisma.consultRequest.findUniqueOrThrow.mockResolvedValueOnce(wireRow());
    await ConsultService.claim(caller, "c-1");
    const { data } = mockPrisma.consultMessage.create.mock.calls[0][0];
    expect(data.content.split("\n")).toEqual([expect.stringMatching(/^Dr\. Rossi has your check-in\./), "If you feel worse while you wait, use urgent care, or call 911 in an emergency."]);
  });

  it("is posted once: a retried claim (409) writes nothing, and a consult that already has the note gets no second", async () => {
    mockPrisma.consultRequest.findUnique.mockResolvedValueOnce({ id: "c-1", patientId: "p-1", urgency: "ROUTINE", patient: { state: "NY" } });
    mockPrisma.consultRequest.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(ConsultService.claim(caller, "c-1")).rejects.toMatchObject({ status: 409 });
    expect(mockPrisma.consultMessage.create).not.toHaveBeenCalled();

    const { postClaimNote } = require("../../src/services/seam/phase1/consultNote");
    mockPrisma.consultMessage.findFirst.mockResolvedValueOnce({ id: "m-sys" });
    expect(await postClaimNote(mockPrisma, "c-1", "cl-1", "URGENT")).toBeNull();
    expect(mockPrisma.consultMessage.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ consultId: "c-1", senderType: "SYSTEM", callId: null }) }));
    expect(mockPrisma.consultMessage.create).not.toHaveBeenCalled();
  });

  it("the note never counts as the doctor's first reply; a doctor message or a call does", () => {
    const { doctorStarted } = require("../../src/services/seam/phase1/consultNote");
    expect(doctorStarted([{ from: "SYSTEM" }, { from: "PATIENT" }], [])).toBe(false);
    expect(doctorStarted([{ senderType: "SYSTEM" }])).toBe(false);
    expect(doctorStarted([{ from: "SYSTEM" }, { from: "CLINICIAN" }])).toBe(true);
    expect(doctorStarted([{ from: "SYSTEM" }], [{ id: "call-1" }])).toBe(true);
  });

  it("keeps an existing active grant untouched", async () => {
    mockPrisma.consultRequest.findUnique.mockResolvedValueOnce({ id: "c-1", patientId: "p-1", patient: { state: "NY" } });
    mockPrisma.consultRequest.updateMany.mockResolvedValueOnce({ count: 1 });
    mockPrisma.careTeamMember.findUnique.mockResolvedValueOnce({ revokedAt: null, expiresAt: null });
    mockPrisma.consultRequest.findUniqueOrThrow.mockResolvedValueOnce(wireRow());
    await ConsultService.claim(caller, "c-1");
    expect(mockPrisma.careTeamMember.upsert).not.toHaveBeenCalled();
  });
});

describe("status (#10)", () => {
  it("only the claimer may move a claimed consult (403); illegal transitions are 409", async () => {
    mockPrisma.consultRequest.findUnique.mockResolvedValueOnce({ id: "c-1", patientId: "p-1", status: "CLAIMED", claimedById: "someone-else" });
    await expect(ConsultService.setStatus(caller, "c-1", "DONE")).rejects.toMatchObject({ status: 403 });
    mockPrisma.consultRequest.findUnique.mockResolvedValueOnce({ id: "c-1", patientId: "p-1", status: "DONE", claimedById: "cl-1" });
    mockPrisma.consultRequest.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(ConsultService.setStatus(caller, "c-1", "IN_VISIT")).rejects.toMatchObject({ status: 409 });
  });

  it("EXPIRED only from WAITING, by any active clinician; emits consult.status and pushes", async () => {
    mockPrisma.consultRequest.findUnique.mockResolvedValueOnce({ id: "c-1", patientId: "p-1", status: "WAITING", claimedById: null });
    mockPrisma.consultRequest.updateMany.mockResolvedValueOnce({ count: 1 });
    mockPrisma.consultRequest.findUniqueOrThrow
      .mockResolvedValueOnce({ id: "c-1", status: "EXPIRED", visitExternalId: null })
      .mockResolvedValueOnce(wireRow({ status: "EXPIRED", claimedBy: null, claimedById: null, claimedAt: null }));
    const r = await ConsultService.setStatus({ ...caller, id: "anyone" }, "c-1", "EXPIRED");
    expect(mockPrisma.consultRequest.updateMany).toHaveBeenCalledWith({ where: { id: "c-1", status: { in: ["WAITING"] } }, data: { status: "EXPIRED" } });
    expect(mockPrisma.seamEvent.create).toHaveBeenCalledWith({ data: { type: "consult.status", data: { consultId: "c-1", status: "EXPIRED", visitExternalId: null } } });
    expect(sendNow).toHaveBeenCalledWith(expect.objectContaining({ kind: "consult_expired", title: "No doctor was free in time", route: "consults/c-1" }));
    expect(r.status).toBe("EXPIRED");
  });

  it("IN_VISIT records the visit id, scoped to the claimer", async () => {
    mockPrisma.consultRequest.findUnique.mockResolvedValueOnce({ id: "c-1", patientId: "p-1", status: "CLAIMED", claimedById: "cl-1" });
    mockPrisma.consultRequest.updateMany.mockResolvedValueOnce({ count: 1 });
    mockPrisma.consultRequest.findUniqueOrThrow
      .mockResolvedValueOnce({ id: "c-1", status: "IN_VISIT", visitExternalId: "v-1" })
      .mockResolvedValueOnce(wireRow({ status: "IN_VISIT", visitExternalId: "v-1" }));
    await ConsultService.setStatus(caller, "c-1", "IN_VISIT", "v-1");
    expect(mockPrisma.consultRequest.updateMany).toHaveBeenCalledWith({ where: { id: "c-1", status: { in: ["CLAIMED"] }, claimedById: "cl-1" }, data: { status: "IN_VISIT", visitExternalId: "v-1" } });
    expect(sendNow).not.toHaveBeenCalled();
  });
});

describe("creation from a check-in", () => {
  const enc = (over: any = {}) => ({ id: "e-1", patientId: "p-1", route: "OLLO_DOCTOR", redFlags: [], ...over });

  it("never for an EMERGENCY warning sign or an EMERGENCY next step", async () => {
    mockPrisma.encounter.findUnique.mockResolvedValueOnce(enc({ redFlags: [{ level: "EMERGENCY" }] }));
    mockPrisma.encounterEvent.findFirst.mockResolvedValueOnce(null);
    expect(await requestConsultForEncounter("e-1")).toBeNull();
    mockPrisma.encounter.findUnique.mockResolvedValueOnce(enc());
    mockPrisma.encounterEvent.findFirst.mockResolvedValueOnce({ payload: { nextStep: { kind: "EMERGENCY" } } });
    expect(await requestConsultForEncounter("e-1")).toBeNull();
    expect(mockPrisma.consultRequest.create).not.toHaveBeenCalled();
  });

  it("not when the route is not OLLO_DOCTOR, nor when one is already open", async () => {
    mockPrisma.encounter.findUnique.mockResolvedValueOnce(enc({ route: "TRACKING" }));
    expect(await requestConsultForEncounter("e-1")).toBeNull();
    mockPrisma.encounter.findUnique.mockResolvedValueOnce(enc());
    mockPrisma.encounterEvent.findFirst.mockResolvedValueOnce(null);
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce({ id: "open" });
    expect(await requestConsultForEncounter("e-1")).toBeNull();
    expect(mockPrisma.consultRequest.create).not.toHaveBeenCalled();
  });

  it("URGENT on SEEK_CARE_NOW, preferred = active PRIMARY, emits consult.requested with ids and enums only", async () => {
    mockPrisma.encounter.findUnique.mockResolvedValueOnce(enc({ redFlags: [{ level: "SEEK_CARE_NOW" }] }));
    mockPrisma.encounterEvent.findFirst.mockResolvedValueOnce(null);
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(null);
    mockPrisma.careTeamMember.findFirst.mockResolvedValueOnce({ clinician: { id: "cl-9", externalId: "ext-9" } });
    mockPrisma.patient.findUnique.mockResolvedValueOnce({ state: "NJ" });
    mockPrisma.consultRequest.create.mockResolvedValueOnce({ id: "c-new" });
    await requestConsultForEncounter("e-1");
    expect(mockPrisma.consultRequest.create).toHaveBeenCalledWith({ data: { patientId: "p-1", encounterId: "e-1", urgency: "URGENT", preferredClinicianId: "cl-9" } });
    expect(mockPrisma.seamEvent.create).toHaveBeenCalledWith({
      data: { type: "consult.requested", data: { consultId: "c-new", patientId: "p-1", encounterId: "e-1", urgency: "URGENT", preferredClinicianExternalId: "ext-9", patientState: "NJ" } },
    });
  });

  it("after the doctor's follow-up (asked < 14 days ago) the request goes back to that visit's doctor, not the PRIMARY", async () => {
    mockPrisma.encounter.findUnique.mockResolvedValueOnce(enc());
    mockPrisma.encounterEvent.findFirst.mockResolvedValue(null);
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(null);
    mockPrisma.carePlanAction.findMany.mockResolvedValueOnce([
      { data: { askedAt: new Date(Date.now() - 86_400_000).toISOString() }, record: { consult: { claimedBy: { id: "cl-7", externalId: "ext-7", isActive: true } } } },
    ]);
    mockPrisma.patient.findUnique.mockResolvedValueOnce({ state: null });
    mockPrisma.consultRequest.create.mockResolvedValueOnce({ id: "c-7" });
    await requestConsultForEncounter("e-1");
    expect(mockPrisma.carePlanAction.findMany.mock.calls[0][0].where).toEqual({ patientId: "p-1", type: "FOLLOW_UP", status: "DONE" });
    expect(mockPrisma.careTeamMember.findFirst).not.toHaveBeenCalled();
    expect(mockPrisma.consultRequest.create.mock.calls[0][0].data.preferredClinicianId).toBe("cl-7");
    expect(mockPrisma.seamEvent.create.mock.calls[0][0].data.data.preferredClinicianExternalId).toBe("ext-7");
  });

  it("same-day advice Ollie gave (advised_same_day, no criterion, no assessment) makes it URGENT", async () => {
    mockPrisma.encounter.findUnique.mockResolvedValueOnce(enc());
    mockPrisma.encounterEvent.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "ev-1" });
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(null);
    mockPrisma.careTeamMember.findFirst.mockResolvedValueOnce(null);
    mockPrisma.patient.findUnique.mockResolvedValueOnce({ state: null });
    mockPrisma.consultRequest.create.mockResolvedValueOnce({ id: "c-3" });
    await requestConsultForEncounter("e-1");
    expect(mockPrisma.encounterEvent.findFirst).toHaveBeenLastCalledWith({ where: { encounterId: "e-1", kind: "advised_same_day" }, select: { id: true } });
    expect(mockPrisma.consultRequest.create.mock.calls[0][0].data).toMatchObject({ urgency: "URGENT" });
  });

  it("ROUTINE by default; SEE_SOMEONE_TODAY makes it URGENT", async () => {
    mockPrisma.encounter.findUnique.mockResolvedValueOnce(enc());
    mockPrisma.encounterEvent.findFirst.mockResolvedValueOnce({ payload: { nextStep: { kind: "SEE_SOMEONE_TODAY" } } });
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(null);
    mockPrisma.careTeamMember.findFirst.mockResolvedValueOnce(null);
    mockPrisma.patient.findUnique.mockResolvedValueOnce({ state: null });
    mockPrisma.consultRequest.create.mockResolvedValueOnce({ id: "c-2" });
    await requestConsultForEncounter("e-1");
    expect(mockPrisma.consultRequest.create.mock.calls[0][0].data).toMatchObject({ urgency: "URGENT", preferredClinicianId: null });
  });

  it("a database error never reaches the check-in", async () => {
    mockPrisma.encounter.findUnique.mockRejectedValueOnce(new Error("db down"));
    jest.spyOn(console, "error").mockImplementationOnce(() => undefined);
    await expect(requestConsultForEncounter("e-1")).resolves.toBeNull();
  });
});

describe("events outbox", () => {
  it("signs t=<sec>,v1=<hex HMAC-SHA256 over '<t>.<body>'> as the clinician service verifies it", () => {
    const secret = "s".repeat(40);
    const sig = signPayload('{"a":1}', secret, 1700000000);
    expect(sig).toBe(`t=1700000000,v1=${createHmac("sha256", secret).update('1700000000.{"a":1}').digest("hex")}`);
  });
  it("backs off 5 s doubling, capped at 10 min", () => {
    expect([1, 2, 3, 4].map(backoffMs)).toEqual([5000, 10000, 20000, 40000]);
    expect(backoffMs(20)).toBe(600000);
  });
  it("feed returns events after seq, lastSeq = the last returned or `after`", async () => {
    mockPrisma.seamEvent.findMany.mockResolvedValueOnce([{ id: "x", seq: 8, type: "consult.claimed", occurredAt: new Date("2026-12-07T10:00:00Z"), data: { consultId: "c" } }]);
    expect(await feed(7, 100)).toEqual({ events: [{ id: "x", seq: 8, type: "consult.claimed", occurredAt: "2026-12-07T10:00:00.000Z", data: { consultId: "c" } }], lastSeq: 8 });
    mockPrisma.seamEvent.findMany.mockResolvedValueOnce([]);
    expect(await feed(8, 100)).toEqual({ events: [], lastSeq: 8 });
  });
});

describe("patient list: the live call (Dec 9 2026)", () => {
  const row = (calls: any[]) => ({ id: "c-1", encounterId: null, urgency: "URGENT", status: "IN_VISIT", claimedBy: { firstName: "Giulia", lastName: "Rossi" }, record: null, calls, createdAt: new Date(), updatedAt: new Date() });
  it("carries a ringing or active call; a call ringing past 2 minutes (about to be missed) is not offered", async () => {
    mockPrisma.consultRequest.findMany.mockResolvedValueOnce([
      row([{ id: "k1", state: "RINGING", createdAt: new Date(Date.now() - 30_000), transcribed: true }]),
      row([{ id: "k2", state: "RINGING", createdAt: new Date(Date.now() - 125_000), transcribed: false }]),
      row([]),
    ]);
    const [a, b, c] = await PatientConsultService.list("p-1");
    expect(a.liveCall).toMatchObject({ id: "k1", state: "RINGING", transcribed: true });
    expect(b.liveCall).toBeNull();
    expect(c.liveCall).toBeNull();
    expect(mockPrisma.consultRequest.findMany.mock.calls[0][0].where).toEqual({ patientId: "p-1" });
  });
  it("carries the doctor's unread messages (Dec 9 2026)", async () => {
    mockPrisma.consultRequest.findMany.mockResolvedValueOnce([{ ...row([]), _count: { messages: 3 } }, row([])]);
    const [a, b] = await PatientConsultService.list("p-1");
    expect([a.unreadCount, b.unreadCount]).toEqual([3, 0]);
    expect(mockPrisma.consultRequest.findMany.mock.calls[0][0].include._count.select.messages.where).toEqual({ senderType: "CLINICIAN", readAt: null });
  });
});

describe("wait (#19, Dec 16 2026)", () => {
  it("stores replyBy / the notice only while WAITING, and pushes the patient once per notice", async () => {
    mockPrisma.consultRequest.findUnique.mockResolvedValueOnce({ id: "c-1", patientId: "p-1", status: "WAITING", waitNotice: null });
    mockPrisma.consultRequest.updateMany.mockResolvedValueOnce({ count: 1 });
    await expect(ConsultService.setWait("c-1", { notice: "options" })).resolves.toMatchObject({ ok: true });
    expect(mockPrisma.consultRequest.updateMany).toHaveBeenCalledWith({ where: { id: "c-1", status: "WAITING" }, data: { waitNotice: "options", waitNoticeAt: expect.any(Date) } });
    expect(sendNow).toHaveBeenCalledWith(expect.objectContaining({ userId: "p-1", kind: "consult_waiting", title: "Still looking for a doctor", route: "consults/c-1" }));

    mockPrisma.consultRequest.findUnique.mockResolvedValueOnce({ id: "c-1", patientId: "p-1", status: "WAITING", waitNotice: "options" });
    mockPrisma.consultRequest.updateMany.mockResolvedValueOnce({ count: 1 });
    (sendNow as jest.Mock).mockClear();
    await ConsultService.setWait("c-1", { notice: "options", replyBy: new Date("2026-12-17T10:00:00Z") });
    expect(sendNow).not.toHaveBeenCalled();
  });
  it("409 once claimed; 404 unknown", async () => {
    mockPrisma.consultRequest.findUnique.mockResolvedValueOnce({ id: "c-1", patientId: "p-1", status: "CLAIMED", waitNotice: null });
    mockPrisma.consultRequest.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(ConsultService.setWait("c-1", { notice: "overdue" })).rejects.toMatchObject({ status: 409 });
    mockPrisma.consultRequest.findUnique.mockResolvedValueOnce(null);
    await expect(ConsultService.setWait("nope", { replyBy: null })).rejects.toMatchObject({ status: 404 });
  });
});
