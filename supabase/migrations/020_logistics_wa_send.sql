-- =====================================================================
--  020 — Let other Ikris projects (Logistics Control Tower) send APPROVED
--        WhatsApp templates through the chatbot's number, using a Project API key.
--
--  • integration row  wa_templates_send  (managed_by n8n: Meta token stays in n8n)
--      config.key_usable        → may be chosen when creating a Project API key
--      config.allowed_templates → the ONLY templates a key may send
--  • integration_wa_sends : one row per send request (idempotency + rate limit + audit)
--  Nothing existing is changed or removed.
-- =====================================================================

insert into public.integrations (slug, name, provider, base_url, auth_type, config, managed_by, enabled, status, created_by, updated_by)
values (
  'wa_templates_send',
  'WhatsApp templates – send via chatbot number',
  'whatsapp_cloud',
  null,
  'managed',
  jsonb_build_object(
    'key_usable', true,
    'allowed_templates', jsonb_build_array('logistics_order_status_update'),
    'note', 'Project keys may send ONLY the approved templates listed here, through the chatbot''s WhatsApp number. The Meta token stays in n8n. Limit: 300 messages per hour per key.'
  ),
  'n8n', true, 'untested', 'migration-020', 'migration-020'
)
on conflict (slug) do nothing;

create table if not exists public.integration_wa_sends (
  id              uuid primary key default gen_random_uuid(),
  client_id       uuid references public.integration_clients(id),
  actor           text not null,
  idem_key        text,
  to_phone        text not null,
  template_name   text not null,
  status          text not null default 'processing' check (status in ('processing', 'sent', 'failed')),
  message_id      uuid,
  wa_message_id   text,
  error           text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create unique index if not exists integration_wa_sends_idem_key on public.integration_wa_sends (actor, idem_key) where idem_key is not null;
create index if not exists integration_wa_sends_actor_time on public.integration_wa_sends (actor, created_at desc);

alter table public.integration_wa_sends enable row level security;
-- admins may read (same rule as the other integration tables); writes only by the edge function (service role)
create policy "admins read wa sends" on public.integration_wa_sends for select to authenticated using ((select chat_private.is_admin()));
revoke all on public.integration_wa_sends from anon;
