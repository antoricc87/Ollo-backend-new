/**
 * The meal check (Nov 28 2026): when it is due, what the card says, and how
 * the outbox delivers it — as a Live Activity push-to-start, never as a
 * plain notification.
 */
const mockPrisma = {
  notification: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
  device: { findMany: jest.fn(), update: jest.fn() },
  liveActivityToken: { findMany: jest.fn(), update: jest.fn() },
  patient: { findUnique: jest.fn(async () => ({ timeZone: "America/New_York" })) },
};
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: mockPrisma }));

const svc = require("../../src/services/notifications/notifications.service");
const { decideMealCheck, mealCheckContent, mealCheckStartPayload, slotDueAt } = require("../../src/services/notifications/mealCheck.content");

describe("decideMealCheck", () => {
  const base = { enabled: true, quiet: false, loggedSlots: [] as string[] };

  it("runs breakfast at 10, lunch at 14, dinner at 20 and nothing else", () => {
    expect(slotDueAt(10)).toBe("BREAKFAST");
    expect(slotDueAt(14)).toBe("LUNCH");
    expect(slotDueAt(20)).toBe("DINNER");
    expect(slotDueAt(9)).toBeNull();
    expect(decideMealCheck({ ...base, localHour: 11 })).toEqual({ due: false, reason: "no check this hour" });
  });

  it("is due when that meal has nothing logged", () => {
    expect(decideMealCheck({ ...base, localHour: 10, loggedSlots: ["SNACK"] })).toEqual({ due: true, slot: "BREAKFAST" });
  });

  it("stays quiet when the meal is logged, when turned off, or in quiet hours", () => {
    expect(decideMealCheck({ ...base, localHour: 14, loggedSlots: ["LUNCH"] })).toEqual({ due: false, reason: "lunch already logged" });
    expect(decideMealCheck({ ...base, localHour: 20, enabled: false })).toEqual({ due: false, reason: "turned off" });
    expect(decideMealCheck({ ...base, localHour: 20, quiet: true })).toEqual({ due: false, reason: "quiet hours" });
  });
});

describe("mealCheckContent", () => {
  it("never names the dish on the lock screen", () => {
    expect(mealCheckContent("BREAKFAST", { id: "fav1" })).toEqual({ title: "Breakfast?", body: "Your usual breakfast", data: { slot: "BREAKFAST", favoriteId: "fav1" } });
  });

  it("without a saved usual it only asks what they had", () => {
    expect(mealCheckContent("DINNER", null)).toEqual({ title: "Dinner?", body: "Tell Ollie what you had", data: { slot: "DINNER", favoriteId: null } });
  });
});

describe("mealCheckStartPayload", () => {
  it("starts the app's VoiceLogAttributes card in the ask phase, with an alert and a stale date", () => {
    const p = mealCheckStartPayload({ title: "Lunch?", body: "Your usual lunch", data: { slot: "LUNCH", favoriteId: "fav2" } }, 1_000);
    expect(p.aps).toMatchObject({
      timestamp: 1_000,
      event: "start",
      "attributes-type": "VoiceLogAttributes",
      attributes: { source: "meal check", meal: "LUNCH", favoriteId: "fav2" },
      "content-state": { phase: "ask", title: "Lunch?", detail: "Your usual lunch" },
      "stale-date": 1_000 + 7200,
      alert: { title: "Lunch?", body: "Your usual lunch" },
    });
  });

  it("leaves favoriteId out when there is no usual (the Swift field is optional)", () => {
    const p = mealCheckStartPayload({ title: "Dinner?", body: "Tell Ollie what you had", data: { slot: "DINNER", favoriteId: null } }, 1);
    expect(p.aps.attributes).toEqual({ source: "meal check", meal: "DINNER" });
  });
});

describe("delivering a meal check", () => {
  const row = { id: "n1", userId: "u1", kind: "meal_check", title: "Breakfast?", body: "Your usual breakfast", route: null, threadId: null, dedupeKey: "meal_check:BREAKFAST", status: "queued", data: { slot: "BREAKFAST", favoriteId: "fav1" } };
  let sent: any[] = [];

  beforeAll(() => {
    process.env.APNS_KEY_ID = "k";
    process.env.APNS_TEAM_ID = "t";
    process.env.APNS_KEY_P8 = "-----BEGIN PRIVATE KEY-----\\nx\\n-----END PRIVATE KEY-----";
  });
  beforeEach(() => {
    jest.clearAllMocks();
    sent = [];
    svc._setApnsSender(async (o: any) => (sent.push(o), { ok: true, apnsId: "a1" }));
  });
  afterAll(() => svc._setApnsSender(null));

  it("goes to the Live Activity token as push-to-start, not to the device as an alert", async () => {
    mockPrisma.liveActivityToken.findMany.mockResolvedValueOnce([{ id: "t1", token: "beef", bundleId: "com.ollohealth.ollo.dev", apnsEnv: "sandbox" }]);
    const r = await svc.deliver(row);
    expect(r).toEqual({ sent: 1, failed: 0 });
    expect(mockPrisma.device.findMany).not.toHaveBeenCalled();
    expect(sent[0]).toMatchObject({ env: "sandbox", deviceToken: "beef", topic: "com.ollohealth.ollo.dev.push-type.liveactivity", pushType: "liveactivity" });
    expect(sent[0].payload.aps["content-state"]).toEqual({ phase: "ask", title: "Breakfast?", detail: "Your usual breakfast" });
    expect(mockPrisma.notification.update.mock.calls[0][0].data).toMatchObject({ status: "sent", apnsId: "a1" });
  });

  it("is suppressed, not sent as a bare notification, when the phone has no card token", async () => {
    mockPrisma.liveActivityToken.findMany.mockResolvedValueOnce([]);
    const r = await svc.deliver(row);
    expect(r).toEqual({ sent: 0, failed: 0 });
    expect(sent).toHaveLength(0);
    expect(mockPrisma.notification.update.mock.calls[0][0].data).toEqual({ status: "suppressed", suppressedReason: "no_live_activity_token" });
  });

  it("disables a dead token", async () => {
    mockPrisma.liveActivityToken.findMany.mockResolvedValueOnce([{ id: "t1", token: "beef", bundleId: "com.ollohealth.ollo", apnsEnv: "production" }]);
    svc._setApnsSender(async () => ({ ok: false, status: 410, reason: "Unregistered", unregistered: true }));
    await svc.deliver(row);
    expect(mockPrisma.liveActivityToken.update.mock.calls[0][0]).toMatchObject({ where: { id: "t1" }, data: { disabledAt: expect.any(Date) } });
  });
});
