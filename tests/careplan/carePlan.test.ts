const mockPrisma: any = {
  consultRequest: { findFirst: jest.fn() },
  patient: { findUnique: jest.fn() },
  patientSummary: { findUnique: jest.fn() },
  condition: { upsert: jest.fn() },
  conditionSummary: { create: jest.fn() },
  medication: { upsert: jest.fn() },
  medicationSummary: { create: jest.fn() },
  carePlanAction: { createMany: jest.fn(), findMany: jest.fn(), upsert: jest.fn(), updateMany: jest.fn() },
  consultRecord: { findMany: jest.fn() },
};
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: mockPrisma }));
jest.mock("../../src/services/insurance/model/insurance.model", () => ({ __esModule: true, default: { get: jest.fn().mockResolvedValue(null) } }));
jest.mock("../../src/services/notifications/notifications.service", () => ({ sendNow: jest.fn(), queueNotification: jest.fn() }));

const D = require("../../src/services/careplan/carePlan.domain");
const { CarePlanService, stepItemsOf, followUpDue } = require("../../src/services/careplan/carePlan.service");
const { consultRecordSchema } = require("../../src/services/seam/seam.schema");
const { doctorSignFlags, withFlags } = require("../../src/services/encounter/domain/redflags");
const { buildActiveCare } = require("../../src/services/seam/phase1/activeCare.model");

const plan = [
  { id: "i1", type: "REFERRAL", specialty: "Orthopedics", urgency: "routine", reason: "Knee pain for 6 weeks" },
  { id: "i2", type: "ACTIVITY", instruction: "No running or jumping for 3 weeks", avoid: ["running", "jumping"], durationDays: 21 },
  { id: "i3", type: "NUTRITION", instruction: "Cut down on salt", tags: ["low_sodium"] },
  { id: "i4", type: "FOLLOW_UP", inDays: 10, reason: "See how the knee is doing" },
  { id: "i5", type: "WARNING_SIGN", text: "Knee becomes hot and swollen" },
  { id: "i6", type: "MEDICATION", name: "Ibuprofen", dose: "400 mg", frequency: "twice a day", duration: "5 days", notes: null },
];
const signedAt = new Date("2026-12-01T15:00:00Z");
const record = { id: "r-1", consultId: "c-1", clinicianName: "Giulia Rossi", signedAt, diagnoses: [{ text: "Patellofemoral pain", code: "M22.2", primary: true }], carePlan: plan };

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.patient.findUnique.mockResolvedValue({ timeZone: "America/New_York" });
});

describe("care plan schema (seam #16)", () => {
  const base = { visitExternalId: "v", clinicianName: "G R", signedAt: "2026-12-01T15:00:00.000Z", diagnoses: [{ text: "x" }], afterVisitSummary: "a", soapNote: "s" };
  it("accepts typed items, defaults to [] when omitted", () => {
    expect(consultRecordSchema.parse({ ...base, carePlan: plan }).carePlan).toHaveLength(6);
    expect(consultRecordSchema.parse(base).carePlan).toEqual([]);
  });
  it("rejects duplicate ids and unknown types", () => {
    expect(consultRecordSchema.safeParse({ ...base, carePlan: [plan[0], plan[0]] }).success).toBe(false);
    expect(consultRecordSchema.safeParse({ ...base, carePlan: [{ id: "x", type: "SURGERY" }] }).success).toBe(false);
  });
  it("stored JSON is read defensively (bad rows dropped, never guessed)", () => {
    expect(D.itemsOf([plan[0], { id: "x", type: "REFERRAL" }, "junk"]).map((i: any) => i.id)).toEqual(["i1"]);
    expect(D.itemsOf(null)).toEqual([]);
  });
  it("steps: diagnoses become dx-<n>, warning signs are not actions", () => {
    const steps = stepItemsOf(record.diagnoses, plan);
    expect(steps[0]).toMatchObject({ id: "dx-0", type: "DIAGNOSIS", text: "Patellofemoral pain" });
    expect(steps.filter(D.isActionable).some((s: any) => s.type === "WARNING_SIGN")).toBe(false);
  });
});

describe("active advice", () => {
  const rec = (dismissed: string[] = []) => ({ consultId: "c-1", clinicianName: "Giulia Rossi", signedAt, items: plan, dismissed: new Set(dismissed) });
  it("restriction lasts its period, then ends", () => {
    expect(D.activeAdvice([rec()], new Date("2026-12-15")).restrictions).toEqual([{ from: "Dr. Rossi", instruction: plan[1].instruction, avoid: ["running", "jumping"], until: "2026-12-22" }]);
    expect(D.activeAdvice([rec()], new Date("2026-12-23")).restrictions).toEqual([]);
  });
  it("'Not now' drops nutrition advice but NEVER a restriction (hard limit)", () => {
    const a = D.activeAdvice([rec(["i2", "i3"])], new Date("2026-12-10"));
    expect(a.nutrition).toEqual([]);
    expect(a.restrictions).toHaveLength(1);
    expect(a.warningSigns.map((w: any) => w.text)).toEqual(["Knee becomes hot and swollen"]);
  });
});

describe("workout avoid constraint", () => {
  const r = [{ avoid: ["running", "jumping"], from: "Dr. Rossi" }];
  it("matches families, not just the word", () => {
    for (const ex of ["Treadmill run", "Sprint intervals", "Box jump", "Burpee", "Jumping jacks", "Easy jog"]) expect(D.breaksAvoid(ex, r[0].avoid)).not.toBeNull();
    for (const ex of ["Stationary bike", "Goblet squat", "Seated row", "Bench press", "Glute bridge"]) expect(D.breaksAvoid(ex, r[0].avoid)).toBeNull();
  });
  it("strips every breaking item from main work, warm-up and cool-down and reports it", () => {
    const s = {
      title: "Lower body and conditioning",
      activityKey: "strength",
      exercises: [{ name: "Goblet squat", exerciseKey: "goblet_squat" }, { name: "Box jump", exerciseKey: "box_jump" }, { name: "Bike intervals", exerciseKey: "bike" }],
      warmupItems: [{ name: "Jumping jacks", exerciseKey: "jumping_jack" }, { name: "Leg swings", exerciseKey: "leg_swing" }],
      cooldownItems: [{ name: "Quad stretch", exerciseKey: "quad_stretch" }],
      warmup: ["2 min jumping jacks", "Leg swings ×10"],
    };
    const out = D.enforceAvoid(s, r);
    expect(out.session.exercises.map((e: any) => e.name)).toEqual(["Goblet squat", "Bike intervals"]);
    expect(out.session.warmupItems.map((e: any) => e.name)).toEqual(["Leg swings"]);
    expect(out.session.warmup).toEqual(["Leg swings ×10"]);
    expect(out.removed.map((x: any) => x.name)).toEqual(["Box jump", "Jumping jacks"]);
    expect(out.sessionBreaks).toBeNull();
  });
  it("a session whose activity is avoided is flagged as a whole", () => {
    expect(D.enforceAvoid({ title: "Easy run", activityKey: "run", exercises: [] }, r).sessionBreaks).toBe("running");
  });
  it("no restrictions → unchanged", () => {
    const s = { exercises: [{ name: "Box jump" }] };
    expect(D.enforceAvoid(s, []).session).toBe(s);
  });
});

describe("doctor's warning signs in check-ins", () => {
  const signs = [{ text: "Knee becomes hot and swollen", itemId: "i5", from: "Dr. Rossi" }, { text: "Fever", itemId: "i7", from: "Dr. Rossi" }];
  it("matches on content words, raise-only SEEK_CARE_NOW, no 'you said' quote", () => {
    const f = doctorSignFlags("my knee is swollen and feels hot today", signs, 2026);
    expect(f).toEqual([expect.objectContaining({ ruleId: "careplan.i5", level: "SEEK_CARE_NOW", matched: [] })]);
    expect(doctorSignFlags("I have a fever since last night", signs)[0].ruleId).toBe("careplan.i7");
    expect(doctorSignFlags("knee is a bit stiff", signs)).toEqual([]);
    expect(doctorSignFlags("", signs)).toEqual([]);
  });
  it("withFlags only adds", () => {
    const existing = [{ ruleId: "a", level: "EMERGENCY" }];
    expect(withFlags(existing, [{ ruleId: "a", level: "SEEK_CARE_NOW" }, { ruleId: "b", level: "SEEK_CARE_NOW" }]).map((f: any) => f.ruleId)).toEqual(["a", "b"]);
  });
});

describe("follow-up date", () => {
  it("signedAt + inDays in their zone, never today or before", () => {
    expect(followUpDue(signedAt, 10, "2026-12-02", "America/New_York")).toBe("2026-12-11");
    expect(followUpDue(signedAt, 1, "2026-12-10", "America/New_York")).toBe("2026-12-11");
  });
});

describe("CarePlanService — patient-scoped", () => {
  it("list: consult looked up with the caller's id; not theirs → 404, nothing created", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(null);
    await expect(CarePlanService.list("p-2", "c-1")).rejects.toMatchObject({ status: 404 });
    expect(mockPrisma.consultRequest.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "c-1", patientId: "p-2" } }));
    expect(mockPrisma.carePlanAction.createMany).not.toHaveBeenCalled();
  });

  it("list: creates SUGGESTED rows for actionable items only, reads actions by patient", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce({ id: "c-1", patientId: "p-1", claimedById: "cl-1", record });
    mockPrisma.carePlanAction.findMany.mockResolvedValueOnce([{ itemId: "i3", status: "DISMISSED", doneAt: null, dismissedAt: new Date(), data: null }]);
    mockPrisma.patientSummary.findUnique.mockResolvedValueOnce({ id: "s-1", conditions: [], medications: [{ medication: { name: "ibuprofen" } }] });
    const r = await CarePlanService.list("p-1", "c-1");
    const rows = mockPrisma.carePlanAction.createMany.mock.calls[0][0];
    expect(rows.skipDuplicates).toBe(true);
    expect(rows.data.map((d: any) => d.itemId)).toEqual(["dx-0", "i1", "i2", "i3", "i4", "i6"]);
    expect(rows.data.every((d: any) => d.patientId === "p-1")).toBe(true);
    expect(mockPrisma.carePlanAction.findMany).toHaveBeenCalledWith({ where: { patientId: "p-1", recordId: "r-1" } });
    expect(r.steps.find((s: any) => s.itemId === "i3").status).toBe("DISMISSED");
    expect(r.steps.find((s: any) => s.itemId === "i6").alreadyOnRecord).toBe(true);
    expect(r.steps.find((s: any) => s.itemId === "i4").dueOn).toBe("2026-12-11");
    expect(r.warningSigns).toEqual([{ itemId: "i5", text: "Knee becomes hot and swollen" }]);
    expect(r.from).toBe("Dr. Rossi");
  });

  it("done on a diagnosis adds ONE condition to their own summary (never replaces the list)", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce({ id: "c-1", patientId: "p-1", record });
    mockPrisma.patientSummary.findUnique.mockResolvedValueOnce({ id: "s-1", conditions: [{ condition: { name: "Asthma" } }], medications: [] });
    mockPrisma.condition.upsert.mockResolvedValueOnce({ id: "cond-1" });
    mockPrisma.carePlanAction.upsert.mockImplementationOnce(async (a: any) => ({ ...a.create, patientId: "p-1" }));
    const s = await CarePlanService.act("p-1", "c-1", "dx-0", "done");
    expect(mockPrisma.patientSummary.findUnique.mock.calls[0][0].where).toEqual({ patientId: "p-1" });
    expect(mockPrisma.conditionSummary.create).toHaveBeenCalledWith({ data: { patientSummaryId: "s-1", conditionId: "cond-1" } });
    expect(s).toMatchObject({ itemId: "dx-0", status: "DONE", data: { addedToRecord: true } });
    expect(mockPrisma.carePlanAction.upsert.mock.calls[0][0].where).toEqual({ recordId_itemId: { recordId: "r-1", itemId: "dx-0" } });
  });

  it("'Not now' writes nothing outside the action row", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce({ id: "c-1", patientId: "p-1", record });
    mockPrisma.carePlanAction.upsert.mockImplementationOnce(async (a: any) => ({ ...a.create, patientId: "p-1" }));
    const s = await CarePlanService.act("p-1", "c-1", "i6", "dismiss");
    expect(s.status).toBe("DISMISSED");
    expect(mockPrisma.medication.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.medicationSummary.create).not.toHaveBeenCalled();
  });

  it("follow-up done stores its date; warning sign → 400; unknown item → 404; bad bookedOn → 400", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValue({ id: "c-1", patientId: "p-1", record });
    mockPrisma.carePlanAction.upsert.mockImplementation(async (a: any) => ({ ...a.create, patientId: "p-1" }));
    jest.useFakeTimers().setSystemTime(new Date("2026-12-02T12:00:00Z"));
    expect((await CarePlanService.act("p-1", "c-1", "i4", "done")).data).toEqual({ dueOn: "2026-12-11" });
    jest.useRealTimers();
    await expect(CarePlanService.act("p-1", "c-1", "i5", "done")).rejects.toMatchObject({ status: 400 });
    await expect(CarePlanService.act("p-1", "c-1", "nope", "done")).rejects.toMatchObject({ status: 404 });
    await expect(CarePlanService.act("p-1", "c-1", "i1", "done", { bookedOn: "next week" })).rejects.toMatchObject({ status: 400 });
    mockPrisma.consultRequest.findFirst.mockReset();
    mockPrisma.carePlanAction.upsert.mockReset();
  });
});

describe("active care: next steps row", () => {
  const consult = (over: any = {}) => ({ id: "c-1", status: "DONE", urgency: "ROUTINE", encounterId: null, createdAt: signedAt, claimedBy: { firstName: "Giulia", lastName: "Rossi" }, encounter: null, record: { signedAt, patientViewedAt: new Date() }, calls: [], _count: { messages: 0 }, ...over });
  const pending = [{ consultId: "c-1", from: "Dr. Rossi", signedAt, pending: 4 }];
  it("shows 'N next steps from Dr. X' once the summary was opened", () => {
    const a = buildActiveCare([consult()], [], new Date("2026-12-03"), pending);
    expect(a.items).toEqual([{ kind: "next_steps", consultId: "c-1", from: "Dr. Rossi", pending: 4, signedAt: signedAt.toISOString() }]);
  });
  it("after a booked specialist day: 'did you see them?' row, even with nothing else pending", () => {
    const a = buildActiveCare([], [], new Date("2026-12-20"), [{ ...pending[0], pending: 0, seenAsk: { itemId: "i1", specialty: "Orthopedics", bookedOn: "2026-12-18" } }]);
    expect(a.items).toEqual([{ kind: "specialist_seen", consultId: "c-1", itemId: "i1", specialty: "Orthopedics", bookedOn: "2026-12-18" }]);
  });
  it("not while the same visit's summary row is up, nor with nothing pending", () => {
    expect(buildActiveCare([consult({ record: { signedAt, patientViewedAt: null } })], [], new Date("2026-12-03"), pending).items.map((i: any) => i.kind)).toEqual(["summary"]);
    expect(buildActiveCare([], [], new Date("2026-12-03"), [{ ...pending[0], pending: 0 }]).items).toEqual([]);
  });
});
