const mockPrisma: any = {
  consultRequest: { findFirst: jest.fn() },
  consultCall: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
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
  delete process.env.CALL_TRANSCRIPTION;
  delete process.env.DAILY_HIPAA;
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
    expect(tok).toMatchObject({ room_name: room.name, is_owner: true, user_name: "Dr. Rossi", user_id: "doctor" });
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


/* ---------------------- call transcription (test mode, #17) ---------------------- */

const { parseVtt, renderLines } = require("../../src/services/video/vtt");
const { transcriptionOn } = require("../../src/services/video/daily");

describe("transcription switch", () => {
  const env = process.env.NODE_ENV;
  afterEach(() => (process.env.NODE_ENV = env));
  it("off unless CALL_TRANSCRIPTION=1; never in production without DAILY_HIPAA=1", () => {
    expect(transcriptionOn()).toBe(false);
    process.env.CALL_TRANSCRIPTION = "1";
    expect(transcriptionOn()).toBe(true);
    process.env.NODE_ENV = "production";
    expect(transcriptionOn()).toBe(false);
    process.env.DAILY_HIPAA = "1";
    expect(transcriptionOn()).toBe(true);
  });
});

describe("start with transcription on", () => {
  it("room stores the transcript, the doctor's owner token auto-starts it, the call is marked transcribed", async () => {
    process.env.CALL_TRANSCRIPTION = "1";
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(consult());
    mockPrisma.consultCall.findFirst.mockResolvedValueOnce(null);
    mockPrisma.consultCall.create.mockImplementationOnce(async ({ data }: any) => callRow({ ...data }));
    fetchSpy.mockImplementationOnce(async (_u: string, init: any) => ok({ id: "room-id-1", name: JSON.parse(init.body).name, url: "https://ollo.daily.co/x" })).mockResolvedValueOnce(ok({ token: "tok-doc" }));
    const r = await ConsultCallService.start("cl-1", "c-1");
    const room = JSON.parse(fetchSpy.mock.calls[0][1].body);
    expect(room.properties).toMatchObject({ enable_transcription_storage: true, auto_transcription_settings: { language: "en" }, enable_recording: false });
    expect(mockPrisma.consultCall.create.mock.calls[0][0].data).toMatchObject({ roomId: "room-id-1", transcribed: true });
    expect(JSON.parse(fetchSpy.mock.calls[1][1].body).properties).toMatchObject({ is_owner: true, auto_start_transcription: true });
    expect(r.call.transcribed).toBe(true);
  });

  it("off: no storage, no auto-start", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(consult());
    mockPrisma.consultCall.findFirst.mockResolvedValueOnce(null);
    mockPrisma.consultCall.create.mockImplementationOnce(async ({ data }: any) => callRow({ ...data }));
    fetchSpy.mockImplementationOnce(async (_u: string, init: any) => ok({ id: "r", name: JSON.parse(init.body).name, url: "u" })).mockResolvedValueOnce(ok({ token: "t" }));
    await ConsultCallService.start("cl-1", "c-1");
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body).properties.enable_transcription_storage).toBeUndefined();
    expect(JSON.parse(fetchSpy.mock.calls[1][1].body).properties.auto_start_transcription).toBeUndefined();
  });
});

describe("parseVtt", () => {
  it("reads voice tags, maps participant ids to names, joins a speaker's consecutive cues", () => {
    const vtt = "WEBVTT\n\nNOTE made by Daily\n\n1\n00:00:01.000 --> 00:00:03.000\n<v p-doc>Hi, how is the shoulder?</v>\n\n2\n00:00:04.000 --> 00:00:06.000\n<v p-pat>It hurts when I lift it.</v>\n\n3\n00:01:07.500 --> 00:01:09.000\n<v p-pat>Mostly at night.</v>";
    const lines = parseVtt(vtt, { "p-doc": "Dr. Rossi", "p-pat": "Roberto" });
    expect(lines).toEqual([
      { at: 1, speaker: "Dr. Rossi", text: "Hi, how is the shoulder?" },
      { at: 4, speaker: "Roberto", text: "It hurts when I lift it. Mostly at night." },
    ]);
    expect(renderLines(lines)).toBe("[00:01] Dr. Rossi: Hi, how is the shoulder?\n[00:04] Roberto: It hurts when I lift it. Mostly at night.");
  });

  it("reads a 'Speaker: text' prefix or a cue identifier; unmarked text is kept as 'Speaker'", () => {
    expect(parseVtt("WEBVTT\n\n00:00:02.000 --> 00:00:03.000\nDr. Rossi: Any fever?")[0]).toEqual({ at: 2, speaker: "Dr. Rossi", text: "Any fever?" });
    expect(parseVtt("WEBVTT\n\np-pat\n00:00:02.000 --> 00:00:03.000\nNo fever.", { "p-pat": "Roberto" })[0]).toEqual({ at: 2, speaker: "Roberto", text: "No fever." });
    expect(renderLines(parseVtt("WEBVTT\n\n1\n00:00:02.000 --> 00:00:03.000\nNo fever."))).toBe("[00:02] Speaker: No fever.");
  });
});

describe("transcripts (#17)", () => {
  it("speakers are roles only: a name in the file or an unknown id never reaches the transcript", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(consult());
    mockPrisma.consultCall.findFirst.mockResolvedValueOnce(null);
    mockPrisma.consultCall.findMany.mockResolvedValueOnce([callRow({ state: "ENDED", transcribed: true, roomId: "r-1", endedAt: new Date(), transcriptStatus: null })]);
    fetchSpy
      .mockResolvedValueOnce(ok({ data: [{ transcriptId: "t-1", status: "t_finished", mtgSessionId: "m-1" }] }))
      .mockResolvedValueOnce(ok({ link: "https://signed.example/t.vtt" }))
      .mockResolvedValueOnce(new Response("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<v Roberto>My shoulder</v>\n\n00:00:03.000 --> 00:00:04.000\n<v Someone Else>Hi</v>", { status: 200 }))
      .mockResolvedValueOnce(ok({ data: [{ participant_id: "p-2", user_id: "patient", user_name: "Roberto" }] }))
      .mockResolvedValue(ok({}));
    const r = await ConsultCallService.transcripts("cl-1", "c-1");
    expect(r.transcripts[0].text).toBe("[00:01] Patient: My shoulder\n[00:03] Speaker: Hi");
  });


  const ended = (over: any = {}) => callRow({ state: "ENDED", transcribed: true, roomId: "room-id-1", endedAt: new Date(Date.now() - 60_000), transcriptStatus: null, transcript: null, ...over });

  it("only the claimer", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(null);
    await expect(ConsultCallService.transcripts("cl-2", "c-1")).rejects.toMatchObject({ status: 404 });
  });

  it("fetches a finished transcript once: named speakers, stored, Daily's copy deleted", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(consult());
    mockPrisma.consultCall.findFirst.mockResolvedValueOnce(null);
    mockPrisma.consultCall.findMany.mockResolvedValueOnce([ended()]);
    fetchSpy
      .mockResolvedValueOnce(ok({ data: [{ transcriptId: "t-1", status: "t_finished", mtgSessionId: "m-1", isVttAvailable: true }] }))
      .mockResolvedValueOnce(ok({ link: "https://signed.example/t-1.vtt" }))
      .mockResolvedValueOnce(new Response("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<v p-1>Hello</v>", { status: 200 }))
      .mockResolvedValueOnce(ok({ data: [{ participant_id: "p-1", user_id: "doctor", user_name: "Dr. Rossi" }] }))
      .mockResolvedValueOnce(ok({}));
    const r = await ConsultCallService.transcripts("cl-1", "c-1");
    expect(r.transcripts[0]).toMatchObject({ callId: "call-1", status: "ready", text: "[00:01] Doctor: Hello" });
    expect(String(fetchSpy.mock.calls[0][0])).toBe("https://api.daily.co/v1/transcript?roomId=room-id-1&limit=20");
    expect(mockPrisma.consultCall.update).toHaveBeenCalledWith({ where: { id: "call-1" }, data: expect.objectContaining({ transcriptStatus: "ready", transcript: "[00:01] Doctor: Hello" }) });
    await new Promise((r) => setImmediate(r));
    expect(fetchSpy.mock.calls.some((c) => String(c[0]).endsWith("/transcript/t-1") && c[1].method === "DELETE")).toBe(true);
  });

  it("stored → no Daily call; live → live; in progress → processing; Daily failing → unavailable, not stored", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValue(consult());
    mockPrisma.consultCall.findFirst.mockResolvedValue(null);
    mockPrisma.consultCall.findMany.mockResolvedValueOnce([ended({ transcriptStatus: "ready", transcript: "x" }), callRow({ id: "call-2", transcribed: true, state: "ACTIVE" })]);
    const a = await ConsultCallService.transcripts("cl-1", "c-1");
    expect(a.transcripts.map((t: any) => t.status)).toEqual(["ready", "live"]);
    expect(fetchSpy).not.toHaveBeenCalled();

    mockPrisma.consultCall.findMany.mockResolvedValueOnce([ended()]);
    fetchSpy.mockResolvedValueOnce(ok({ data: [{ transcriptId: "t-1", status: "t_in_progress", mtgSessionId: "m" }] }));
    expect((await ConsultCallService.transcripts("cl-1", "c-1")).transcripts[0].status).toBe("processing");

    mockPrisma.consultCall.findMany.mockResolvedValueOnce([ended()]);
    fetchSpy.mockResolvedValueOnce(new Response("{}", { status: 500 }));
    expect((await ConsultCallService.transcripts("cl-1", "c-1")).transcripts[0].status).toBe("unavailable");
    expect(mockPrisma.consultCall.update).not.toHaveBeenCalled();
  });

  it("nothing from Daily 15 minutes after the end → stored as empty", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(consult());
    mockPrisma.consultCall.findFirst.mockResolvedValueOnce(null);
    mockPrisma.consultCall.findMany.mockResolvedValueOnce([ended({ endedAt: new Date(Date.now() - 20 * 60_000) })]);
    fetchSpy.mockResolvedValueOnce(ok({ data: [] }));
    expect((await ConsultCallService.transcripts("cl-1", "c-1")).transcripts[0]).toMatchObject({ status: "empty", text: null });
  });
});
