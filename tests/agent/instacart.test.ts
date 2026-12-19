/** Instacart shoppable links (Dec 18 2026): helper mapping, the tool, the "Shop on Instacart" route, no patient data in the payload. */
const mockPrisma: any = {
  instacartPreferences: { findUnique: jest.fn() },
  agentMessage: { findFirst: jest.fn(), update: jest.fn() },
};
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: mockPrisma }));
const mockJson = jest.fn();
jest.mock("../../src/services/agent/llm/openai.client", () => ({ getLLM: () => ({ json: mockJson }) }));
jest.mock("../../src/services/agent/controller/agent.controller", () => ({ __esModule: true, default: new Proxy({}, { get: () => (_req: any, res: any) => res.status(204).end() }) }));
jest.mock("../../src/utils/auth_token", () => ({
  verifyToken: (req: any, res: any, next: any) => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
    if (!m) return res.status(401).json({ message: "Unauthorized" });
    req.user = { id: m[1] };
    next();
  },
}));

import express from "express";
import type { AddressInfo } from "net";
import { createShoppingLink, linkPayload, parseQuantity, toLineItems, instacartConfig } from "../../src/utility/instacart/shoppingList";
import { buildGroceryList } from "../../src/services/agent/tools/generation.tools";
import AgentRoutes from "../../src/services/agent/agent.routes";
import { buildSystemPrompt, packRule } from "../../src/services/agent/prompt/system";
import { withInstacartFlag } from "../../src/services/nutrition/instacartLink";

const realFetch = global.fetch;
const sections = [
  { section: "Produce", items: [{ item: "banana", quantity: "1" }, { item: "spinach", quantity: "200 g" }, { item: "basil", quantity: "1 bunch" }] },
  { section: "Pantry", items: [{ item: "olive oil", quantity: "2 tbsp" }, { item: "salt", quantity: "to taste" }] },
];
const LIST_ID = "11111111-2222-4333-8444-555555555555";
let ic: jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  process.env.INSTACART_ENABLED = "true";
  process.env.INSTACART_ENV = "development";
  process.env.INSTACART_API_KEY = "test-dev-key";
  delete process.env.INSTACART_LINKBACK_URL;
  delete process.env.INSTACART_LINK_DAYS;
  mockPrisma.instacartPreferences.findUnique.mockResolvedValue(null);
  ic = jest.fn(async () => new Response(JSON.stringify({ products_link_url: "https://customers.dev.instacart.tools/store/shopping_lists/123" }), { status: 200 }));
  global.fetch = (async (url: any, init: any) => (String(url).includes("instacart") ? ic(url, init) : realFetch(url, init))) as any;
});
afterAll(() => { global.fetch = realFetch; });

describe("helper", () => {
  it("quantities → Instacart units; unknown amounts get no measurement", () => {
    expect(parseQuantity("200 g")).toEqual({ quantity: 200, unit: "g" });
    expect(parseQuantity("1/2 cup")).toEqual({ quantity: 0.5, unit: "cup" });
    expect(parseQuantity("1½ lb")).toEqual({ quantity: 1.5, unit: "lb" });
    expect(parseQuantity("2 tbsp")).toEqual({ quantity: 2, unit: "tablespoon" });
    expect(parseQuantity("3")).toEqual({ quantity: 3, unit: "each" });
    expect(parseQuantity("to taste")).toBeNull();
    expect(parseQuantity("2 handfuls")).toBeNull();
    const items = toLineItems(sections);
    expect(items[1]).toEqual({ name: "spinach", display_text: "200 g spinach", line_item_measurements: [{ quantity: 200, unit: "g" }] });
    expect(items[4]).toEqual({ name: "salt", display_text: "to taste salt" });
  });

  it("success → {url, expiresAt}; the patient's store is added when set", async () => {
    const now = new Date("2026-12-18T10:00:00Z");
    const r = await createShoppingLink(sections, { retailerKey: "safeway", now });
    expect(r).toEqual({ url: "https://customers.dev.instacart.tools/store/shopping_lists/123?retailer_key=safeway", expiresAt: "2026-12-25T10:00:00.000Z" });
    const [url, init] = ic.mock.calls[0];
    expect(url).toBe("https://connect.dev.instacart.tools/idp/v1/products/products_link");
    expect(init.headers.Authorization).toBe("Bearer test-dev-key");
  });

  it.each([
    [401, "auth"],
    [403, "auth"],
    [400, "invalid"],
    [429, "rate"],
    [500, "unavailable"],
  ])("HTTP %i → %s, never a link", async (status, error) => {
    ic.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "nope", code: 1001 } }), { status }));
    expect(await createShoppingLink(sections)).toEqual({ error });
  });

  it("timeout / network → unavailable", async () => {
    ic.mockRejectedValueOnce(Object.assign(new Error("timed out"), { name: "TimeoutError" }));
    expect(await createShoppingLink(sections)).toEqual({ error: "unavailable" });
    ic.mockImplementationOnce((_u: any, init: any) => new Promise((_r, rej) => init.signal.addEventListener("abort", () => rej(init.signal.reason))));
    expect(await createShoppingLink(sections, { timeoutMs: 20 })).toEqual({ error: "unavailable" });
  });

  it("a 200 without an https link is not a link", async () => {
    ic.mockResolvedValueOnce(new Response(JSON.stringify({ products_link_url: "Authentication error" }), { status: 200 }));
    expect(await createShoppingLink(sections)).toEqual({ error: "unavailable" });
  });

  it("no key → unavailable, no request; production uses the prod key and host", async () => {
    delete process.env.INSTACART_API_KEY;
    expect(await createShoppingLink(sections)).toEqual({ error: "unavailable" });
    expect(ic).not.toHaveBeenCalled();
    process.env.INSTACART_ENV = "production";
    process.env.INSTACART_API_KEY_PROD = "test-prod-key";
    expect(instacartConfig()).toMatchObject({ env: "production", key: "test-prod-key", url: "https://connect.instacart.com/idp/v1/products/products_link" });
    delete process.env.INSTACART_API_KEY_PROD;
  });

  it("payload: a generic title and food items only", () => {
    const p = linkPayload(toLineItems(sections), instacartConfig());
    expect(Object.keys(p).sort()).toEqual(["expires_in", "line_items", "link_type", "title"]);
    expect(p.title).toBe("Ollo shopping list");
    for (const li of p.line_items) for (const k of Object.keys(li)) expect(["name", "display_text", "line_item_measurements"]).toContain(k);
    process.env.INSTACART_LINKBACK_URL = "https://ollo.health/app";
    expect(linkPayload([], instacartConfig())).toMatchObject({ landing_page_configuration: { partner_linkback_url: "https://ollo.health/app" } });
  });
});

describe("build_grocery_list", () => {
  const ctx: any = { patientId: "pat-1", threadId: "t-1", timeZone: "UTC", today: "2026-12-18", resolveSubject: async () => ({ id: "pat-1", name: "Ada Lovelace", isSelf: true }) };
  it("always attaches the Instacart link to the card; nothing about the patient goes out", async () => {
    mockJson.mockResolvedValueOnce({ sections, itemCount: 5 });
    mockPrisma.instacartPreferences.findUnique.mockResolvedValueOnce({ retailer_key: "safeway" });
    const out: any = await buildGroceryList.run(ctx, { items: ["1 banana"], servingsMultiplier: 1 } as any);
    const card = out.cards[0];
    expect(card.type).toBe("grocery_list");
    expect(card.data.instacartUrl).toMatch(/^https:\/\/customers\.dev\.instacart\.tools\/.*retailer_key=safeway$/);
    expect(card.data.listId).toMatch(/^[0-9a-f-]{36}$/);
    expect(card.data.instacart).toBe(true);
    expect(out.result.instacart.ready).toBe(true);
    expect(out.result.instacart.note).toMatch(/Never say an order was placed/);
    expect(mockPrisma.instacartPreferences.findUnique).toHaveBeenCalledWith({ where: { patientId: "pat-1" }, select: { retailer_key: true } });
    const body = ic.mock.calls[0][1].body as string;
    expect(body).not.toMatch(/pat-1|Ada|Lovelace|t-1/);
  });
  it("a failed link keeps the list; the card offers to try again", async () => {
    mockJson.mockResolvedValueOnce({ sections, itemCount: 5 });
    ic.mockResolvedValueOnce(new Response("{}", { status: 401 }));
    const out: any = await buildGroceryList.run(ctx, { items: ["1 banana"], servingsMultiplier: 1 } as any);
    expect(out.cards[0].data).toMatchObject({ sections, instacartUrl: null, instacartError: "auth" });
    expect(out.result.instacart.ready).toBe(false);
  });
});

describe("POST /api/agent/grocery/:listId/instacart", () => {
  let server: any;
  let base = "";
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    new AgentRoutes(app).routesConfig();
    server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());
  const post = (id: string, auth: string | null = "Bearer pat-1", body: any = {}) =>
    realFetch(`${base}/api/agent/grocery/${id}/instacart`, { method: "POST", headers: { "Content-Type": "application/json", ...(auth ? { Authorization: auth } : {}) }, body: JSON.stringify(body) });
  const stored = (data: any = {}) => ({ id: "m-1", cards: [{ type: "text", data: {} }, { type: "grocery_list", title: "Shopping list", data: { listId: LIST_ID, sections, itemCount: 5, ...data } }] });

  it("needs the patient's token", async () => {
    expect((await post(LIST_ID, null)).status).toBe(401);
    expect(mockPrisma.agentMessage.findFirst).not.toHaveBeenCalled();
  });
  it("only the caller's own list (404 otherwise); bad id 400", async () => {
    mockPrisma.agentMessage.findFirst.mockResolvedValueOnce(null);
    expect((await post(LIST_ID)).status).toBe(404);
    expect(mockPrisma.agentMessage.findFirst.mock.calls[0][0].where).toEqual({ thread: { patientId: "pat-1" }, cards: { array_contains: [{ type: "grocery_list", data: { listId: LIST_ID } }] } });
    expect((await post("../../etc")).status).toBe(404); // not routed
    expect((await post("not-a-uuid")).status).toBe(400);
  });
  it("rebuilds from the stored card (client items ignored) and stores the link on it", async () => {
    mockPrisma.agentMessage.findFirst.mockResolvedValueOnce(stored({ instacartUrl: null, instacartError: "auth" }));
    const r = await post(LIST_ID, "Bearer pat-1", { items: [{ item: "caviar", quantity: "10 kg" }] });
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).result.url).toMatch(/^https:\/\//);
    const sent = JSON.parse(ic.mock.calls[0][1].body);
    expect(sent.line_items.map((l: any) => l.name)).toEqual(["banana", "spinach", "basil", "olive oil", "salt"]);
    const upd = mockPrisma.agentMessage.update.mock.calls[0][0];
    expect(upd.where).toEqual({ id: "m-1" });
    expect(upd.data.cards[1].data).toMatchObject({ listId: LIST_ID, instacartUrl: expect.stringMatching(/^https:/), instacartError: null });
    expect(upd.data.cards[0]).toEqual({ type: "text", data: {} });
  });
  it("a still-valid link is reused; an expired one is replaced", async () => {
    mockPrisma.agentMessage.findFirst.mockResolvedValueOnce(stored({ instacartUrl: "https://x.test/a", instacartExpiresAt: new Date(Date.now() + 86_400_000).toISOString() }));
    expect(((await (await post(LIST_ID)).json()) as any).result.url).toBe("https://x.test/a");
    expect(ic).not.toHaveBeenCalled();
    mockPrisma.agentMessage.findFirst.mockResolvedValueOnce(stored({ instacartUrl: "https://x.test/a", instacartExpiresAt: new Date(Date.now() - 1000).toISOString() }));
    expect(((await (await post(LIST_ID)).json()) as any).result.url).toMatch(/instacart/);
  });
  it("Instacart down → 503 'isn't available right now', never a link", async () => {
    mockPrisma.agentMessage.findFirst.mockResolvedValueOnce(stored());
    ic.mockResolvedValueOnce(new Response("{}", { status: 429 }));
    const r = await post(LIST_ID);
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ message: "Instacart isn't available right now", result: { code: "rate" } });
  });
});

describe("INSTACART_ENABLED off (Dec 19 2026)", () => {
  const ctx: any = { patientId: "pat-1", threadId: "t-1", timeZone: "UTC", today: "2026-12-19", resolveSubject: async () => ({ id: "pat-1", name: "Ada", isSelf: true }) };
  beforeEach(() => { delete process.env.INSTACART_ENABLED; });

  it("the tool makes no Instacart call and the card carries no link", async () => {
    mockJson.mockResolvedValueOnce({ sections, itemCount: 5 });
    const out: any = await buildGroceryList.run(ctx, { items: ["1 banana"], servingsMultiplier: 1 } as any);
    expect(ic).not.toHaveBeenCalled();
    expect(mockPrisma.instacartPreferences.findUnique).not.toHaveBeenCalled();
    const d = out.cards[0].data;
    expect(d.instacart).toBe(false);
    expect(d.instacartUrl).toBeUndefined();
    expect(out.result.instacart).toMatchObject({ available: false });
    expect(out.result.instacart.note).toMatch(/isn't available yet/);
  });

  it("the helper refuses without a request even with a key", async () => {
    expect(await createShoppingLink(sections)).toEqual({ error: "unavailable" });
    expect(ic).not.toHaveBeenCalled();
  });

  it("prompt and tool description offer no shoppable link; ordering = 'not available yet'", () => {
    const rule = packRule("food");
    expect(rule).not.toMatch(/Shop on Instacart|carries an Instacart link|\{\{INSTACART_RULE\}\}/);
    expect(rule).toMatch(/ordering through Instacart \(or any delivery\) isn't available yet/);
    expect(buildGroceryList.description).not.toMatch(/Shop on Instacart|shoppable list'/);
    expect(buildGroceryList.description).toMatch(/isn't available yet/);
    expect(buildSystemPrompt({ packs: ["food"], snapshotText: "" } as any)).not.toMatch(/\{\{INSTACART_RULE\}\}|Shop on Instacart/);
    process.env.INSTACART_ENABLED = "true";
    expect(packRule("food")).toMatch(/Shop on Instacart/);
    expect(buildGroceryList.description).toMatch(/Shop on Instacart/);
  });

  it("stored cards follow the flag: a Dec 18 card with a link shows no button while off", () => {
    const cards = [{ type: "grocery_list", data: { listId: LIST_ID, sections, instacartUrl: "https://x.test" } }, { type: "recipe", data: {} }];
    expect((withInstacartFlag(cards) as any)[0].data.instacart).toBe(false);
    expect((withInstacartFlag(cards) as any)[1]).toEqual({ type: "recipe", data: {} });
    process.env.INSTACART_ENABLED = "1";
    expect((withInstacartFlag(cards) as any)[0].data.instacart).toBe(true);
    expect((withInstacartFlag([{ type: "grocery_list", data: { sections } }]) as any)[0].data.instacart).toBe(false); // no listId: never
  });

  it("the route is refused before anything is read or sent", async () => {
    const app = express();
    app.use(express.json());
    new AgentRoutes(app).routesConfig();
    const server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    const r = await realFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/agent/grocery/${LIST_ID}/instacart`, { method: "POST", headers: { Authorization: "Bearer pat-1" } });
    server.close();
    expect(r.status).toBe(404);
    expect(await r.json()).toMatchObject({ result: { code: "disabled" } });
    expect(mockPrisma.agentMessage.findFirst).not.toHaveBeenCalled();
    expect(ic).not.toHaveBeenCalled();
  });
});
