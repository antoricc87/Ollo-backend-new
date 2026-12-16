import SeamHandler from "./controller/seam.controller";
import Phase1 from "./controller/phase1.controller";
import { logSeamAccess, requireClinician, requireGrant, requireSeamKey } from "./seam.auth";

/**
 * `/api/seam/*` — service-to-service API for the clinician service.
 * Bearer service key on every route; clinician header + grant check on
 * patient-scoped ones. Nothing here accepts a patient JWT.
 */
export default class Routes {
  app: any;
  constructor(app: any) {
    this.app = app;
  }

  appRoutes() {
    this.app.get("/api/seam/health", logSeamAccess("health"), requireSeamKey, SeamHandler.health);
    this.app.put("/api/seam/clinicians/:externalId", logSeamAccess("clinician.upsert"), requireSeamKey, SeamHandler.upsertClinician);
    // Patient-scoped reads (S2): key → clinician → active grant → handler. Access-logged first so denials show up too.
    // Phase 1: ?role=PRIMARY filter + careRole on every row (replaces the S2 handler, same shape otherwise).
    this.app.get("/api/seam/patients", logSeamAccess("patients"), requireSeamKey, requireClinician, Phase1.patients);
    const scoped = (resource: string, handler: any) => [logSeamAccess(resource), requireSeamKey, requireClinician, requireGrant("id"), handler];
    this.app.get("/api/seam/patients/:id/snapshot", ...scoped("snapshot", SeamHandler.snapshot));
    this.app.get("/api/seam/patients/:id/labs/current", ...scoped("labs.current", SeamHandler.labsCurrent));
    this.app.get("/api/seam/patients/:id/labs/risk", ...scoped("labs.risk", SeamHandler.labsRisk));
    this.app.get("/api/seam/patients/:id/plan", ...scoped("plan", SeamHandler.plan));
    this.app.get("/api/seam/patients/:id/trackers", ...scoped("trackers", SeamHandler.trackers));
    // S4: schedule & bookings (clinician-scoped, not patient-scoped)
    this.app.put("/api/seam/clinicians/:externalId/availability", logSeamAccess("availability.replace"), requireSeamKey, requireClinician, SeamHandler.replaceAvailability);
    this.app.get("/api/seam/clinicians/:externalId/bookings", logSeamAccess("bookings"), requireSeamKey, requireClinician, SeamHandler.bookings);
    this.app.post("/api/seam/bookings/:id/status", logSeamAccess("booking.status"), requireSeamKey, requireClinician, SeamHandler.bookingStatus);
    // S5: messaging
    this.app.get("/api/seam/clinicians/:externalId/chats", logSeamAccess("chats"), requireSeamKey, requireClinician, SeamHandler.chats);
    this.app.get("/api/seam/chats/:id", logSeamAccess("chat"), requireSeamKey, requireClinician, SeamHandler.chat);
    this.app.post("/api/seam/chats/:id/messages", logSeamAccess("chat.send"), requireSeamKey, requireClinician, SeamHandler.sendMessage);
    this.app.post("/api/seam/patients/:id/chats", ...scoped("chat.start", SeamHandler.startChat));
    // Phase 1 (Ollo-Clinician-Service/docs/phase1-seam-contract.md #3–#11)
    this.app.get("/api/seam/patients/:id/care-team", ...scoped("careteam", Phase1.careTeam));
    this.app.put("/api/seam/patients/:id/primary", logSeamAccess("careteam.primary"), requireSeamKey, requireClinician, Phase1.setPrimary);
    this.app.get("/api/seam/patients/:id/encounters", ...scoped("encounters", Phase1.encounters));
    this.app.get("/api/seam/encounters/:id/handout", logSeamAccess("handout"), requireSeamKey, requireClinician, Phase1.handout);
    this.app.get("/api/seam/consults", logSeamAccess("consults"), requireSeamKey, requireClinician, Phase1.consults);
    this.app.get("/api/seam/consults/:id", logSeamAccess("consult"), requireSeamKey, requireClinician, Phase1.consult);
    this.app.post("/api/seam/consults/:id/claim", logSeamAccess("consult.claim"), requireSeamKey, requireClinician, Phase1.claim);
    this.app.post("/api/seam/consults/:id/status", logSeamAccess("consult.status"), requireSeamKey, requireClinician, Phase1.status);
    this.app.post("/api/seam/consults/:id/wait", logSeamAccess("consult.wait"), requireSeamKey, requireClinician, Phase1.consultWait);
    this.app.get("/api/seam/consults/:id/messages", logSeamAccess("consult.messages"), requireSeamKey, requireClinician, Phase1.consultMessages);
    this.app.post("/api/seam/consults/:id/messages", logSeamAccess("consult.message.send"), requireSeamKey, requireClinician, Phase1.consultSend);
    this.app.post("/api/seam/consults/:id/call", logSeamAccess("consult.call.start"), requireSeamKey, requireClinician, Phase1.callStart);
    this.app.put("/api/seam/consults/:id/record", logSeamAccess("consult.record.publish"), requireSeamKey, requireClinician, Phase1.consultRecord);
    this.app.post("/api/seam/consults/:id/call/end", logSeamAccess("consult.call.end"), requireSeamKey, requireClinician, Phase1.callEnd);
    this.app.get("/api/seam/consults/:id/call-transcripts", logSeamAccess("consult.call.transcripts"), requireSeamKey, requireClinician, Phase1.callTranscripts);
    this.app.get("/api/seam/events", logSeamAccess("events"), requireSeamKey, Phase1.events);
    this.app.get("/api/seam/whoami", logSeamAccess("whoami"), requireSeamKey, requireClinician, SeamHandler.whoami);
  }

  routesConfig() {
    this.appRoutes();
  }
}

module.exports = Routes;
