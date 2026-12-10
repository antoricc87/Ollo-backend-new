const mockPrisma: any = {
  consultRequest: { findFirst: jest.fn() },
  patient: { findUnique: jest.fn() },
  clinician: { findMany: jest.fn() },
};
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: mockPrisma }));

const { specialtyFor, SPECIALTIES } = require("../../src/services/careplan/specialists/taxonomy");
const N = require("../../src/services/careplan/specialists/nppes.client");
const { CarePlanService, byPracticeZip } = require("../../src/services/careplan/carePlan.service");

const result = (npi: string, zip = "100012861", over: any = {}) => ({
  number: npi,
  basic: { first_name: "JANE", last_name: "DOE", credential: "M.D.", name_prefix: "Dr." },
  addresses: [
    { address_purpose: "MAILING", address_1: "PO BOX 1", city: "NEW YORK", state: "NY", postal_code: "10003" },
    { address_purpose: "LOCATION", address_1: "360 W 31ST ST", address_2: "FL 3", city: "NEW YORK", state: "NY", postal_code: zip, telephone_number: "646-555-0100" },
  ],
  taxonomies: [{ desc: "Orthopaedic Surgery", primary: true }],
  ...over,
});
const okFetch = (results: any[]) => jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ result_count: results.length, results }) });

beforeEach(() => {
  jest.clearAllMocks();
  N.clearRegistryCache();
});

describe("specialty → NPPES taxonomy", () => {
  it.each([
    ["Orthopedics", "Orthopaedic Surgery"],
    ["orthopaedic surgery", "Orthopaedic Surgery"],
    ["Ortho", "Orthopaedic Surgery"],
    ["Cardiology", "Cardiovascular Disease"],
    ["ENT", "Otolaryngology"],
    ["Physical therapy", "Physical Therapist"],
    ["OB/GYN", "Obstetrics & Gynecology"],
    ["Referral to dermatology clinic", "Dermatology"],
    ["Endocrinology", "Endocrinology, Diabetes & Metabolism"],
  ])("%s → %s", (written, taxonomy) => expect(specialtyFor(written)?.taxonomy).toBe(taxonomy));
  it("unknown or empty → null (never guessed)", () => {
    expect(specialtyFor("Astrology")).toBeNull();
    expect(specialtyFor("")).toBeNull();
    expect(specialtyFor(null)).toBeNull();
  });
  it("aliases are unique across specialties", () => {
    const all = SPECIALTIES.flatMap((s: any) => s.aliases.map((a: string) => a.toLowerCase()));
    expect(new Set(all).size).toBe(all.length);
  });
});

describe("NPPES client", () => {
  it("sends ONLY version, type, taxonomy, location and limit", async () => {
    const fetch = okFetch([result("1")]);
    await N.searchRegistry({ taxonomy: "Orthopaedic Surgery", postalCode: "10001" }, { fetch });
    const url = new URL(fetch.mock.calls[0][0]);
    expect(url.origin + url.pathname).toBe("https://npiregistry.cms.hhs.gov/api/");
    expect([...url.searchParams.keys()].sort()).toEqual(["enumeration_type", "limit", "postal_code", "taxonomy_description", "version"]);
    expect(url.searchParams.get("version")).toBe("2.1");
    expect(fetch.mock.calls[0][1].signal).toBeDefined();
  });
  it("maps the practice LOCATION address; drops results without one; dedupes by NPI", async () => {
    const fetch = okFetch([result("1"), result("1"), { number: "2", basic: {}, addresses: [{ address_purpose: "MAILING" }] }]);
    const out = await N.searchRegistry({ taxonomy: "X", state: "NY" }, { fetch });
    expect(out).toEqual([{ npi: "1", name: "Dr. Jane Doe", credential: "MD", specialty: "Orthopaedic Surgery", address: "360 W 31st St, Fl 3", city: "New York", state: "NY", zip: "10001", phone: "646-555-0100" }]);
  });
  it("caches briefly per query", async () => {
    let t = 0;
    const fetch = okFetch([result("1")]);
    await N.searchRegistry({ taxonomy: "X", state: "NY" }, { fetch, now: () => t });
    await N.searchRegistry({ taxonomy: "X", state: "NY" }, { fetch, now: () => t });
    expect(fetch).toHaveBeenCalledTimes(1);
    t = N.CACHE_MS + 1;
    await N.searchRegistry({ taxonomy: "X", state: "NY" }, { fetch, now: () => t });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("down, timing out, or an API error → RegistryUnavailable", async () => {
    await expect(N.searchRegistry({ taxonomy: "X", state: "NY" }, { fetch: jest.fn().mockRejectedValue(Object.assign(new Error("t"), { name: "TimeoutError" })) })).rejects.toBeInstanceOf(N.RegistryUnavailable);
    await expect(N.searchRegistry({ taxonomy: "Y", state: "NY" }, { fetch: jest.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({}) }) })).rejects.toBeInstanceOf(N.RegistryUnavailable);
    await expect(N.searchRegistry({ taxonomy: "Z", state: "NY" }, { fetch: jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ Errors: [{ description: "bad" }] }) }) })).rejects.toBeInstanceOf(N.RegistryUnavailable);
  });
});

describe("practice-ZIP order", () => {
  it("that ZIP, then its area, then the rest (stable)", () => {
    const xs = [{ npi: "a", zip: "11201" }, { npi: "b", zip: "10003" }, { npi: "c", zip: "10001" }, { npi: "d", zip: "10001" }];
    expect(byPracticeZip(xs, "10001").map((x: any) => x.npi)).toEqual(["c", "d", "b", "a"]);
  });
});

describe("specialists for a referral", () => {
  const record = { id: "r-1", consultId: "c-1", clinicianName: "Giulia Rossi", signedAt: new Date(), diagnoses: [], carePlan: [{ id: "i1", type: "REFERRAL", specialty: "Orthopedics", urgency: "routine", reason: "Knee pain" }, { id: "i2", type: "WARNING_SIGN", text: "x" }] };
  const patient = { id: "p-1", firstName: "Ada", lastName: "Lovelace", dob: new Date("1990-01-01"), email: "ada@example.com", state: "NY" };
  beforeEach(() => {
    mockPrisma.consultRequest.findFirst.mockResolvedValue({ id: "c-1", patientId: "p-1", claimedById: "cl-1", record });
    mockPrisma.patient.findUnique.mockResolvedValue({ state: patient.state });
    mockPrisma.clinician.findMany.mockResolvedValue([
      { id: "cl-5", firstName: "Marco", lastName: "Ferri", specialty: "Orthopaedic surgery", clinicName: "Ollo", city: null, state: "NY" },
      { id: "cl-6", firstName: "Ann", lastName: "Lee", specialty: "Cardiology", clinicName: null, city: null, state: null },
    ]);
  });

  it("scoped to the caller's consult; Ollo clinicians of that specialty first; registry gets taxonomy + ZIP only", async () => {
    const search = jest.fn().mockResolvedValueOnce([{ npi: "1", zip: "10001" }]).mockResolvedValueOnce([{ npi: "1", zip: "10001" }, { npi: "2", zip: "10002" }]);
    const r = await CarePlanService.specialists("p-1", "c-1", "i1", { zip: "10001" }, { search });
    expect(mockPrisma.consultRequest.findFirst.mock.calls[0][0].where).toEqual({ id: "c-1", patientId: "p-1" });
    expect(r.ollo.map((c: any) => c.id)).toEqual(["cl-5"]);
    expect(search.mock.calls).toEqual([[{ taxonomy: "Orthopaedic Surgery", postalCode: "10001", limit: 50 }], [{ taxonomy: "Orthopaedic Surgery", postalCode: "100*", limit: 50 }]]);
    expect(r.registry.map((x: any) => x.npi)).toEqual(["1", "2"]);
    // Nothing about the patient leaves: no name, DOB, email or id in what the registry is given.
    const sent = JSON.stringify(search.mock.calls);
    for (const v of ["Ada", "Lovelace", "1990", "ada@example.com", "p-1", "c-1", "Knee"]) expect(sent).not.toContain(v);
  });
  it("no ZIP → their state", async () => {
    const search = jest.fn().mockResolvedValue(Array.from({ length: 9 }, (_, i) => ({ npi: String(i) })));
    await CarePlanService.specialists("p-1", "c-1", "i1", {}, { search });
    expect(search).toHaveBeenCalledWith({ taxonomy: "Orthopaedic Surgery", state: "NY", limit: 50 });
  });
  it("registry down → the Ollo list and a status, never an error", async () => {
    const search = jest.fn().mockRejectedValue(new N.RegistryUnavailable("down"));
    const r = await CarePlanService.specialists("p-1", "c-1", "i1", { zip: "10001" }, { search });
    expect(r.registryStatus).toBe("unavailable");
    expect(r.ollo).toHaveLength(1);
  });
  it("bad ZIP → 400; not a referral → 404; not theirs → 404", async () => {
    await expect(CarePlanService.specialists("p-1", "c-1", "i1", { zip: "1000" })).rejects.toMatchObject({ status: 400 });
    await expect(CarePlanService.specialists("p-1", "c-1", "i2", {})).rejects.toMatchObject({ status: 404 });
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(null);
    await expect(CarePlanService.specialists("p-2", "c-1", "i1", {})).rejects.toMatchObject({ status: 404 });
  });
});
