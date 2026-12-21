// =====================================================================
//  ai-proxy — OpenAI-compatible pass-through to OpenRouter with prompt caching
//  (21 Dec 2026, approved by Vipin: "Prompt caching implement").
//
//  The chatbot's "OpenAI Chat Model" node uses this as its Base URL. For each call:
//   • the system prompt is split at the marker <<<IKRIS_DYNAMIC>>>: the fixed rules before it
//     get a cache breakpoint (shared by every customer), the customer-specific part after it does not;
//   • top-level cache_control lets OpenRouter/Anthropic cache the rest of the conversation
//     between the 2–3 AI rounds of one reply;
//   • provider.sort = latency (same as the old OpenRouter node);
//   • empty tool-call arguments are normalised to "{}" (same fix the OpenRouter node had).
//  Auth: Authorization: Bearer <chat_settings.ai_proxy_token>. The OpenRouter key lives only in
//  Supabase Vault (secret ikris_openrouter_api_key) and is never returned or logged.
// =====================================================================
import { createClient } from "jsr:@supabase/supabase-js@2";

const OPENROUTER = "https://openrouter.ai/api/v1";
const MARKER = "<<<IKRIS_DYNAMIC>>>";
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let tokenCache: { v: string; at: number } | null = null;
async function proxyToken(): Promise<string> {
  if (tokenCache && Date.now() - tokenCache.at < 300_000) return tokenCache.v;
  const { data } = await admin.from("chat_settings").select("value").eq("key", "ai_proxy_token").maybeSingle();
  tokenCache = { v: String(data?.value ?? "").trim(), at: Date.now() };
  return tokenCache.v;
}

let keyCache: { v: string; at: number } | null = null;
/** OpenRouter key: Supabase secret OPENROUTER_API_KEY if set, else the encrypted Vault secret. */
async function openrouterKey(): Promise<string> {
  const env = Deno.env.get("OPENROUTER_API_KEY") ?? "";
  if (env) return env;
  if (keyCache && Date.now() - keyCache.at < 300_000) return keyCache.v;
  const { data } = await admin.rpc("ai_proxy_openrouter_key");
  keyCache = { v: String(data ?? "").trim(), at: Date.now() };
  return keyCache.v;
}

function safeEqual(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

type Msg = { role: string; content: unknown };

function addCaching(body: Record<string, unknown>) {
  const msgs = Array.isArray(body.messages) ? body.messages as Msg[] : [];
  for (const m of msgs) {
    if (m.role !== "system" || typeof m.content !== "string" || !m.content.includes(MARKER)) continue;
    const i = m.content.indexOf(MARKER);
    const fixed = m.content.slice(0, i).trimEnd();
    const rest = m.content.slice(i + MARKER.length).trimStart();
    m.content = [
      { type: "text", text: fixed, cache_control: { type: "ephemeral" } },
      ...(rest ? [{ type: "text", text: rest }] : []),
    ];
    break;
  }
  body.cache_control = { type: "ephemeral" };
  const p = (body.provider && typeof body.provider === "object") ? body.provider as Record<string, unknown> : {};
  if (!p.sort) p.sort = "latency";
  body.provider = p;
}

function fixToolArgs(j: unknown): boolean {
  const choices = (j as { choices?: { message?: { tool_calls?: { function?: { arguments?: unknown } }[] } }[] })?.choices;
  if (!Array.isArray(choices)) return false;
  let changed = false;
  for (const c of choices) for (const tc of c.message?.tool_calls ?? []) {
    const a = tc.function?.arguments;
    if (tc.function && (typeof a !== "string" || !a.trim())) {
      tc.function.arguments = a && typeof a === "object" && !Array.isArray(a) ? JSON.stringify(a) : "{}";
      changed = true;
    }
  }
  return changed;
}

Deno.serve(async (req) => {
  const auth = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!safeEqual(auth, await proxyToken())) return json(401, { error: { message: "unauthorized" } });
  const key = await openrouterKey();
  if (!key) return json(500, { error: { message: "OpenRouter key is not set" } });

  const url = new URL(req.url);
  const sub = url.pathname.replace(/^.*?\/ai-proxy/, "") || "/";
  const target = OPENROUTER + sub;
  const headers = { "Authorization": `Bearer ${key}`, "Content-Type": "application/json",
                    "HTTP-Referer": "https://ikris-chatbot-inquery.vercel.app", "X-Title": "Ikris WhatsApp chatbot" };

  if (req.method === "GET") {
    const r = await fetch(target, { headers });
    return new Response(r.body, { status: r.status, headers: { "Content-Type": r.headers.get("content-type") ?? "application/json" } });
  }
  if (req.method !== "POST") return json(405, { error: { message: "method not allowed" } });

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json(400, { error: { message: "invalid JSON" } }); }
  if (sub.endsWith("/chat/completions")) addCaching(body);

  const r = await fetch(target, { method: "POST", headers, body: JSON.stringify(body) });
  const ct = r.headers.get("content-type") ?? "";
  if (body.stream || !ct.includes("json")) {
    return new Response(r.body, { status: r.status, headers: { "Content-Type": ct || "text/event-stream" } });
  }
  const j = await r.json();
  fixToolArgs(j);
  return json(r.status, j);
});
