-- Notes belong to one native period and inherit its owner and lifetime.
begin;

alter table public.flow_work_segments add column notes text
  check (notes is null or (
    char_length(notes) between 1 and 1000
    and notes=btrim(notes,E' \t\n\r\f'||chr(11))
  ));

-- Preserve existing period writes while requiring the compare-and-set RPC for
-- notes. The table's owner-only RLS still governs all client reads.
revoke insert, update on public.flow_work_segments from authenticated;
grant insert (id,user_id,work_day_id,area_id,task_id,started_at,ended_at,created_at),
  update (id,user_id,work_day_id,area_id,task_id,started_at,ended_at,created_at)
  on public.flow_work_segments to authenticated;

-- A notes-only update does not need to revalidate timing or attribution. Every
-- existing period field still invokes both guards when inserted or updated.
create or replace trigger flow_segment_guard
  before insert or update of id,user_id,work_day_id,area_id,task_id,started_at,ended_at,created_at
  on public.flow_work_segments for each row execute function public.flow_guard_work_segment();

create or replace trigger flow_native_segment_guard
  before insert or update of id,user_id,work_day_id,area_id,task_id,started_at,ended_at,created_at
  on public.flow_work_segments for each row execute function public.flow_guard_native_timer();

create function public.flow_work_segment_save_notes(
  p_segment_id uuid,p_expected_notes text,p_notes text
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_user uuid:=auth.uid();
  v_notes text:=nullif(btrim(p_notes,E' \t\n\r\f'||chr(11)),'');
begin
  if v_user is null then
    raise exception 'Authentication required' using errcode='42501';
  end if;
  if char_length(v_notes)>1000 then
    raise exception 'Notes must be at most 1000 characters' using errcode='22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_user::text,9));
  update public.flow_work_segments set notes=v_notes
    where id=p_segment_id and user_id=v_user and notes is not distinct from p_expected_notes;
  if not found then
    if exists(select 1 from public.flow_work_segments where id=p_segment_id and user_id=v_user) then
      raise exception 'Notes changed; reload before saving' using errcode='40001';
    end if;
    raise exception 'Work period unavailable' using errcode='42501';
  end if;
  return jsonb_build_object('id',p_segment_id,'notes',v_notes);
end $$;

revoke all on function public.flow_work_segment_save_notes(uuid,text,text) from public,anon,authenticated;
grant execute on function public.flow_work_segment_save_notes(uuid,text,text) to authenticated;
commit;
