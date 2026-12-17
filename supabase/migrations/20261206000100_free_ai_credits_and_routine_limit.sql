-- TitanTrack Free credits and saved routine limit.
-- Additive migration. Do not execute against production as part of local work.
-- Legacy routines with user_id IS NULL are retained as unowned legacy rows;
-- they do not count toward any user's quota and authenticated users cannot
-- create new unowned rows after this trigger is installed.

-- PRE-MIGRATION VERIFICATION (inspect in staging; these checks are intentionally
-- not inferred from the repository and this migration never changes ai_consume_quota):
-- select * from pg_catalog.pg_policies where schemaname='public' and tablename in ('profiles','routines');
-- select tgname, c.relname from pg_catalog.pg_trigger t join pg_catalog.pg_class c on c.oid=t.tgrelid
--   where c.relnamespace='public'::regnamespace and c.relname in ('profiles','routines') and not t.tgisinternal;
-- select routine_name, grantee, privilege_type from information_schema.routine_privileges
--   where routine_schema='public' and routine_name='ai_consume_quota';

begin;

create function public.ai_free_monthly_credit_limit()
returns integer language sql immutable set search_path = '' as $$ select 8 $$;

create table public.ai_monthly_usage (
  user_id uuid not null references auth.users(id) on delete cascade,
  month_start date not null,
  credits_used integer not null default 0 check (credits_used >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, month_start),
  check (extract(day from month_start) = 1)
);
alter table public.ai_monthly_usage enable row level security;
revoke all on public.ai_monthly_usage from public, anon, authenticated;
grant select, insert, update, delete on public.ai_monthly_usage to service_role;

-- Stuck 'reserved' reservations policy:
-- 1. Conservative (fail-closed) accounting: a reservation left in status='reserved'
--    (e.g., Edge Function crash/timeout before confirm or refund) keeps its
--    incremented credits_used in ai_monthly_usage for that month_start. No
--    automatic background refund runs, avoiding races with slow in-flight requests.
-- 2. Monthly blast-radius bound: ai_monthly_usage is keyed by (user_id, month_start),
--    so any orphaned 'reserved' row only affects the current UTC month and resets
--    on the 1st of the next UTC month.
-- 3. Manual/ops resolution: if an operator verifies via logs that an upstream AI
--    call failed without refunding, service_role can inspect stale rows
--    (status = 'reserved' and created_at < now() - interval '15 minutes') and
--    safely call public.ai_refund_monthly_credit(reservation_id) (idempotent).
create table public.ai_credit_reservations (
  reservation_id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  operation text not null check (operation in ('routine', 'recommendation')),
  status text not null check (status in ('reserved', 'confirmed', 'refunded')),
  month_start date not null,
  consumes_credit boolean not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index ai_credit_reservations_user_month_idx
  on public.ai_credit_reservations (user_id, month_start);
alter table public.ai_credit_reservations enable row level security;
revoke all on public.ai_credit_reservations from public, anon, authenticated;
grant select, insert, update, delete on public.ai_credit_reservations to service_role;

-- This is the single source of the Free monthly allowance.
create function public.ai_reserve_monthly_credit(
  p_user_id uuid, p_reservation_id uuid, p_operation text, p_requires_pro boolean default false
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := pg_catalog.now();
  v_month date := pg_catalog.date_trunc('month', pg_catalog.timezone('UTC', v_now))::date;
  v_reset timestamptz;
  v_plan text;
  v_used integer;
  v_free_limit integer := public.ai_free_monthly_credit_limit();
begin
  if p_user_id is null
     or p_reservation_id is null
     or coalesce(p_operation, '') not in ('routine', 'recommendation') then
    raise exception 'invalid reservation arguments' using errcode = '22023';
  end if;
  v_reset := pg_catalog.timezone('UTC', (v_month + interval '1 month')::timestamp);
  -- Serialize reservations per account for one month, including the first row.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user_id::text || ':' || v_month::text, 0));
  select coalesce(p.plan, 'free') into v_plan from public.profiles p where p.id = p_user_id;
  v_plan := coalesce(v_plan, 'free'); -- no profile and nullable plan are Free
  if v_plan not in ('free', 'pro', 'infinity') then v_plan := 'free'; end if;
  if p_requires_pro and v_plan not in ('pro','infinity') then
    return pg_catalog.jsonb_build_object('allowed',false,'code','PLAN_REQUIRED','remaining',null,
      'reset_at',pg_catalog.to_char(v_reset at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),'unlimited',false);
  end if;
  if exists (select 1 from public.ai_credit_reservations r where r.reservation_id = p_reservation_id) then
    raise exception 'reservation_id already exists' using errcode = '23505';
  end if;
  if v_plan in ('pro','infinity') then
    insert into public.ai_credit_reservations(reservation_id,user_id,operation,status,month_start,consumes_credit)
      values (p_reservation_id,p_user_id,p_operation,'reserved',v_month,false);
    return pg_catalog.jsonb_build_object('allowed',true,'remaining',null,'reset_at',pg_catalog.to_char(v_reset at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),'unlimited',true);
  end if;
  insert into public.ai_monthly_usage(user_id,month_start,credits_used) values(p_user_id,v_month,0)
    on conflict (user_id,month_start) do nothing;
  select u.credits_used into v_used from public.ai_monthly_usage u where u.user_id=p_user_id and u.month_start=v_month for update;
  if v_used >= v_free_limit then
    return pg_catalog.jsonb_build_object('allowed',false,'remaining',0,'reset_at',pg_catalog.to_char(v_reset at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),'unlimited',false);
  end if;
  update public.ai_monthly_usage set credits_used=credits_used+1, updated_at=v_now where user_id=p_user_id and month_start=v_month;
  insert into public.ai_credit_reservations(reservation_id,user_id,operation,status,month_start,consumes_credit)
    values(p_reservation_id,p_user_id,p_operation,'reserved',v_month,true);
  return pg_catalog.jsonb_build_object('allowed',true,'remaining',v_free_limit-v_used-1,'reset_at',pg_catalog.to_char(v_reset at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),'unlimited',false);
end $$;

create function public.ai_finish_monthly_reservation(p_reservation_id uuid, p_refund boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_res public.ai_credit_reservations%rowtype; v_now timestamptz := pg_catalog.now(); v_used integer; v_reset timestamptz; v_limit integer := public.ai_free_monthly_credit_limit();
begin
  select * into v_res from public.ai_credit_reservations where reservation_id=p_reservation_id for update;
  if not found then raise exception 'reservation not found' using errcode='P0002'; end if;
  if v_res.status <> 'reserved' then
    select credits_used into v_used from public.ai_monthly_usage where user_id=v_res.user_id and month_start=v_res.month_start;
    v_reset := pg_catalog.timezone('UTC',(v_res.month_start + interval '1 month')::timestamp);
    return pg_catalog.jsonb_build_object('status',v_res.status,'refunded',v_res.status='refunded',
      'remaining',case when v_res.consumes_credit then greatest(v_limit-coalesce(v_used,0),0) else null end,
      'reset_at',pg_catalog.to_char(v_reset at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'));
  end if;
  if p_refund then
    if v_res.consumes_credit then
      update public.ai_monthly_usage set credits_used=greatest(credits_used-1,0), updated_at=v_now
        where user_id=v_res.user_id and month_start=v_res.month_start;
    end if;
    update public.ai_credit_reservations set status='refunded',updated_at=v_now where reservation_id=p_reservation_id;
  else
    update public.ai_credit_reservations set status='confirmed',updated_at=v_now where reservation_id=p_reservation_id;
  end if;
  select credits_used into v_used from public.ai_monthly_usage where user_id=v_res.user_id and month_start=v_res.month_start;
  v_reset := pg_catalog.timezone('UTC',(v_res.month_start + interval '1 month')::timestamp);
  return pg_catalog.jsonb_build_object('status',case when p_refund then 'refunded' else 'confirmed' end,
    'remaining',case when v_res.consumes_credit then greatest(v_limit-coalesce(v_used,0),0) else null end,
    'reset_at',pg_catalog.to_char(v_reset at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'));
end $$;

create function public.ai_refund_monthly_credit(p_reservation_id uuid)
returns jsonb language sql security definer set search_path = '' as $$
  select public.ai_finish_monthly_reservation(p_reservation_id,true)
$$;
create function public.ai_confirm_monthly_credit(p_reservation_id uuid)
returns jsonb language sql security definer set search_path = '' as $$
  select public.ai_finish_monthly_reservation(p_reservation_id,false)
$$;

create function public.ai_get_monthly_credit_balance()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_uid uuid := auth.uid(); v_month date; v_reset timestamptz; v_plan text; v_used integer; v_limit integer := public.ai_free_monthly_credit_limit();
begin
  if v_uid is null then raise exception 'authentication required' using errcode='28000'; end if;
  v_month := pg_catalog.date_trunc('month',pg_catalog.timezone('UTC',pg_catalog.now()))::date;
  v_reset := pg_catalog.timezone('UTC',(v_month + interval '1 month')::timestamp);
  select coalesce(p.plan,'free') into v_plan from public.profiles p where p.id=v_uid;
  v_plan := coalesce(v_plan,'free');
  if v_plan in ('pro','infinity') then
    return pg_catalog.jsonb_build_object('unlimited',true,'remaining',null,'limit',null,'reset_at',pg_catalog.to_char(v_reset at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'));
  end if;
  select credits_used into v_used from public.ai_monthly_usage where user_id=v_uid and month_start=v_month;
  return pg_catalog.jsonb_build_object('unlimited',false,'remaining',v_limit-coalesce(v_used,0),'limit',v_limit,'reset_at',pg_catalog.to_char(v_reset at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'));
end $$;

-- Plan trust boundary: local history does not prove column privileges/policies.
-- Restrictions apply only to anon/authenticated JWT callers; connections without
-- a JWT (SQL Editor, migrations, dashboard) and service_role are not blocked.
-- Authenticated inserts are forced to Free and updates cannot change plan.
create function public.protect_profile_plan()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(auth.role(), '') in ('anon', 'authenticated') then
    if tg_op = 'INSERT' then new.plan := 'free';
    elsif new.plan is distinct from old.plan then raise exception 'plan changes require trusted server' using errcode='42501';
    end if;
  end if;
  return new;
end $$;
create trigger tt_free_credits_protect_profile_plan before insert or update of plan on public.profiles
  for each row execute function public.protect_profile_plan();

-- Fence existing permissive policies without assuming their definitions.
create policy tt_free_credits_profiles_owner_access on public.profiles as permissive for all to authenticated
  using (id=auth.uid()) with check (id=auth.uid());
create policy tt_free_credits_profiles_owner_fence on public.profiles as restrictive for all to authenticated
  using (id=auth.uid()) with check (id=auth.uid());
create policy tt_free_credits_profiles_anon_deny on public.profiles as restrictive for all to anon
  using (false) with check (false);

-- Enforce ownership and Free's 3-row cap for direct PostgREST inserts too.
-- Restrictions apply only to anon/authenticated JWT callers; connections without
-- a JWT (SQL Editor, migrations, dashboard) and service_role are not blocked.
-- Note on routine editing: App.tsx (saveRoutine) separates existing vs new
-- routines into .update() and .insert() (it does not use .upsert()), and
-- RoutinesView.tsx delegates saving to onSaveRoutine. Because editing issues an
-- UPDATE (tg_op = 'UPDATE'), the BEFORE INSERT 3-row cap branch does not run
-- when a Free user edits one of their 3 existing routines.
create function public.enforce_routine_owner_and_limit()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_plan text; v_count integer;
begin
  if coalesce(auth.role(), '') in ('anon', 'authenticated') then
    if auth.uid() is null then raise exception 'authentication required' using errcode='28000'; end if;
    if tg_op = 'INSERT' then
      if new.user_id is not null and new.user_id <> auth.uid() then raise exception 'routine owner mismatch' using errcode='42501'; end if;
      new.user_id := auth.uid();
      perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(auth.uid()::text || ':routine_limit',0));
      select coalesce(p.plan,'free') into v_plan from public.profiles p where p.id=auth.uid();
      v_plan := coalesce(v_plan,'free');
      if v_plan not in ('pro','infinity') then
        select count(*) into v_count from public.routines r where r.user_id=auth.uid();
        if v_count >= 3 then raise exception 'free routine limit reached' using errcode='23514'; end if;
      end if;
    else
      if old.user_id is distinct from auth.uid() or new.user_id is distinct from old.user_id then
        raise exception 'routine owner cannot be changed' using errcode='42501';
      end if;
    end if;
  end if;
  return new;
end $$;
create trigger tt_free_credits_enforce_routine_limit before insert or update on public.routines
  for each row execute function public.enforce_routine_owner_and_limit();
create policy tt_free_credits_routines_owner_access on public.routines as permissive for all to authenticated
  using (user_id=auth.uid()) with check (user_id=auth.uid());
create policy tt_free_credits_routines_owner_fence on public.routines as restrictive for all to authenticated
  using (user_id=auth.uid()) with check (user_id=auth.uid());
create policy tt_free_credits_routines_anon_deny on public.routines as restrictive for all to anon
  using (false) with check (false);

revoke all on function public.ai_reserve_monthly_credit(uuid,uuid,text,boolean) from public, anon, authenticated;
revoke all on function public.ai_free_monthly_credit_limit() from public, anon, authenticated;
revoke all on function public.ai_finish_monthly_reservation(uuid,boolean) from public, anon, authenticated;
revoke all on function public.ai_refund_monthly_credit(uuid) from public, anon, authenticated;
revoke all on function public.ai_confirm_monthly_credit(uuid) from public, anon, authenticated;
grant execute on function public.ai_reserve_monthly_credit(uuid,uuid,text,boolean) to service_role;
grant execute on function public.ai_finish_monthly_reservation(uuid,boolean) to service_role;
grant execute on function public.ai_refund_monthly_credit(uuid) to service_role;
grant execute on function public.ai_confirm_monthly_credit(uuid) to service_role;
revoke all on function public.ai_get_monthly_credit_balance() from public, anon;
grant execute on function public.ai_get_monthly_credit_balance() to authenticated;
revoke all on function public.protect_profile_plan() from public, anon, authenticated, service_role;
revoke all on function public.enforce_routine_owner_and_limit() from public, anon, authenticated, service_role;

-- Rollback (run manually only after new Edge Functions/frontend are rolled back):
-- drop trigger if exists tt_free_credits_enforce_routine_limit on public.routines;
-- drop function if exists public.enforce_routine_owner_and_limit();
-- drop policy if exists tt_free_credits_routines_anon_deny on public.routines;
-- drop policy if exists tt_free_credits_routines_owner_fence on public.routines;
-- drop policy if exists tt_free_credits_routines_owner_access on public.routines;
-- drop trigger if exists tt_free_credits_protect_profile_plan on public.profiles;
-- drop function if exists public.protect_profile_plan();
-- drop policy if exists tt_free_credits_profiles_anon_deny on public.profiles;
-- drop policy if exists tt_free_credits_profiles_owner_fence on public.profiles;
-- drop policy if exists tt_free_credits_profiles_owner_access on public.profiles;
-- drop function if exists public.ai_get_monthly_credit_balance();
-- drop function if exists public.ai_confirm_monthly_credit(uuid);
-- drop function if exists public.ai_refund_monthly_credit(uuid);
-- drop function if exists public.ai_finish_monthly_reservation(uuid,boolean);
-- drop function if exists public.ai_reserve_monthly_credit(uuid,uuid,text,boolean);
-- drop function if exists public.ai_free_monthly_credit_limit();
-- drop table if exists public.ai_credit_reservations;
-- drop table if exists public.ai_monthly_usage;
commit;

-- STAGING VERIFICATION TESTS (run manually in staging; wrapped in ROLLBACK):
-- Replace <free_user_uuid> and <pro_user_uuid> with real auth.users ids in staging.
--
-- begin;
--
-- -- 1) Free user at 3 routines can UPDATE an existing routine, while a 4th INSERT fails (23514).
-- do $$
-- declare
--   v_free_uid uuid := '<free_user_uuid>';
--   v_r1 text := 'stg-r1-' || substr(md5(random()::text), 1, 6);
--   v_r2 text := 'stg-r2-' || substr(md5(random()::text), 1, 6);
--   v_r3 text := 'stg-r3-' || substr(md5(random()::text), 1, 6);
--   v_r4 text := 'stg-r4-' || substr(md5(random()::text), 1, 6);
-- begin
--   delete from public.routines where user_id = v_free_uid;
--   update public.profiles set plan = 'free' where id = v_free_uid;
--
--   perform set_config('request.jwt.claims', json_build_object('sub', v_free_uid, 'role', 'authenticated')::text, true);
--   execute 'set local role authenticated';
--
--   insert into public.routines (id, user_id, name, data) values
--     (v_r1, v_free_uid, 'R1', '{}'::jsonb),
--     (v_r2, v_free_uid, 'R2', '{}'::jsonb),
--     (v_r3, v_free_uid, 'R3', '{}'::jsonb);
--
--   begin
--     insert into public.routines (id, user_id, name, data) values (v_r4, v_free_uid, 'R4', '{}'::jsonb);
--     raise exception 'Expected 4th insert to fail for free user';
--   exception when check_violation then
--     null; -- expected 23514: free routine limit reached
--   end;
--
--   update public.routines set name = 'R1 Edited' where id = v_r1 and user_id = v_free_uid;
--   execute 'reset role';
-- end $$;
--
-- -- 2) Plan change from SQL Editor (no JWT / auth.role() is null) succeeds.
-- do $$
-- declare
--   v_free_uid uuid := '<free_user_uuid>';
--   v_plan text;
-- begin
--   execute 'reset role';
--   perform set_config('request.jwt.claims', '', true);
--   update public.profiles set plan = 'pro' where id = v_free_uid;
--   select plan into v_plan from public.profiles where id = v_free_uid;
--   if v_plan <> 'pro' then
--     raise exception 'Expected SQL Editor plan change to succeed, got %', v_plan;
--   end if;
-- end $$;
--
-- -- 3) Pro user saving profile without changing plan succeeds (update and upsert without plan);
-- --    changing plan to another value fails (42501).
-- do $$
-- declare
--   v_pro_uid uuid := '<pro_user_uuid>';
--   v_plan text;
-- begin
--   update public.profiles set plan = 'pro' where id = v_pro_uid;
--   perform set_config('request.jwt.claims', json_build_object('sub', v_pro_uid, 'role', 'authenticated')::text, true);
--   execute 'set local role authenticated';
--
--   update public.profiles set display_name = 'Pro Kept' where id = v_pro_uid;
--   insert into public.profiles (id, display_name) values (v_pro_uid, 'Pro Upserted')
--     on conflict (id) do update set display_name = excluded.display_name;
--
--   begin
--     update public.profiles set plan = 'infinity' where id = v_pro_uid;
--     raise exception 'Expected plan change by authenticated user to fail';
--   exception when insufficient_privilege then
--     null; -- expected 42501: plan changes require trusted server
--   end;
--
--   execute 'reset role';
--   select plan into v_plan from public.profiles where id = v_pro_uid;
--   if v_plan <> 'pro' then
--     raise exception 'Expected Pro plan to remain unchanged, got %', v_plan;
--   end if;
-- end $$;
--
-- -- 4) Refund after confirm does not refund credit (status stays 'confirmed', refunded=false).
-- do $$
-- declare
--   v_free_uid uuid := '<free_user_uuid>';
--   v_res_id uuid := gen_random_uuid();
--   v_month date := date_trunc('month', timezone('UTC', now()))::date;
--   v_used_before integer;
--   v_used_after_confirm integer;
--   v_used_after_refund integer;
--   v_refund_res jsonb;
-- begin
--   execute 'reset role';
--   update public.profiles set plan = 'free' where id = v_free_uid;
--   select coalesce(credits_used, 0) into v_used_before
--     from public.ai_monthly_usage where user_id = v_free_uid and month_start = v_month;
--   v_used_before := coalesce(v_used_before, 0);
--
--   perform public.ai_reserve_monthly_credit(v_free_uid, v_res_id, 'routine', false);
--   perform public.ai_confirm_monthly_credit(v_res_id);
--   select credits_used into v_used_after_confirm
--     from public.ai_monthly_usage where user_id = v_free_uid and month_start = v_month;
--
--   v_refund_res := public.ai_refund_monthly_credit(v_res_id);
--   select credits_used into v_used_after_refund
--     from public.ai_monthly_usage where user_id = v_free_uid and month_start = v_month;
--
--   if (v_refund_res->>'status') <> 'confirmed'
--      or (v_refund_res->>'refunded')::boolean is not false
--      or v_used_after_confirm <> v_used_before + 1
--      or v_used_after_refund <> v_used_after_confirm then
--     raise exception 'Expected refund after confirm to be a no-op: %, before=%, confirm=%, refund=%',
--       v_refund_res, v_used_before, v_used_after_confirm, v_used_after_refund;
--   end if;
-- end $$;
--
-- rollback;
