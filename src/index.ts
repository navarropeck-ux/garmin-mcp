import { OAuthProvider, AuthorizationError, CimdFetchError, type ConsentDescription } from "@cloudflare/workers-oauth-provider";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { buildServer } from "./tools";

export interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: any; // injected by OAuthProvider for the default handler
  GARMIN_API_KEY: string; // secret: Garmin Personal API key
  ACCESS_PASSWORD: string; // secret: password typed on the consent page
}

const USER_ID = "owner"; // single-user server
const MAX_FAILS_PER_HOUR = 10;

/** The MCP endpoint: stateless Streamable HTTP, one server per request. */
const mcpHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const server = buildServer(env);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
  },
};

const escape = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(body: string, status = 200, headers = new Headers()): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(
    `<!doctype html><html lang="it"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Garmin MCP</title>
<style>body{font-family:system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;line-height:1.5}
input[type=password]{width:100%;padding:.6rem;font-size:1rem;margin:.5rem 0 1rem;box-sizing:border-box}
button{padding:.6rem 1.2rem;font-size:1rem;margin-right:.5rem}.warn{color:#a40}</style>${body}</html>`,
    { status, headers },
  );
}

function consentPage(d: ConsentDescription, handle: string, error?: string): string {
  const who = d.clientDomain ? `pubblicata da <strong>${escape(d.clientDomain)}</strong>` : "che si è registrata da sola (nome non verificato)";
  return `<h1>Collegare ${escape(d.clientName)} ai tuoi dati Garmin?</h1>
<p>App ${who}. L'accesso verrà inviato a <strong>${escape(d.redirectHost)}</strong>.</p>
${d.redirectIsLoopback ? '<p class="warn"><strong>L\'accesso va a un\'app sul tuo computer.</strong> Continua solo se hai appena avviato tu il collegamento.</p>' : ""}
${error ? `<p class="warn">${escape(error)}</p>` : ""}
<form method="post">
<input type="hidden" name="handle" value="${escape(handle)}">
<label>Password del connettore<input type="password" name="password" autocomplete="current-password" required autofocus></label>
<button name="decision" value="approve">Consenti</button><button name="decision" value="deny" formnovalidate>Rifiuta</button>
</form>`;
}

async function sha256(s: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
}

async function passwordMatches(given: string, expected: string): Promise<boolean> {
  if (!expected) return false;
  const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

const failKey = () => `auth:fails:${new Date().toISOString().slice(0, 13)}`; // per hour

async function authorize(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (request.method === "GET") {
      const authReq = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authReq);
      const consent = await oauth.beginConsent(authReq);
      return page(consentPage(details, consent.handle), 200, consent.headers);
    }
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

    const form = await request.formData();
    const handle = String(form.get("handle") ?? "");
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }

    const fails = Number((await env.OAUTH_KV.get(failKey())) ?? 0);
    if (fails >= MAX_FAILS_PER_HOUR) return page("<h1>Troppi tentativi</h1><p>Riprova tra un'ora.</p>", 429);
    if (!(await passwordMatches(String(form.get("password") ?? ""), env.ACCESS_PASSWORD))) {
      await env.OAUTH_KV.put(failKey(), String(fails + 1), { expirationTtl: 3600 });
      return page("<h1>Password sbagliata</h1><p>Torna su Claude e riprova a collegare il connettore.</p>", 401);
    }

    const approved = await oauth.approveConsent(request, handle);
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: USER_ID,
      metadata: {},
      scope: approved.request.scope,
      props: { userId: USER_ID },
    });
    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      const msg = error instanceof AuthorizationError ? error.description : "Impossibile verificare questa app.";
      return page(`<h1>Errore</h1><p>${escape(String(msg))}</p><p>Riprova il collegamento da Claude.</p>`, 400);
    }
    throw error;
  }
}

const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/authorize") return authorize(request, env);
    if (url.pathname === "/") return page("<h1>Garmin MCP</h1><p>Server attivo. Aggiungi <code>" + escape(url.origin) + "/mcp</code> come connettore personalizzato in Claude.</p>");
    return new Response("Not found", { status: 404 });
  },
};

// The resource URL must be the Worker's public origin, known only at request time
// (it depends on the Cloudflare account's workers.dev subdomain).
const providers = new Map<string, OAuthProvider<Env>>();
function providerFor(origin: string): OAuthProvider<Env> {
  let p = providers.get(origin);
  if (!p) {
    p = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: mcpHandler as any,
      defaultHandler: defaultHandler as any,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: ["mcp:read"],
      resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin] },
      requiredScopes: ["mcp:read"],
    } as any);
    providers.set(origin, p);
  }
  return p;
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return providerFor(new URL(request.url).origin).fetch(request, env, ctx);
  },
};
