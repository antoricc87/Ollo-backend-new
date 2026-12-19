/** The clinician handout carries recentMeals as its own field — never in `lines`. */
const mockPrisma: any = {
  encounter: { findUnique: jest.fn() },
  encounterEvent: { findFirst: jest.fn().mockResolvedValue(null) },
  dailyFood: { findMany: jest.fn() },
};
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: mockPrisma }));

const Service = require("../../src/services/encounter/model/encounter.model").default;

describe("clinicianHandout — recentMeals", () => {
  beforeEach(() => {
    mockPrisma.encounter.findUnique.mockResolvedValue({ id: "enc1", patientId: "p1", complaintText: "my lips are swollen", complaintKey: "general", protocolVersion: 1, createdAt: new Date("2026-12-20T03:00:00.000Z") });
    mockPrisma.dailyFood.findMany.mockResolvedValue([
      { date: "2026-12-19T00:00:00.000+00:00", foodEntries: [{ description: "pad thai", mealType: "DINNER", createdAt: "2026-12-20T00:10:00.000Z", ingredients: [] }] },
    ]);
    jest.spyOn(Service as any, "buildHandout").mockResolvedValue({
      text: "CHECK-IN — Lip swelling\nIN THEIR WORDS\n- my lips are swollen",
      bookingReason: "x",
      state: { redFlags: [] },
      snapshot: { timeZone: "America/New_York", records: { allergies: ["Peanuts"] }, nutrition: { foodAllergies: ["peanuts"] } },
    });
  });

  it("is present, matched, and not in the lines", async () => {
    const h = await Service.clinicianHandout("enc1");
    expect(h.recentMeals).toHaveLength(1);
    expect(h.recentMeals[0]).toMatchObject({ description: "pad thai", hoursBeforeCheckIn: 2.8, allergenMatches: [{ certainty: "possible", allergy: "Peanuts" }] });
    expect(h.lines.join("\n")).not.toMatch(/pad thai|meal/i);
    expect(mockPrisma.dailyFood.findMany.mock.calls[0][0].where).toEqual({ userId: "p1", date: { gte: "2026-12-18", lt: "2026-12-20" } });
  });

  it("a failing meal read leaves an empty list, never breaks the handout", async () => {
    mockPrisma.dailyFood.findMany.mockRejectedValue(new Error("db"));
    const h = await Service.clinicianHandout("enc1");
    expect(h.recentMeals).toEqual([]);
    expect(h.lines.length).toBeGreaterThan(0);
  });
});
