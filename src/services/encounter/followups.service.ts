import moment from "moment-timezone";
import prisma from "../../utility/prismaClient";
import { safeTz } from "../agent/memory/dates";
import threadStore from "../agent/memory/thread.store";
import { getPreference, SIGNAL_SCAN_HOUR } from "../agent/proactive/proactive.service";
import { queueNotification } from "../notifications/notifications.service";
import { SINGLE_LINES } from "../notifications/gate";
import EncounterService from "./model/encounter.model";
import { CarePlanService } from "../careplan/carePlan.service";

/**
 * THE MORNING CHECK-IN SWEEP (Nov 16 2026), once a day per patient at the
 * scan hour, before the digest in the same tick:
 *   1. close what the rules say is over (resolved / persisted / lapsed /
 *      escalated) — check-ins used to stay OPEN for ever;
 *   2. a follow-up due today is ASKED in the check-in's own conversation —
 *      the question (code-built, the same one Ollie asks in chat) is written
 *      there and the answer chips show — and a digest line says one is due.
 *      The push names the work, never the symptom.
 * Asking here logs `followup_asked` for the slot, so Ollie does not raise the
 * same question again in chat. A check-in with no conversation (the retired
 * stepped flow) gets the push only, and Ollie asks in the next chat.
 */

export const queueDueFollowUps = async (patientId: string) => {
  const pref = await getPreference(patientId);
  if (!pref.proactiveEnabled) return [];
  const due = (await EncounterService.followed(patientId)).filter((e) => e.raise && !e.answeredToday && !e.awaiting);
  const out: { id: string; threadId: string | null; status: string }[] = [];
  for (const e of due) {
    const slot = e.followUp.slot;
    let threadId: string | null = null;
    if (e.threadId && (await prisma.agentThread.findFirst({ where: { id: e.threadId, patientId, archivedAt: null }, select: { id: true } }))) {
      const asked = await EncounterService.askFollowUp(patientId, e.id, e.threadId);
      if (asked) {
        await threadStore.append(e.threadId, [{ role: "ASSISTANT", content: asked.question, meta: { followupAsked: { checkinId: e.id, day: e.followUp.day, via: "push" } } }]);
        await threadStore.markUnseen(e.threadId);
        threadId = e.threadId;
      }
    }
    const row = await queueNotification({
      userId: patientId,
      kind: "checkin_followup",
      title: "Ollie",
      body: SINGLE_LINES.checkin_followup,
      route: threadId ? `ollie?threadId=${threadId}` : "ollie",
      threadId,
      dedupeKey: `checkin_followup:${e.id}:${slot}`,
      mode: "digest",
    });
    out.push({ id: e.id, threadId, status: row.status });
  }
  return out;
};

/**
 * THE DOCTOR'S FOLLOW-UP (Dec 10 2026). A FOLLOW_UP step the patient confirmed
 * ("Ollie will check in on <date>") is asked on its day, in a new Ollie
 * conversation: a code-built question, and a system note telling Ollie what to
 * do with the answer — not better or worse → offer a check-in, whose doctor
 * request goes back to the same doctor (consult.model preferredFor). The patient
 * confirmed it, so it does not wait on the proactive setting; the push is the
 * generic follow-up line (no clinical text on a lock screen).
 */
export const askCarePlanFollowUps = async (patientId: string, today: string) => {
  await CarePlanService.ensureHandoverFollowUps(patientId);
  const due = await CarePlanService.dueFollowUps(patientId, today);
  const out: { actionId: string; threadId: string }[] = [];
  for (const f of due) {
    // Dec 11 2026: the visit's open to-dos (booked elsewhere is fine) are asked here, in one line — the app has no "mark as done".
    const todos = f.openTodos?.length ? f.openTodos.join(" and ") : null;
    const askTodos = todos ? ` Also ask once, in one line, whether they managed to ${todos} (booked elsewhere is fine); never push.` : "";
    const thread = await threadStore.create(patientId, { source: "PROACTIVE", title: `Checking in after your visit` });
    await threadStore.append(thread.id, [
      {
        role: "SYSTEM",
        content: f.handover
          ? `A week since their visit with ${f.from}${f.about ? ` about ${f.about.toLowerCase()}` : ""}; the doctor set no follow-up, so Ollo asks ONCE (ruling Dec 10 2026). Ask how it is now; nothing else. If it is not better or worse, offer to ask ${f.from} again: start a check-in (start_checkin) — a doctor request from it goes back to ${f.from}. If it is better, say so warmly in one line. Never advise on treatment or medication.${askTodos}`
          : `Follow-up ${f.from} asked for at their visit${f.reason ? ` (the doctor's words: "${f.reason}")` : ""}. Ask how things are; nothing else. If they say it is not better or worse, offer to start a check-in (start_checkin) — a doctor request from it goes back to ${f.from}. If it is better, say so warmly in one line. Never advise on treatment or medication.${askTodos}`,
        meta: { carePlanFollowUp: { consultId: f.consultId, actionId: f.actionId } },
      },
      { role: "ASSISTANT", content: `${f.handover ? `It's been a week since your visit with ${f.from}${f.about ? ` about your ${f.about.toLowerCase()}` : ""}. How is it now — better, about the same, or worse?` : `It's the day ${f.from} asked me to check in after your visit. How are things now — better, about the same, or worse?`}${todos ? ` And did you manage to ${todos}?` : ""}`, meta: { carePlanFollowUp: { consultId: f.consultId, actionId: f.actionId } } },
    ]);
    await threadStore.markUnseen(thread.id);
    await CarePlanService.markAsked(patientId, f.actionId, f.data, thread.id);
    await queueNotification({
      userId: patientId,
      kind: "checkin_followup",
      title: "Ollie",
      body: SINGLE_LINES.checkin_followup,
      route: `ollie?threadId=${thread.id}`,
      threadId: thread.id,
      dedupeKey: `careplan_followup:${f.actionId}`,
      mode: "digest",
    });
    out.push({ actionId: f.actionId, threadId: thread.id });
  }
  return out;
};

/**
 * NO DOCTOR TOOK IT (Dec 16 2026). A request that EXPIRED unclaimed in the
 * last 3 days gets ONE "How are you feeling now?" in a new Ollie conversation,
 * on the same morning sweep (no scheduler of its own). The SYSTEM note tells
 * Ollie what the answer leads to: worse or new → the warning-sign rules as
 * usual; same-day request → urgent care today (911 if worse); otherwise send it
 * again or book a visit. Marked on the consult (`followUpAskedAt`), so once only.
 */
export const EXPIRED_FOLLOWUP_DAYS = 3;
export const askExpiredConsultFollowUps = async (patientId: string, now = new Date()) => {
  const rows = await prisma.consultRequest.findMany({
    where: { patientId, status: "EXPIRED", followUpAskedAt: null, updatedAt: { gte: new Date(now.getTime() - EXPIRED_FOLLOWUP_DAYS * 86_400_000) } },
    orderBy: { updatedAt: "desc" },
    select: { id: true, urgency: true },
  });
  const out: { consultId: string; threadId: string }[] = [];
  for (const c of rows) {
    // Claim it first: a second sweep never asks twice.
    const claimed = await prisma.consultRequest.updateMany({ where: { id: c.id, followUpAskedAt: null }, data: { followUpAskedAt: now } });
    if (!claimed.count) continue;
    const thread = await threadStore.create(patientId, { source: "PROACTIVE", title: "Checking in" });
    const next =
      c.urgency === "URGENT"
        ? "If it is the same or worse: an urgent care clinic today, and if it gets worse, call 911."
        : "If it is the same or worse: they can send the request again from the request screen, or book a visit.";
    await threadStore.append(thread.id, [
      {
        role: "SYSTEM",
        content: `Their doctor request expired: no Ollo doctor took it in time (Dec 16 2026 rule: never silent). Ask how they are now; nothing else. ${next} If they describe something new or worse, the warning-sign rules apply as usual. If it is better, say so warmly in one line. Never say a doctor has it, never advise on treatment or medication.`,
        meta: { expiredConsultFollowUp: { consultId: c.id } },
      },
      { role: "ASSISTANT", content: "No doctor was free to take your request in time — I'm sorry about that. How are you feeling now: better, about the same, or worse?", meta: { expiredConsultFollowUp: { consultId: c.id } } },
    ]);
    await threadStore.markUnseen(thread.id);
    await queueNotification({ userId: patientId, kind: "checkin_followup", title: "Ollie", body: SINGLE_LINES.checkin_followup, route: `ollie?threadId=${thread.id}`, threadId: thread.id, dedupeKey: `consult_expired_followup:${c.id}`, mode: "digest" });
    out.push({ consultId: c.id, threadId: thread.id });
  }
  return out;
};

export const runCheckinsFor = async (patientId: string, today?: string) => {
  const closed = await EncounterService.autoCloseFor(patientId);
  const asked = await queueDueFollowUps(patientId);
  const tz = today ? null : safeTz((await prisma.patient.findUnique({ where: { id: patientId }, select: { timeZone: true } }))?.timeZone);
  const doctorAsked = await askCarePlanFollowUps(patientId, today ?? moment().tz(tz!).format("YYYY-MM-DD"));
  const expiredAsked = await askExpiredConsultFollowUps(patientId);
  return { closed, asked: [...asked, ...doctorAsked.map((d) => ({ id: d.actionId, threadId: d.threadId, status: "queued" })), ...expiredAsked.map((d) => ({ id: d.consultId, threadId: d.threadId, status: "queued" }))] };
};

/** Called once per UTC hour by the agent tick: patients whose local clock is at the scan hour. */
export const runCheckinsDue = async (now = new Date()) => {
  const patients = await prisma.patient.findMany({
    // Also anyone with a confirmed doctor's follow-up not asked yet (Dec 10 2026).
    where: { subAccountOf: null, OR: [{ encounters: { some: { status: { in: ["OPEN", "ABANDONED"] } } } }, { carePlanActions: { some: { type: "FOLLOW_UP", status: "DONE" } } }, { consults: { some: { status: "DONE", record: { signedAt: { gte: new Date(now.getTime() - 8 * 86_400_000) } } } } }, { consults: { some: { status: "EXPIRED", followUpAskedAt: null, updatedAt: { gte: new Date(now.getTime() - EXPIRED_FOLLOWUP_DAYS * 86_400_000) } } } }] },
    select: { id: true, timeZone: true },
  });
  let closed = 0;
  let asked = 0;
  for (const p of patients) {
    if (moment(now).tz(safeTz(p.timeZone)).hour() !== SIGNAL_SCAN_HOUR) continue;
    try {
      const r = await runCheckinsFor(p.id, moment(now).tz(safeTz(p.timeZone)).format("YYYY-MM-DD"));
      closed += r.closed.length;
      asked += r.asked.length;
    } catch (e) {
      console.error(`check-in sweep failed for ${p.id}`, e);
    }
  }
  return { closed, asked };
};
