-- 11 Dec 2026: Ikris export product list (3 product files, 3,629 rows, loaded separately).
-- Any medicine on this list is routed by the chatbot to the Export team (Shilpi) after asking the shipping country.
create table if not exists public.kb_export_products (
  id bigserial primary key,
  source text not null,
  brand_name text not null default '',
  active_ingredient text not null default '',
  strength text not null default '',
  pack_size text not null default '',
  company text not null default '',
  name_key text, brand_base text, ingredient_key text,
  updated_at timestamptz not null default now(),
  updated_by text
);
alter table public.kb_export_products enable row level security;
revoke all on public.kb_export_products from anon;
create policy kb_export_products_admin_all on public.kb_export_products for all to authenticated
  using (chat_private.is_admin()) with check (chat_private.is_admin());

create or replace function chat_private.kb_key(t text) returns text language sql immutable set search_path = '' as
$$ select regexp_replace(lower(coalesce(t, '')), '[^a-z0-9]', '', 'g') $$;
create or replace function chat_private.kb_base(t text) returns text language sql immutable set search_path = '' as
$$ select regexp_replace(split_part(regexp_replace(lower(btrim(coalesce(t, ''))), '[\s\-/(]+', ' ', 'g'), ' ', 1), '[^a-z0-9]', '', 'g') $$;
create or replace function chat_private.kb_export_derive() returns trigger language plpgsql set search_path = '' as $$
begin
  new.name_key := chat_private.kb_key(new.brand_name);
  new.brand_base := chat_private.kb_base(new.brand_name);
  new.ingredient_key := chat_private.kb_key(new.active_ingredient);
  new.updated_at := now();
  return new;
end $$;
create trigger kb_export_derive before insert or update on public.kb_export_products
  for each row execute function chat_private.kb_export_derive();
create index if not exists kb_export_name_key on public.kb_export_products (name_key);
create index if not exists kb_export_brand_base on public.kb_export_products (brand_base);
create index if not exists kb_export_ingredient_key on public.kb_export_products (ingredient_key);

-- kb_tool: medicine / ingredient lookups add export_division (true/false) to every row and
-- append matching export-list rows (brand, brand without strength, or molecule).
create or replace function public.kb_tool(p_secret text, p_action text, p_query text DEFAULT ''::text)
 RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO ''
AS $function$
declare q text := lower(btrim(coalesce(p_query, ''))); r jsonb; qk text; qb text; ex jsonb := '[]'::jsonb;
  note text := 'EXPORT PRODUCT: ask the shipping country, then route to the Export team (Shilpi). See EXPORT PRODUCT LIST RULE.';
begin
  if not chat_private.bot_secret_ok(p_secret) then return jsonb_build_object('error', 'unauthorized'); end if;
  if p_action = 'faq' then
    select coalesce(jsonb_agg(to_jsonb(f) - 'updated_at' - 'updated_by' order by f.row_number), '[]') into r from public.kb_faq f;
    return r;
  elsif p_action = 'contacts' then
    select coalesce(jsonb_agg(to_jsonb(c) - 'updated_at' - 'updated_by' order by c.row_number), '[]') into r from public.kb_department_contacts c;
    return r;
  elsif p_action not in ('medicine', 'ingredient') then
    return jsonb_build_object('error', 'unknown action');
  end if;
  if q = '' then return '[]'::jsonb; end if;
  if p_action = 'medicine' then
    select coalesce(jsonb_agg(to_jsonb(m) - 'updated_at' - 'updated_by' order by m.row_number), '[]') into r
      from public.kb_medicine m where m.name_search = q or m.ingredient_search = q;
  else
    select coalesce(jsonb_agg(to_jsonb(m) - 'updated_at' - 'updated_by' order by m.row_number), '[]') into r
      from public.kb_medicine m where m.ingredient_search = q;
  end if;
  qk := chat_private.kb_key(q); qb := chat_private.kb_base(q);
  if length(qk) >= 3 then
    select coalesce(jsonb_agg(jsonb_build_object(
             'name', e.brand_name, 'active_ingredient', e.active_ingredient, 'strength', e.strength,
             'pack_size', e.pack_size, 'company_name', e.company, 'list', 'Ikris export product list (' || e.source || ')',
             'export_division', true, 'route', note) order by e.id), '[]')
      into ex
      from (select * from public.kb_export_products e
             where e.name_key = qk or e.brand_base = qk or e.ingredient_key = qk
                or (length(qb) >= 4 and e.brand_base = qb)
             order by e.id limit 25) e;
  end if;
  if jsonb_array_length(ex) > 0 then
    select coalesce(jsonb_agg(x || jsonb_build_object('export_division', true, 'route', note)), '[]') into r from jsonb_array_elements(r) x;
    return r || ex;
  end if;
  select coalesce(jsonb_agg(x || jsonb_build_object('export_division', false)), '[]') into r from jsonb_array_elements(r) x;
  return r;
end $function$;
