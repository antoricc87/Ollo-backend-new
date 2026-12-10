/**
 * NPI REGISTRY CLIENT (Dec 10 2026) — the public CMS NPPES API, v2.1.
 * PRIVACY RULE: a request carries a taxonomy description and a location
 * (ZIP / city / state) and NOTHING else — never a name, date of birth or any
 * patient identifier. `registryUrl` builds the URL from that fixed list; the
 * test asserts it. Brief in-memory cache, a hard timeout, and a typed failure
 * the caller turns into "the registry isn't answering right now".
 */
export const NPPES_URL = "https://npiregistry.cms.hhs.gov/api/";
export const TIMEOUT_MS = 6000;
export const CACHE_MS = 10 * 60_000;
const CACHE_MAX = 200;

export type RegistryQuery = { taxonomy: string; postalCode?: string | null; city?: string | null; state?: string | null; limit?: number };
export type RegistryProvider = { npi: string; name: string; credential: string | null; specialty: string | null; address: string; city: string; state: string; zip: string; phone: string | null };

export class RegistryUnavailable extends Error {}

/** The ONLY parameters ever sent. */
export const registryUrl = (q: RegistryQuery): string => {
  const p = new URLSearchParams({ version: "2.1", enumeration_type: "NPI-1", taxonomy_description: q.taxonomy, limit: String(Math.min(200, Math.max(1, q.limit ?? 50))) });
  if (q.postalCode) p.set("postal_code", q.postalCode);
  if (q.city) p.set("city", q.city);
  if (q.state) p.set("state", q.state);
  return `${NPPES_URL}?${p.toString()}`;
};

const title = (t: string | undefined | null) => (t ?? "").toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase()).trim();
const zip5 = (z: string | undefined) => (z ?? "").slice(0, 5);
const phone = (p: string | undefined) => (p && p.replace(/\D/g, "").length >= 10 ? p : null);

/** One registry result → what the app shows (practice LOCATION address, primary taxonomy). Null when it has no practice address. */
export const toProvider = (r: any): RegistryProvider | null => {
  const loc = (r?.addresses ?? []).find((a: any) => a.address_purpose === "LOCATION");
  if (!r?.number || !loc) return null;
  const b = r.basic ?? {};
  const tax = (r.taxonomies ?? []).find((t: any) => t.primary) ?? (r.taxonomies ?? [])[0];
  return {
    npi: String(r.number),
    name: [title(b.name_prefix && b.name_prefix !== "--" ? b.name_prefix : ""), title(b.first_name), title(b.last_name)].filter(Boolean).join(" "),
    credential: b.credential ? String(b.credential).replace(/\./g, "").trim() || null : null,
    specialty: tax?.desc ?? null,
    address: [title(loc.address_1), title(loc.address_2)].filter(Boolean).join(", "),
    city: title(loc.city),
    state: String(loc.state ?? ""),
    zip: zip5(loc.postal_code),
    phone: phone(loc.telephone_number),
  };
};

type Fetch = (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) => Promise<{ ok: boolean; status: number; json: () => Promise<any> }>;
const cache = new Map<string, { at: number; value: RegistryProvider[] }>();
export const clearRegistryCache = () => cache.clear();

export const searchRegistry = async (q: RegistryQuery, opts: { fetch?: Fetch; now?: () => number } = {}): Promise<RegistryProvider[]> => {
  const url = registryUrl(q);
  const now = opts.now ?? Date.now;
  const hit = cache.get(url);
  if (hit && now() - hit.at < CACHE_MS) return hit.value;
  const doFetch = opts.fetch ?? (globalThis.fetch as unknown as Fetch);
  let body: any;
  try {
    const res = await doFetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: "application/json" } });
    if (!res.ok) throw new RegistryUnavailable(`registry answered ${res.status}`);
    body = await res.json();
  } catch (e) {
    throw e instanceof RegistryUnavailable ? e : new RegistryUnavailable((e as Error)?.name === "TimeoutError" ? "registry timed out" : "registry unreachable");
  }
  if (Array.isArray(body?.Errors) && body.Errors.length) throw new RegistryUnavailable("registry refused the query");
  const seen = new Set<string>();
  const value = ((body?.results ?? []) as any[]).map(toProvider).filter((p): p is RegistryProvider => !!p && !seen.has(p.npi) && !!seen.add(p.npi));
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
  cache.set(url, { at: now(), value });
  return value;
};
