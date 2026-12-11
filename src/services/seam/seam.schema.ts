import { carePlanInputSchema } from "../careplan/carePlan.domain";
import { z } from "zod";
import { US_STATES } from "./grants";

/** Directory fields the clinician service publishes for a clinician (PUT /api/seam/clinicians/:externalId). */
export const clinicianUpsertSchema = z.object({
  email: z.string().email().max(200),
  firstName: z.string().min(1).max(100),
  lastName: z.string().min(1).max(100),
  phoneNumber: z.string().max(40).nullable().optional(),
  specialty: z.string().max(120).nullable().optional(),
  bio: z.string().max(2000).nullable().optional(),
  profileImageUrl: z.string().url().max(500).nullable().optional(),
  npiNumber: z.string().max(20).nullable().optional(),
  clinicName: z.string().max(200).nullable().optional(),
  addressLine1: z.string().max(200).nullable().optional(),
  addressLine2: z.string().max(200).nullable().optional(),
  city: z.string().max(100).nullable().optional(),
  state: z.string().max(100).nullable().optional(),
  zipCode: z.string().max(20).nullable().optional(),
  country: z.string().max(100).nullable().optional(),
  acceptedInsurances: z.array(z.string().max(100)).max(50).optional(),
  isActive: z.boolean().optional(),
  /** Phase 1: US states the clinician is licensed in (2-letter codes). [] = licence unknown = eligible everywhere. */
  licensedStates: z
    .array(z.string().trim().toUpperCase().refine((x) => US_STATES.has(x), "not a US state code"))
    .max(60)
    .transform((xs) => [...new Set(xs)].sort())
    .optional(),
});
export type ClinicianUpsert = z.infer<typeof clinicianUpsertSchema>;

/* ------------------------------ S4: schedule ------------------------------ */

const day = z.string().regex(/^\d{2}-\d{2}-\d{4}$/, "MM-DD-YYYY");
const hhmm = z.string().regex(/^\d{2}:\d{2}$/, "HH:mm");

/** Concrete slots for a horizon, replacing whatever was published for those weeks. */
export const availabilityReplaceSchema = z.object({
  from: day,
  to: day,
  weeks: z
    .array(
      z.object({
        weekStartDate: day,
        weekEndDate: day,
        days: z.array(z.object({ date: day, slots: z.array(z.object({ startTime: hhmm, endTime: hhmm })).max(200) })).max(7),
      })
    )
    .max(26),
});
export type AvailabilityReplace = z.infer<typeof availabilityReplaceSchema>;

export const bookingStatusSchema = z.object({
  status: z.enum(["CONFIRMED", "CANCELED"]),
  note: z.string().max(500).nullable().optional(),
});

/* ------------------------------ S5: messaging ----------------------------- */
export const messageSchema = z.object({ content: z.string().trim().min(1).max(10_000) });

/* ------------------------------ Phase 1 ----------------------------------- */
export const setPrimarySchema = z.object({ clinicianExternalId: z.string().trim().min(1).max(100) });

export const CONSULT_STATUSES = ["WAITING", "CLAIMED", "IN_VISIT", "DONE", "EXPIRED", "CANCELLED"] as const;
export const consultStatusSchema = z.object({
  status: z.enum(["IN_VISIT", "DONE", "EXPIRED", "CANCELLED"]),
  visitExternalId: z.string().trim().min(1).max(100).optional(),
});

/** #16 — the finished visit the claimer shares with the patient. */
export const consultRecordSchema = z.object({
  visitExternalId: z.string().trim().min(1).max(100),
  clinicianName: z.string().trim().min(1).max(200),
  clinicName: z.string().trim().max(200).nullable().optional(),
  signedAt: z.string().datetime(),
  diagnoses: z
    // explanation (Dec 11 2026): the doctor-approved plain-language line; null / omitted = none.
    .array(z.object({ text: z.string().trim().min(1).max(300), code: z.string().trim().max(20).nullable().default(null), primary: z.boolean().default(false), provisional: z.boolean().nullable().default(null), explanation: z.string().trim().max(600).nullable().default(null) }))
    .min(1)
    .max(20),
  afterVisitSummary: z.string().trim().min(1).max(20_000),
  soapNote: z.string().trim().min(1).max(100_000),
  referrals: z.array(z.object({ specialty: z.string().trim().min(1).max(120), reason: z.string().trim().max(1000), body: z.string().trim().min(1).max(20_000) })).max(10).default([]),
  carePlan: carePlanInputSchema,
});
