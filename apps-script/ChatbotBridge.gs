/**
 * =====================================================================
 *  IKRIS PHARMA NETWORK — Chatbot ↔ inquiry sheet bridge
 *  File: ChatbotBridge.gs  (add as a NEW file in the same Apps Script
 *  project that already has doGet / doPost — do NOT add another doPost)
 * =====================================================================
 *  Lets the self-hosted n8n chatbot save and read customer inquiries in the
 *  "department_inquery" tab WITHOUT its own Google login. Everything stays in
 *  the same sheet, so the dashboard Inquiries page, "close ticket" and the
 *  Chat sync keep working exactly as before.
 *
 *  Actions (POST JSON, protected by the shared secret):
 *    chatbot_append_inquiry   { secret, row: { "Inquiry ID": ..., "Name": ... } }
 *                             appends ONE row, matching values to the sheet's
 *                             header names; returns the saved row.
 *    chatbot_get_inquiry      { secret, inquiryId }  → that one row, or []
 *    chatbot_recent_inquiries { secret, days }       → rows of the last N days (max 7)
 *  It touches only the department_inquery tab and never edits existing rows.
 *
 *  Setup (once):
 *    1. Add this file to the project.
 *    2. In the existing doPost(e), add as its FIRST line:
 *         if (isChatbotPost(e)) return handleChatbotPost(e);
 *    3. No secret is stored here: the shared bot secret sent by n8n is
 *       checked against Supabase (public.bot_secret_valid), result cached 10 min.
 *    4. Deploy → Manage deployments → edit the current Web app deployment →
 *       Version: New version → Deploy  (the URL stays the same).
 * =====================================================================
 */

var CHATBOT_BRIDGE = {
  ACTIONS: ['chatbot_append_inquiry', 'chatbot_get_inquiry', 'chatbot_recent_inquiries']
};

function isChatbotPost(e) {
  var body = dashboardParseBody(e);
  return !!(body && CHATBOT_BRIDGE.ACTIONS.indexOf(body.action) !== -1);
}

function handleChatbotPost(e) {
  try {
    var body = dashboardParseBody(e) || {};
    if (!chatbotSecretValid_(String(body.secret || ''))) {
      return dashboardJsonResponse({ ok: false, error: { code: 'UNAUTHORIZED', message: 'unauthorized' } });
    }
    if (body.action === 'chatbot_append_inquiry') return dashboardJsonResponse(chatbotAppendInquiry_(body.row || {}));
    if (body.action === 'chatbot_get_inquiry') return dashboardJsonResponse(chatbotGetInquiry_(String(body.inquiryId || '').trim()));
    return dashboardJsonResponse(chatbotRecentInquiries_(Number(body.days) || 2));
  } catch (err) {
    return dashboardJsonResponse({ ok: false, error: { code: 'ERROR', message: String(err && err.message || err) } });
  }
}

/** Checks the shared bot secret with Supabase (no secret is kept in this project). */
function chatbotSecretValid_(secret) {
  if (!secret || secret.length < 20) return false;
  var cache = CacheService.getScriptCache();
  var key = 'botsec_' + dashboardSha256(secret);
  if (cache.get(key) === '1') return true;
  var url = (PropertiesService.getScriptProperties().getProperty('SUPABASE_URL') || DASHBOARD_CONFIG.SUPABASE_URL) + '/rest/v1/rpc/bot_secret_valid';
  var apikey = PropertiesService.getScriptProperties().getProperty('SUPABASE_PUBLISHABLE_KEY') || DASHBOARD_CONFIG.SUPABASE_PUBLISHABLE_KEY;
  var res = UrlFetchApp.fetch(url, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { apikey: apikey }, payload: JSON.stringify({ p_secret: secret })
  });
  var ok = res.getResponseCode() === 200 && String(res.getContentText()).trim() === 'true';
  if (ok) cache.put(key, '1', 600);
  return ok;
}

function chatbotHeaders_(sheet) {
  var lastCol = sheet.getLastColumn();
  return sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h).trim(); });
}

function chatbotRowObject_(headers, values, rowNumber, tz) {
  var o = { row_number: rowNumber };
  headers.forEach(function (h, i) { if (h) o[h] = dashboardCellToString(values[i], tz); });
  return o;
}

function chatbotAppendInquiry_(row) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var opened = dashboardOpenSheet(); var sheet = opened.sheet;
    var headers = chatbotHeaders_(sheet);
    var values = headers.map(function (h) {
      var v = Object.prototype.hasOwnProperty.call(row, h) ? row[h] : '';
      return v === null || v === undefined ? '' : String(v);
    });
    if (!values.some(function (v) { return v !== ''; })) throw new Error('empty row');
    var rowNumber = sheet.getLastRow() + 1;
    sheet.getRange(rowNumber, 1, 1, values.length).setValues([values]);
    SpreadsheetApp.flush();
    var obj = {};
    headers.forEach(function (h, i) { if (h) obj[h] = values[i]; });
    obj.row_number = rowNumber;
    return [obj];
  } finally {
    lock.releaseLock();
  }
}

function chatbotGetInquiry_(inquiryId) {
  if (!inquiryId) return [];
  var opened = dashboardOpenSheet(); var sheet = opened.sheet;
  var headers = chatbotHeaders_(sheet);
  var idCol = headers.indexOf('Inquiry ID');
  var lastRow = sheet.getLastRow();
  if (idCol === -1 || lastRow < 2) return [];
  var ids = sheet.getRange(2, idCol + 1, lastRow - 1, 1).getValues();
  for (var i = ids.length - 1; i >= 0; i--) {
    if (String(ids[i][0]).trim() === inquiryId) {
      var r = i + 2;
      var vals = sheet.getRange(r, 1, 1, headers.length).getValues()[0];
      return [chatbotRowObject_(headers, vals, r, opened.tz)];
    }
  }
  return [];
}

function chatbotRecentInquiries_(days) {
  days = Math.max(1, Math.min(7, days));
  var opened = dashboardOpenSheet(); var sheet = opened.sheet;
  var headers = chatbotHeaders_(sheet);
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  var start = Math.max(2, lastRow - 199);              // newest 200 rows are plenty
  var vals = sheet.getRange(start, 1, lastRow - start + 1, headers.length).getValues();
  var dateCol = headers.indexOf('Date/Time');
  var since = Date.now() - days * 24 * 3600 * 1000;
  var tz = opened.tz;
  var out = [];
  vals.forEach(function (v, i) {
    if (dateCol !== -1 && v[dateCol]) {
      var t = new Date(v[dateCol]).getTime();
      if (!isNaN(t) && t < since) return;
    }
    out.push(chatbotRowObject_(headers, v, start + i, tz));
  });
  return out;
}
