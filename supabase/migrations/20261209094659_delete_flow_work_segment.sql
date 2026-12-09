-- Remove closed Flow work periods without changing logical day identity.
begin;

alter table public.flow_work_days add column deleted_segment_count integer not null default 0
  check (deleted_segment_count>=0);

create or replace function public.flow_guard_work_day() returns trigger
language plpgsql security invoker set search_path='' as $$
declare v_bounds record; v_first timestamptz;
begin
  -- The counter is writeable only from trusted database code.
  if (tg_op='INSERT' and new.deleted_segment_count<>0)
    or (tg_op='UPDATE' and current_user in ('anon','authenticated')
      and new.deleted_segment_count is distinct from old.deleted_segment_count) then
    raise exception 'Invalid period deletion count' using errcode='23514';
  end if;
  if auth.uid() is not null and new.user_id<>auth.uid() then
    raise exception 'Ownership mismatch' using errcode='42501';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(new.user_id::text,9));
  if tg_op='INSERT' then
    select * into v_bounds from public.flow_day_bounds(new.started_at,new.timezone);
    new.logical_date:=v_bounds.logical_date; new.boundary_at:=v_bounds.boundary_at; new.cutoff_at:=v_bounds.cutoff_at;
    if new.ended_at<new.started_at then raise exception 'Close precedes initial activity' using errcode='23514'; end if;
  else
    if (new.id,new.user_id,new.logical_date,new.timezone,new.boundary_at,new.cutoff_at,new.created_at)
      is distinct from (old.id,old.user_id,old.logical_date,old.timezone,old.boundary_at,old.cutoff_at,old.created_at) then
      raise exception 'Work day identity and boundaries are immutable' using errcode='23514';
    end if;
    if new.started_at is distinct from old.started_at then
      select min(started_at) into v_first from public.flow_work_segments where work_day_id=new.id and user_id=new.user_id;
      if new.started_at is distinct from v_first then
        raise exception 'Day start must equal first recorded period' using errcode='23514';
      end if;
    end if;
    if old.ended_at is not null and new.ended_at is distinct from old.ended_at then
      raise exception 'Ended work day cannot be reopened' using errcode='23514';
    end if;
    if new.ended_at is distinct from old.ended_at and new.ended_at is not null and exists (
      select 1 from public.flow_work_segments where work_day_id=new.id and user_id=new.user_id
        and (ended_at is null or ended_at>new.ended_at)) then
      raise exception 'Close segments before ending work day' using errcode='23514';
    end if;
  end if;
  return new;
end $$;

create or replace function public.flow_guard_work_segment() returns trigger
language plpgsql security invoker set search_path='' as $$
declare v_day public.flow_work_days; v_task public.flow_tasks; v_activity_changed boolean;
begin
  if auth.uid() is not null and new.user_id<>auth.uid() then raise exception 'Ownership mismatch' using errcode='42501'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(new.user_id::text,9));
  if tg_op='UPDATE' and (new.id,new.user_id,new.work_day_id) is distinct from (old.id,old.user_id,old.work_day_id) then
    raise exception 'Segment identity and owner are immutable' using errcode='23514';
  end if;
  if tg_op='UPDATE' and old.ended_at is not null and new.ended_at is null then
    raise exception 'Closed segment cannot be reopened' using errcode='23514';
  end if;
  select * into v_day from public.flow_work_days where id=new.work_day_id and user_id=new.user_id for share;
  if not found then raise exception 'Work day not found' using errcode='23503'; end if;
  if new.started_at<v_day.boundary_at or new.started_at>=v_day.cutoff_at or new.ended_at<new.started_at
    or new.ended_at>v_day.cutoff_at or (new.ended_at is null and v_day.ended_at is not null) then
    raise exception 'Segment outside work day' using errcode='23514';
  end if;
  if new.ended_at>clock_timestamp() then raise exception 'Period ends in future' using errcode='22008'; end if;
  -- A new day still requires its real first activity in the same transaction.
  if tg_op='INSERT' and v_day.deleted_segment_count=0 and not exists(select 1 from public.flow_work_segments where work_day_id=new.work_day_id and user_id=new.user_id)
    and new.started_at is distinct from v_day.started_at then
    raise exception 'Day and first activity must be created together' using errcode='23514';
  end if;
  v_activity_changed:=tg_op='INSERT' or (new.area_id,new.task_id) is distinct from (old.area_id,old.task_id);
  if v_activity_changed and new.task_id is not null then
    select * into v_task from public.flow_tasks where id=new.task_id and user_id=new.user_id for share;
    if not found then raise exception 'Task not found' using errcode='23503'; end if;
    if new.area_id is distinct from v_task.area_id then raise exception 'Segment area must match task area at attribution time' using errcode='23514'; end if;
    if new.ended_at is null and v_task.status<>'active' then raise exception 'Task is completed' using errcode='23514'; end if;
  end if;
  if v_activity_changed and new.area_id is not null then
    perform 1 from public.flow_areas where id=new.area_id and user_id=new.user_id and (new.ended_at is not null or not is_archived) for share;
    if not found then raise exception 'Area unavailable' using errcode='23503'; end if;
  end if;
  if exists(select 1 from public.flow_work_segments s join public.flow_work_days d on d.id=s.work_day_id and d.user_id=s.user_id
    where s.user_id=new.user_id and s.id<>new.id and tstzrange(s.started_at,coalesce(s.ended_at,d.cutoff_at),'[)') &&
      tstzrange(new.started_at,coalesce(new.ended_at,v_day.cutoff_at),'[)')) then
    raise exception 'Work segments overlap' using errcode='23514';
  end if;
  return new;
end $$;

create or replace function public.flow_work_activity(p_work_day_id uuid, p_expected_segment_id uuid,
  p_expected_segment_count integer, p_next_segment_id uuid,
  p_area_id uuid default null, p_task_id uuid default null) returns jsonb
language plpgsql volatile security invoker set search_path = '' as $$
declare v_user uuid := auth.uid(); v_revision bigint; v_current jsonb;
begin
  if v_user is null then raise exception 'Authentication required' using errcode = '42501'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_user::text, 9));
  perform public.flow_work_day_snapshot();
  v_current := public.flow_work_day_snapshot(p_work_day_id);
  if v_current is null then raise exception 'Work day not found' using errcode = '22023'; end if;
  if p_next_segment_id is not null and exists(select 1 from public.flow_work_segments
    where id = p_next_segment_id and work_day_id = p_work_day_id and user_id = v_user) then
    return v_current;
  end if;
  -- Each insert or removal advances the expected revision by one. Old
  -- clients still work on days without removals and fail closed otherwise.
  select count(*) + 2 * (v_current->'work_day'->>'deleted_segment_count')::bigint into v_revision
    from public.flow_work_segments where work_day_id = p_work_day_id and user_id = v_user;
  if v_revision is distinct from p_expected_segment_count then return v_current; end if;
  return public.flow_work_segment_switch(p_work_day_id, p_expected_segment_id,
    p_next_segment_id, p_area_id, p_task_id);
end $$;

-- Clients retain no table DELETE privilege. This narrow entry point checks the
-- authenticated owner and locks the same per-user key as timer/correction RPCs.
create function public.flow_work_segment_delete(
  p_segment_id uuid,p_work_day_id uuid,p_expected_started_at timestamptz,
  p_expected_ended_at timestamptz,p_expected_area_id uuid,p_expected_task_id uuid
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_user uuid:=auth.uid(); v_segment public.flow_work_segments; v_day public.flow_work_days;
  v_first timestamptz;
begin
  if v_user is null then raise exception 'Authentication required' using errcode='42501'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_user::text,9));
  select * into v_day from public.flow_work_days where id=p_work_day_id and user_id=v_user for update;
  if not found then raise exception 'Work period unavailable' using errcode='42501'; end if;
  select * into v_segment from public.flow_work_segments
    where id=p_segment_id and work_day_id=p_work_day_id and user_id=v_user for update;
  if not found then raise exception 'Work period unavailable' using errcode='42501'; end if;
  if v_segment.ended_at is null then raise exception 'Pause before deleting an open period' using errcode='22023'; end if;
  if (v_segment.started_at,v_segment.ended_at,v_segment.area_id,v_segment.task_id) is distinct from
    (p_expected_started_at,p_expected_ended_at,p_expected_area_id,p_expected_task_id) then
    raise exception 'Period changed; refresh before deleting' using errcode='40001';
  end if;

  delete from public.flow_work_segments where id=v_segment.id and work_day_id=v_day.id and user_id=v_user;
  select min(s.started_at) into v_first from public.flow_work_segments s
    where s.work_day_id=v_day.id and s.user_id=v_user;
  -- Keep the day (and its closed/open state) even if it now has no work.
  update public.flow_work_days set started_at=coalesce(v_first,started_at),
    deleted_segment_count=deleted_segment_count+1
    where id=v_day.id and user_id=v_user returning * into v_day;

  -- Return the owned day without reconciling or writing any active timer.
  return jsonb_build_object('work_day',to_jsonb(v_day),'segments',coalesce((
    select jsonb_agg(to_jsonb(s) order by s.started_at,s.id) from public.flow_work_segments s
    where s.work_day_id=v_day.id and s.user_id=v_user),'[]'::jsonb),'server_time',clock_timestamp());
end $$;

revoke all on function public.flow_work_segment_delete(uuid,uuid,timestamptz,timestamptz,uuid,uuid)
  from public,anon,authenticated;
grant execute on function public.flow_work_segment_delete(uuid,uuid,timestamptz,timestamptz,uuid,uuid)
  to authenticated;
commit;
