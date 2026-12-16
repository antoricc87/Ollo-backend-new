/** "No doctor available" step A (Dec 16 2026): availability route, the honest wording, Ollie's note, the expired prompt. */
const mockPrisma: any = {
  patient: { findUnique: jest.fn() },
  carePlanAction: { findMany: jest.fn() },
  careTeamMember: { findFirst: jest.fn() },
};
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: mockPrisma }));
jest.mock("../../src/services/notifications/notifications.service", () => ({ sendNow: jest.fn() }));
// The real verifyToken checks a JWT + the token table; here: `Authorization: Bearer <patientId>` or 401.
jest.mock("../../src/utils/auth_token", () => ({
  verifyToken: (req: any, res: any, next: any) => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
    if (!m) return res.status(401).json({ message: "Unauthorized" });
    req.user = { id: m[1] };
    next();
  },
}));

import express from "express";
import type { AddressInfo } from "net";
import { createHmac } from "crypto";
import ConsultsRoutes from "../../src/services/consults/consults.routes";
import { availabilityWords, clearAvailabilityCache, waitsOvernight, whenWords } from "../../src/services/seam/phase1/availability";
import { availabilityNote, doctorOffer } from "../../src/services/agent/agent.service";
import { buildSystemPrompt } from "../../src/services/agent/prompt/system";

const SECRET = "s".repeat(40);
const realFetch = global.fetch;
let base = "";
let server: any;
let cs: jest.Mock;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  new ConsultsRoutes(app).appRoutes();
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

beforeEach(() => {
  jest.clearAllMocks();
  clearAvailabilityCache();
  process.env.CLINICIAN_SERVICE_URL = "http://cs.test";
  process.env.SEAM_WEBHOOK_SECRET = SECRET;
  mockPrisma.patient.findUnique.mockResolvedValue({ state: "NY", timeZone: "America/New_York" });
  mockPrisma.carePlanAction.findMany.mockResolvedValue([]);
  mockPrisma.careTeamMember.findFirst.mockResolvedValue({ clinician: { externalId: "doc-ext" } });
  cs = jest.fn(async () => new Response(JSON.stringify({ data: { state: "now", typicalWaitMin: 7, nextOpenAt: null, routineReplyBy: "2026-12-16T15:07:00.000Z", measured: true } }), { status: 200 }));
  // Only calls to the clinician service are faked; the test's own calls to the app go through.
  global.fetch = (async (url: any, init: any) => (String(url).startsWith("http://cs.test") ? cs(url, init) : realFetch(url, init))) as any;
});
afterEach(() => { global.fetch = realFetch; });

const get = (q = "", auth: string | null = "Bearer p-1") => realFetch(`${base}/api/consults/availability${q}`, { headers: auth ? { Authorization: auth } : {} });

describe("GET /api/consults/availability", () => {
  it("needs the patient's token", async () => {
    expect((await get("", null)).status).toBe(401);
    expect(cs).not.toHaveBeenCalled();
  });

  it("asks the clinician service, signed, with no patient identifier — scoped to the caller", async () => {
    const r = await get();
    expect(r.status).toBe(200);
    const j: any = await r.json();
    expect(j.result).toMatchObject({ state: "now", typicalWaitMin: 7, canBook: true, sameDayOptions: false });
    expect(j.result.line).toBe("A doctor usually replies within ~7 min. If it gets worse, call 911.");
    expect(mockPrisma.patient.findUnique.mock.calls.every((c: any) => c[0].where.id === "p-1")).toBe(true);
    expect(mockPrisma.careTeamMember.findFirst.mock.calls[0][0].where.patientId).toBe("p-1");
    const [url, init] = cs.mock.calls[0];
    expect(url).toBe("http://cs.test/api/seam-query/availability");
    expect(JSON.parse(init.body)).toEqual({ patientState: "NY", preferredClinicianExternalId: "doc-ext" });
    expect(init.body).not.toContain("p-1");
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]+)$/.exec(init.headers["X-Seam-Signature"])!;
    expect(v1).toBe(createHmac("sha256", SECRET).update(`${t}.${init.body}`).digest("hex"));
  });

  it("cached for 60 s per (state, preferred doctor)", async () => {
    await get();
    await get("", "Bearer p-2");
    expect(cs).toHaveBeenCalledTimes(1);
  });

  it("clinician service down → unknown, and the wording promises nothing", async () => {
    cs.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    const j: any = await (await get()).json();
    expect(j.result.state).toBe("unknown");
    expect(j.result.line).not.toMatch(/\d+ ?min|back at|reply by/i);
    expect(j.result.line).toMatch(/call 911/);
    expect(j.result.sameDayOptions).toBe(false);
  });

  it("not configured → unknown without a call", async () => {
    delete process.env.CLINICIAN_SERVICE_URL;
    expect(((await (await get()).json()) as any).result.state).toBe("unknown");
    expect(cs).not.toHaveBeenCalled();
  });

  it("same-day with nobody → the options instead of a request", async () => {
    cs.mockResolvedValueOnce(new Response(JSON.stringify({ data: { state: "none", typicalWaitMin: null, nextOpenAt: null, routineReplyBy: null } }), { status: 200 }));
    const j: any = await (await get("?urgency=URGENT")).json();
    expect(j.result).toMatchObject({ state: "none", sameDayOptions: true });
    expect(j.result.line).toMatch(/urgent care/);
  });
});

describe("wording by state", () => {
  const tz = "America/New_York";
  const now = new Date("2026-12-16T02:00:00Z"); // 21:00 in New York
  const later = { state: "later" as const, typicalWaitMin: null, nextOpenAt: "2026-12-16T13:00:00Z", routineReplyBy: "2026-12-16T15:00:00Z" };
  it("now", () => {
    expect(availabilityWords({ state: "now", typicalWaitMin: 12, nextOpenAt: null, routineReplyBy: null }, "ROUTINE", tz, now).line).toBe("A doctor usually replies within ~12 min. If it gets worse, call 911.");
  });
  it("later, routine: back at HH:MM, leave it or book", () => {
    expect(availabilityWords(later, "ROUTINE", tz, now).line).toBe("Doctors are back at tomorrow at 08:00. You can leave it now and get a reply then, or book a slot. If it gets worse, call 911.");
    expect(availabilityWords(later, "ROUTINE", tz, now, false).line).not.toMatch(/book/);
  });
  it("later or none, same-day: the options at once", () => {
    expect(availabilityWords(later, "URGENT", tz, now)).toMatchObject({ sameDayOptions: true });
    expect(availabilityWords({ ...later, state: "none", nextOpenAt: null }, "URGENT", tz, now).line).toMatch(/urgent care.*call 911/);
  });
  it("every state keeps the 911 line", () => {
    for (const state of ["now", "later", "none", "unknown"] as const)
      for (const u of ["URGENT", "ROUTINE"] as const) expect(availabilityWords({ ...later, state }, u, tz, now).line).toMatch(/If it gets worse, call 911\.$/);
  });
  it("same-day vs other days, in the patient's zone", () => {
    expect(whenWords("2026-12-16T01:30:00Z", tz, now)).toBe("20:30");
    expect(whenWords("2026-12-18T14:00:00Z", tz, now)).toBe("Fri at 09:00");
  });
  it("an overnight routine wait is detected (Ollie asks if anything changed)", () => {
    expect(waitsOvernight(later, tz, now)).toBe(true);
    expect(waitsOvernight({ ...later, state: "now", routineReplyBy: "2026-12-16T02:10:00Z" }, tz, now)).toBe(false);
  });
});

describe("Ollie", () => {
  it("finds the doctor offer: escalation → same-day, assessment by next step", () => {
    const esc = { type: "checkin_escalation", title: "x", data: { canAskDoctor: true } };
    expect(doctorOffer([esc as any])).toMatchObject({ urgency: "URGENT" });
    expect(doctorOffer([{ type: "checkin_assessment", title: "x", data: { nextStep: { kind: "BOOK_OLLO_DOCTOR" } } } as any])).toMatchObject({ urgency: "ROUTINE" });
    expect(doctorOffer([{ type: "checkin_assessment", title: "x", data: { nextStep: { kind: "SELF_CARE" } } } as any])).toBeNull();
    expect(doctorOffer([{ type: "checkin_escalation", title: "x", data: { canAskDoctor: false } } as any])).toBeNull();
  });
  it("the note: exact wording; no doctor button when same-day has nobody; no time when unknown", () => {
    expect(availabilityNote({ state: "now", line: "A doctor usually replies within ~7 min. If it gets worse, call 911.", sameDayOptions: false })).toContain('"A doctor usually replies within ~7 min.');
    expect(availabilityNote({ state: "none", line: "L", sameDayOptions: true })).toMatch(/does NOT offer one/);
    expect(availabilityNote({ state: "unknown", line: "L", sameDayOptions: false })).toMatch(/promise no reply time/);
  });
  it("an expired request is in the prompt and never 'a doctor has it'", () => {
    const p = buildSystemPrompt({ packs: [], snapshotText: "", doctor: [{ about: "Headache", doctor: null, status: "expired", urgency: "URGENT" }] } as any);
    expect(p).toMatch(/no Ollo doctor took in time/);
    expect(p).toMatch(/urgent care clinic today/);
    expect(p).not.toMatch(/waiting for one to pick it up/);
  });
});
