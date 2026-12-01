-- =====================================================================
--  Chatbot knowledge base in Supabase (replaces the Google Sheet reads of the
--  Hostinger n8n chatbot): FAQ, medicine master list, department contacts.
--  Column names are kept EXACTLY as in the CHATBOT_IKRIS sheet, so the AI
--  receives the same rows it received from Google Sheets (plus row_number).
--  Customer inquiries are NOT moved: they stay in the Google Sheet.
--
--  Reads for n8n go through public.kb_tool(secret, action, query)
--  (anon-executable, protected by the shared bot secret).
--  Staff edit the data from the dashboard (admins only, RLS below).
-- =====================================================================

create table if not exists public.kb_faq (
  row_number             int primary key,
  "FAQ ID"               text not null default '',
  "Department"           text not null default '',
  "Category"             text not null default '',
  "Question"             text not null default '',
  "Answer"               text not null default '',
  "Keywords / Search Terms" text not null default '',
  "Source Page"          text not null default '',
  updated_at             timestamptz not null default now(),
  updated_by             text
);

create table if not exists public.kb_medicine (
  row_number        int primary key,
  name              text not null default '',
  category_id       text not null default '',
  price             text not null default '',
  company_name      text not null default '',
  active_ingredient text not null default '',
  storage           text not null default '',
  dosage_form       text not null default '',
  pack_size         text not null default '',
  origin            text not null default '',
  strength          text not null default '',
  availability      text not null default '',
  india_approval    text not null default '',
  name_search       text not null default '',
  ingredient_search text not null default '',
  india_decision    text not null default '',
  updated_at        timestamptz not null default now(),
  updated_by        text
);
create index if not exists kb_medicine_name_search_idx on public.kb_medicine (name_search);
create index if not exists kb_medicine_ingredient_search_idx on public.kb_medicine (ingredient_search);

create table if not exists public.kb_department_contacts (
  row_number       int primary key,
  "Department"     text not null default '',
  "Contact Person" text not null default '',
  "Email"          text not null default '',
  "Phone"          text not null default '',
  "WhatsApp"       text not null default '',
  "Active"         text not null default 'Yes',
  "Notes"          text not null default '',
  updated_at       timestamptz not null default now(),
  updated_by       text
);

-- The sheet's formula columns, computed the same way on every insert/update:
--   name_search / ingredient_search = lower(trim(...))
--   india_decision: origin India -> APPROVED, any other origin -> NOT APPROVED,
--                   no origin -> india_approval if APPROVED/NOT APPROVED, else UNKNOWN
create or replace function chat_private.kb_medicine_derive() returns trigger
language plpgsql set search_path = '' as $$
declare o text := lower(btrim(coalesce(new.origin, ''))); a text := upper(btrim(coalesce(new.india_approval, '')));
begin
  new.name_search := lower(btrim(coalesce(new.name, '')));
  new.ingredient_search := lower(btrim(coalesce(new.active_ingredient, '')));
  new.india_decision := case
    when o = 'india' then 'APPROVED'
    when o <> '' then 'NOT APPROVED'
    when a in ('APPROVED', 'NOT APPROVED') then a
    else 'UNKNOWN' end;
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists kb_medicine_derive on public.kb_medicine;
create trigger kb_medicine_derive before insert or update on public.kb_medicine
  for each row execute function chat_private.kb_medicine_derive();

create or replace function chat_private.kb_touch() returns trigger
language plpgsql set search_path = '' as $$ begin new.updated_at := now(); return new; end $$;
drop trigger if exists kb_faq_touch on public.kb_faq;
create trigger kb_faq_touch before update on public.kb_faq for each row execute function chat_private.kb_touch();
drop trigger if exists kb_contacts_touch on public.kb_department_contacts;
create trigger kb_contacts_touch before update on public.kb_department_contacts for each row execute function chat_private.kb_touch();

-- RLS: admins read and edit from the dashboard; nobody else.
alter table public.kb_faq enable row level security;
alter table public.kb_medicine enable row level security;
alter table public.kb_department_contacts enable row level security;
do $$
declare t text;
begin
  foreach t in array array['kb_faq', 'kb_medicine', 'kb_department_contacts'] loop
    execute format('drop policy if exists %I on public.%I', t || '_admin_all', t);
    execute format('create policy %I on public.%I for all to authenticated using (chat_private.is_admin()) with check (chat_private.is_admin())', t || '_admin_all', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
  end loop;
end $$;

-- ---------------------------------------------------------------------
--  n8n tool endpoint. Same results as the Google Sheets tools:
--    faq         -> every FAQ row (the sheet tool had no filter)
--    contacts    -> every department_contacts row (no filter)
--    medicine    -> rows where name_search = q OR ingredient_search = q
--    ingredient  -> rows where ingredient_search = q
--  q is lower-cased and trimmed, exactly like the sheet tools did.
-- ---------------------------------------------------------------------
create or replace function public.kb_tool(p_secret text, p_action text, p_query text default '')
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare q text := lower(btrim(coalesce(p_query, ''))); r jsonb;
begin
  if not chat_private.bot_secret_ok(p_secret) then return jsonb_build_object('error', 'unauthorized'); end if;
  if p_action = 'faq' then
    select coalesce(jsonb_agg(to_jsonb(f) - 'updated_at' - 'updated_by' order by f.row_number), '[]') into r from public.kb_faq f;
  elsif p_action = 'contacts' then
    select coalesce(jsonb_agg(to_jsonb(c) - 'updated_at' - 'updated_by' order by c.row_number), '[]') into r from public.kb_department_contacts c;
  elsif p_action = 'medicine' then
    if q = '' then return '[]'::jsonb; end if;
    select coalesce(jsonb_agg(to_jsonb(m) - 'updated_at' - 'updated_by' order by m.row_number), '[]') into r
      from public.kb_medicine m where m.name_search = q or m.ingredient_search = q;
  elsif p_action = 'ingredient' then
    if q = '' then return '[]'::jsonb; end if;
    select coalesce(jsonb_agg(to_jsonb(m) - 'updated_at' - 'updated_by' order by m.row_number), '[]') into r
      from public.kb_medicine m where m.ingredient_search = q;
  else
    return jsonb_build_object('error', 'unknown action');
  end if;
  return r;
end $$;
revoke all on function public.kb_tool(text, text, text) from public;
grant execute on function public.kb_tool(text, text, text) to anon, service_role;   -- protected by the shared secret
