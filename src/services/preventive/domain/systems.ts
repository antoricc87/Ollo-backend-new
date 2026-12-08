import type { ScreeningProfile } from "../../labs_journey/domain/screening.rules";
import type { ServiceType } from "./types";

/**
 * THE PLAN BY BODY SYSTEM (Dec 8 2026, his mockup "A1 By system"): the page
 * groups the plan by what it looks after (heart, blood sugar and kidneys,
 * liver…), not by how it is done. The type survives as the row's icon and as
 * the chip row's counts (Biomarkers · Diagnostics · Procedures · Vaccines ·
 * Checks). Pure — no I/O.
 *
 * Every plan key and every optional key has a system; an unknown key falls
 * into "other" (a test checks the lists stay complete).
 */

export type PlanSystem = "heart" | "metabolic" | "liver" | "cancer" | "infections" | "blood" | "hormones" | "gut" | "bones" | "mind" | "pregnancy" | "other";

/** Page order, label and the one line under it (describes, never advises). */
export const SYSTEMS: { key: PlanSystem; label: string; line: string }[] = [
  { key: "heart", label: "Heart and blood vessels", line: "Blood pressure, blood fats and the arteries." },
  { key: "metabolic", label: "Blood sugar and kidneys", line: "Blood sugar and how well the kidneys filter." },
  { key: "liver", label: "Liver", line: "Testing and protection for hepatitis." },
  { key: "cancer", label: "Cancer prevention", line: "Screening that finds cancer early." },
  { key: "infections", label: "Infections and immunity", line: "Infection tests and vaccines." },
  { key: "blood", label: "Blood, iron and vitamins", line: "Blood cells, iron stores and vitamins." },
  { key: "hormones", label: "Thyroid and hormones", line: "The thyroid and other hormones." },
  { key: "gut", label: "Digestion", line: "The gut and how it absorbs food." },
  { key: "bones", label: "Bones and body", line: "Bone strength and body composition." },
  { key: "mind", label: "Mood", line: "A short check on how you've been feeling." },
  { key: "pregnancy", label: "Pregnancy", line: "Care and vaccines during pregnancy." },
  { key: "other", label: "Other", line: "More checks in your plan." },
];

/** Plan items (guideline rules + vaccines) and optional tests → system. */
export const SYSTEM_OF: Record<string, PlanSystem> = {
  // heart
  blood_pressure: "heart",
  lipid_panel: "heart",
  lipoprotein_a: "heart",
  aaa_ultrasound: "heart",
  cac: "heart",
  ccta: "heart",
  apob: "heart",
  hscrp: "heart",
  ecg: "heart",
  echo: "heart",
  stress_test: "heart",
  vo2max: "heart",
  carotid_us: "heart",
  omega3: "heart",
  // blood sugar and kidneys
  hba1c_glucose: "metabolic",
  metabolic_panel: "metabolic",
  insulin: "metabolic",
  uric_acid: "metabolic",
  urine_acr: "metabolic",
  // liver
  hepatitis_c: "liver",
  hepatitis_b: "liver",
  fibroscan: "liver",
  // cancer
  colorectal: "cancer",
  mammography: "cancer",
  cervical: "cancer",
  lung_ldct: "cancer",
  psa: "cancer",
  brca_assessment: "cancer",
  hpv: "cancer",
  psa_baseline: "cancer",
  mced: "cancer",
  genetic_panel: "cancer",
  skin_check: "cancer",
  breast_mri: "cancer",
  prostate_mri: "cancer",
  lung_ct_opt: "cancer",
  colon_early: "cancer",
  // infections and immunity
  hiv: "infections",
  chlamydia_gonorrhea: "infections",
  flu: "infections",
  tdap: "infections",
  shingles: "infections",
  pneumococcal: "infections",
  rsv: "infections",
  covid: "infections",
  // blood, iron, vitamins
  cbc: "blood",
  vitamin_d: "blood",
  ferritin_b12: "blood",
  iron_panel: "blood",
  b12_folate: "blood",
  vitamin_d_opt: "blood",
  // thyroid and hormones
  tsh: "hormones",
  thyroid_full: "hormones",
  testosterone: "hormones",
  female_hormones: "hormones",
  amh: "hormones",
  // digestion
  celiac: "gut",
  endoscopy: "gut",
  // bones and body
  dxa: "bones",
  dexa_bone_opt: "bones",
  dexa_body: "bones",
  // mood
  depression_screen: "mind",
  // pregnancy
  prenatal: "pregnancy",
  rsv_pregnancy: "pregnancy",
  // other
  eye_exam: "other",
  hearing: "other",
  sleep_study: "other",
  fullbody_mri: "other",
  brain_mri: "other",
};

export const systemOf = (key: string): PlanSystem => SYSTEM_OF[key] ?? "other";

/** Inside a system: checks first (his mockup: blood pressure above the labs), then labs, imaging, procedures, vaccines. */
const TYPE_RANK: Record<ServiceType, number> = { check: 0, lab: 1, diagnostic: 2, procedure: 3, vaccine: 4 };
const STATUS_RANK: Record<string, number> = { planned: 0, added: 1, coming: 2 };

type Row = { key: string; type: ServiceType; status: string; biomarkers?: string[] };

export type SystemGroup<T> = { key: PlanSystem; label: string; line: string; items: T[] };

/** The live items (not up to date) by system, in page order; empty systems left out. */
export const bySystem = <T extends Row>(items: T[]): SystemGroup<T>[] =>
  SYSTEMS.map((s) => ({
    ...s,
    items: items
      .filter((i) => systemOf(i.key) === s.key)
      .sort((a, b) => TYPE_RANK[a.type] - TYPE_RANK[b.type] || (STATUS_RANK[a.status] ?? 3) - (STATUS_RANK[b.status] ?? 3)),
  })).filter((s) => s.items.length);

/**
 * The chip row: how many of each kind. Labs count BIOMARKERS (distinct, across
 * the plan's lab items; a lab with no list counts as one); the rest count items.
 */
export const typeCounts = (items: Row[]): { type: ServiceType; label: string; count: number }[] => {
  const labs = items.filter((i) => i.type === "lab");
  const markers = new Set(labs.flatMap((i) => (i.biomarkers?.length ? i.biomarkers : [`item:${i.key}`])));
  const n = (t: ServiceType) => items.filter((i) => i.type === t).length;
  return [
    { type: "lab" as const, label: "Biomarkers", count: markers.size },
    { type: "diagnostic" as const, label: "Diagnostics", count: n("diagnostic") },
    { type: "procedure" as const, label: "Procedures", count: n("procedure") },
    { type: "vaccine" as const, label: "Vaccines", count: n("vaccine") },
    { type: "check" as const, label: "Checks", count: n("check") },
  ].filter((c) => c.count > 0);
};

/** Conditions worth naming in the "For a …" line (record names are lower-cased). */
const NAMED: { match: RegExp; say: string }[] = [
  { match: /(?<!pre)diabet/, say: "diabetes" },
  { match: /prediabet/, say: "prediabetes" },
  { match: /hypertension|high blood pressure/, say: "high blood pressure" },
  { match: /cholesterol|hyperlipid|dyslipid/, say: "high cholesterol" },
  { match: /coronary|heart disease|heart attack/, say: "heart disease" },
  { match: /kidney/, say: "kidney disease" },
];

/**
 * Who the plan is for, from the profile, in code (his mockup: "For a man with
 * diabetes and high blood pressure."): age and sex, up to two named
 * conditions, smoking. Facts from the record only.
 */
export const forLine = (p: Pick<ScreeningProfile, "age" | "sex" | "conditions" | "smoking" | "pregnant">): string => {
  const who = p.sex === "male" ? "man" : p.sex === "female" ? "woman" : "person";
  const head = p.age !== null ? `For a ${p.age}-year-old ${who}` : `For a ${who}`;
  const said = NAMED.filter((n) => p.conditions.some((c) => n.match.test(c))).map((n) => n.say).slice(0, 2);
  const withPart = said.length ? ` with ${said.join(" and ")}` : "";
  const extra = [p.smoking === "current" ? "who smokes" : "", p.pregnant ? "who is pregnant" : ""].filter(Boolean).join(" and ");
  return `${head}${withPart}${extra ? `${said.length ? "," : ""} ${extra}` : ""}.`;
};
