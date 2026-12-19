import { verifyToken } from "../../utils/auth_token";
import agentApi from "./controller/agent.controller";
import Util from "../../utils/response";
import { refreshCardLink } from "../nutrition/instacartLink";
import { instacartEnabled } from "../../utility/instacart/shoppingList";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Ollie agent (Aug 2026 rewrite) — patient-scoped; identity from the token only.
 */
export default class Routes {
  app: any;
  constructor(app: any) {
    this.app = app;
  }

  appRoutes() {
    this.app.get("/api/agent/threads", verifyToken, agentApi.listThreads);
    this.app.post("/api/agent/threads", verifyToken, agentApi.createThread);
    this.app.get("/api/agent/threads/:threadId", verifyToken, agentApi.getThread);
    this.app.post("/api/agent/threads/:threadId/seen", verifyToken, agentApi.markThreadSeen);
    this.app.put("/api/agent/threads/:threadId", verifyToken, agentApi.renameThread);
    this.app.delete("/api/agent/threads/:threadId", verifyToken, agentApi.deleteThread);

    this.app.get("/api/agent/memories", verifyToken, agentApi.listMemories);
    this.app.post("/api/agent/memories", verifyToken, agentApi.createMemory);
    this.app.delete("/api/agent/memories/:memoryId", verifyToken, agentApi.deleteMemory);

    this.app.post("/api/agent/snapshot", verifyToken, agentApi.snapshot);
    this.app.post("/api/agent/chat", verifyToken, agentApi.chat);
    // "Shop on Instacart" (Dec 18 2026): a link for one of the caller's own grocery_list cards — rebuilt from the stored card, never from client items.
    this.app.post("/api/agent/grocery/:listId/instacart", verifyToken, async (req: any, res: any) => {
      // Off (INSTACART_ENABLED unset, Dec 19 2026): refused before anything is read or sent.
      if (!instacartEnabled()) return res.status(404).json(Util.error({ code: "disabled" }, "Instacart isn't available"));
      const listId = String(req.params.listId ?? "");
      if (!UUID.test(listId)) return res.status(400).json(Util.error({}, "Invalid list"));
      try {
        const r = await refreshCardLink(String(req.user.id), listId);
        if (r === undefined) return res.status(404).json(Util.error({}, "Shopping list not found"));
        if ("error" in r) return res.status(503).json(Util.error({ code: r.error }, "Instacart isn't available right now"));
        return res.status(200).json(Util.success(r, "Instacart link ready"));
      } catch (e) {
        console.error("agent: instacart link failed", (e as Error)?.message);
        return res.status(500).json(Util.error({}, "Instacart isn't available right now"));
      }
    });
    this.app.post("/api/agent/chat/cancel", verifyToken, agentApi.cancelTurn);
    this.app.post("/api/agent/transcribe", verifyToken, agentApi.transcribe);
    this.app.post("/api/agent/voice", verifyToken, agentApi.voice);
    this.app.get("/api/agent/tools", verifyToken, agentApi.tools);

    this.app.get("/api/agent/proposals", verifyToken, agentApi.listProposals);
    this.app.post("/api/agent/proposals/:proposalId/confirm", verifyToken, agentApi.confirmProposal);
    this.app.post("/api/agent/proposals/:proposalId/cancel", verifyToken, agentApi.cancelProposal);
    this.app.post("/api/agent/proposals/:proposalId/undo", verifyToken, agentApi.undoProposal);

    this.app.get("/api/agent/preferences", verifyToken, agentApi.getPreferences);
    this.app.put("/api/agent/preferences", verifyToken, agentApi.updatePreferences);
    this.app.post("/api/agent/proactive/:kind", verifyToken, agentApi.runProactive);
  }

  routesConfig() {
    this.appRoutes();
  }
}
module.exports = Routes;
