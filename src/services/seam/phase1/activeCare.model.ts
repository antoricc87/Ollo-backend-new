import type { CallState, ConsultStatus, ConsultUrgency, EncounterRoute, Prisma } from "@prisma/client";
import prisma from "../../../utility/prismaClient";
import { resolveProtocol } from "../../encounter/domain/protocols";
import { OPEN_STATUSES } from "./consult.model";
import { CarePlanService } from "../../careplan/carePlan.service";

/**
 * ACTIVE CARE (Dec 9 2026) — everything open between the patient and a doctor,
 * in one request for the dashboard's pinned strip (app: functionalities/
 * consults/ActiveCare.tsx). Patient-scoped: every query filters on the
 * token's patient id. Reading it changes nothing (it never marks messages
 * read — only opening the chat does).
 *
 * Items, most pressing first:
 *   call      — the doctor's call is ringing (< 2 min) or under way
 *   consult   — with a doctor (CLAIMED / IN_VISIT; unread first) or WAITING
 *   same_day  — a check-in advised being seen today (SEEK_CARE_NOW sign,
 *               assessed SEE_SOMEONE_TODAY, or Ollie's same-day advice) with no
 *               doctor request yet; open, under 48 h, never an EMERGENCY
 *               (that keeps its own script) and not when they chose their own
 *               doctor
 *   summary   — a finished visit whose summary they haven't opened, 7 days
 *   seen_today — Dec 11 2026: the doctor's same-day referral ("Dr. X wants you
 *               seen today"), 48 h, ranked above everything
 *   plan_setup — a finished visit (90 days) whose plan they haven't set up:
 *               "Set up your plan from Dr. X" (replaces that visit's summary row)
 *   todo       — after set-up, the first open to-do outside the app
 *               ("See an orthopedist · Find one near you"), 30 days
 *   specialist_seen — the day after a booked specialist visit: "Did you see
 *               the orthopedist?" until they say so
 * `encounterIds` = the check-ins these items cover, so the check-in row skips them.
 */
const RING_FRESH_MS = 2 * 60_000;
export const SUMMARY_DAYS = 7;
export const SAME_DAY_HOURS = 48;

export type ActiveItem =
  | { kind: "call"; consultId: string; callId: string; state: "RINGING" | "ACTIVE"; clinicianName: string | null; about: string | null; unread: number }
  | { kind: "consult"; consultId: string; status: "WAITING" | "CLAIMED" | "IN_VISIT"; urgent: boolean; clinicianName: string | null; about: string | null; unread: number }
  | { kind: "same_day"; encounterId: string; signalKey: string; about: string; since: string }
  | { kind: "summary"; consultId: string; clinicianName: string | null; about: string | null; signedAt: string }
  | { kind: "seen_today"; consultId: string; from: string; specialty: string; place: "hospital" | "emergency" | "urgent_care" | null; signedAt: string }
  | { kind: "plan_setup"; consultId: string; from: string; signedAt: string }
  | { kind: "todo"; consultId: string; from: string; line: string; signedAt: string }
  | { kind: "specialist_seen"; consultId: string; itemId: string; specialty: string; person?: string | null; bookedOn: string };

export type ActiveCare = { items: ActiveItem[]; encounterIds: string[]; unread: number };

type ConsultRow = {
  id: string;
  status: ConsultStatus;
  urgency: ConsultUrgency;
  encounterId: string | null;
  createdAt: Date;
  claimedBy: { firstName: string; lastName: string } | null;
  encounter: { complaintKey: string; complaintText: string } | null;
  record: { signedAt: Date; patientViewedAt: Date | null } | null;
  calls: { id: string; state: CallState; createdAt: Date }[];
  _count: { messages: number };
};
type EncounterRow = {
  id: string;
  complaintKey: string;
  complaintText: string;
  createdAt: Date;
  route: EncounterRoute;
  redFlags: Prisma.JsonValue;
  events: { kind: string; payload: Prisma.JsonValue }[];
};

/** What it is about, in the patient's terms: the protocol's title, or their words when the catch-all took it. */
export const aboutOf = (e: { complaintKey: string; complaintText: string } | null) => {
  if (!e) return null;
  const p = resolveProtocol(e.complaintKey);
  if (p.key !== "general_unwell") return p.title;
  const t = e.complaintText.trim().replace(/\s+/g, " ");
  return t.length > 40 ? `${t.slice(0, 39).trimEnd()}…` : t || null;
};

const nameOf = (c: ConsultRow) => (c.claimedBy ? `${c.claimedBy.firstName} ${c.claimedBy.lastName}`.trim() : null);

/** Same-day advice without an emergency: a SEEK_CARE_NOW sign, an assessed SEE_SOMEONE_TODAY, or Ollie's advised_same_day. */
export const advisedSameDay = (e: EncounterRow) => {
  const flags = (Array.isArray(e.redFlags) ? e.redFlags : []) as { level?: string }[];
  const assessed = e.events.find((x) => x.kind === "assessment");
  const next = ((assessed?.payload as { nextStep?: { kind?: string } } | null)?.nextStep?.kind ?? null) as string | null;
  if (flags.some((f) => f.level === "EMERGENCY") || next === "EMERGENCY") return false;
  if (e.route === "OWN_DOCTOR" || e.route === "CRISIS") return false;
  return flags.some((f) => f.level === "SEEK_CARE_NOW") || next === "SEE_SOMEONE_TODAY" || e.events.some((x) => x.kind === "advised_same_day");
};

const RANK = { seen_today: -1, call: 0, unread: 1, same_day: 2, IN_VISIT: 3, CLAIMED: 4, WAITING: 5, plan_setup: 6, summary: 6, next_steps: 7 } as const;

export type PendingSteps = {
  consultId: string;
  from: string;
  signedAt: Date;
  sameDay?: { specialty: string; place: "hospital" | "emergency" | "urgent_care" | null } | null;
  setUp?: boolean;
  todo?: string | null;
  seenAsk?: { itemId: string; specialty: string; person?: string | null; bookedOn: string } | null;
};

/** Pure: rows → the strip. Exported for tests. */
export const buildActiveCare = (consults: ConsultRow[], encounters: EncounterRow[], now: Date = new Date(), nextSteps: PendingSteps[] = []): ActiveCare => {
  const ranked: { rank: number; urgent: boolean; at: number; item: ActiveItem; encounterId: string | null }[] = [];
  for (const c of consults) {
    const about = aboutOf(c.encounter);
    const unread = c._count.messages;
    if ((OPEN_STATUSES as ConsultStatus[]).includes(c.status)) {
      const live = c.calls.find((k) => k.state === "ACTIVE" || (k.state === "RINGING" && now.getTime() - k.createdAt.getTime() < RING_FRESH_MS));
      const urgent = c.urgency === "URGENT";
      if (live) {
        ranked.push({ rank: RANK.call, urgent, at: +live.createdAt, encounterId: c.encounterId, item: { kind: "call", consultId: c.id, callId: live.id, state: live.state as "RINGING" | "ACTIVE", clinicianName: nameOf(c), about, unread } });
      } else {
        const status = c.status as "WAITING" | "CLAIMED" | "IN_VISIT";
        ranked.push({ rank: unread && status !== "WAITING" ? RANK.unread : RANK[status], urgent, at: +c.createdAt, encounterId: c.encounterId, item: { kind: "consult", consultId: c.id, status, urgent, clinicianName: nameOf(c), about, unread } });
      }
    } else if (c.status === "DONE" && c.record && !c.record.patientViewedAt && now.getTime() - c.record.signedAt.getTime() < SUMMARY_DAYS * 86_400_000) {
      ranked.push({ rank: RANK.summary, urgent: false, at: +c.record.signedAt, encounterId: c.encounterId, item: { kind: "summary", consultId: c.id, clinicianName: nameOf(c), about, signedAt: c.record.signedAt.toISOString() } });
    }
  }
  for (const e of encounters) {
    if (now.getTime() - e.createdAt.getTime() >= SAME_DAY_HOURS * 3_600_000 || !advisedSameDay(e)) continue;
    ranked.push({ rank: RANK.same_day, urgent: true, at: +e.createdAt, encounterId: e.id, item: { kind: "same_day", encounterId: e.id, signalKey: `checkin:${e.id}`, about: aboutOf(e) ?? "Your check-in", since: e.createdAt.toISOString() } });
  }
  // One row per visit: same-day > set up your plan > the summary is ready > the next to-do.
  const replaced = new Set<string>();
  for (const n of nextSteps) {
    const at = +n.signedAt;
    const signedAt = n.signedAt.toISOString();
    if (n.seenAsk) ranked.push({ rank: RANK.next_steps, urgent: false, at, encounterId: null, item: { kind: "specialist_seen", consultId: n.consultId, ...n.seenAsk } });
    if (n.sameDay) {
      ranked.push({ rank: RANK.seen_today, urgent: true, at, encounterId: null, item: { kind: "seen_today", consultId: n.consultId, from: n.from, specialty: n.sameDay.specialty, place: n.sameDay.place, signedAt } });
      replaced.add(n.consultId);
    } else if (n.setUp === false) {
      ranked.push({ rank: RANK.plan_setup, urgent: false, at, encounterId: null, item: { kind: "plan_setup", consultId: n.consultId, from: n.from, signedAt } });
      replaced.add(n.consultId);
    } else if (n.todo) {
      ranked.push({ rank: RANK.next_steps, urgent: false, at, encounterId: null, item: { kind: "todo", consultId: n.consultId, from: n.from, line: n.todo, signedAt } });
    }
  }
  for (let i = ranked.length - 1; i >= 0; i--) if (ranked[i].item.kind === "summary" && replaced.has((ranked[i].item as { consultId: string }).consultId)) ranked.splice(i, 1);
  // Dec 11 2026: while a doctor wants them seen today, no quiet to-do row competes with it (they return afterwards).
  if (ranked.some((r) => r.item.kind === "seen_today")) for (let i = ranked.length - 1; i >= 0; i--) if (ranked[i].item.kind === "todo") ranked.splice(i, 1);
  ranked.sort((a, b) => a.rank - b.rank || Number(b.urgent) - Number(a.urgent) || b.at - a.at);
  return {
    items: ranked.map((r) => r.item),
    encounterIds: [...new Set(ranked.map((r) => r.encounterId).filter((x): x is string => !!x))],
    unread: consults.filter((c) => (OPEN_STATUSES as ConsultStatus[]).includes(c.status)).reduce((n, c) => n + c._count.messages, 0),
  };
};

export class ActiveCareService {
  static async forPatient(patientId: string, now: Date = new Date()): Promise<ActiveCare> {
    const summarySince = new Date(now.getTime() - SUMMARY_DAYS * 86_400_000);
    const [consults, encounters, nextSteps] = await Promise.all([
      prisma.consultRequest.findMany({
        where: { patientId, OR: [{ status: { in: OPEN_STATUSES } }, { status: "DONE", record: { is: { patientViewedAt: null, signedAt: { gte: summarySince } } } }] },
        orderBy: { createdAt: "desc" },
        take: 20,
        select: {
          id: true,
          status: true,
          urgency: true,
          encounterId: true,
          createdAt: true,
          claimedBy: { select: { firstName: true, lastName: true } },
          encounter: { select: { complaintKey: true, complaintText: true } },
          record: { select: { signedAt: true, patientViewedAt: true } },
          calls: { where: { state: { in: ["RINGING", "ACTIVE"] as CallState[] } }, orderBy: { createdAt: "desc" }, take: 1, select: { id: true, state: true, createdAt: true } },
          _count: { select: { messages: { where: { senderType: "CLINICIAN", readAt: null } } } },
        },
      }),
      prisma.encounter.findMany({
        where: {
          patientId,
          status: { in: ["OPEN", "ABANDONED"] },
          createdAt: { gte: new Date(now.getTime() - SAME_DAY_HOURS * 3_600_000) },
          // "No consult yet": an expired request (nobody picked it up) still leaves the advice standing.
          consults: { none: { status: { in: [...OPEN_STATUSES, "DONE", "CANCELLED"] as ConsultStatus[] } } },
        },
        orderBy: { createdAt: "desc" },
        take: 10,
        select: {
          id: true,
          complaintKey: true,
          complaintText: true,
          createdAt: true,
          route: true,
          redFlags: true,
          events: { where: { kind: { in: ["assessment", "advised_same_day"] } }, orderBy: { seq: "desc" }, select: { kind: true, payload: true } },
        },
      }),
      CarePlanService.pendingByVisit(patientId, now).catch((e) => {
        console.warn("[active care] next steps unavailable", (e as Error)?.message);
        return [] as PendingSteps[];
      }),
    ]);
    return buildActiveCare(consults, encounters, now, nextSteps);
  }
}
