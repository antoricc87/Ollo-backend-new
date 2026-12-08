import type { ScreeningProfile } from "../../labs_journey/domain/screening.rules";
import { OPTIONAL } from "../domain/optional";
import { buildPlan } from "../domain/plan";
import { bySystem, forLine, SYSTEM_OF, typeCounts } from "../domain/systems";

/** The plan by body system (Dec 8 2026, his mockup "A1 By system"). */

const profile = (over: Partial<ScreeningProfile> = {}): ScreeningProfile => ({
  age: 39,
  sex: "male",
  bmi: 24.6,
  smoking: "never",
  conditions: [],
  medications: [],
  diet: [],
  family: { breastOrOvarianCancer: false, colorectalCancer: false, prostateCancer: false, diabetes: false, earlyHeartDisease: false, highCholesterol: false, osteoporosis: false },
  pregnant: false,
  ...over,
});

const everyone = [
  profile(),
  profile({ age: 67, sex: "female", smoking: "current", conditions: ["type 2 diabetes", "hypertension"], family: { ...profile().family, breastOrOvarianCancer: true, osteoporosis: true } }),
  profile({ age: 24, sex: "female", pregnant: true }),
  profile({ age: 52, conditions: ["copd", "chronic kidney disease"], smoking: "current" }),
];

describe("every key has a system", () => {
  it("plan items, for several people", () => {
    for (const p of everyone) {
      const plan = buildPlan(p);
      const keys = [...plan.groups.flatMap((g) => g.items), ...plan.upToDate].map((i) => i.key);
      expect(keys.filter((k) => !SYSTEM_OF[k])).toEqual([]);
    }
  });
  it("optional tests", () => {
    expect(OPTIONAL.map((o) => o.key).filter((k) => !SYSTEM_OF[k])).toEqual([]);
  });
});

describe("bySystem", () => {
  const items = [
    { key: "lipid_panel", type: "lab" as const, status: "planned" },
    { key: "blood_pressure", type: "check" as const, status: "planned" },
    { key: "hepatitis_b", type: "vaccine" as const, status: "planned" },
    { key: "hepatitis_c", type: "lab" as const, status: "planned" },
    { key: "lipoprotein_a", type: "lab" as const, status: "coming" },
  ];
  it("groups in page order, checks first inside a system, empty systems left out", () => {
    const out = bySystem(items);
    expect(out.map((s) => s.key)).toEqual(["heart", "liver"]);
    expect(out[0].items.map((i) => i.key)).toEqual(["blood_pressure", "lipid_panel", "lipoprotein_a"]);
    expect(out[1].items.map((i) => i.key)).toEqual(["hepatitis_c", "hepatitis_b"]);
  });
});

describe("typeCounts", () => {
  it("labs count distinct biomarkers, a lab without a list counts one; empty types left out", () => {
    const out = typeCounts([
      { key: "lipid_panel", type: "lab", status: "planned", biomarkers: ["tcl", "ldl", "hdl", "triglycerides"] },
      { key: "metabolic_panel", type: "lab", status: "planned", biomarkers: ["creatinine", "egfr", "alt", "ldl"] },
      { key: "hiv", type: "lab", status: "planned" },
      { key: "blood_pressure", type: "check", status: "planned" },
      { key: "flu", type: "vaccine", status: "planned" },
    ]);
    expect(out).toEqual([
      { type: "lab", label: "Biomarkers", count: 8 },
      { type: "vaccine", label: "Vaccines", count: 1 },
      { type: "check", label: "Checks", count: 1 },
    ]);
  });
});

describe("forLine", () => {
  it("age and sex alone", () => expect(forLine(profile())).toBe("For a 39-year-old man."));
  it("two conditions at most, then smoking", () =>
    expect(forLine(profile({ sex: "female", age: 67, smoking: "current", conditions: ["type 2 diabetes", "hypertension", "high cholesterol"] }))).toBe(
      "For a 67-year-old woman with diabetes and high blood pressure, who smokes."
    ));
  it("prediabetes is not diabetes", () => expect(forLine(profile({ conditions: ["prediabetes"] }))).toBe("For a 39-year-old man with prediabetes."));
  it("no age", () => expect(forLine(profile({ age: null, sex: null }))).toBe("For a person."));
});
