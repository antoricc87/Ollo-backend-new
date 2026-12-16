import { Response } from "express";
import { verifyToken } from "../../utils/auth_token";
import Util from "../../utils/response";
import { ConsultError, PatientConsultService } from "../seam/phase1/consult.model";
import EncounterService from "../encounter/model/encounter.model";
import { cleanContent, ConsultThreadService, MAX_MESSAGE_CHARS } from "../seam/phase1/consultThread.model";
import { ConsultCallService } from "../seam/phase1/consultCall.model";
import { ConsultRecordService } from "../seam/phase1/consultRecord.model";
import { ActiveCareService } from "../seam/phase1/activeCare.model";
import prisma from "../../utility/prismaClient";
import { parseDoc, renderPdf } from "./visitDocuments";
import { CarePlanError, CarePlanService } from "../careplan/carePlan.service";
import { availabilityForPatient } from "../seam/phase1/availability";
import { evaluateText } from "../encounter/domain/redflags";

/**
 * Patient consult requests (Phase 1) — patient token; identity ONLY from
 * `request.user.id`. A consult is opened by the check-in (route OLLO_DOCTOR),
 * never by this API; the patient can read it and cancel it while WAITING.
 */
const handler =
  (name: string, fn: (patientId: string, req: any) => Promise<unknown>, okMsg: string) =>
  async (req: any, res: Response) => {
    try {
      const data = await fn(String(req.user.id), req);
      if (data === null) return res.status(404).json(Util.error({}, "Consult not found"));
      return res.status(200).json(Util.success(data, okMsg));
    } catch (e) {
      if (e instanceof ConsultError || e instanceof CarePlanError) return res.status(e.status).json(Util.error({}, e.message));
      console.error(`consults: ${name} failed`, e);
      return res.status(500).json(Util.error({}, `Could not ${name}`));
    }
  };

export default class Routes {
  app: any;
  constructor(app: any) {
    this.app = app;
  }

  appRoutes() {
    // Can a doctor take a request now, and what to tell the patient (Dec 16 2026). The caller's own data only; unknown when the clinician service can't be reached.
    this.app.get("/api/consults/availability", verifyToken, async (req: any, res: Response) => {
      const urgency = req.query?.urgency === "URGENT" ? "URGENT" : "ROUTINE";
      try {
        return res.status(200).json(Util.success(await availabilityForPatient(String(req.user.id), urgency), "Availability fetched"));
      } catch (e) {
        console.error("consults: availability failed", e);
        return res.status(500).json(Util.error({}, "Could not check availability"));
      }
    });
    // "Ask an Ollo doctor" from a check-in: idempotent (returns the open consult if there is one).
    // `changed` (Dec 16 2026): their answer to "Anything changed or getting worse?" when the request would wait overnight —
    // screened like anything they tell Ollie; a warning sign means 911, not a request.
    this.app.post("/api/consults", verifyToken, async (req: any, res: Response) => {
      const encounterId = typeof req.body?.encounterId === "string" ? req.body.encounterId.trim() : "";
      if (!encounterId) return res.status(400).json(Util.error({}, "encounterId is required"));
      const changed = typeof req.body?.changed === "string" ? req.body.changed.trim().slice(0, 1000) : "";
      try {
        const patientId = String(req.user.id);
        if (changed) {
          const flag = evaluateText(changed);
          const noted = await EncounterService.noteChangedBeforeRequest(patientId, encounterId, changed, flag?.ruleId ?? null);
          if (noted === undefined) return res.status(404).json(Util.error({}, "Check-in not found"));
          if (flag) return res.status(409).json(Util.error({ code: "emergency" }, "What you described needs emergency care now. Call 911 — don't wait for a doctor's reply."));
        }
        const open = await EncounterService.askOlloDoctor(patientId, encounterId);
        if (open === undefined) return res.status(404).json(Util.error({}, "Check-in not found"));
        if (open === null) return res.status(422).json(Util.error({ code: "not_available" }, "A doctor request isn't available for this check-in"));
        return res.status(200).json(Util.success(await PatientConsultService.get(patientId, open.id), "Sent to the Ollo doctors"));
      } catch (e) {
        console.error("consults: request failed", e);
        return res.status(500).json(Util.error({}, "Could not send the request"));
      }
    });
    // Everything open with a doctor, for the dashboard strip (before /:id). Read-only: never marks messages read.
    this.app.get("/api/consults/active", verifyToken, handler("load your active care", (p) => ActiveCareService.forPatient(p), "Active care fetched"));
    this.app.get("/api/consults", verifyToken, handler("list consults", (p) => PatientConsultService.list(p), "Consults fetched"));
    this.app.get("/api/consults/:id", verifyToken, handler("fetch the consult", (p, req) => PatientConsultService.get(p, String(req.params.id)), "Consult fetched"));
    // The visit's next steps (Dec 10 2026): recommendations; nothing is applied until the patient confirms one here.
    this.app.get("/api/consults/:id/next-steps", verifyToken, handler("load your next steps", (p, req) => CarePlanService.list(p, String(req.params.id)), "Next steps fetched"));
    // "Set this up" (Dec 11 2026): the plan rows the patient left ticked, in one go; unticked rows stay suggested.
    this.app.post("/api/consults/:id/next-steps/apply", verifyToken, handler("set up your plan", (p, req) => {
      const ids = Array.isArray(req.body?.itemIds) ? req.body.itemIds.filter((x: unknown): x is string => typeof x === "string" && x.length <= 64).slice(0, 40) : [];
      return CarePlanService.apply(p, String(req.params.id), ids);
    }, "Plan set up"));
    // Lab tests booked in the app: marked done from the patient's own confirmed booking.
    this.app.post("/api/consults/:id/next-steps/booked", verifyToken, handler("save the booking", (p, req) => {
      const ids = Array.isArray(req.body?.itemIds) ? req.body.itemIds.filter((x: unknown): x is string => typeof x === "string" && x.length <= 64).slice(0, 40) : [];
      return CarePlanService.booked(p, String(req.params.id), String(req.body?.bookingId ?? ""), ids);
    }, "Booking saved"));
    this.app.post("/api/consults/:id/next-steps/:itemId/done", verifyToken, handler("save that step", (p, req) => {
      const bookedOn = typeof req.body?.bookedOn === "string" && req.body.bookedOn.trim() ? req.body.bookedOn.trim() : null;
      return CarePlanService.act(p, String(req.params.id), String(req.params.itemId), "done", { bookedOn, seen: req.body?.seen === true });
    }, "Step saved"));
    // Specialists for a referral: the registry gets the taxonomy and a location only (Step 2).
    this.app.get("/api/consults/:id/next-steps/:itemId/specialists", verifyToken, handler("find specialists", (p, req) => CarePlanService.specialists(p, String(req.params.id), String(req.params.itemId), { zip: typeof req.query?.zip === "string" ? req.query.zip : null }), "Specialists fetched"));
    this.app.post("/api/consults/:id/next-steps/:itemId/dismiss", verifyToken, handler("save that step", (p, req) => CarePlanService.act(p, String(req.params.id), String(req.params.itemId), "dismiss"), "Step saved"));
    // The consult's conversation with the doctor who picked it up (not Ollie, not the care-team chat).
    this.app.get("/api/consults/:id/messages", verifyToken, handler("fetch the conversation", (p, req) => ConsultThreadService.patientThread(p, String(req.params.id)), "Messages fetched"));
    this.app.post("/api/consults/:id/messages", verifyToken, async (req: any, res: Response) => {
      const content = cleanContent(req.body?.content);
      if (!content) return res.status(400).json(Util.error({}, `Write 1–${MAX_MESSAGE_CHARS} characters`));
      // replyTo (Dec 14 2026): the questionId of the doctor's question this answers (its card).
      const replyTo = typeof req.body?.replyTo === "string" && /^[A-Za-z0-9_-]{6,64}$/.test(req.body.replyTo) ? req.body.replyTo : null;
      if (req.body?.replyTo && !replyTo) return res.status(400).json(Util.error({}, "replyTo is not a question id"));
      return handler("send the message", (p) => ConsultThreadService.patientSend(p, String(req.params.id), content, replyTo), "Message sent")(req, res);
    });
    // Join the video call the doctor started (the patient never starts one) → {call, roomUrl, token}.
    this.app.post("/api/consults/:id/call/join", verifyToken, handler("join the call", (p, req) => ConsultCallService.patientJoin(p, String(req.params.id)), "Call ready"));
    // What the doctor shared when they finished the visit; data null = not shared yet.
    this.app.get("/api/consults/:id/record", verifyToken, async (req: any, res: Response) => {
      try {
        const r = await ConsultRecordService.forPatient(String(req.user.id), String(req.params.id));
        if (r === undefined) return res.status(404).json(Util.error({}, "Consult not found"));
        return res.status(200).json(Util.success(r, r ? "Record fetched" : "Not shared yet"));
      } catch (e) {
        console.error("consults: fetch the record failed", e);
        return res.status(500).json(Util.error({}, "Could not fetch the record"));
      }
    });
    // One of its documents as a PDF: summary | note | referral-<n>. Built on request, never stored.
    this.app.get("/api/consults/:id/record/documents/:doc", verifyToken, async (req: any, res: Response) => {
      try {
        const patientId = String(req.user.id);
        const rec = await ConsultRecordService.forPatient(patientId, String(req.params.id));
        if (!rec) return res.status(404).json(Util.error({}, rec === undefined ? "Consult not found" : "Not shared yet"));
        const doc = parseDoc(String(req.params.doc), rec);
        if (!doc) return res.status(404).json(Util.error({}, "Document not found"));
        const p = await prisma.patient.findUnique({ where: { id: patientId }, select: { firstName: true, middleName: true, lastName: true, dob: true } });
        const name = [p?.firstName, p?.middleName, p?.lastName].map((x) => (x ?? "").trim()).filter(Boolean).join(" ");
        const { bytes, filename } = await renderPdf(doc, rec, { name, dob: p?.dob ?? null });
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
        res.setHeader("Cache-Control", "private, no-store");
        return res.status(200).send(Buffer.from(bytes));
      } catch (e) {
        console.error("consults: build the document failed", e);
        return res.status(500).json(Util.error({}, "Could not build the document"));
      }
    });
    this.app.post("/api/consults/:id/cancel", verifyToken, handler("cancel the consult", (p, req) => PatientConsultService.cancel(p, String(req.params.id)), "Consult cancelled"));
  }

  routesConfig() {
    this.appRoutes();
  }
}
module.exports = Routes;
