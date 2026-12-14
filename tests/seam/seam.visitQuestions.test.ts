/**
 * "Ask" from the visit (Dec 14 2026): the doctor's question goes out as a
 * consult message with {questionId, options?}; the patient answers through its
 * card with replyTo; the event carries replyTo (ids only) and the text
 * screen's category. The check-in (Encounter) is never touched.
 */
const mockPrisma: any = {
  consultRequest: { findFirst: jest.fn() },
  consultMessage: { create: jest.fn(), findMany: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() },
  consultCall: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []), updateMany: jest.fn() },
  seamEvent: { create: jest.fn() },
  encounter: { update: jest.fn(), updateMany: jest.fn(), create: jest.fn() },
  encounterEvent: { create: jest.fn() },
};
mockPrisma.$transaction = jest.fn((fn: any) => fn(mockPrisma));
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: mockPrisma }));
jest.mock("../../src/services/notifications/notifications.service", () => ({ sendNow: jest.fn() }));
const mockEmit = jest.fn();
jest.mock("../../src/services/seam/events/seamEvents", () => ({ emitSeamEvent: (...a: any[]) => mockEmit(...a), kickSeamWebhookSender: jest.fn() }));

const { ConsultThreadService, cleanQuestion } = require("../../src/services/seam/phase1/consultThread.model");

const row = (status: string) => ({ id: "c-1", patientId: "p-1", status, claimedById: "cl-1", claimedBy: { firstName: "Giulia", lastName: "Rossi" } });
const msg = (over: any = {}) => ({ id: "m-1", consultId: "c-1", senderType: "CLINICIAN", senderId: "cl-1", content: "Q", readAt: null, createdAt: new Date("2026-12-14T19:00:00Z"), question: null, replyTo: null, redFlag: null, ...over });
const Q = { questionId: "q_abc123", options: ["Yes", "No", "Not sure"] };

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.$transaction.mockImplementation((fn: any) => fn(mockPrisma));
  mockPrisma.consultMessage.findMany.mockResolvedValue([]);
  mockPrisma.consultMessage.findFirst.mockResolvedValue(null);
  mockPrisma.consultMessage.updateMany.mockResolvedValue({ count: 0 });
});

describe("question meta", () => {
  it("questionId + up to 4 short options; anything else is refused", () => {
    expect(cleanQuestion(Q)).toEqual(Q);
    expect(cleanQuestion({ questionId: "q_abc123" })).toEqual({ questionId: "q_abc123" });
    expect(cleanQuestion({ questionId: "x" })).toBeNull();
    expect(cleanQuestion({ questionId: "q_abc123", options: ["a", "b", "c", "d", "e"] })).toBeNull();
    expect(cleanQuestion({ questionId: "q_abc123", options: ["x".repeat(61)] })).toBeNull();
  });
});

describe("the doctor sends a question (#13)", () => {
  it("while claimed, by the claimer: stored with its meta, on the wire", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(row("IN_VISIT"));
    mockPrisma.consultMessage.create.mockImplementationOnce(async ({ data }: any) => msg({ ...data }));
    const r = await ConsultThreadService.clinicianSend("cl-1", "c-1", "Has the headache woken you at night?", Q);
    expect(mockPrisma.consultRequest.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "c-1", claimedById: "cl-1" } }));
    expect(mockPrisma.consultMessage.create.mock.calls[0][0].data).toMatchObject({ senderType: "CLINICIAN", question: Q });
    expect(r.message).toMatchObject({ from: "CLINICIAN", question: Q, replyTo: null });
  });
  it("not while waiting or ended; not by someone else; never twice", async () => {
    for (const s of ["WAITING", "DONE", "CANCELLED"]) {
      mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(row(s));
      await expect(ConsultThreadService.clinicianSend("cl-1", "c-1", "Q?", Q)).rejects.toMatchObject({ status: 409 });
    }
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(null);
    await expect(ConsultThreadService.clinicianSend("cl-2", "c-1", "Q?", Q)).rejects.toMatchObject({ status: 404 });
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(row("CLAIMED"));
    mockPrisma.consultMessage.findFirst.mockResolvedValueOnce({ id: "m-0" });
    await expect(ConsultThreadService.clinicianSend("cl-1", "c-1", "Q?", Q)).rejects.toMatchObject({ status: 409 });
    expect(mockPrisma.consultMessage.create).not.toHaveBeenCalled();
  });
});

describe("the patient answers through the card", () => {
  it("replyTo is bound: stored, and the event carries it (ids only, no text)", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(row("IN_VISIT"));
    mockPrisma.consultMessage.findFirst.mockResolvedValueOnce({ id: "m-q" }).mockResolvedValueOnce(null);
    mockPrisma.consultMessage.create.mockImplementationOnce(async ({ data }: any) => msg({ id: "m-a", ...data }));
    const m = await ConsultThreadService.patientSend("p-1", "c-1", "No, never at night", "q_abc123");
    expect(mockPrisma.consultMessage.findFirst.mock.calls[0][0].where).toEqual({ consultId: "c-1", senderType: "CLINICIAN", question: { path: ["questionId"], equals: "q_abc123" } });
    expect(m).toMatchObject({ from: "PATIENT", replyTo: "q_abc123", redFlag: null });
    expect(mockEmit).toHaveBeenCalledWith("consult.message", { consultId: "c-1", messageId: "m-a", replyTo: "q_abc123" }, mockPrisma);
    expect(JSON.stringify(mockEmit.mock.calls)).not.toContain("never at night");
  });
  it("a question not in this consult → 400; answered already → 409 (a correction is a normal message)", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(row("IN_VISIT"));
    mockPrisma.consultMessage.findFirst.mockResolvedValueOnce(null);
    await expect(ConsultThreadService.patientSend("p-1", "c-1", "Yes", "q_other99")).rejects.toMatchObject({ status: 400 });
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(row("IN_VISIT"));
    mockPrisma.consultMessage.findFirst.mockResolvedValueOnce({ id: "m-q" }).mockResolvedValueOnce({ id: "m-a" });
    await expect(ConsultThreadService.patientSend("p-1", "c-1", "Yes", "q_abc123")).rejects.toMatchObject({ status: 409 });
    expect(mockPrisma.consultMessage.create).not.toHaveBeenCalled();
  });
  it("a warning sign in an answer: the category is stored and sent to the doctor; the check-in is not touched", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(row("IN_VISIT"));
    mockPrisma.consultMessage.findFirst.mockResolvedValueOnce({ id: "m-q" }).mockResolvedValueOnce(null);
    mockPrisma.consultMessage.create.mockImplementationOnce(async ({ data }: any) => msg({ id: "m-a", ...data }));
    const m = await ConsultThreadService.patientSend("p-1", "c-1", "Now my face is drooping on one side", "q_abc123");
    expect(m.redFlag).toBe("stroke");
    expect(mockEmit.mock.calls[0][1]).toMatchObject({ redFlag: "stroke" });
    expect(mockPrisma.encounter.update).not.toHaveBeenCalled();
    expect(mockPrisma.encounter.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.encounterEvent.create).not.toHaveBeenCalled();
  });
});

describe("background read (#12 ?markRead=0)", () => {
  it("reads without marking the patient's messages read", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(row("IN_VISIT"));
    await ConsultThreadService.clinicianThread("cl-1", "c-1", { markRead: false });
    expect(mockPrisma.consultMessage.updateMany).not.toHaveBeenCalled();
  });
});
