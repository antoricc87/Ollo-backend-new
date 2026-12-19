import { allergenMatches, entryTime, recentMeals, windowDays, type LoggedEntry } from "../../src/services/encounter/domain/recentMeals";
import { findHiddenSource } from "../../src/utils/hiddenAllergens";

const NY = "America/New_York";
const e = (over: Partial<LoggedEntry>): LoggedEntry => ({ description: "x", mealType: null, createdAt: null, day: "2026-12-19", ingredients: [], ...over });

describe("recentMeals — 24 h window before the check-in", () => {
  const checkIn = new Date("2026-12-20T03:00:00.000Z"); // 22:00 on Dec 19 in New York

  it("keeps meals inside the window, oldest first, with hours before", () => {
    const out = recentMeals(
      [
        e({ description: "pad thai", createdAt: "2026-12-20T00:10:00.000Z", mealType: "DINNER" }), // 19:10 local, ~2.8 h before
        e({ description: "oatmeal", createdAt: "2026-12-19T13:00:00.000Z", mealType: "BREAKFAST" }),
      ],
      checkIn,
      NY,
      []
    );
    expect(out.map((m) => m.description)).toEqual(["oatmeal", "pad thai"]);
    expect(out[1].hoursBeforeCheckIn).toBe(2.8);
    expect(out[1].timeApprox).toBe(false);
    expect(out[1].localTime).toBe("19:10");
  });

  it("drops meals older than 24 h and after the check-in started", () => {
    const out = recentMeals(
      [
        e({ description: "too old", createdAt: "2026-12-19T02:59:00.000Z" }),
        e({ description: "edge", createdAt: "2026-12-19T03:00:00.000Z" }),
        e({ description: "after", createdAt: "2026-12-20T03:30:00.000Z" }),
      ],
      checkIn,
      NY,
      []
    );
    expect(out.map((m) => m.description)).toEqual(["edge"]);
  });

  it("works across midnight: last night's dinner counts for a check-in just after midnight", () => {
    const after = new Date("2026-12-20T06:30:00.000Z"); // 01:30 Dec 20 local
    const out = recentMeals([e({ description: "sushi", createdAt: "2026-12-20T01:00:00.000Z" }), e({ description: "late snack", day: "2026-12-20", createdAt: "2026-12-20T05:45:00.000Z" })], after, NY, []);
    expect(out.map((m) => m.description)).toEqual(["sushi", "late snack"]);
    expect(windowDays(after, NY)).toEqual({ from: "2026-12-19", dayAfter: "2026-12-21" });
  });

  it("without a time, uses the day and the meal type's usual hour (approx)", () => {
    const t = entryTime(e({ createdAt: null, day: "2026-12-19T00:00:00.000+00:00", mealType: "DINNER" }), NY)!;
    expect(t.approx).toBe(true);
    expect(t.at.toISOString()).toBe("2026-12-20T00:00:00.000Z"); // 19:00 New York
    expect(entryTime(e({ createdAt: "2026-12-19T00:00:00.000Z", mealType: "LUNCH" }), NY)!.approx).toBe(true);
  });
});

describe("recentMeals — allergen matching", () => {
  it("pad thai with a nut allergy is a POSSIBLE peanut exposure", () => {
    const m = allergenMatches("pad thai", [], ["Peanuts"]);
    expect(m).toEqual([{ allergy: "Peanuts", term: "pad thai", certainty: "possible", note: "often contains peanuts or peanut sauce", what: "peanuts or peanut sauce" }]);
  });

  it("an ingredient that names it is LISTED", () => {
    const m = allergenMatches("pad thai", ["rice noodles", "30 g peanuts"], ["Peanuts"]);
    expect(m[0]).toMatchObject({ certainty: "listed", term: "peanuts" });
  });

  it.each([
    ["chicken satay", "peanut"],
    ["pesto pasta", "Tree nuts"],
    ["baklava", "tree nuts"],
    ["marzipan", "Tree nuts"],
    ["salmon poke bowl", "Sesame"],
    ["seafood paella", "Shellfish"],
    ["caesar salad", "Fish"],
    ["tiramisu", "Eggs"],
    ["butter chicken", "Dairy"],
    ["teriyaki chicken", "Soy"],
    ["pork katsu", "Gluten"],
  ])("%s → possible %s", (dish, allergy) => {
    expect(allergenMatches(dish, [], [allergy])[0]?.certainty).toBe("possible");
  });

  it("no match for unrelated food, and nothing without allergies", () => {
    expect(allergenMatches("grilled chicken and rice", [], ["Peanuts", "Shellfish"])).toEqual([]);
    expect(allergenMatches("pad thai", [], [])).toEqual([]);
    expect(findHiddenSource("coconut curry", "tree nuts")).toBeNull();
  });

  it("allergies from the record and the food profile are matched once each", () => {
    const out = recentMeals([e({ description: "pad thai", createdAt: "2026-12-20T00:10:00.000Z" })], new Date("2026-12-20T03:00:00.000Z"), NY, ["Peanuts", "peanuts", " Peanuts "]);
    expect(out[0].allergenMatches).toHaveLength(1);
  });
});
