/* =====================================================================
   IKRIS PHARMA NETWORK — Chatbot Knowledge (admins only)
   ---------------------------------------------------------------------
   The FAQ, medicine list and department contacts the WhatsApp chatbot
   answers from (Supabase tables kb_faq, kb_medicine,
   kb_department_contacts). Changes are live for the chatbot immediately.
   Access is enforced by Row Level Security (chat_private.is_admin()),
   not just by hiding the menu.
   ===================================================================== */
window.IkrisKB = (function () {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  const dateTime = (iso) => (iso ? new Date(iso).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) : '—');
  const PAGE = 100;

  /* Field definitions — names are the exact column names (same as the old sheet). */
  const TABLES = {
    faq: {
      table: 'kb_faq', label: 'FAQ', singular: 'FAQ',
      columns: ['FAQ ID', 'Department', 'Category', 'Question', 'Answer'],
      search: ['FAQ ID', 'Department', 'Category', 'Question', 'Answer', 'Keywords / Search Terms'],
      fields: [
        { k: 'FAQ ID', label: 'FAQ ID' },
        { k: 'Department', label: 'Department' },
        { k: 'Category', label: 'Category' },
        { k: 'Question', label: 'Question', req: true, area: 2, full: true },
        { k: 'Answer', label: 'Answer', req: true, area: 6, full: true, hint: 'The chatbot uses this text as the verified answer.' },
        { k: 'Keywords / Search Terms', label: 'Keywords / search terms', full: true },
        { k: 'Source Page', label: 'Source page' }
      ],
      title: (r) => r['Question'] || r['FAQ ID']
    },
    medicine: {
      table: 'kb_medicine', label: 'Medicines', singular: 'medicine',
      columns: ['name', 'active_ingredient', 'strength', 'pack_size', 'price', 'origin', 'availability', 'india_decision'],
      heads: { name: 'Medicine', active_ingredient: 'Generic', strength: 'Strength', pack_size: 'Pack size', price: 'Price (EUR)', origin: 'Origin', availability: 'Available', india_decision: 'India decision' },
      search: ['name', 'active_ingredient', 'company_name'],
      fields: [
        { k: 'name', label: 'Medicine (brand) name', req: true },
        { k: 'active_ingredient', label: 'Generic / active ingredient' },
        { k: 'strength', label: 'Strength' },
        { k: 'dosage_form', label: 'Dosage form' },
        { k: 'pack_size', label: 'Pack size' },
        { k: 'price', label: 'Price (EUR)', hint: 'Shown to customers as an approximate price.' },
        { k: 'company_name', label: 'Company' },
        { k: 'origin', label: 'Origin country', hint: 'India → APPROVED in India; any other country → NOT APPROVED (worked out automatically).' },
        { k: 'availability', label: 'Availability', options: ['YES', 'NO'] },
        { k: 'india_approval', label: 'India approval (only used when origin is empty)', options: ['', 'APPROVED', 'NOT APPROVED'] },
        { k: 'storage', label: 'Storage' },
        { k: 'category_id', label: 'Category ID' }
      ],
      title: (r) => [r.name, r.strength, r.pack_size].filter(Boolean).join(' · ')
    },
    contacts: {
      table: 'kb_department_contacts', label: 'Department contacts', singular: 'contact',
      columns: ['Department', 'Contact Person', 'Email', 'Phone', 'WhatsApp', 'Active'],
      search: ['Department', 'Contact Person', 'Email', 'Phone', 'WhatsApp'],
      fields: [
        { k: 'Department', label: 'Department', req: true, hint: 'Use the same department names as in inquiries (e.g. Export, Import/NPP, Rare Disease).' },
        { k: 'Contact Person', label: 'Contact person', req: true },
        { k: 'Email', label: 'Email', type: 'email' },
        { k: 'Phone', label: 'Phone' },
        { k: 'WhatsApp', label: 'WhatsApp' },
        { k: 'Active', label: 'Active', options: ['Yes', 'No'] },
        { k: 'Notes', label: 'Notes', full: true }
      ],
      title: (r) => `${r['Department']} — ${r['Contact Person']}`
    }
  };

  let ctx = null;
  const fresh = () => ({
    user: null, checked: false, admin: false, tab: 'faq', q: '', shown: PAGE,
    data: { faq: null, medicine: null, contacts: null }, error: null, loading: {},
    editing: null, deleting: null
  });
  let S = fresh();
  const client = () => ctx.client();

  /* ---------------- access ---------------- */
  function applyAccess() {
    $$('[data-nav="kb"]').forEach((el) => { el.hidden = !S.admin; });
    const na = $('#kb-noaccess'); const main = $('#kb-main');
    if (na) na.hidden = S.admin || !S.checked;
    if (main) main.hidden = !S.admin;
  }

  /* ---------------- data ---------------- */
  async function load(tab, force) {
    if (!S.admin || (S.data[tab] && !force) || S.loading[tab]) return;
    S.loading[tab] = true; S.error = null; render();
    try {
      const rows = [];
      for (let from = 0; from < 50000; from += 1000) {
        const { data, error } = await client().from(TABLES[tab].table).select('*').order('row_number').range(from, from + 999);
        if (error) throw error;
        rows.push(...(data || []));
        if (!data || data.length < 1000) break;
      }
      S.data[tab] = rows;
    } catch (e) {
      console.error(e);
      S.error = 'Could not load this list. Please try again.';
    } finally {
      S.loading[tab] = false; render();
    }
  }

  function filtered() {
    const T = TABLES[S.tab]; const rows = S.data[S.tab] || [];
    const q = S.q.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) => T.search.some((k) => String(r[k] || '').toLowerCase().includes(q)));
  }

  /* ---------------- render ---------------- */
  function render() {
    if (!S.admin) return;
    const T = TABLES[S.tab];
    $$('[data-kb-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.kbTab === S.tab)));
    $('#kb-add-label').textContent = `ADD ${T.singular.toUpperCase()}`;
    const counts = Object.keys(TABLES).map((k) => `<div class="kpi"><p class="kpi__label">${esc(TABLES[k].label)}</p><p class="kpi__value">${S.data[k] ? S.data[k].length.toLocaleString('en-IN') : '—'}</p></div>`).join('');
    $('#kb-kpis').innerHTML = counts;
    $('#kb-head').innerHTML = `<tr>${T.columns.map((c) => `<th>${esc((T.heads && T.heads[c]) || c)}</th>`).join('')}<th>Actions</th></tr>`;
    const body = $('#kb-rows');
    if (S.error) { body.innerHTML = `<tr><td colspan="${T.columns.length + 1}" class="muted small">${esc(S.error)}</td></tr>`; $('#kb-info').textContent = ''; return; }
    if (!S.data[S.tab]) { body.innerHTML = `<tr><td colspan="${T.columns.length + 1}" class="muted small">Loading…</td></tr>`; $('#kb-info').textContent = ''; return; }
    const rows = filtered();
    const page = rows.slice(0, S.shown);
    body.innerHTML = page.length ? page.map((r) => `<tr>${T.columns.map((c) => {
      let v = String(r[c] ?? '');
      if (c === 'Answer' || c === 'Question') v = v.length > 160 ? v.slice(0, 160) + '…' : v;
      return `<td${c === 'Answer' ? ' class="kb-wrap"' : ''}>${esc(v) || '<span class="muted">—</span>'}</td>`;
    }).join('')}<td class="kb-actions"><button type="button" class="btn btn--outline btn--sm" data-kb-edit="${r.row_number}">Edit</button> <button type="button" class="btn btn--ghost btn--sm" data-kb-del="${r.row_number}" aria-label="Delete">Delete</button></td></tr>`).join('')
      : `<tr><td colspan="${T.columns.length + 1}" class="muted small">No ${esc(T.label.toLowerCase())} match this search.</td></tr>`;
    $('#kb-info').textContent = `Showing ${page.length.toLocaleString('en-IN')} of ${rows.length.toLocaleString('en-IN')}`;
    $('#kb-more').hidden = rows.length <= S.shown;
  }

  /* ---------------- dialogs ---------------- */
  function openDialog(id) {
    $$('#kb-dialog, #kb-confirm').forEach((d) => { d.hidden = d.id !== id; });
    $('#kb-scrim').hidden = false;
    const first = $(`#${id} input, #${id} textarea, #${id} select, #${id} button`);
    if (first) setTimeout(() => first.focus(), 40);
  }
  function closeDialogs() {
    $$('#kb-dialog, #kb-confirm').forEach((d) => { d.hidden = true; });
    if ($('#kb-scrim')) $('#kb-scrim').hidden = true;
    S.editing = null; S.deleting = null;
  }

  function openForm(rowNumber) {
    const T = TABLES[S.tab];
    const r = rowNumber ? (S.data[S.tab] || []).find((x) => x.row_number === rowNumber) : null;
    S.editing = r ? r.row_number : 'new';
    $('#kb-dialog-title').textContent = r ? `Edit ${T.singular}` : `Add ${T.singular}`;
    $('#kb-meta').textContent = r ? `Last updated ${dateTime(r.updated_at)}${r.updated_by ? ` by ${r.updated_by}` : ''}` : 'Fields marked * are required. The chatbot uses it right after you save.';
    $('#kb-fields').innerHTML = T.fields.map((f, i) => {
      const id = `kb-f-${i}`; const v = r ? String(r[f.k] ?? '') : (f.options ? f.options[0] : '');
      let input;
      if (f.options) input = `<select id="${id}" data-k="${esc(f.k)}">${f.options.concat(f.options.includes(v) ? [] : [v]).map((o) => `<option value="${esc(o)}"${o === v ? ' selected' : ''}>${esc(o || '— not set —')}</option>`).join('')}</select>`;
      else if (f.area) input = `<textarea id="${id}" data-k="${esc(f.k)}" rows="${f.area}"${f.req ? ' required' : ''}>${esc(v)}</textarea>`;
      else input = `<input id="${id}" data-k="${esc(f.k)}" type="${f.type || 'text'}" value="${esc(v)}"${f.req ? ' required' : ''}>`;
      return `<div class="field${f.full ? ' kb-full' : ''}"><label for="${id}">${esc(f.label)}${f.req ? ' *' : ''}</label>${input}${f.hint ? `<span class="field__hint">${esc(f.hint)}</span>` : ''}</div>`;
    }).join('') + (S.tab === 'medicine' && r ? `<p class="field__hint kb-full">India decision now: <b>${esc(r.india_decision || '—')}</b> (recalculated when you save).</p>` : '');
    $('#kb-msg').textContent = '';
    openDialog('kb-dialog');
  }

  async function save(ev) {
    ev.preventDefault();
    const T = TABLES[S.tab];
    const rec = {};
    $$('#kb-fields [data-k]').forEach((el) => { rec[el.dataset.k] = el.value.trim(); });
    const missing = T.fields.filter((f) => f.req && !rec[f.k]).map((f) => f.label);
    if (missing.length) { $('#kb-msg').textContent = `Please fill in: ${missing.join(', ')}.`; return; }
    rec.updated_by = String(S.user && S.user.email || '');
    const btn = $('#kb-save'); btn.disabled = true;
    try {
      let error;
      if (S.editing === 'new') {
        const rows = S.data[S.tab] || [];
        rec.row_number = rows.reduce((m, x) => Math.max(m, x.row_number), 1) + 1;
        ({ error } = await client().from(T.table).insert(rec));
      } else {
        ({ error } = await client().from(T.table).update(rec).eq('row_number', S.editing));
      }
      if (error) throw error;
      closeDialogs();
      ctx.toast({ type: 'success', title: 'Saved', body: 'The chatbot will use this from the next message.' });
      await load(S.tab, true);
    } catch (e) {
      console.error(e);
      $('#kb-msg').textContent = 'Could not save. Please try again.';
    } finally { btn.disabled = false; }
  }

  function askDelete(rowNumber) {
    const T = TABLES[S.tab];
    const r = (S.data[S.tab] || []).find((x) => x.row_number === rowNumber);
    if (!r) return;
    S.deleting = rowNumber;
    $('#kb-confirm-text').textContent = `Delete "${T.title(r)}"? The chatbot will stop using it immediately. This cannot be undone.`;
    openDialog('kb-confirm');
  }
  async function doDelete() {
    const T = TABLES[S.tab]; const rn = S.deleting;
    const btn = $('#kb-confirm-yes'); btn.disabled = true;
    try {
      const { error } = await client().from(T.table).delete().eq('row_number', rn);
      if (error) throw error;
      closeDialogs();
      ctx.toast({ type: 'success', title: 'Deleted', body: `The ${T.singular} was removed.` });
      await load(S.tab, true);
    } catch (e) {
      console.error(e);
      ctx.toast({ type: 'error', title: 'Not deleted', body: 'Please try again.' });
    } finally { btn.disabled = false; }
  }

  /* ---------------- events ---------------- */
  function bind() {
    document.addEventListener('click', (e) => {
      const t = e.target;
      const tab = t.closest('[data-kb-tab]');
      if (tab) { S.tab = tab.dataset.kbTab; S.shown = PAGE; render(); load(S.tab); return; }
      if (t.closest('#kb-add')) { openForm(null); return; }
      if (t.closest('#kb-refresh')) { load(S.tab, true); return; }
      if (t.closest('#kb-more')) { S.shown += PAGE * 5; render(); return; }
      const ed = t.closest('[data-kb-edit]'); if (ed) { openForm(Number(ed.dataset.kbEdit)); return; }
      const dl = t.closest('[data-kb-del]'); if (dl) { askDelete(Number(dl.dataset.kbDel)); return; }
      if (t.closest('[data-kb-close]') || t.id === 'kb-scrim') { closeDialogs(); return; }
      if (t.closest('#kb-confirm-yes')) { doDelete(); }
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('#kb-scrim') && !$('#kb-scrim').hidden) closeDialogs(); });
    const s = $('#kb-search');
    if (s) s.addEventListener('input', debounce(() => { S.q = s.value; S.shown = PAGE; render(); }, 200));
    const f = $('#kb-form');
    if (f) f.addEventListener('submit', save);
  }

  /* ---------------- lifecycle ---------------- */
  function init(c) { ctx = c; bind(); }
  async function start(user) {
    S = fresh(); S.user = user;
    try {
      const { data } = await client().from('chat_staff').select('role').eq('email', String(user.email || '').toLowerCase()).maybeSingle();
      S.admin = !!data && data.role === 'admin';
    } catch (_) { S.admin = false; }
    S.checked = true;
    applyAccess();
    if (S.admin && ctx.isViewing('kb')) onShow();
  }
  function stop() {
    closeDialogs(); S = fresh(); applyAccess();
    ['#kb-rows', '#kb-kpis'].forEach((sel) => { const el = $(sel); if (el) el.innerHTML = ''; });
  }
  function onShow() {
    applyAccess();
    if (!S.admin) return;
    render();
    load(S.tab);
    Object.keys(TABLES).forEach((k) => { if (k !== S.tab) setTimeout(() => load(k), 400); });
  }

  return { init, start, stop, onShow };
})();
