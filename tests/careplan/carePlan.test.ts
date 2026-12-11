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
  serviceBooking: { findFirst: jest.fn() },
};
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: mockPrisma }));
jest.mock("../../src/services/insurance/model/insurance.model", () => ({ __esModule: true, default: { get: jest.fn().mockResolvedValue(null) } }));
jest.mock("../../src/services/notifications/notifications.service", () => ({ sendNow: jest.fn(), queueNotification: jest.fn() }));

const D = require("../../src/services/careplan/carePlan.domain");
const { CarePlanService, stepItemsOf, followUpDue, openTodosOf } = require("../../src/services/careplan/carePlan.service");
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
    // Fixed clock: the follow-up day is never before tomorrow.
    jest.useFakeTimers().setSystemTime(new Date("2026-12-02T12:00:00Z"));
    const r = await CarePlanService.list("p-1", "c-1");
    jest.useRealTimers();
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

describe("active care: one row per visit (Dec 11 2026)", () => {
  const consult = (over: any = {}) => ({ id: "c-1", status: "DONE", urgency: "ROUTINE", encounterId: null, createdAt: signedAt, claimedBy: { firstName: "Giulia", lastName: "Rossi" }, encounter: null, record: { signedAt, patientViewedAt: new Date() }, calls: [], _count: { messages: 0 }, ...over });
  const row = { consultId: "c-1", from: "Dr. Rossi", signedAt, setUp: true, todo: null, sameDay: null };
  it("'Set up your plan' until set up — it replaces the visit's 'summary is ready' row", () => {
    expect(buildActiveCare([consult()], [], new Date("2026-12-03"), [{ ...row, setUp: false }]).items).toEqual([{ kind: "plan_setup", consultId: "c-1", from: "Dr. Rossi", signedAt: signedAt.toISOString() }]);
    expect(buildActiveCare([consult({ record: { signedAt, patientViewedAt: null } })], [], new Date("2026-12-03"), [{ ...row, setUp: false }]).items.map((i: any) => i.kind)).toEqual(["plan_setup"]);
  });
  it("after set-up, the first open to-do; with nothing open, nothing", () => {
    expect(buildActiveCare([], [], new Date("2026-12-03"), [{ ...row, todo: "See an orthopedist · Find one near you" }]).items).toEqual([{ kind: "todo", consultId: "c-1", from: "Dr. Rossi", line: "See an orthopedist · Find one near you", signedAt: signedAt.toISOString() }]);
    expect(buildActiveCare([], [], new Date("2026-12-03"), [row]).items).toEqual([]);
  });
  it("same day: 'seen today' ranks above everything, even a ringing call, and replaces the set-up row", () => {
    const call = consult({ id: "c-2", status: "IN_VISIT", calls: [{ id: "k", state: "ACTIVE", createdAt: new Date("2026-12-03") }] });
    const a = buildActiveCare([call], [], new Date("2026-12-03"), [{ ...row, setUp: false, sameDay: { specialty: "Orthopedics", place: "emergency" } }]);
    expect(a.items.map((i: any) => i.kind)).toEqual(["seen_today", "call"]);
    expect(a.items[0]).toMatchObject({ from: "Dr. Rossi", place: "emergency" });
  });
  it("while one visit wants them seen today, no other visit's to-do row competes with it", () => {
    const a = buildActiveCare([], [], new Date("2026-12-03"), [{ ...row, sameDay: { specialty: "Emergency", place: "emergency" }, todo: "See an orthopedist · Find one near you" }, { ...row, consultId: "c-9", todo: "Get your blood tests · Book a blood draw" }]);
    expect(a.items.map((i: any) => i.kind)).toEqual(["seen_today"]);
  });
  it("after a booked specialist day: 'did you see them?' row", () => {
    const a = buildActiveCare([], [], new Date("2026-12-20"), [{ ...row, seenAsk: { itemId: "i1", specialty: "Orthopedics", bookedOn: "2026-12-18" } }]);
    expect(a.items).toEqual([{ kind: "specialist_seen", consultId: "c-1", itemId: "i1", specialty: "Orthopedics", bookedOn: "2026-12-18" }]);
  });
});

describe("after-visit groups and the lab catalog (Dec 11 2026)", () => {
  const septic = [
    { id: "r", type: "REFERRAL", specialty: "Orthopedics", urgency: "same_day", place: "emergency", reason: "Suspected septic knee" },
    { id: "m-iv", type: "MEDICATION", name: "IV antibiotics", dose: null, frequency: null, duration: null, notes: null, setting: "clinic" },
    { id: "m-home", type: "MEDICATION", name: "Ibuprofen", dose: "400 mg", frequency: null, duration: null, notes: null, setting: "home" },
    { id: "m-rx", type: "MEDICATION", name: "Cefalexin", dose: null, frequency: null, duration: null, notes: null, setting: "pickup" },
    { id: "m-old", type: "MEDICATION", name: "Antibiotics", dose: null, frequency: null, duration: null, notes: null },
    { id: "t-asp", type: "TEST", kind: "other", name: "Joint aspiration", reason: null, forReferralId: "r" },
    { id: "t-cbc", type: "TEST", kind: "lab", name: "CBC", reason: null, forReferralId: null },
  ];
  const items = D.itemsOf(septic);
  const g = (id: string) => D.groupOf(items.find((i: any) => i.id === id), items);
  it("seam #16 accepts setting / same_day / place / forReferralId; older items read as null", () => {
    expect(items).toHaveLength(7);
    expect(items.find((i: any) => i.id === "m-old").setting).toBeNull();
    expect(D.itemsOf([{ id: "x", type: "TEST", kind: "lab", name: "CBC", reason: null }])[0].forReferralId).toBeNull();
  });
  it("a clinic medication is NEVER a plan row; only home ones are; pickup and unset are info", () => {
    expect(g("m-iv")).toBe("today");
    expect(g("m-home")).toBe("plan");
    expect(g("m-rx")).toBe("info");
    expect(g("m-old")).toBe("info");
    expect(D.groupOf({ type: "MEDICATION", setting: "clinic" }, [])).toBe("info");
    expect(g("r")).toBe("today");
    expect(g("t-asp")).toBe("today");
    expect(g("t-cbc")).toBe("later");
  });
  it("same day: the other to-dos wait under 'later'; without a same-day referral they are to-dos", () => {
    const withOrtho = D.itemsOf([...septic, { id: "r2", type: "REFERRAL", specialty: "Orthopedics", urgency: "soon", place: null, reason: "x" }, { id: "t-mri", type: "TEST", kind: "imaging", name: "MRI", reason: null, forReferralId: "r2" }]);
    const gg = (id: string, xs: any[]) => D.groupOf(xs.find((i: any) => i.id === id), xs);
    expect(["r", "t-asp", "r2", "t-mri", "t-cbc"].map((id) => gg(id, withOrtho))).toEqual(["today", "today", "later", "later", "later"]);
    const routine = withOrtho.filter((i: any) => i.id !== "r").map((i: any) => (i.forReferralId === "r" ? { ...i, forReferralId: null } : i));
    expect(["r2", "t-mri", "t-cbc", "t-asp"].map((id) => gg(id, routine))).toEqual(["todo", "todo", "todo", "todo"]);
    // Ollie still asks about them afterwards.
    expect(openTodosOf(withOrtho, new Set(["r", "t-asp"]))).toContain("see the orthopedist");
  });
  it("seam #16 carries accepted plain words for tests and medications; absent = null", () => {
    const xs = D.itemsOf([{ id: "t", type: "TEST", kind: "other", name: "Joint aspiration", reason: null, patientText: "They'll take a small sample of fluid from your knee." }, { id: "m", type: "MEDICATION", name: "IV antibiotics", setting: "clinic" }]);
    expect(xs.map((i: any) => i.patientText)).toEqual(["They'll take a small sample of fluid from your knee.", null]);
  });
  it("lab names map to bookable keys conservatively (plain CRP and ESR stay 'bring the order')", () => {
    expect(["CBC", "Complete blood count", "CBC with differential", "CMP", "Lipid panel", "HbA1c", "TSH", "hs-CRP", "Uric acid"].map(D.labKeyFor)).toEqual(["cbc", "cbc", "cbc", "metabolic_panel", "lipid_panel", "hba1c_glucose", "tsh", "hscrp", "uric_acid"]);
    expect(["CRP", "C-reactive protein", "ESR", "Blood cultures", "Synovial fluid culture"].map(D.labKeyFor)).toEqual([null, null, null, null, null]);
  });
  it("open to-dos for Ollie's follow-up, in the patient's words", () => {
    const routine = D.itemsOf([{ ...septic[0], urgency: "routine", place: null }, { id: "t-mri", type: "TEST", kind: "imaging", name: "MRI of the right knee", reason: null, forReferralId: "r" }, septic[6]]);
    expect(openTodosOf(routine, new Set())).toEqual(["see the orthopedist", "get your blood tests"]);
    expect(openTodosOf(routine, new Set(["r", "t-cbc"]))).toEqual([]);
  });
});

describe("provisional diagnoses are never offered as a condition (Dec 11 2026)", () => {
  it("reads suspected / possible / likely / ? / rule out / r/o wording; an explicit flag wins", () => {
    for (const t of ["Suspected septic arthritis of the right knee, likely bacterial in origin", "Possible meniscus tear", "Septic arthritis?", "Rule out DVT", "r/o appendicitis", "Probable migraine"]) expect(D.isProvisionalText(t)).toBe(true);
    for (const t of ["Hypertension", "Patellofemoral pain syndrome, right knee", "Gastroenteritis"]) expect(D.isProvisionalText(t)).toBe(false);
    expect(D.isProvisional({ text: "Suspected gout", provisional: false })).toBe(false);
    expect(D.isProvisional({ text: "Gout", provisional: true })).toBe(true);
    expect(D.isProvisional({ text: "Suspected gout", provisional: null })).toBe(true);
  });
  it("a provisional diagnosis is not a step (ids keep their position); seam #16 accepts the flag", () => {
    const steps = stepItemsOf([{ text: "Suspected septic arthritis" }, { text: "Hypertension", provisional: false }, { text: "Gout", provisional: true }], []);
    expect(steps.map((s: any) => s.id)).toEqual(["dx-1"]);
    const p = consultRecordSchema.parse({ visitExternalId: "v", clinicianName: "G R", signedAt: "2026-12-01T15:00:00.000Z", diagnoses: [{ text: "x", provisional: true }, { text: "y" }], afterVisitSummary: "a", soapNote: "s" });
    expect(p.diagnoses.map((d: any) => d.provisional)).toEqual([true, null]);
  });
  it("'Set this up' refuses a provisional diagnosis (not a step → 404, nothing written)", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValue({ id: "c-1", patientId: "p-1", claimedById: "cl-1", record: { ...record, diagnoses: [{ text: "Suspected septic arthritis", code: null, primary: true }] } });
    mockPrisma.carePlanAction.findMany.mockResolvedValue([]);
    await expect(CarePlanService.apply("p-1", "c-1", ["dx-0"])).rejects.toMatchObject({ status: 404 });
    expect(mockPrisma.carePlanAction.upsert).not.toHaveBeenCalled();
    mockPrisma.consultRequest.findFirst.mockReset();
    mockPrisma.carePlanAction.findMany.mockReset();
  });
});

describe("'Set this up' — one confirmation for the ticked rows (Dec 11 2026)", () => {
  const rec = { ...record, carePlan: [...plan.map((i) => (i.type === "MEDICATION" ? { ...i, setting: "home" } : i)), { id: "m-iv", type: "MEDICATION", name: "IV antibiotics", dose: null, frequency: null, duration: null, notes: null, setting: "clinic" }] };
  beforeEach(() => {
    mockPrisma.consultRequest.findFirst.mockResolvedValue({ id: "c-1", patientId: "p-1", claimedById: "cl-1", record: rec });
    mockPrisma.carePlanAction.upsert.mockImplementation(async (a: any) => ({ ...a.create, patientId: "p-1" }));
    mockPrisma.carePlanAction.findMany.mockResolvedValue([]);
    mockPrisma.patientSummary.findUnique.mockResolvedValue({ id: "s-1", conditions: [], medications: [] });
    mockPrisma.condition.upsert.mockResolvedValue({ id: "cond-1" });
    mockPrisma.medication.upsert.mockResolvedValue({ id: "med-1" });
  });
  afterEach(() => {
    mockPrisma.consultRequest.findFirst.mockReset();
    mockPrisma.carePlanAction.upsert.mockReset();
    mockPrisma.carePlanAction.findMany.mockReset();
  });
  it("is patient-scoped: someone else's consult → 404, nothing written", async () => {
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(null);
    await expect(CarePlanService.apply("p-2", "c-1", ["dx-0"])).rejects.toMatchObject({ status: 404 });
    expect(mockPrisma.consultRequest.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "c-1", patientId: "p-2" } }));
    expect(mockPrisma.carePlanAction.upsert).not.toHaveBeenCalled();
  });
  it("refuses a clinic medication, a referral or a test before writing anything", async () => {
    for (const id of ["m-iv", "i1"]) {
      await expect(CarePlanService.apply("p-1", "c-1", ["dx-0", id])).rejects.toMatchObject({ status: 400 });
    }
    await expect(CarePlanService.apply("p-1", "c-1", ["nope"])).rejects.toMatchObject({ status: 404 });
    expect(mockPrisma.carePlanAction.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.conditionSummary.create).not.toHaveBeenCalled();
  });
  it("applies the ticked rows through the done path, leaves the rest SUGGESTED, records the set-up", async () => {
    await CarePlanService.apply("p-1", "c-1", ["dx-0", "i6", "i4"]);
    const done = mockPrisma.carePlanAction.upsert.mock.calls.map((c: any) => c[0].where.recordId_itemId.itemId);
    expect(done).toEqual(["dx-0", "i6", "i4", "plan-setup"]);
    expect(mockPrisma.conditionSummary.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.medicationSummary.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.carePlanAction.upsert.mock.calls.every((c: any) => c[0].create.patientId === "p-1")).toBe(true);
  });
  it("is idempotent: rows already DONE are not applied again", async () => {
    mockPrisma.carePlanAction.findMany.mockResolvedValueOnce([{ itemId: "dx-0" }, { itemId: "i6" }]);
    await CarePlanService.apply("p-1", "c-1", ["dx-0", "i6", "dx-0"]);
    expect(mockPrisma.carePlanAction.findMany.mock.calls[0][0].where).toMatchObject({ patientId: "p-1", recordId: "r-1", status: "DONE" });
    expect(mockPrisma.carePlanAction.upsert.mock.calls.map((c: any) => c[0].where.recordId_itemId.itemId)).toEqual(["plan-setup"]);
    expect(mockPrisma.conditionSummary.create).not.toHaveBeenCalled();
  });
  it("a lab booked in the app marks only tests its booking covers; another patient's booking → 404", async () => {
    const labRec = { ...record, carePlan: [{ id: "t-cbc", type: "TEST", kind: "lab", name: "CBC", reason: null }, { id: "t-crp", type: "TEST", kind: "lab", name: "CRP", reason: null }] };
    mockPrisma.consultRequest.findFirst.mockResolvedValue({ id: "c-1", patientId: "p-1", record: labRec });
    mockPrisma.serviceBooking.findFirst.mockResolvedValueOnce(null);
    await expect(CarePlanService.booked("p-1", "c-1", "b-x", ["t-cbc"])).rejects.toMatchObject({ status: 404 });
    expect(mockPrisma.serviceBooking.findFirst.mock.calls[0][0].where).toEqual({ id: "b-x", patientId: "p-1", status: "confirmed" });
    mockPrisma.serviceBooking.findFirst.mockResolvedValueOnce({ id: "b-1", itemKeys: ["cbc"], startsAt: new Date("2026-12-14T14:00:00Z") });
    expect(await CarePlanService.booked("p-1", "c-1", "b-1", ["t-cbc", "t-crp"])).toEqual({ marked: ["t-cbc"] });
  });
});
