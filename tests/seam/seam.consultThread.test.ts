const mockPrisma: any = {
  consultRequest: { findFirst: jest.fn() },
  consultMessage: { create: jest.fn(), findMany: jest.fn(), updateMany: jest.fn() },
  consultCall: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []), updateMany: jest.fn() },
  seamEvent: { create: jest.fn() },
};
mockPrisma.$transaction = jest.fn((fn: any) => fn(mockPrisma));
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: mockPrisma }));
jest.mock("../../src/services/notifications/notifications.service", () => ({ sendNow: jest.fn() }));

const { ConsultThreadService, cleanContent, isThreadOpen } = require("../../src/services/seam/phase1/consultThread.model");
const { sendNow } = require("../../src/services/notifications/notifications.service");

const row = (status: string) => ({ id: "c-1", patientId: "p-1", status, claimedById: "cl-1", claimedBy: { firstName: "Giulia", lastName: "Rossi" } });
const msg = (over: any = {}) => ({ id: "m-1", consultId: "c-1", senderType: "CLINICIAN", senderId: "cl-1", content: "Hello", readAt: null, createdAt: new Date("2026-12-07T19:00:00Z"), ...over });

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.$transaction.mockImplementation((fn: any) => fn(mockPrisma));
  mockPrisma.consultMessage.findMany.mockResolvedValue([]);
  mockPrisma.consultMessage.updateMany.mockResolvedValue({ count: 0 });
});

describe("consult conversation rules", () => {
  it("open only while a clinician holds it", () => {
    expect(["WAITING", "CLAIMED", "IN_VISIT", "DONE", "EXPIRED", "CANCELLED"].filter(isThreadOpen)).toEqual(["CLAIMED", "IN_VISIT"]);
  });
  it("content is trimmed, non-empty, at most 4000 chars", () => {
    expect(cleanContent("  hi ")).toBe("hi");
    expect(cleanContent("   ")).toBeNull();
    expect(cleanContent(42)).toBeNull();
    expect(cleanContent("x".repeat(4001))).toBeNull();
  });
});

describe("clinician side (#12/#13)", () => {
  it("only the claimer: the lookup is scoped to claimedById, else 404", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(null);
    await expect(ConsultThreadService.clinicianThread("cl-2", "c-1")).rejects.toMatchObject({ status: 404 });
    expect(mockPrisma.consultRequest.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "c-1", claimedById: "cl-2" } }));
  });

  it("reading marks the patient's messages read", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(row("IN_VISIT"));
    mockPrisma.consultMessage.findMany.mockResolvedValueOnce([msg({ senderType: "PATIENT", senderId: "p-1" })]);
    const r = await ConsultThreadService.clinicianThread("cl-1", "c-1");
    expect(mockPrisma.consultMessage.updateMany).toHaveBeenCalledWith({ where: { consultId: "c-1", senderType: "PATIENT", readAt: null }, data: { readAt: expect.any(Date) } });
    expect(r.thread).toMatchObject({ open: true, clinicianName: "Giulia Rossi", messages: [{ id: "m-1", from: "PATIENT", content: "Hello" }] });
  });

  it("sends while open and pushes the patient without the text", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(row("CLAIMED"));
    mockPrisma.consultMessage.create.mockResolvedValueOnce(msg({ content: "Secret detail" }));
    const r = await ConsultThreadService.clinicianSend("cl-1", "c-1", "Secret detail");
    expect(r.message).toMatchObject({ from: "CLINICIAN", content: "Secret detail" });
    const p = (sendNow as jest.Mock).mock.calls[0][0];
    expect(p).toMatchObject({ userId: "p-1", kind: "consult_message", route: "consults/c-1" });
    expect(JSON.stringify(p)).not.toContain("Secret");
  });

  it("409 once the consult has ended; nothing written", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(row("DONE"));
    await expect(ConsultThreadService.clinicianSend("cl-1", "c-1", "late")).rejects.toMatchObject({ status: 409 });
    expect(mockPrisma.consultMessage.create).not.toHaveBeenCalled();
  });
});

describe("patient side", () => {
  it("scoped to the patient; another patient's consult reads as not found", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(null);
    expect(await ConsultThreadService.patientThread("p-2", "c-1")).toBeNull();
    expect(mockPrisma.consultRequest.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "c-1", patientId: "p-2" } }));
  });

  it("cannot write before a doctor picks it up", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(row("WAITING"));
    await expect(ConsultThreadService.patientSend("p-1", "c-1", "hi")).rejects.toMatchObject({ status: 409 });
    expect(mockPrisma.consultMessage.create).not.toHaveBeenCalled();
  });

  it("writes and emits consult.message with ids only", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(row("IN_VISIT"));
    mockPrisma.consultMessage.create.mockResolvedValueOnce(msg({ id: "m-9", senderType: "PATIENT", senderId: "p-1", content: "It got worse" }));
    await ConsultThreadService.patientSend("p-1", "c-1", "It got worse");
    const ev = mockPrisma.seamEvent.create.mock.calls[0][0].data;
    expect(ev).toMatchObject({ type: "consult.message", data: { consultId: "c-1", messageId: "m-9" } });
    expect(JSON.stringify(ev)).not.toContain("worse");
  });
});

describe("Ollo's claim note in the thread (Dec 9 2026)", () => {
  it("shows as from SYSTEM, is never marked read, and doesn't make the doctor 'started'", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(row("CLAIMED"));
    mockPrisma.consultMessage.findMany.mockResolvedValueOnce([msg({ id: "m-sys", senderType: "SYSTEM", senderId: "c-1", content: "Dr. Rossi has your check-in." })]);
    const t = await ConsultThreadService.patientThread("p-1", "c-1");
    expect(t.messages[0]).toMatchObject({ id: "m-sys", from: "SYSTEM" });
    expect(t.doctorStarted).toBe(false);
    // The patient reading marks only the doctor's messages.
    expect(mockPrisma.consultMessage.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ senderType: "CLINICIAN" }) }));
  });
  it("the doctor's first message makes it started", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(row("CLAIMED"));
    mockPrisma.consultMessage.findMany.mockResolvedValueOnce([msg({ id: "m-sys", senderType: "SYSTEM" }), msg()]);
    expect((await ConsultThreadService.patientThread("p-1", "c-1")).doctorStarted).toBe(true);
  });
});
