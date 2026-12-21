-- 21 Dec 2026: fast inquiry saving (approved by Vipin: "Inquiries ko Google Sheet se Supabase mein").
-- The chatbot saves the inquiry here first (fast, returns the row at once) and the
-- chat-inquiry edge function copies it to the Google Sheet department_inquery tab in
-- the background, so the dashboard, team sheet and reports keep working unchanged.
-- Nothing in the Sheet is moved or deleted. Old inquiries stay in the Sheet only.
create table if not exists public.chat_inquiries (
  id bigserial primary key,
  inquiry_id text not null unique,
  row jsonb not null,
  phone text,
  created_at timestamptz not null default now(),
  sheet_status text not null default 'pending' check (sheet_status in ('pending', 'synced', 'failed')),
  sheet_row integer,
  sheet_attempts integer not null default 0,
  sheet_error text,
  synced_at timestamptz
);
create index if not exists chat_inquiries_created on public.chat_inquiries (created_at desc);
create index if not exists chat_inquiries_sync on public.chat_inquiries (sheet_status, created_at) where sheet_status <> 'synced';
alter table public.chat_inquiries enable row level security;
revoke all on public.chat_inquiries from anon;
drop policy if exists chat_inquiries_admin_read on public.chat_inquiries;
create policy chat_inquiries_admin_read on public.chat_inquiries for select to authenticated using (chat_private.is_admin());

insert into public.chat_settings (key, value)
select 'inquiry_sheet_bridge_url', 'https://script.google.com/macros/s/AKfycby2Jfb9REtb89dYxSqDO_DgQ1Bm0GDaklhdC8xi0rFnnW_VJXh_DPwr6fJt5Os0IB0eMg/exec'
where not exists (select 1 from public.chat_settings where key = 'inquiry_sheet_bridge_url');

-- One database call for the bot: secret check + save. Returns the row the same way the Sheet bridge did.
create or replace function public.inquiry_bot_save(p_secret text, p_row jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_id text := btrim(coalesce(p_row->>'Inquiry ID', ''));
begin
  if not chat_private.bot_secret_ok(p_secret) then return jsonb_build_object('ok', false, 'error', 'unauthorized'); end if;
  if v_id = '' then return jsonb_build_object('ok', false, 'error', 'Inquiry ID missing'); end if;
  insert into public.chat_inquiries (inquiry_id, row, phone)
  values (v_id, p_row, regexp_replace(coalesce(p_row->>'Phone', ''), '\D', '', 'g'))
  on conflict (inquiry_id) do nothing;
  return jsonb_build_object('ok', true, 'row', (select row from public.chat_inquiries where inquiry_id = v_id));
end $$;

create or replace function public.inquiry_bot_get(p_secret text, p_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not chat_private.bot_secret_ok(p_secret) then return jsonb_build_object('ok', false, 'error', 'unauthorized'); end if;
  return jsonb_build_object('ok', true, 'row',
    (select row || jsonb_build_object('row_number', sheet_row) from public.chat_inquiries where inquiry_id = btrim(coalesce(p_id, ''))));
end $$;

-- Rows not yet in the Sheet (for the post-reply routing step and for retries).
create or replace function public.inquiry_bot_unsynced(p_secret text, p_days integer, p_retry boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not chat_private.bot_secret_ok(p_secret) then return jsonb_build_object('ok', false, 'error', 'unauthorized'); end if;
  return jsonb_build_object('ok', true, 'rows', coalesce((
    select jsonb_agg(jsonb_build_object('inquiry_id', inquiry_id, 'row', row, 'attempts', sheet_attempts) order by created_at)
      from public.chat_inquiries
     where sheet_status <> 'synced'
       and created_at > now() - make_interval(days => greatest(1, least(coalesce(p_days, 2), 7)))
       and (not p_retry or (created_at < now() - interval '45 seconds' and sheet_attempts < 6))), '[]'::jsonb));
end $$;

create or replace function public.inquiry_bot_mark(p_secret text, p_id text, p_ok boolean, p_sheet_row integer, p_error text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not chat_private.bot_secret_ok(p_secret) then return jsonb_build_object('ok', false, 'error', 'unauthorized'); end if;
  update public.chat_inquiries set
    sheet_attempts = sheet_attempts + 1,
    sheet_status = case when p_ok then 'synced' else 'failed' end,
    sheet_row = coalesce(p_sheet_row, sheet_row),
    sheet_error = case when p_ok then null else left(coalesce(p_error, 'unknown error'), 300) end,
    synced_at = case when p_ok then now() else synced_at end
  where inquiry_id = btrim(coalesce(p_id, '')) and sheet_status <> 'synced';
  return jsonb_build_object('ok', true);
end $$;

revoke all on function public.inquiry_bot_save(text, jsonb) from public, anon, authenticated;
revoke all on function public.inquiry_bot_get(text, text) from public, anon, authenticated;
revoke all on function public.inquiry_bot_unsynced(text, integer, boolean) from public, anon, authenticated;
revoke all on function public.inquiry_bot_mark(text, text, boolean, integer, text) from public, anon, authenticated;
grant execute on function public.inquiry_bot_save(text, jsonb) to service_role;
grant execute on function public.inquiry_bot_get(text, text) to service_role;
grant execute on function public.inquiry_bot_unsynced(text, integer, boolean) to service_role;
grant execute on function public.inquiry_bot_mark(text, text, boolean, integer, text) to service_role;

-- Retry job: every minute, only when something is waiting for the Sheet.
create or replace function public.inquiry_kick_sheet_sync() returns void
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.chat_inquiries where sheet_status <> 'synced' and sheet_attempts < 6
               and created_at < now() - interval '45 seconds' and created_at > now() - interval '7 days') then
    perform net.http_post(
      url := 'https://mdyniigwwhupdnxwtnvo.supabase.co/functions/v1/chat-inquiry?forceFunctionRegion=ap-south-1',
      headers := jsonb_build_object('Content-Type', 'application/json',
                                    'x-ikris-secret', (select value from public.chat_settings where key = 'ingest_secret')),
      body := '{"action":"sync_pending"}'::jsonb,
      timeout_milliseconds := 60000);
  end if;
end $$;
revoke all on function public.inquiry_kick_sheet_sync() from public, anon, authenticated;

-- applied 21 Dec 2026:
select cron.schedule('ikris-inquiry-sheet-sync', '* * * * *', 'select public.inquiry_kick_sheet_sync()');
