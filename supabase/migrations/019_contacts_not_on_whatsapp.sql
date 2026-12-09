-- Flag contacts whose number is not on WhatsApp (Meta error "not on WhatsApp or cannot receive messages").
-- Flagged contacts are left out of campaign audiences in the dashboard. Set wa_invalid = false to clear.
alter table public.contacts add column if not exists wa_invalid boolean not null default false,
  add column if not exists wa_invalid_reason text, add column if not exists wa_invalid_at timestamptz;

create or replace function chat_private.flag_not_on_whatsapp() returns trigger
language plpgsql security definer set search_path = '' as $$
declare ph text;
begin
  if new.direction = 'out' and new.delivery_status = 'failed' and coalesce(new.error,'') ilike '%not on WhatsApp%' then
    select customer_phone into ph from public.chat_conversations where id = new.conversation_id;
    if ph is not null then
      update public.contacts set wa_invalid = true, wa_invalid_reason = left(new.error, 200), wa_invalid_at = now()
       where phone = ph and not wa_invalid;
    end if;
  end if;
  return new;
end $$;
drop trigger if exists chat_messages_flag_not_on_whatsapp on public.chat_messages;
create trigger chat_messages_flag_not_on_whatsapp after insert or update of delivery_status, error on public.chat_messages
  for each row execute function chat_private.flag_not_on_whatsapp();

-- one-time backfill from past campaign failures
with bad as (
  select distinct on (c.customer_phone) c.customer_phone ph, m.error, m.created_at
  from public.chat_messages m join public.chat_conversations c on c.id = m.conversation_id
  where m.direction='out' and m.delivery_status='failed' and m.error ilike '%not on WhatsApp%'
  order by c.customer_phone, m.created_at desc)
update public.contacts ct set wa_invalid = true, wa_invalid_reason = left(bad.error,200), wa_invalid_at = bad.created_at
from bad where ct.phone = bad.ph;
