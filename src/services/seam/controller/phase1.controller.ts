/**
 * Phase 1 seam handlers (#2–#11). Handler-level refusals use the JSON envelope;
 * an unknown route keeps Express's default non-JSON 404 (the clinician side
 * reads that as "route not built yet").
 */
import { Response } from "express";
import type { ConsultStatus } from "@prisma/client";
import Util from "../../../utils/response";
import { SeamRequest } from "../seam.auth";
import { CONSULT_STATUSES, consultRecordSchema, consultStatusSchema, setPrimarySchema } from "../seam.schema";
import { SeamPatientService } from "../model/seam.model";
import { ConsultError, ConsultService, OPEN_STATUSES } from "../phase1/consult.model";
import { SeamCareTeamService } from "../phase1/careTeam.model";
import { feed } from "../events/seamEvents";
import { cleanContent, cleanQuestion, ConsultThreadService, MAX_MESSAGE_CHARS } from "../phase1/consultThread.model";
import { ConsultCallService } from "../phase1/consultCall.model";
import { ConsultRecordService, type RecordInput } from "../phase1/consultRecord.model";

const caller = (req: SeamRequest) => {
  const c = req.seam!.clinician!;
  return { id: c.id, externalId: c.externalId, licensedStates: c.licensedStates ?? [] };
};

/** Run a handler body; ConsultError → its status, anything else → 500 (logged, no detail to the caller). */
const run =
  (name: string, fn: (req: SeamRequest, res: Response) => Promise<unknown>) =>
  async (req: SeamRequest, res: Response) => {
    try {
      await fn(req, res);
    } catch (e) {
      if (e instanceof ConsultError) return res.status(e.status).json(Util.error({}, e.message));
      console.error(`seam: ${name} failed`, e);
      return res.status(500).json(Util.error({}, `${name} failed`));
    }
  };

const parseStatuses = (raw: unknown): ConsultStatus[] | null => {
  if (raw === undefined || raw === "") return [...OPEN_STATUSES];
  const xs = String(raw).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  if (!xs.length || xs.some((s) => !(CONSULT_STATUSES as readonly string[]).includes(s))) return null;
  return [...new Set(xs)] as ConsultStatus[];
};

class Phase1Handler {
  /** #2: `?role=PRIMARY` filters to patients where the caller is PRIMARY; rows carry careRole. */
  patients = run("Patients fetch", async (req, res) => {
    const role = req.query.role === undefined ? undefined : String(req.query.role).toUpperCase();
    if (role !== undefined && role !== "PRIMARY" && role !== "MEMBER") return res.status(400).json(Util.error({}, "role must be PRIMARY or MEMBER"));
    res.status(200).json(Util.success(await SeamPatientService.patientsOf(req.seam!.clinician!.id, role as "PRIMARY" | "MEMBER" | undefined), "Patients fetched"));
  });

  /** #3 (grant checked by the route). */
  careTeam = run("Care team fetch", async (req, res) => {
    res.status(200).json(Util.success(await SeamCareTeamService.careTeam(req.seam!.patientId ?? String(req.params.id)), "Care team fetched"));
  });

  /** #4 */
  setPrimary = run("Primary update", async (req, res) => {
    const parsed = setPrimarySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(Util.error(parsed.error.flatten().fieldErrors, "Invalid payload"));
    const patientId = String(req.params.id);
    req.seam = { ...req.seam, patientId };
    res.status(200).json(Util.success(await SeamCareTeamService.setPrimary(patientId, parsed.data.clinicianExternalId), "Primary updated"));
  });

  /** #5 (grant checked by the route). */
  encounters = run("Encounters fetch", async (req, res) => {
    res.status(200).json(Util.success(await SeamCareTeamService.encounters(req.seam!.patientId!), "Encounters fetched"));
  });

  /** #6 */
  handout = run("Handout fetch", async (req, res) => {
    const r = await SeamCareTeamService.handout(caller(req), String(req.params.id));
    req.seam = { ...req.seam, patientId: r.patientId };
    if (!r.handout) return res.status(404).json(Util.error({}, "Encounter not found"));
    res.status(200).json(Util.success(r.handout, "Handout fetched"));
  });

  /** #7 */
  consults = run("Consults fetch", async (req, res) => {
    const statuses = parseStatuses(req.query.status);
    if (!statuses) return res.status(400).json(Util.error({}, `status must be a comma list of ${CONSULT_STATUSES.join(", ")}`));
    res.status(200).json(Util.success(await ConsultService.list(caller(req), statuses), "Consults fetched"));
  });

  /** #8 */
  consult = run("Consult fetch", async (req, res) => {
    const c = await ConsultService.get(caller(req), String(req.params.id));
    if (!c) return res.status(404).json(Util.error({}, "Consult not found"));
    req.seam = { ...req.seam, patientId: c.patientId };
    res.status(200).json(Util.success(c, "Consult fetched"));
  });

  /** #9 */
  claim = run("Consult claim", async (req, res) => {
    const c = await ConsultService.claim(caller(req), String(req.params.id));
    req.seam = { ...req.seam, patientId: c.patientId };
    res.status(200).json(Util.success(c, "Consult claimed"));
  });

  /** #10 */
  status = run("Consult status", async (req, res) => {
    const parsed = consultStatusSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(Util.error(parsed.error.flatten().fieldErrors, "Invalid status payload"));
    const c = await ConsultService.setStatus(caller(req), String(req.params.id), parsed.data.status, parsed.data.visitExternalId);
    req.seam = { ...req.seam, patientId: c.patientId };
    res.status(200).json(Util.success(c, "Consult updated"));
  });

  /** #19 (Dec 16 2026) — reply-by and the patient's wait notice for an unclaimed consult. */
  consultWait = run("Consult wait update", async (req, res) => {
    const b = req.body ?? {};
    const replyBy = b.replyBy === undefined ? undefined : b.replyBy === null ? null : new Date(String(b.replyBy));
    if (replyBy && Number.isNaN(replyBy.getTime())) return res.status(400).json(Util.error({}, "replyBy must be an ISO time or null"));
    const notice = b.notice === undefined ? undefined : b.notice === "options" || b.notice === "overdue" ? b.notice : null;
    if (notice === null) return res.status(400).json(Util.error({}, 'notice must be "options" or "overdue"'));
    if (replyBy === undefined && notice === undefined) return res.status(400).json(Util.error({}, "Nothing to change"));
    const r = await ConsultService.setWait(String(req.params.id), { replyBy, notice });
    req.seam = { ...req.seam, patientId: r.patientId };
    res.status(200).json(Util.success({ ok: true }, "Consult wait updated"));
  });

  /** #12 — the consult's conversation; the claimer only. */
  consultMessages = run("Consult messages fetch", async (req, res) => {
    const r = await ConsultThreadService.clinicianThread(caller(req).id, String(req.params.id), { markRead: req.query?.markRead !== "0" });
    req.seam = { ...req.seam, patientId: r.patientId };
    res.status(200).json(Util.success(r.thread, "Messages fetched"));
  });

  /** #13 — the claimer writes to the patient; 409 once the consult has ended. */
  consultSend = run("Consult message send", async (req, res) => {
    const content = cleanContent(req.body?.content);
    if (!content) return res.status(400).json(Util.error({}, `content must be 1–${MAX_MESSAGE_CHARS} characters`));
    // Dec 14 2026: a question asked from the visit carries {questionId, options?}.
    const question = req.body?.question === undefined || req.body?.question === null ? null : cleanQuestion(req.body.question);
    if (req.body?.question && !question) return res.status(400).json(Util.error({}, "question must be {questionId, options?: up to 4 short answers}"));
    const r = await ConsultThreadService.clinicianSend(caller(req).id, String(req.params.id), content, question);
    req.seam = { ...req.seam, patientId: r.patientId };
    res.status(200).json(Util.success(r.message, "Message sent"));
  });

  /** #14 — the claimer starts (or rejoins) the consult's video call → {call, roomUrl, token}. */
  callStart = run("Consult call start", async (req, res) => {
    const r = await ConsultCallService.start(caller(req).id, String(req.params.id));
    req.seam = { ...req.seam, patientId: r.patientId };
    res.status(200).json(Util.success({ call: r.call, roomUrl: r.roomUrl, token: r.token }, "Call ready"));
  });

  /** #15 — the claimer ends the call for both sides → {call}. */
  callEnd = run("Consult call end", async (req, res) => {
    const r = await ConsultCallService.end(caller(req).id, String(req.params.id));
    req.seam = { ...req.seam, patientId: r.patientId };
    res.status(200).json(Util.success({ call: r.call }, "Call ended"));
  });

  /** #17 — the claimer reads the transcripts of the consult's transcribed calls (test mode) → {transcripts}. */
  callTranscripts = run("Consult call transcripts", async (req, res) => {
    const r = await ConsultCallService.transcripts(caller(req).id, String(req.params.id));
    req.seam = { ...req.seam, patientId: r.patientId };
    res.status(200).json(Util.success({ transcripts: r.transcripts }, "Call transcripts"));
  });

  /** #16 — the claimer shares the finished visit with the patient (idempotent; republish after an addendum) → {record, created}. */
  consultRecord = run("Consult record publish", async (req, res) => {
    const parsed = consultRecordSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(Util.error({}, parsed.error.issues[0]?.message ?? "Invalid record"));
    const r = await ConsultRecordService.publish(caller(req).id, String(req.params.id), parsed.data as RecordInput);
    req.seam = { ...req.seam, patientId: r.patientId };
    res.status(200).json(Util.success({ record: r.record, created: r.created }, "Record shared"));
  });

  /** #11 (bearer key only). */
  events = run("Events fetch", async (req, res) => {
    const after = Math.max(0, parseInt(String(req.query.after ?? "0"), 10) || 0);
    const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit ?? "100"), 10) || 100));
    res.status(200).json(Util.success(await feed(after, limit), "Events fetched"));
  });
}

export default new Phase1Handler();
