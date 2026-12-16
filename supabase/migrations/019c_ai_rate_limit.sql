-- 16 Dec 2026: AI rate limit (approved by Vipin). No n8n change.
-- chat_ai_guard ('check', called by n8n before the AI runs) now also checks:
--   max ai_rate_limit_per_number_hour (30) AI replies per number per hour,
--   max ai_rate_limit_total_hour (600) AI replies per hour in total.
-- Over the limit -> { allowed:false, reason:'RATE_LIMITED' } -> n8n keeps the AI silent (no AI cost),
-- and one 'ai_rate_limited' event per hour is written to chat_ai_events for that chat.
-- Limits are editable in chat_settings without code changes.
create table if not exists public.chat_ai_usage (
  id bigserial primary key,
  phone text not null,
  created_at timestamptz not null default now()
);
alter table public.chat_ai_usage enable row level security;
revoke all on public.chat_ai_usage from anon, authenticated;
create index if not exists chat_ai_usage_phone_time on public.chat_ai_usage (phone, created_at);
create index if not exists chat_ai_usage_time on public.chat_ai_usage (created_at);

insert into public.chat_settings (key, value)
select k, v from (values ('ai_rate_limit_per_number_hour', '30'), ('ai_rate_limit_total_hour', '600')) s(k, v)
where not exists (select 1 from public.chat_settings c where c.key = s.k);

create or replace function chat_private.ai_rate_ok(p_phone text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  ph text := regexp_replace(coalesce(p_phone, ''), '\D', '', 'g');
  per_lim int := coalesce((select nullif(btrim(value), '')::int from public.chat_settings where key = 'ai_rate_limit_per_number_hour'), 30);
  tot_lim int := coalesce((select nullif(btrim(value), '')::int from public.chat_settings where key = 'ai_rate_limit_total_hour'), 600);
  n_ph int; n_tot int; conv uuid;
begin
  select count(*) into n_ph from public.chat_ai_usage where phone = ph and created_at > now() - interval '1 hour';
  select count(*) into n_tot from public.chat_ai_usage where created_at > now() - interval '1 hour';
  if n_ph >= per_lim or n_tot >= tot_lim then
    select id into conv from public.chat_conversations where customer_phone = ph;
    if conv is not null and not exists (select 1 from public.chat_ai_events e where e.conversation_id = conv
         and e.event = 'ai_rate_limited' and e.created_at > now() - interval '1 hour') then
      insert into public.chat_ai_events (conversation_id, event, detail)
      values (conv, 'ai_rate_limited', case when n_ph >= per_lim
              then format('More than %s AI replies in 1 hour from this number - AI paused for this number', per_lim)
              else format('More than %s AI replies in 1 hour in total - AI paused', tot_lim) end);
    end if;
    return jsonb_build_object('allowed', false, 'reason', 'RATE_LIMITED');
  end if;
  insert into public.chat_ai_usage (phone) values (ph);
  if random() < 0.02 then delete from public.chat_ai_usage where created_at < now() - interval '2 days'; end if;
  return jsonb_build_object('allowed', true);
end $$;
revoke all on function chat_private.ai_rate_ok(text) from public, anon, authenticated;

create or replace function public.chat_ai_guard(p_secret text, p_action text, p_phone text, p_wa_message_id text, p_epoch integer)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
declare
  g jsonb;
  rl jsonb;
begin
  if not chat_private.bot_secret_ok(p_secret) then
    return jsonb_build_object('ok', false, 'error', 'unauthorized');
  end if;
  if p_action = 'check' then
    g := public.chat_ai_gate(p_phone, left(coalesce(p_wa_message_id, ''), 200));
    if coalesce((g->>'allowed')::boolean, false) then
      rl := chat_private.ai_rate_ok(p_phone);
      if not coalesce((rl->>'allowed')::boolean, true) then
        return jsonb_build_object('ok', true) || g || rl;
      end if;
      g := g || jsonb_build_object('chat_history',
             coalesce(public.chat_bot_history(p_secret, p_phone, 20)->>'messages', ''));
    end if;
    return jsonb_build_object('ok', true) || g;
  elsif p_action = 'claim_send' then
    return jsonb_build_object('ok', true) || public.chat_ai_claim_send(p_phone, coalesce(p_epoch, -1));
  end if;
  return jsonb_build_object('ok', false, 'error', 'action must be check or claim_send');
end
$function$;
