/**
 * Client for the Garmin Connect Personal API.
 *
 * The personal API key (a Worker secret) is exchanged for a 24-hour bearer
 * token, which is cached in KV so it is not re-requested on every call.
 */

export const GARMIN_BASE_URL = "https://personal.connectapi.garmin.com";
const TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token";
const TOKEN_CACHE_KEY = "garmin:bearer";
const REFRESH_MARGIN_MS = 60 * 60 * 1000; // renew when under an hour is left
const TIMEOUT_MS = 30_000;

export interface GarminEnv {
  GARMIN_API_KEY: string;
  OAUTH_KV: KVNamespace;
}

export class GarminError extends Error {
  constructor(public status: number, public path: string, body: string) {
    super(describe(status, path, body));
  }
}

function describe(status: number, path: string, body: string): string {
  const snippet = body.slice(0, 300);
  if (path === TOKEN_PATH && status === 401) {
    return "Garmin rejected the Personal API key (expired, deleted or mistyped). Create a new key in Garmin Connect and update the GARMIN_API_KEY secret.";
  }
  if (status === 400) return `Garmin answered 400 for ${path}: the date is malformed or the range is too long for this metric. ${snippet}`;
  if (status === 404) return `Garmin answered 404 for ${path}: no such item or endpoint.`;
  if (status === 429) return "Garmin is rate limiting requests. Wait a minute and retry.";
  return `Garmin answered ${status} for ${path}. ${snippet}`;
}

function jwtExpiryMs(token: string): number {
  const part = token.split(".")[1];
  if (!part) return Date.now() + 23 * 3600 * 1000;
  const json = atob(part.replace(/-/g, "+").replace(/_/g, "/"));
  const exp = (JSON.parse(json) as { exp?: number }).exp;
  return typeof exp === "number" ? exp * 1000 : Date.now() + 23 * 3600 * 1000;
}

let memo: { token: string; expiresAt: number } | undefined;

async function getToken(env: GarminEnv, force = false): Promise<string> {
  const now = Date.now();
  if (!force && memo && memo.expiresAt - now > REFRESH_MARGIN_MS) return memo.token;
  if (!force) {
    const cached = await env.OAUTH_KV.get<{ token: string; expiresAt: number }>(TOKEN_CACHE_KEY, "json");
    if (cached && cached.expiresAt - now > REFRESH_MARGIN_MS) {
      memo = cached;
      return cached.token;
    }
  }
  if (!env.GARMIN_API_KEY) throw new Error("The GARMIN_API_KEY secret is not set on the Worker.");
  const res = await fetch(GARMIN_BASE_URL + TOKEN_PATH, {
    method: "POST",
    headers: { Accept: "*/*", Authorization: `ApiKey ${env.GARMIN_API_KEY.trim()}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await res.text();
  if (!res.ok) throw new GarminError(res.status, TOKEN_PATH, body);
  const token = body.trim().replace(/^"|"$/g, "");
  const expiresAt = jwtExpiryMs(token);
  memo = { token, expiresAt };
  const ttl = Math.max(60, Math.floor((expiresAt - now) / 1000) - 60);
  await env.OAUTH_KV.put(TOKEN_CACHE_KEY, JSON.stringify(memo), { expirationTtl: ttl });
  return token;
}

export type Query = Record<string, string | number | boolean | undefined>;

function buildUrl(path: string, query: Query): URL {
  const url = new URL(GARMIN_BASE_URL + (path.startsWith("/") ? path : `/${path}`));
  for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v));
  return url;
}

/** Authenticated GET returning parsed JSON, or null when Garmin has no data (204 / empty). */
export async function garminGet<T = unknown>(env: GarminEnv, path: string, query: Query = {}): Promise<T | null> {
  const url = buildUrl(path, query);
  const send = (token: string) =>
    fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  let res = await send(await getToken(env));
  if (res.status === 401) res = await send(await getToken(env, true));
  if (res.status === 204) return null;
  const text = await res.text();
  if (!res.ok) throw new GarminError(res.status, path, text);
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Garmin returned a non-JSON response for ${path}; the endpoint path is probably wrong.`);
  }
}

/** Authenticated download of a binary file, such as an activity's original ZIP. */
export async function garminGetBytes(env: GarminEnv, path: string): Promise<Uint8Array> {
  const url = buildUrl(path, {});
  const send = (token: string) =>
    fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "*/*" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  let res = await send(await getToken(env));
  if (res.status === 401) res = await send(await getToken(env, true));
  if (!res.ok) throw new GarminError(res.status, path, await res.text());
  return new Uint8Array(await res.arrayBuffer());
}
