-- Lets the Apps Script inquiry bridge verify the shared bot secret sent by n8n
-- without storing the secret in Apps Script. Returns only true/false.
create or replace function public.bot_secret_valid(p_secret text) returns boolean
language sql stable security definer set search_path = '' as $$ select chat_private.bot_secret_ok(p_secret) $$;
revoke all on function public.bot_secret_valid(text) from public;
grant execute on function public.bot_secret_valid(text) to anon;
