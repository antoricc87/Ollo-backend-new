/**
 * INSTACART SHOPPABLE LINKS (Dec 18 2026) — Instacart Developer Platform
 * `POST /idp/v1/products/products_link` (link_type "shopping_list").
 *
 * What goes to Instacart: a generic title ("Ollo shopping list") and food item
 * names with quantities. Never a patient name, id, health data or "for <name>".
 * The link is a cart the patient completes on Instacart — nothing is ordered.
 *
 * Keys (env only, never logged):
 *   INSTACART_ENV=production  → INSTACART_API_KEY_PROD on https://connect.instacart.com
 *   otherwise (development)    → INSTACART_API_KEY       on https://connect.dev.instacart.tools
 * A dev key only works on the dev host and a prod key on the prod host.
 * (INSTACART_API_KEY_PROD_RETAILERS stays the retailer-lookup key, utils.model.ts.)
 * Optional: INSTACART_LINKBACK_URL (an Ollo page; omitted when unset),
 * INSTACART_LINK_DAYS (link lifetime, days, default 7).
 *
 * INSTACART_ENABLED (Dec 19 2026, default OFF): "true"/"1" turns the feature on.
 * Off → no call is ever made (the account rejects every key, waiting on Instacart).
 *
 * Result: `{url, expiresAt}` or `{error}` — auth (401/403, no key), invalid
 * (400/422), rate (429), unavailable (timeout, network, 5xx, not configured).
 * Never an error text in place of a link.
 */
export type InstacartError = "auth" | "invalid" | "rate" | "unavailable";
export type InstacartLink = { url: string; expiresAt: string };
export type InstacartResult = InstacartLink | { error: InstacartError };
export type GrocerySectionInput = { section?: string; items: { item: string; quantity?: string | null }[] };
export type LineItem = { name: string; display_text: string; line_item_measurements?: { quantity: number; unit: string }[] };

export const TIMEOUT_MS = 8_000;
export const MAX_ITEMS = 100;
const HOSTS = { production: "https://connect.instacart.com", development: "https://connect.dev.instacart.tools" } as const;

export const instacartEnabled = () => /^(true|1|yes|on)$/i.test((process.env.INSTACART_ENABLED ?? "").trim());

export const instacartConfig = () => {
  const env = (process.env.INSTACART_ENV ?? "").trim().toLowerCase() === "production" ? "production" : "development";
  const key = (env === "production" ? process.env.INSTACART_API_KEY_PROD : process.env.INSTACART_API_KEY)?.trim() || null;
  const days = Math.min(365, Math.max(1, Number(process.env.INSTACART_LINK_DAYS) || 7));
  const linkback = (process.env.INSTACART_LINKBACK_URL ?? "").trim();
  return { env, key, url: `${HOSTS[env]}/idp/v1/products/products_link`, days, linkback: /^https:\/\//.test(linkback) ? linkback : null };
};

/** Our unit words → the units Instacart's catalogue matches (docs: units_of_measurement). Unknown units: no measurement (Instacart's default). */
const UNITS: Record<string, string> = {
  g: "g", gram: "g", grams: "g", kg: "kg", kilogram: "kg", kilograms: "kg",
  oz: "oz", ounce: "oz", ounces: "oz", lb: "lb", lbs: "lb", pound: "lb", pounds: "lb",
  ml: "ml", milliliter: "ml", millilitre: "ml", milliliters: "ml", millilitres: "ml", l: "l", liter: "l", litre: "l", liters: "l", litres: "l",
  cup: "cup", cups: "cup", tbsp: "tablespoon", tablespoon: "tablespoon", tablespoons: "tablespoon", tsp: "teaspoon", teaspoon: "teaspoon", teaspoons: "teaspoon",
  pint: "pint", pints: "pint", quart: "quart", quarts: "quart", gallon: "gallon", gallons: "gallon",
  each: "each", x: "each", pc: "each", pcs: "each", piece: "each", pieces: "each", whole: "each",
  bunch: "bunch", bunches: "bunch", can: "can", cans: "can", head: "head", heads: "head",
  package: "package", packages: "package", pack: "package", packs: "package", packet: "packet", bag: "package", bags: "package",
};

const FRACTIONS: Record<string, number> = { "½": 0.5, "¼": 0.25, "¾": 0.75, "⅓": 1 / 3, "⅔": 2 / 3 };

/** "150 g" → {150, g}; "1/2 cup" → {0.5, cup}; "2" → {2, each}; "a handful" → null. */
export const parseQuantity = (raw: string | null | undefined): { quantity: number; unit: string } | null => {
  const s = String(raw ?? "").trim().toLowerCase().replace(/[½¼¾⅓⅔]/g, (f) => ` ${FRACTIONS[f]}`).trim();
  const m = /^(\d+(?:[.,]\d+)?)(?:\s+(\d+(?:\.\d+)?))?(?:\s*\/\s*(\d+))?\s*([a-z]+)?/.exec(s);
  if (!m) return null;
  let q = Number(m[1].replace(",", "."));
  if (m[3]) q = q / Number(m[3]); // 1/2
  else if (m[2]) q = q + Number(m[2]); // "1 0.5" from "1½"
  if (!Number.isFinite(q) || q <= 0) return null;
  const unit = m[4] ? UNITS[m[4]] : "each";
  if (!unit) return null;
  return { quantity: Math.round(q * 100) / 100, unit };
};

/** The consolidated list → Instacart line items (names + quantities only), capped. */
export const toLineItems = (sections: GrocerySectionInput[]): LineItem[] => {
  const out: LineItem[] = [];
  for (const s of sections ?? [])
    for (const it of s.items ?? []) {
      const name = String(it.item ?? "").replace(/\s+/g, " ").trim().slice(0, 100);
      if (!name || out.length >= MAX_ITEMS) continue;
      const quantity = String(it.quantity ?? "").trim().slice(0, 40);
      const m = parseQuantity(quantity);
      out.push({ name, display_text: quantity ? `${quantity} ${name}` : name, ...(m ? { line_item_measurements: [m] } : {}) });
    }
  return out;
};

/** The request body. Exported for the tests (nothing patient-identifying). */
export const linkPayload = (items: LineItem[], cfg = instacartConfig()) => ({
  title: "Ollo shopping list",
  link_type: "shopping_list",
  expires_in: cfg.days,
  line_items: items,
  ...(cfg.linkback ? { landing_page_configuration: { partner_linkback_url: cfg.linkback } } : {}),
});

/** A store the patient chose (InstacartPreferences.retailer_key) — the old app's way to preselect it; not in Instacart's public docs. */
const withRetailer = (url: string, retailerKey?: string | null) => {
  if (!retailerKey) return url;
  try {
    const u = new URL(url);
    u.searchParams.set("retailer_key", retailerKey);
    return u.toString();
  } catch {
    return url;
  }
};

export const statusToError = (status: number): InstacartError =>
  status === 401 || status === 403 ? "auth" : status === 400 || status === 422 ? "invalid" : status === 429 ? "rate" : "unavailable";

export const createShoppingLink = async (
  sections: GrocerySectionInput[],
  opts: { retailerKey?: string | null; now?: Date; timeoutMs?: number } = {}
): Promise<InstacartResult> => {
  const cfg = instacartConfig();
  if (!instacartEnabled() || !cfg.key) return { error: "unavailable" };
  const items = toLineItems(sections);
  if (!items.length) return { error: "invalid" };
  const t0 = Date.now();
  try {
    const res = await fetch(cfg.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.key}`, Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(linkPayload(items, cfg)),
      signal: AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS),
    });
    if (!res.ok) {
      console.warn(`[instacart] link failed: HTTP ${res.status} (${cfg.env}, ${Date.now() - t0} ms)`);
      return { error: statusToError(res.status) };
    }
    const body = (await res.json().catch(() => null)) as { products_link_url?: unknown } | null;
    const url = typeof body?.products_link_url === "string" ? body.products_link_url : "";
    if (!/^https:\/\//.test(url)) return { error: "unavailable" };
    const now = opts.now ?? new Date();
    return { url: withRetailer(url, opts.retailerKey), expiresAt: new Date(now.getTime() + cfg.days * 86_400_000).toISOString() };
  } catch (e) {
    console.warn(`[instacart] link failed: ${(e as Error)?.name === "TimeoutError" ? "timeout" : "network"} (${cfg.env}, ${Date.now() - t0} ms)`);
    return { error: "unavailable" };
  }
};
