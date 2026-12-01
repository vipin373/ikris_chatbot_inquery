-- Back-dated leave is not allowed: the start date must be today (IST) or later.
create or replace function public.leave_submit(p_secret text, p_phone text, p_from date, p_to date, p_reason text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  e    public.employees;
  m    public.employees;
  r    public.leave_requests;
  yr   integer := extract(year from (now() at time zone 'Asia/Kolkata'))::integer;
  n    integer;
  tok  text := encode(extensions.gen_random_bytes(12), 'hex');
begin
  if not chat_private.bot_secret_ok(p_secret) then return jsonb_build_object('ok', false, 'error', 'unauthorized'); end if;
  select * into e from public.employees where whatsapp_number = regexp_replace(coalesce(p_phone, ''), '\D', '', 'g') and status = 'active';
  if e.id is null then return jsonb_build_object('ok', false, 'code', 'NOT_EMPLOYEE'); end if;
  select * into m from public.employees where id = e.reporting_manager_id;
  if m.id is null or m.status <> 'active' or coalesce(m.whatsapp_number, '') = '' then
    return jsonb_build_object('ok', false, 'code', 'NO_MANAGER');
  end if;
  if p_from is null or p_to is null or p_to < p_from or coalesce(btrim(p_reason), '') = '' then
    return jsonb_build_object('ok', false, 'code', 'INVALID');
  end if;
  if p_from < (now() at time zone 'Asia/Kolkata')::date then            -- no back-dated leave
    return jsonb_build_object('ok', false, 'code', 'PAST_DATE');
  end if;
  select * into r from public.leave_requests where employee_id = e.id and from_date = p_from and to_date = p_to and status = 'PENDING';
  if r.id is not null then return jsonb_build_object('ok', false, 'code', 'DUPLICATE', 'request_id', r.request_id); end if;

  insert into public.leave_request_counters as c (year, last_no) values (yr, 1)
  on conflict (year) do update set last_no = c.last_no + 1 returning last_no into n;

  insert into public.leave_requests (request_id, employee_id, employee_code_snapshot, employee_name_snapshot, designation_snapshot,
         employee_whatsapp_snapshot, manager_id, manager_code_snapshot, manager_name_snapshot, manager_whatsapp_snapshot,
         from_date, to_date, leave_reason)
  values ('LV-' || yr || '-' || lpad(n::text, 4, '0'), e.id, e.employee_id, e.employee_name, e.designation, e.whatsapp_number,
          m.id, m.employee_id, m.employee_name, m.whatsapp_number, p_from, p_to, left(btrim(p_reason), 500))
  returning * into r;
  insert into public.leave_request_audit (leave_request_id, previous_status, new_status, action_type, action_performed_by, details)
  values (r.id, null, 'PENDING', 'submitted', e.employee_name || ' (' || e.employee_id || ') via WhatsApp', jsonb_build_object('phone', e.whatsapp_number));
  insert into public.leave_action_tokens (token, leave_request_id, manager_id) values (tok, r.id, m.id);
  return jsonb_build_object('ok', true, 'request', to_jsonb(r), 'token', tok);
exception when unique_violation then
  select * into r from public.leave_requests where employee_id = e.id and from_date = p_from and to_date = p_to and status = 'PENDING';
  return jsonb_build_object('ok', false, 'code', 'DUPLICATE', 'request_id', r.request_id);
end
$$;
