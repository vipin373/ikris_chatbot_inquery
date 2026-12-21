// =====================================================================
//  chat-inquiry — fast inquiry saving for the n8n chatbot (21 Dec 2026).
//
//  Drop-in replacement for the Google Apps Script bridge URL in the chatbot's
//  department_inquery / check_inquiry_status / Find customer inquiry steps.
//  Same request body, same response shape:
//    { action: "chatbot_append_inquiry", secret, row }   → [row]   (saved in Supabase at once,
//                                                         copied to the Google Sheet in the background)
//    { action: "chatbot_get_inquiry", secret, inquiryId } → [row] or []  (Supabase first, then the Sheet)
//    { action: "chatbot_recent_inquiries", secret, days } → Sheet rows + rows not yet copied
//    { action: "sync_pending" }  (header x-ikris-secret, pg_cron) → retry copies that failed
//  Auth: the bot secret (chat_settings.ingest_secret), checked inside each database call.
//  The Sheet is never edited or deleted from here — rows are only appended, as before.
// =====================================================================
import { createClient } from "jsr:@supabase/supabase-js@2";

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type Row = Record<string, unknown>;

let bridgeUrlCache: string | null = null;
async function bridgeUrl(): Promise<string> {
  if (bridgeUrlCache) return bridgeUrlCache;
  const { data } = await admin.from("chat_settings").select("value").eq("key", "inquiry_sheet_bridge_url").maybeSingle();
  bridgeUrlCache = String(data?.value ?? "").trim();
  return bridgeUrlCache;
}

/** Calls the existing Apps Script bridge (follows Google's redirect). */
async function bridge(body: Record<string, unknown>, ms = 25000): Promise<unknown> {
  const url = await bridgeUrl();
  if (!url) throw new Error("Sheet bridge URL is not set");
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "follow",
    signal: AbortSignal.timeout(ms),
  });
  const text = await res.text();
  try { return JSON.parse(text); } catch { throw new Error(`Sheet bridge answered HTTP ${res.status} (not JSON)`); }
}

function bridgeError(out: unknown): string | null {
  if (Array.isArray(out)) return null;
  const o = out as { ok?: boolean; error?: { message?: string } | string };
  if (o && o.ok === false) return typeof o.error === "string" ? o.error : (o.error?.message ?? "Sheet bridge error");
  return "Unexpected answer from the Sheet bridge";
}

async function mark(secret: string, id: string, ok: boolean, sheetRow: number | null, err: string | null) {
  await admin.rpc("inquiry_bot_mark", { p_secret: secret, p_id: id, p_ok: ok, p_sheet_row: sheetRow, p_error: err });
}

/** Copies one inquiry to the Sheet. checkFirst = look it up first (retries), so a row is never added twice. */
async function copyToSheet(secret: string, id: string, row: Row, checkFirst: boolean) {
  try {
    if (checkFirst) {
      const found = await bridge({ action: "chatbot_get_inquiry", secret, inquiryId: id });
      if (Array.isArray(found) && found.length) {
        await mark(secret, id, true, Number((found[0] as Row).row_number) || null, null);
        return;
      }
    }
    const out = await bridge({ action: "chatbot_append_inquiry", secret, row });
    const err = bridgeError(out);
    if (err) { await mark(secret, id, false, null, err); return; }
    const saved = (out as Row[])[0] ?? {};
    await mark(secret, id, true, Number(saved.row_number) || null, null);
  } catch (e) {
    await mark(secret, id, false, null, String((e as Error)?.message ?? e));
  }
}

function background(p: Promise<unknown>) {
  if (typeof EdgeRuntime !== "undefined" && EdgeRuntime?.waitUntil) EdgeRuntime.waitUntil(p);
  else p.catch(() => {});
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json(405, { ok: false, error: "POST only" });
  let b: Record<string, unknown>;
  try { b = await req.json(); } catch { return json(400, { ok: false, error: "invalid JSON" }); }
  const secret = String(b.secret ?? req.headers.get("x-ikris-secret") ?? "").trim();
  if (!secret) return json(401, { ok: false, error: "unauthorized" });
  const action = String(b.action ?? "");

  if (action === "chatbot_append_inquiry") {
    const row = (b.row && typeof b.row === "object") ? b.row as Row : {};
    const { data, error } = await admin.rpc("inquiry_bot_save", { p_secret: secret, p_row: row });
    if (error) return json(500, { ok: false, error: { code: "ERROR", message: error.message } });
    const out = data as { ok: boolean; error?: string; row?: Row };
    if (!out.ok) return json(out.error === "unauthorized" ? 401 : 400, { ok: false, error: { code: "ERROR", message: out.error } });
    const saved = out.row ?? row;
    background(copyToSheet(secret, String(saved["Inquiry ID"] ?? ""), saved, false));
    return json(200, [saved]);
  }

  if (action === "chatbot_get_inquiry") {
    const id = String(b.inquiryId ?? "").trim();
    if (!id) return json(200, []);
    const { data, error } = await admin.rpc("inquiry_bot_get", { p_secret: secret, p_id: id });
    if (error) return json(500, { ok: false, error: { code: "ERROR", message: error.message } });
    const out = data as { ok: boolean; error?: string; row?: Row | null };
    if (!out.ok) return json(401, { ok: false, error: { code: "ERROR", message: out.error } });
    if (out.row) return json(200, [out.row]);
    try { return json(200, await bridge({ action: "chatbot_get_inquiry", secret, inquiryId: id })); }
    catch (e) { return json(200, { ok: false, error: { code: "ERROR", message: String((e as Error)?.message ?? e) } }); }
  }

  if (action === "chatbot_recent_inquiries") {
    const days = Math.max(1, Math.min(7, Number(b.days) || 2));
    const { data } = await admin.rpc("inquiry_bot_unsynced", { p_secret: secret, p_days: days, p_retry: false });
    const pending = ((data as { ok?: boolean; rows?: { inquiry_id: string; row: Row }[] })?.rows ?? []);
    let sheetRows: Row[] = [];
    try {
      const out = await bridge({ action: "chatbot_recent_inquiries", secret, days });
      if (Array.isArray(out)) sheetRows = out as Row[];
      else if (!pending.length) return json(200, out);
    } catch (e) {
      if (!pending.length) return json(200, { ok: false, error: { code: "ERROR", message: String((e as Error)?.message ?? e) } });
    }
    const have = new Set(sheetRows.map((r) => String(r["Inquiry ID"] ?? "").trim()));
    for (const p of pending) if (!have.has(p.inquiry_id)) sheetRows.push(p.row);
    return json(200, sheetRows);
  }

  if (action === "sync_pending") {
    const { data, error } = await admin.rpc("inquiry_bot_unsynced", { p_secret: secret, p_days: 7, p_retry: true });
    if (error) return json(500, { ok: false, error: error.message });
    const out = data as { ok: boolean; error?: string; rows?: { inquiry_id: string; row: Row }[] };
    if (!out.ok) return json(401, out);
    const rows = (out.rows ?? []).slice(0, 20);
    for (const r of rows) await copyToSheet(secret, r.inquiry_id, r.row, true);
    return json(200, { ok: true, tried: rows.length });
  }

  return json(400, { ok: false, error: { code: "ERROR", message: "Unknown action." } });
});
