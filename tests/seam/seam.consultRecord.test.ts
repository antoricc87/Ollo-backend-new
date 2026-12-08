const mockPrisma: any = {
  consultRequest: { findFirst: jest.fn() },
  consultRecord: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
};
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: mockPrisma }));
jest.mock("../../src/services/notifications/notifications.service", () => ({ sendNow: jest.fn() }));

const { ConsultRecordService } = require("../../src/services/seam/phase1/consultRecord.model");
const { sendNow } = require("../../src/services/notifications/notifications.service");
const { consultRecordSchema } = require("../../src/services/seam/seam.schema");
const { documentText, fillPlaceholders, parseDoc, renderPdf } = require("../../src/services/consults/visitDocuments");

const input = {
  visitExternalId: "v-1",
  clinicianName: "Giulia Rossi",
  clinicName: "Ollo Practice",
  signedAt: "2026-12-08T15:00:00.000Z",
  diagnoses: [{ text: "Acute gastroenteritis", code: "A09", primary: true }],
  afterVisitSummary: "Drink small amounts often. Rest.",
  soapNote: "SUBJECTIVE\nAbdominal pain for 2 days → fever.\nPLAN\nFluids.",
  referrals: [{ specialty: "Gastroenterology", reason: "Persistent pain", body: "Dear colleague,\nRe: [PATIENT], born [DATE OF BIRTH].\n[CLINICIAN], [CLINIC], [DATE]" }],
};
const row = (over: any = {}) => ({ id: "r-1", consultId: "c-1", ...input, signedAt: new Date(input.signedAt), updatedAt: new Date(), createdAt: new Date(), version: 1, clinicianId: "cl-1", ...over });

beforeEach(() => jest.clearAllMocks());

describe("publish (#16)", () => {
  it("only the claimer (scoped lookup, else 404), nothing written", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(null);
    await expect(ConsultRecordService.publish("cl-2", "c-1", input)).rejects.toMatchObject({ status: 404 });
    expect(mockPrisma.consultRequest.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "c-1", claimedById: "cl-2" } }));
    expect(mockPrisma.consultRecord.create).not.toHaveBeenCalled();
  });

  it("409 on a consult no doctor is seeing (expired / cancelled)", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce({ id: "c-1", patientId: "p-1", status: "EXPIRED" });
    await expect(ConsultRecordService.publish("cl-1", "c-1", input)).rejects.toMatchObject({ status: 409 });
  });

  it("first publish creates and pushes once, with no clinical text in the push", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce({ id: "c-1", patientId: "p-1", status: "IN_VISIT" });
    mockPrisma.consultRecord.findUnique.mockResolvedValueOnce(null);
    mockPrisma.consultRecord.create.mockResolvedValueOnce(row());
    const r = await ConsultRecordService.publish("cl-1", "c-1", input);
    expect(r.created).toBe(true);
    expect(sendNow).toHaveBeenCalledTimes(1);
    const push = sendNow.mock.calls[0][0];
    expect(push).toMatchObject({ userId: "p-1", route: "consults/visit/c-1", dedupeKey: "consult:c-1:record" });
    expect(JSON.stringify(push)).not.toMatch(/gastro|fluids/i);
  });

  it("republishing (addendum after signing) updates in place, bumps the version, no second push", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce({ id: "c-1", patientId: "p-1", status: "DONE" });
    mockPrisma.consultRecord.findUnique.mockResolvedValueOnce({ id: "r-1" });
    mockPrisma.consultRecord.update.mockResolvedValueOnce(row({ version: 2 }));
    const r = await ConsultRecordService.publish("cl-1", "c-1", input);
    expect(r.created).toBe(false);
    expect(mockPrisma.consultRecord.update.mock.calls[0][0].data.version).toEqual({ increment: 1 });
    expect(sendNow).not.toHaveBeenCalled();
  });

  it("the schema needs at least one diagnosis and the summary", () => {
    expect(consultRecordSchema.safeParse({ ...input, diagnoses: [] }).success).toBe(false);
    expect(consultRecordSchema.safeParse({ ...input, afterVisitSummary: " " }).success).toBe(false);
    expect(consultRecordSchema.safeParse(input).success).toBe(true);
  });
});

describe("patient read", () => {
  it("scoped to the patient: undefined when not theirs, null when not shared yet", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(null);
    expect(await ConsultRecordService.forPatient("p-2", "c-1")).toBeUndefined();
    expect(mockPrisma.consultRequest.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "c-1", patientId: "p-2" } }));
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce({ id: "c-1", record: null });
    expect(await ConsultRecordService.forPatient("p-1", "c-1")).toBeNull();
  });
});

describe("documents", () => {
  const rec = { consultId: "c-1", ...input, updatedAt: input.signedAt };
  const patient = { name: "Roberto Ambrosio", dob: new Date("1991-04-02T12:00:00Z") };

  it("only summary, note and existing referrals", () => {
    expect(parseDoc("summary", rec)).toEqual({ kind: "summary" });
    expect(parseDoc("note", rec)).toEqual({ kind: "note" });
    expect(parseDoc("referral-1", rec)).toEqual({ kind: "referral", index: 0 });
    expect(parseDoc("referral-2", rec)).toBeNull();
    expect(parseDoc("../etc", rec)).toBeNull();
  });

  it("the patient's copy of a letter fills its placeholders", () => {
    const t = fillPlaceholders(input.referrals[0].body, rec, patient);
    expect(t).toContain("Re: Roberto Ambrosio, born 2 April 1991.");
    expect(t).toContain("Dr. Giulia Rossi, Ollo Practice, 8 December 2026");
    expect(t).not.toMatch(/\[[A-Z ]+\]/);
  });

  it("the note carries the diagnoses above the signed SOAP text", () => {
    const d = documentText({ kind: "note" }, rec, patient);
    expect(d.body.startsWith("Diagnosis\n- Acute gastroenteritis (A09)\n\nSUBJECTIVE")).toBe(true);
    expect(d.stem).toBe("Ollo-visit-note-2026-12-08");
  });

  it("renders a real PDF, also with characters the standard font can't encode", async () => {
    const { bytes, filename } = await renderPdf({ kind: "note" }, { ...rec, soapNote: `${input.soapNote}\n${"long ".repeat(800)}\nEmoji 🙂 and 中文` }, patient);
    expect(Buffer.from(bytes).subarray(0, 5).toString()).toBe("%PDF-");
    expect(filename).toBe("Ollo-visit-note-2026-12-08.pdf");
  });
});
