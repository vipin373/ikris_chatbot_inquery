-- =====================================================================
--  020b — Order-status WhatsApp chats (templates sent by the Logistics
--         Control Tower through wa_templates_send) appear in the Logistics
--         department inbox (Yash Parcha, operations@).
--  Additive only: the chat's own department is kept; "Logistics" is ADDED to
--  shared_departments (and used as department only when the chat has none).
-- =====================================================================
update public.integrations
   set config = config || jsonb_build_object('share_department', 'Logistics'), updated_at = now(), updated_by = 'migration-020b'
 where slug = 'wa_templates_send' and not (config ? 'share_department');

create or replace function chat_private.share_logistics_template_chat() returns trigger
language plpgsql security definer set search_path to '' as $$
declare
  cfg jsonb;
  dep text;
begin
  if new.direction <> 'out' or new.template_name is null then return new; end if;
  select config into cfg from public.integrations where slug = 'wa_templates_send';
  if cfg is null or not (cfg -> 'allowed_templates') ? new.template_name then return new; end if;
  dep := nullif(trim(cfg ->> 'share_department'), '');
  if dep is null then return new; end if;
  update public.chat_conversations c
     set department = coalesce(nullif(c.department, ''), dep),
         shared_departments = case when dep = any(c.shared_departments) then c.shared_departments
                                   else array_append(c.shared_departments, dep) end
   where c.id = new.conversation_id
     and (c.department is null or c.department = '' or not (dep = any(c.shared_departments)));
  return new;
end $$;

create trigger chat_messages_share_logistics
  after insert on public.chat_messages
  for each row when (new.direction = 'out' and new.template_name is not null)
  execute function chat_private.share_logistics_template_chat();
