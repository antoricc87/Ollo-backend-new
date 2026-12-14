import { Response } from "express";
import Util from "../../../utils/response";
import EncounterService from "../model/encounter.model";
import threadStore from "../../agent/memory/thread.store";
import { sameDayCardOnEnd } from "../../agent/tools/checkin.tools";

/** What Ollie says above the card when they stop before the assessment with a same-day sign on record. */
const SAME_DAY_ON_END = "Before you go: something you told me is worth having looked at today. An Ollo doctor can see what you've answered so far.";

/** Patient identity always comes from the verified token — never from the body. */

const ROUTES = ["OWN_DOCTOR", "OLLO_DOCTOR", "TRACKING", "CRISIS", "UNDECIDED"];
const TRENDS = ["BETTER", "SAME", "WORSE"];
const STATUSES = ["OPEN", "CLOSED", "ABANDONED"];

class EncounterHandler {
  async start(request: any, response: Response) {
    const { id } = request.user;
    const { complaint } = request.body ?? {};
    if (typeof complaint !== "string" || complaint.trim().length < 2)
      return response.status(400).json(Util.error({}, "Tell me what's going on in a few words"));
    try {
      const result = await EncounterService.start(id, complaint);
      // The same complaint is already on record: the screen opens that one instead of a duplicate (Oct 8 2026).
      if ("existing" in result) {
        const current = await EncounterService.get(id, result.existing.row.id);
        return response.status(200).json(Util.success({ ...current, existing: true }, "Check-in already on record"));
      }
      return response.status(200).json(Util.success(result, "Check-in started"));
    } catch (error) {
      console.error("Error starting check-in", error);
      return response.status(400).json(Util.error({ error }, "Could not start the check-in"));
    }
  }

  async fetch(request: any, response: Response) {
    const { id } = request.user;
    try {
      const result = await EncounterService.get(id, request.params.encounterId);
      if (!result) return response.status(404).json(Util.error({}, "Check-in not found"));
      return response.status(200).json(Util.success(result, "Check-in"));
    } catch (error) {
      console.error("Error fetching check-in", error);
      return response.status(400).json(Util.error({ error }, "Could not load the check-in"));
    }
  }

  async summary(request: any, response: Response) {
    const { id } = request.user;
    try {
      const result = await EncounterService.summary(id, request.params.encounterId);
      if (!result) return response.status(404).json(Util.error({}, "Check-in not found"));
      return response.status(200).json(Util.success(result, "Check-in summary"));
    } catch (error) {
      console.error("Error loading check-in summary", error);
      return response.status(400).json(Util.error({ error }, "Could not load the check-in"));
    }
  }

  async list(request: any, response: Response) {
    const { id } = request.user;
    const status = request.query?.status;
    if (status && !STATUSES.includes(status)) return response.status(400).json(Util.error({}, "status must be OPEN, CLOSED or ABANDONED"));
    try {
      const result = await EncounterService.list(id, status);
      return response.status(200).json(Util.success(result, "Check-ins"));
    } catch (error) {
      console.error("Error listing check-ins", error);
      return response.status(400).json(Util.error({ error }, "Could not load check-ins"));
    }
  }

  /** Open episodes with a due follow-up or a persistence nudge — the dashboard row. */
  async open(request: any, response: Response) {
    const { id } = request.user;
    try {
      const result = await EncounterService.openEpisodes(id);
      return response.status(200).json(Util.success(result, "Open check-ins"));
    } catch (error) {
      console.error("Error loading open check-ins", error);
      return response.status(400).json(Util.error({ error }, "Could not load open check-ins"));
    }
  }

  async answer(request: any, response: Response) {
    const { id } = request.user;
    const { slotKey, value, text } = request.body ?? {};
    if (typeof slotKey !== "string" || !slotKey) return response.status(400).json(Util.error({}, "slotKey is required"));
    if (value === undefined && typeof text !== "string") return response.status(400).json(Util.error({}, "Send either value or text"));
    try {
      const result = await EncounterService.answer(id, request.params.encounterId, slotKey, value, text);
      if (!result) return response.status(404).json(Util.error({}, "Check-in not found"));
      return response.status(200).json(Util.success(result, "Answer recorded"));
    } catch (error: any) {
      console.error("Error recording answer", error);
      return response.status(400).json(Util.error({ error }, error?.message ?? "Could not record that"));
    }
  }

  /** The body figure was tapped: keep which regions (the words follow as an ordinary message). */
  async regions(request: any, response: Response) {
    const { id } = request.user;
    const { slotKey, regions } = request.body ?? {};
    if (typeof slotKey !== "string" || !slotKey) return response.status(400).json(Util.error({}, "slotKey is required"));
    try {
      const result = await EncounterService.markRegions(id, request.params.encounterId, slotKey, regions);
      if (!result) return response.status(404).json(Util.error({}, "Check-in not found"));
      return response.status(200).json(Util.success(result, "Regions recorded"));
    } catch (error: any) {
      return response.status(400).json(Util.error({}, error?.message ?? "Could not record that"));
    }
  }

  async handout(request: any, response: Response) {
    const { id } = request.user;
    try {
      const result = await EncounterService.handout(id, request.params.encounterId);
      if (!result) return response.status(404).json(Util.error({}, "Check-in not found"));
      return response.status(200).json(Util.success(result, "Summary for your clinician"));
    } catch (error) {
      console.error("Error building handout", error);
      return response.status(400).json(Util.error({ error }, "Could not build the summary"));
    }
  }

  /** "Correct an answer" (Dec 14 2026): the patient clears a warning-sign answer they gave by mistake. Own check-in only. */
  async correctFlag(request: any, response: Response) {
    const { id } = request.user;
    const ruleId = typeof request.body?.ruleId === "string" ? request.body.ruleId.trim().slice(0, 80) : "";
    if (!ruleId) return response.status(400).json(Util.error({}, "ruleId is required"));
    try {
      const result = await EncounterService.correctFlag(id, request.params.encounterId, ruleId);
      if (!result) return response.status(404).json(Util.error({}, "Check-in not found"));
      return response.status(200).json(Util.success(result, "Answer corrected"));
    } catch (error: any) {
      if (error?.status) return response.status(error.status).json(Util.error({}, error.message));
      console.error("Error correcting a check-in answer", error);
      return response.status(500).json(Util.error({}, "Could not correct the answer"));
    }
  }

  /** End tapped in the app: pauses the check-in (answers kept) rather than closing it. */
  async pause(request: any, response: Response) {
    const { id } = request.user;
    try {
      const result = await EncounterService.pause(id, request.params.encounterId);
      if (!result) return response.status(404).json(Util.error({}, "Check-in not found"));
      // Stopped before the assessment with a same-day sign on record (finish-first, Dec 8 2026):
      // the card goes into their conversation so nobody leaves without it.
      const card = await sameDayCardOnEnd(id, result.id).catch((e) => {
        console.error("same-day card on end", e);
        return null;
      });
      const [message] = card && result.threadId
        ? await threadStore.append(result.threadId, [{ role: "ASSISTANT", content: SAME_DAY_ON_END, cards: [card], meta: { source: "checkin_end" } }])
        : [];
      return response.status(200).json(Util.success({ id: result.id, status: result.status, message: message ?? null }, "Check-in paused"));
    } catch (error) {
      console.error("Error pausing check-in", error);
      return response.status(400).json(Util.error({ error }, "Could not pause the check-in"));
    }
  }

  async close(request: any, response: Response) {
    const { id } = request.user;
    const { route, bookingId } = request.body ?? {};
    if (!ROUTES.includes(route)) return response.status(400).json(Util.error({}, `route must be one of ${ROUTES.join(", ")}`));
    try {
      const result = await EncounterService.close(id, request.params.encounterId, route, bookingId);
      if (!result) return response.status(404).json(Util.error({}, "Check-in not found"));
      return response.status(200).json(Util.success(result, "Check-in closed"));
    } catch (error) {
      console.error("Error closing check-in", error);
      return response.status(400).json(Util.error({ error }, "Could not close the check-in"));
    }
  }

  async checkIn(request: any, response: Response) {
    const { id } = request.user;
    const { trend, note } = request.body ?? {};
    if (!TRENDS.includes(trend)) return response.status(400).json(Util.error({}, "trend must be BETTER, SAME or WORSE"));
    try {
      const result = await EncounterService.checkIn(id, request.params.encounterId, trend, note);
      if (!result) return response.status(404).json(Util.error({}, "Check-in not found"));
      return response.status(200).json(Util.success(result, "Noted"));
    } catch (error) {
      console.error("Error recording follow-up", error);
      return response.status(400).json(Util.error({ error }, "Could not record that"));
    }
  }

  async history(request: any, response: Response) {
    const { id } = request.user;
    try {
      const result = await EncounterService.history(id, request.params.encounterId);
      if (!result) return response.status(404).json(Util.error({}, "Check-in not found"));
      return response.status(200).json(Util.success(result, "Follow-ups"));
    } catch (error) {
      console.error("Error loading follow-ups", error);
      return response.status(400).json(Util.error({ error }, "Could not load follow-ups"));
    }
  }
}

export default new EncounterHandler();
