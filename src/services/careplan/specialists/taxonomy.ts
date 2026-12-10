/**
 * SPECIALTY → NPPES TAXONOMY (Dec 10 2026). What the doctor writes on a
 * referral ("Orthopedics", "ortho", "orthopaedic surgery") → the NUCC
 * taxonomy description the NPI Registry searches on (partial match, so
 * "Orthopaedic Surgery" also finds its subspecialties), plus the plain name
 * the app uses ("an orthopedist"). Unknown → null: we say we could not match
 * it rather than guess. Pure; tested in tests/careplan/specialists.test.ts.
 */
export type Specialty = { key: string; taxonomy: string; person: string; aliases: string[] };

export const SPECIALTIES: Specialty[] = [
  { key: "orthopedics", taxonomy: "Orthopaedic Surgery", person: "orthopedist", aliases: ["orthopedics", "orthopaedics", "orthopedic", "orthopaedic", "ortho", "orthopedic surgery", "orthopaedic surgery", "orthopedist", "orthopaedist"] },
  { key: "sports_medicine", taxonomy: "Sports Medicine", person: "sports medicine doctor", aliases: ["sports medicine", "sports med"] },
  { key: "physical_therapy", taxonomy: "Physical Therapist", person: "physical therapist", aliases: ["physical therapy", "physiotherapy", "physio", "pt", "physical therapist", "physiotherapist"] },
  { key: "cardiology", taxonomy: "Cardiovascular Disease", person: "cardiologist", aliases: ["cardiology", "cardiologist", "cardiovascular", "cardiovascular disease"] },
  { key: "dermatology", taxonomy: "Dermatology", person: "dermatologist", aliases: ["dermatology", "dermatologist", "derm"] },
  { key: "gastroenterology", taxonomy: "Gastroenterology", person: "gastroenterologist", aliases: ["gastroenterology", "gastroenterologist", "gi", "gastro"] },
  { key: "neurology", taxonomy: "Neurology", person: "neurologist", aliases: ["neurology", "neurologist"] },
  { key: "endocrinology", taxonomy: "Endocrinology, Diabetes & Metabolism", person: "endocrinologist", aliases: ["endocrinology", "endocrinologist", "endo", "diabetes"] },
  { key: "rheumatology", taxonomy: "Rheumatology", person: "rheumatologist", aliases: ["rheumatology", "rheumatologist"] },
  { key: "ent", taxonomy: "Otolaryngology", person: "ear, nose and throat doctor", aliases: ["ent", "otolaryngology", "otolaryngologist", "ear nose and throat", "ear nose throat"] },
  { key: "ophthalmology", taxonomy: "Ophthalmology", person: "ophthalmologist", aliases: ["ophthalmology", "ophthalmologist", "eye doctor"] },
  { key: "urology", taxonomy: "Urology", person: "urologist", aliases: ["urology", "urologist"] },
  { key: "pulmonology", taxonomy: "Pulmonary Disease", person: "pulmonologist", aliases: ["pulmonology", "pulmonologist", "pulmonary", "pulmonary disease", "lung"] },
  { key: "nephrology", taxonomy: "Nephrology", person: "nephrologist", aliases: ["nephrology", "nephrologist", "kidney"] },
  { key: "obgyn", taxonomy: "Obstetrics & Gynecology", person: "OB-GYN", aliases: ["obgyn", "ob gyn", "ob/gyn", "gynecology", "gynaecology", "gynecologist", "obstetrics", "obstetrics and gynecology"] },
  { key: "psychiatry", taxonomy: "Psychiatry", person: "psychiatrist", aliases: ["psychiatry", "psychiatrist"] },
  { key: "psychology", taxonomy: "Psychologist", person: "psychologist", aliases: ["psychology", "psychologist", "therapy", "counseling", "counselling"] },
  { key: "allergy", taxonomy: "Allergy & Immunology", person: "allergist", aliases: ["allergy", "allergist", "immunology", "allergy and immunology"] },
  { key: "podiatry", taxonomy: "Podiatrist", person: "podiatrist", aliases: ["podiatry", "podiatrist", "foot and ankle"] },
  { key: "oncology", taxonomy: "Hematology & Oncology", person: "oncologist", aliases: ["oncology", "oncologist", "hematology", "haematology", "hematology oncology"] },
  { key: "general_surgery", taxonomy: "Surgery", person: "surgeon", aliases: ["general surgery", "surgery", "surgeon"] },
  { key: "dietitian", taxonomy: "Dietitian, Registered", person: "dietitian", aliases: ["dietitian", "dietician", "nutrition", "nutritionist", "dietetics"] },
  { key: "pain", taxonomy: "Pain Medicine", person: "pain specialist", aliases: ["pain medicine", "pain management", "pain clinic"] },
  { key: "physiatry", taxonomy: "Physical Medicine & Rehabilitation", person: "rehabilitation doctor", aliases: ["physical medicine and rehabilitation", "pm&r", "pmr", "physiatry", "physiatrist", "rehabilitation"] },
];

const norm = (t: string) => t.toLowerCase().replace(/&/g, " and ").replace(/[^a-z/ ]+/g, " ").replace(/\s+/g, " ").trim();

/** The registry taxonomy for what the doctor wrote; null when it is not in the table. */
export const specialtyFor = (written: string | null | undefined): Specialty | null => {
  const w = norm(written ?? "");
  if (!w) return null;
  // Exact alias first, then an alias inside a longer phrase ("referral to orthopedics clinic"), longest alias wins.
  const exact = SPECIALTIES.find((s) => s.aliases.some((a) => norm(a) === w));
  if (exact) return exact;
  let best: { s: Specialty; len: number } | null = null;
  for (const s of SPECIALTIES)
    for (const a of s.aliases) {
      const na = norm(a);
      if (na.length >= 3 && ` ${w} `.includes(` ${na} `) && (!best || na.length > best.len)) best = { s, len: na.length };
    }
  return best?.s ?? null;
};
