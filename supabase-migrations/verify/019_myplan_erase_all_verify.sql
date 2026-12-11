-- VERIFICATION ONLY, after 019. Run the whole file as the migration
-- administrator. All fixtures are synthetic and everything is rolled back; no
-- real account, schedule or photo is read or changed.
begin;

create temporary table myplan_erase_ids as
select gen_random_uuid() as owner_a, gen_random_uuid() as owner_b,
       gen_random_uuid() as schedule_a, gen_random_uuid() as schedule_b;
grant select on myplan_erase_ids to authenticated, anon;

insert into auth.users (id, aud, role, email, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
select owner_a, 'authenticated', 'authenticated', 'myplan-erase-' || owner_a || '@example.invalid', '{}'::jsonb, '{}'::jsonb, now(), now() from myplan_erase_ids
union all
select owner_b, 'authenticated', 'authenticated', 'myplan-erase-' || owner_b || '@example.invalid', '{}'::jsonb, '{}'::jsonb, now(), now() from myplan_erase_ids;

create function pg_temp.myplan_erase_expect(p_name text, p_ok boolean)
returns text language plpgsql as $$
begin
  if p_ok is distinct from true then raise exception 'My Plan erase verification failed: %', p_name; end if;
  return 'PASS: ' || p_name;
end; $$;

select pg_temp.myplan_erase_expect('anonymous cannot execute erase',
  not has_function_privilege('anon', 'public.myplan_erase_all()', 'execute'));
select pg_temp.myplan_erase_expect('signed-in users can execute erase',
  has_function_privilege('authenticated', 'public.myplan_erase_all()', 'execute'));
select pg_temp.myplan_erase_expect('erase runs with a fixed, empty search path',
  (select proconfig @> array['search_path=""'] and prosecdef from pg_proc where oid = 'public.myplan_erase_all()'::regprocedure));

-- One routine per account, each with a photo step, saved through the normal RPC.
create function pg_temp.myplan_erase_doc(p_id uuid, p_title text) returns jsonb language sql as $$
  select jsonb_build_object('id', p_id, 'title', p_title,
    'steps', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'label', 'Brush teeth', 'caption', '',
      'picture', jsonb_build_object('kind', 'photo', 'assetId', gen_random_uuid(),
        'crop', jsonb_build_object('x', .5, 'y', .5, 'zoom', 1)))),
    'reward', null, 'print', jsonb_build_object('paper', 'letter', 'theme', 'sky'));
$$;

select set_config('request.jwt.claims', json_build_object('sub', owner_b, 'role', 'authenticated')::text, true) from myplan_erase_ids;
set local role authenticated;
select pg_temp.myplan_erase_expect('second account saves a routine',
  (public.myplan_save_schedule(schedule_b, 0, pg_temp.myplan_erase_doc(schedule_b, 'Synthetic B'), false)->>'status') = 'saved')
from myplan_erase_ids;

reset role;
select set_config('request.jwt.claims', json_build_object('sub', owner_a, 'role', 'authenticated')::text, true) from myplan_erase_ids;
set local role authenticated;
select pg_temp.myplan_erase_expect('owner saves a routine',
  (public.myplan_save_schedule(schedule_a, 0, pg_temp.myplan_erase_doc(schedule_a, 'Synthetic A'), false)->>'status') = 'saved')
from myplan_erase_ids;

select pg_temp.myplan_erase_expect('erase reports one routine', public.myplan_erase_all() = 1);
select pg_temp.myplan_erase_expect('owner routine is a content-free deletion marker',
  (select deleted and version = 2 and document->>'title' = '' and document->'steps' = '[]'::jsonb
     and document->'reward' = 'null'::jsonb and document->'print'->>'theme' = 'sky'
   from public.myplan_schedules where id = (select schedule_a from myplan_erase_ids)));
select pg_temp.myplan_erase_expect('a second erase changes nothing', public.myplan_erase_all() = 0);
select pg_temp.myplan_erase_expect('a stale device save after erase gets a conflict',
  (public.myplan_save_schedule(schedule_a, 1, pg_temp.myplan_erase_doc(schedule_a, 'Offline edit'), false)->>'status') = 'conflict')
from myplan_erase_ids;

reset role;
select pg_temp.myplan_erase_expect('the other account is untouched',
  (select not deleted and version = 1 and document->>'title' = 'Synthetic B'
   from public.myplan_schedules where id = (select schedule_b from myplan_erase_ids)));

select set_config('request.jwt.claims', '{"role":"anon"}', true);
set local role anon;
do $$
declare blocked boolean := false;
begin
  begin
    perform public.myplan_erase_all();
  exception when insufficient_privilege then blocked := true;
  end;
  perform pg_temp.myplan_erase_expect('anonymous call is refused', blocked);
end; $$;

reset role;
select 'PASS: My Plan erase is owner-only, content-free, idempotent and conflict-safe; fixtures rolled back' as verification;
rollback;
