-- My Plan: "Erase all My Plan data" for the signed-in owner.
--
-- Clears every routine the caller owns in one statement. Each row keeps only a
-- content-free deletion marker (empty title, no steps, no reward, the paper and
-- theme settings) with a higher version, exactly like a routine deleted in the
-- app. Other devices therefore remove their copies on their next sync instead
-- of uploading them again, and an offline edit made on another device before
-- the erase is kept there as a conflict copy rather than silently discarded.
--
-- Photos are not touched here: the app removes the caller's objects from the
-- private myplan-photos bucket through the Storage API, which the existing
-- owner-only delete policy (migration 015) already authorises. Rows are removed
-- entirely only when the Kapework account itself is deleted (on delete cascade).
--
-- Additive only: no table, policy, grant or existing function changes.
begin;

create or replace function public.myplan_erase_all()
returns integer language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := auth.uid();
  erased integer;
begin
  if owner is null then raise exception 'Authentication required' using errcode = '42501'; end if;
  update public.myplan_schedules s
     set document = jsonb_build_object('id', s.id::text, 'title', '', 'steps', '[]'::jsonb,
                                       'reward', null, 'print', s.document->'print'),
         deleted = true,
         version = s.version + 1,
         updated_at = clock_timestamp()
   where s.owner_id = owner and not s.deleted;
  get diagnostics erased = row_count;
  return erased;
end $$;

comment on function public.myplan_erase_all() is
  'Owner-only: turns every My Plan routine of auth.uid() into a content-free deletion marker. Returns the number erased.';
revoke all on function public.myplan_erase_all() from public, anon, authenticated;
grant execute on function public.myplan_erase_all() to authenticated;

commit;
