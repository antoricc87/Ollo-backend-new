const mockPrisma: any = {
  consultRequest: { findFirst: jest.fn() },
  consultCall: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
};
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: mockPrisma }));
jest.mock("../../src/services/notifications/notifications.service", () => ({ sendNow: jest.fn() }));
jest.mock("../../src/services/realtime/consultRealtime", () => ({ emitConsultCall: jest.fn(), emitConsultMessage: jest.fn(), emitConsultRead: jest.fn(), emitConsultStatus: jest.fn() }));

const { ConsultCallService } = require("../../src/services/seam/phase1/consultCall.model");
const { sendNow } = require("../../src/services/notifications/notifications.service");
const { emitConsultCall } = require("../../src/services/realtime/consultRealtime");

const consult = (status = "IN_VISIT") => ({ id: "c-1", patientId: "p-1", status, claimedBy: { firstName: "Giulia", lastName: "Rossi" } });
const callRow = (over: any = {}) => ({ id: "call-1", consultId: "c-1", roomName: "ollo-abc", roomUrl: "https://ollo.daily.co/ollo-abc", state: "RINGING", startedById: "cl-1", createdAt: new Date(), answeredAt: null, endedAt: null, expiresAt: new Date(Date.now() + 3600_000), ...over });
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

let fetchSpy: jest.SpyInstance;
beforeEach(() => {
  jest.clearAllMocks();
  process.env.DAILY_API_KEY = "test-key";
  fetchSpy = jest.spyOn(globalThis, "fetch" as any);
  mockPrisma.consultCall.updateMany.mockResolvedValue({ count: 1 });
});
afterEach(() => fetchSpy.mockRestore());

describe("start (#14)", () => {
  it("only the claimer (scoped lookup, else 404); nothing created", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(null);
    await expect(ConsultCallService.start("cl-2", "c-1")).rejects.toMatchObject({ status: 404 });
    expect(mockPrisma.consultRequest.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "c-1", claimedById: "cl-2" } }));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("409 once the consult has ended", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(consult("DONE"));
    await expect(ConsultCallService.start("cl-1", "c-1")).rejects.toMatchObject({ status: 409 });
  });

  it("503 when Daily isn't configured", async () => {
    delete process.env.DAILY_API_KEY;
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(consult());
    mockPrisma.consultCall.findFirst.mockResolvedValueOnce(null);
    await expect(ConsultCallService.start("cl-1", "c-1")).rejects.toMatchObject({ status: 503 });
    expect(mockPrisma.consultCall.create).not.toHaveBeenCalled();
  });

  it("creates a private, expiring two-person room with a random name, rings the patient, returns an owner token", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(consult());
    mockPrisma.consultCall.findFirst.mockResolvedValueOnce(null);
    mockPrisma.consultCall.create.mockImplementationOnce(async ({ data }: any) => callRow({ roomName: data.roomName, roomUrl: data.roomUrl, expiresAt: data.expiresAt }));
    fetchSpy.mockImplementationOnce(async (_u: string, init: any) => ok({ name: JSON.parse(init.body).name, url: "https://ollo.daily.co/x" })).mockResolvedValueOnce(ok({ token: "tok-doc" }));
    const r = await ConsultCallService.start("cl-1", "c-1");

    const room = JSON.parse(fetchSpy.mock.calls[0][1].body);
    expect(String(fetchSpy.mock.calls[0][0])).toBe("https://api.daily.co/v1/rooms");
    expect(room.name).toMatch(/^ollo-[0-9a-f]{18}$/);
    expect(room).toMatchObject({ privacy: "private", properties: { max_participants: 2, enable_recording: false, eject_at_room_exp: true } });
    const tok = JSON.parse(fetchSpy.mock.calls[1][1].body).properties;
    expect(tok).toMatchObject({ room_name: room.name, is_owner: true, user_name: "Dr. Rossi" });
    expect(fetchSpy.mock.calls[0][1].headers.Authorization).toBe("Bearer test-key");

    expect(r).toMatchObject({ token: "tok-doc", call: { state: "RINGING" } });
    expect(emitConsultCall).toHaveBeenCalledWith("c-1", "call-1", "RINGING");
    const p = (sendNow as jest.Mock).mock.calls[0][0];
    expect(p).toMatchObject({ userId: "p-1", kind: "consult_call", route: "consults/c-1" });
  });

  it("a second start rejoins the live call: no new room, no second ring", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(consult());
    mockPrisma.consultCall.findFirst.mockResolvedValueOnce(callRow({ state: "ACTIVE" }));
    fetchSpy.mockResolvedValueOnce(ok({ token: "tok-doc-2" }));
    const r = await ConsultCallService.start("cl-1", "c-1");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0][0])).toBe("https://api.daily.co/v1/meeting-tokens");
    expect(mockPrisma.consultCall.create).not.toHaveBeenCalled();
    expect(sendNow).not.toHaveBeenCalled();
    expect(r.token).toBe("tok-doc-2");
  });
});

describe("patient join", () => {
  it("scoped to the patient's own consult (else null → 404)", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(null);
    expect(await ConsultCallService.patientJoin("p-2", "c-1")).toBeNull();
    expect(mockPrisma.consultRequest.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "c-1", patientId: "p-2" } }));
  });

  it("409 when there is no live call (patients never start one)", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce({ id: "c-1", patient: { firstName: "Ada" } });
    mockPrisma.consultCall.findFirst.mockResolvedValueOnce(null);
    await expect(ConsultCallService.patientJoin("p-1", "c-1")).rejects.toMatchObject({ status: 409 });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("an expired room counts as ended", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce({ id: "c-1", patient: { firstName: "Ada" } });
    mockPrisma.consultCall.findFirst.mockResolvedValueOnce(callRow({ expiresAt: new Date(Date.now() - 1000) }));
    await expect(ConsultCallService.patientJoin("p-1", "c-1")).rejects.toMatchObject({ status: 409 });
  });

  it("answers a ringing call: ACTIVE, signalled, non-owner token with the first name only", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce({ id: "c-1", patient: { firstName: "Ada" } });
    mockPrisma.consultCall.findFirst.mockResolvedValueOnce(callRow());
    fetchSpy.mockResolvedValueOnce(ok({ token: "tok-pat" }));
    const r = await ConsultCallService.patientJoin("p-1", "c-1");
    expect(r).toMatchObject({ token: "tok-pat", call: { state: "ACTIVE" } });
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body).properties).toMatchObject({ is_owner: false, user_name: "Ada" });
    expect(emitConsultCall).toHaveBeenCalledWith("c-1", "call-1", "ACTIVE");
  });
});

describe("end (#15)", () => {
  it("ends the live call, signals, deletes the room", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(consult());
    mockPrisma.consultCall.findFirst.mockResolvedValueOnce(callRow({ state: "ACTIVE" }));
    fetchSpy.mockResolvedValueOnce(ok({ deleted: true }));
    const r = await ConsultCallService.end("cl-1", "c-1");
    expect(r.call).toMatchObject({ state: "ENDED" });
    expect(emitConsultCall).toHaveBeenCalledWith("c-1", "call-1", "ENDED");
    await new Promise((x) => setImmediate(x));
    expect(fetchSpy.mock.calls[0][1].method).toBe("DELETE");
  });
});
