/**
 * The meal check (Nov 28 2026): when it is due, what the card says, and how
 * the outbox delivers it — as a Live Activity push-to-start, never as a
 * plain notification.
 */
const mockPrisma = {
  notification: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
  device: { findMany: jest.fn(), update: jest.fn() },
  liveActivityToken: { findMany: jest.fn(), update: jest.fn() },
  liveActivityCard: { findMany: jest.fn(), update: jest.fn(), upsert: jest.fn() },
  patient: { findUnique: jest.fn(async () => ({ timeZone: "America/New_York" })) },
};
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: mockPrisma }));

const svc = require("../../src/services/notifications/notifications.service");
const { decideMealCheck, mealCheckContent, mealCheckStartPayload, mealCheckEndPayload, pickUsuals, slotDueAt } = require("../../src/services/notifications/mealCheck.content");
const mealCheck = require("../../src/services/notifications/mealCheck");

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
  const skyr = { id: "fav1", name: "Skyr, walnuts, pear", kcal: 410 };
  it("carries the usuals; the alert line stays generic; favoriteId = the first (older builds)", () => {
    expect(mealCheckContent("BREAKFAST", [skyr])).toEqual({ title: "Breakfast?", body: "Your usual breakfast", data: { slot: "BREAKFAST", favoriteId: "fav1", usuals: [skyr] } });
  });

  it("without a saved usual it only asks what they had", () => {
    expect(mealCheckContent("DINNER", [])).toEqual({ title: "Dinner?", body: "Tell Ollie what you had", data: { slot: "DINNER", favoriteId: null, usuals: [] } });
  });
});

describe("pickUsuals", () => {
  const fav = (id: string, over: object = {}) => ({ id, description: ` ${id} `, slot: null, mealType: "LUNCH", useCount: 0, lastUsedAt: null, kcal: 500.4, ...over });
  it("the marked usual first, then that meal's saved meals by use, two at most", () => {
    const out = pickUsuals("LUNCH", [fav("a", { useCount: 9 }), fav("b", { useCount: 2, slot: "LUNCH", mealType: "DINNER" }), fav("c", { useCount: 4 }), fav("d", { mealType: "BREAKFAST", useCount: 50 })]);
    expect(out).toEqual([
      { id: "b", name: "b", kcal: 500 },
      { id: "a", name: "a", kcal: 500 },
    ]);
  });
  it("a saved lunch that was never marked still shows (his Dec 9 card had none)", () => {
    expect(pickUsuals("LUNCH", [fav("bowl", { kcal: null })])).toEqual([{ id: "bowl", name: "bowl", kcal: null }]);
  });
  it("other meals' saved meals don't", () => expect(pickUsuals("DINNER", [fav("a")])).toEqual([]));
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

  it("carries the meal check's id so the phone can report the card's own token", () => {
    const p = mealCheckStartPayload({ id: "n9", title: "Lunch?", body: "x", data: { slot: "LUNCH", favoriteId: null } }, 1);
    expect(p.aps.attributes).toEqual({ source: "meal check", meal: "LUNCH", checkId: "n9" });
  });

  it("ends a card at once", () => {
    expect(mealCheckEndPayload("stale", 50).aps).toEqual({ timestamp: 50, event: "end", "content-state": { phase: "done", detail: "No answer" }, "dismissal-date": 50 });
  });

  it("names the usuals for the card, kcal left out when unknown", () => {
    const usuals = [{ id: "f1", name: "Skyr", kcal: 410 }, { id: "f2", name: "Eggs on toast", kcal: null }];
    const p = mealCheckStartPayload({ title: "Breakfast?", body: "Your usual breakfast", data: { slot: "BREAKFAST", favoriteId: "f1", usuals } }, 1);
    expect(p.aps.attributes).toEqual({ source: "meal check", meal: "BREAKFAST", favoriteId: "f1", usuals: [{ id: "f1", name: "Skyr", kcal: 410 }, { id: "f2", name: "Eggs on toast" }] });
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

describe("closing cards", () => {
  let sent: any[] = [];
  beforeAll(() => {
    process.env.APNS_KEY_ID = "k";
    process.env.APNS_TEAM_ID = "t";
    process.env.APNS_KEY_P8 = "-----BEGIN PRIVATE KEY-----\\nx\\n-----END PRIVATE KEY-----";
  });
  beforeEach(() => {
    jest.clearAllMocks();
    sent = [];
    svc._setApnsSender(async (o: any) => (sent.push(o), { ok: true, apnsId: "e1" }));
  });
  afterAll(() => svc._setApnsSender(null));

  const card = { id: "c1", token: "cafe", bundleId: "com.ollohealth.ollo", apnsEnv: "production" };

  it("a meal logged today closes that meal's open card with an end push to the card's token", async () => {
    mockPrisma.liveActivityCard.findMany.mockResolvedValueOnce([card]);
    const n = await mealCheck.closeCardsForLoggedMeals("u1", ["lunch", "SNACK"], new Date(), "America/New_York");
    expect(n).toBe(1);
    expect(mockPrisma.liveActivityCard.findMany.mock.calls[0][0].where).toMatchObject({ endedAt: null, userId: "u1", notification: { OR: [{ data: { path: ["slot"], equals: "LUNCH" } }] } });
    expect(sent[0]).toMatchObject({ deviceToken: "cafe", topic: "com.ollohealth.ollo.push-type.liveactivity", pushType: "liveactivity" });
    expect(sent[0].payload.aps.event).toBe("end");
    expect(mockPrisma.liveActivityCard.update.mock.calls[0][0]).toMatchObject({ where: { id: "c1" }, data: { endedAt: expect.any(Date) } });
  });

  it("a meal logged for another day, or a snack, closes nothing", async () => {
    expect(await mealCheck.closeCardsForLoggedMeals("u1", ["LUNCH"], new Date(Date.now() - 3 * 86400_000), "America/New_York")).toBe(0);
    expect(await mealCheck.closeCardsForLoggedMeals("u1", ["SNACK"], new Date(), "America/New_York")).toBe(0);
    expect(mockPrisma.liveActivityCard.findMany).not.toHaveBeenCalled();
  });

  it("a card APNs no longer knows is marked ended too", async () => {
    mockPrisma.liveActivityCard.findMany.mockResolvedValueOnce([card]);
    svc._setApnsSender(async () => ({ ok: false, status: 410, reason: "Unregistered", unregistered: true }));
    await mealCheck.closeCards({ userId: "u1" }, "next_meal");
    expect(mockPrisma.liveActivityCard.update.mock.calls[0][0]).toMatchObject({ where: { id: "c1" }, data: { endedAt: expect.any(Date) } });
  });

  it("registers a card only against the person's own meal check", async () => {
    (mockPrisma.notification.findFirst as jest.Mock).mockResolvedValueOnce(null);
    expect(await mealCheck.registerCard("u1", "someone-elses", { token: "ABCD", bundleId: "com.ollohealth.ollo" })).toBeNull();
    (mockPrisma.notification.findFirst as jest.Mock).mockResolvedValueOnce({ id: "n1" });
    await mealCheck.registerCard("u1", "n1", { token: "ABCD", bundleId: "com.ollohealth.ollo.dev" });
    expect(mockPrisma.liveActivityCard.upsert.mock.calls[0][0]).toMatchObject({ where: { token: "abcd" }, create: { notificationId: "n1", userId: "u1", apnsEnv: "sandbox" } });
  });
});
