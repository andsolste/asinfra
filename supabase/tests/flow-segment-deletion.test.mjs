import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'

test('delete one closed native period with ownership, day lifecycle and timer consistency', async t => {
  const db = new PGlite()
  t.after(() => db.close())
  await db.exec(`create role anon nologin;create role authenticated nologin;
    create schema auth;create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    grant usage on schema auth,public to anon,authenticated;grant execute on function auth.uid() to anon,authenticated;
    alter default privileges in schema public grant all on tables to anon,authenticated;
    alter default privileges in schema public grant execute on functions to anon,authenticated;`)
  const directory = new URL('../migrations/', import.meta.url)
  for (const file of (await readdir(directory)).filter(file => file.endsWith('.sql')).sort()) {
    await db.exec(await readFile(new URL(file, directory), 'utf8'))
  }
  await db.exec(`create or replace function pg_catalog.clock_timestamp() returns timestamptz language sql volatile as $$ select current_setting('flow.test_now')::timestamptz $$;
    create or replace function pg_catalog.statement_timestamp() returns timestamptz language sql stable as $$ select current_setting('flow.test_now')::timestamptz $$;`)
  const clock = time => db.query("select set_config('flow.test_now',$1,false)", [time])
  const result = async (sql, args = []) => (await db.query(sql, args)).rows[0].result
  const freshUser = async () => {
    await db.exec('reset role')
    const id = randomUUID()
    await db.query('insert into auth.users values($1)', [id])
    return id
  }
  const as = async (id, role = 'authenticated') => {
    await db.exec('reset role')
    await db.query("select set_config('request.jwt.claim.sub',$1,false)", [id])
    await db.exec('set role ' + role)
  }
  const daySnapshot = id => result('select public.flow_work_day_snapshot($1) as result', [id])
  const remove = (s, expected = {}) => {
    const original = { ...s, ...expected }
    return result('select public.flow_work_segment_delete($1,$2,$3,$4,$5,$6) as result',
      [s.id,s.work_day_id,original.started_at,original.ended_at,original.area_id,original.task_id])
  }
  const act = (day, revision, last, next) =>
    result('select public.flow_work_activity($1,$2,$3,$4) as result', [day,last,revision,next])
  const denied = (operation, code) => assert.rejects(operation, error => error.code === code)
  async function makeDay(periods, { end = null, zone = 'UTC', area = null, task = null } = {}) {
    const day = randomUUID()
    await db.exec('begin')
    try {
      await db.query(`insert into public.flow_work_days(id,timezone,logical_date,boundary_at,cutoff_at,started_at)
        values($1,$2,'2000-01-01','2000-01-01','2000-01-02',$3)`, [day,zone,periods[0][0]])
      for (const [start, stop] of periods) {
        await db.query('insert into public.flow_work_segments(work_day_id,started_at,ended_at,area_id,task_id) values($1,$2,$3,$4,$5)',
          [day,start,stop,area,task])
      }
      if (end) await db.query('update public.flow_work_days set ended_at=$1 where id=$2', [end,day])
      await db.exec('commit')
    } catch (error) {
      await db.exec('rollback')
      throw error
    }
    return daySnapshot(day)
  }
  const work = (kind, date = null) => result("select public.flow_statistics($1,$2,'UTC') as result", [kind,date])
  const owner = await freshUser(), other = await freshUser()
  await as(owner)
  await clock('2026-12-09T12:00Z')
  const area = randomUUID()
  await db.query("insert into public.subjects(id,name) values($1,'Area')", [area])
  const task = await result("select public.flow_task_save($1,'Task','',$2,null) as result", [randomUUID(),area])
  const source = await makeDay([
    ['2026-10-24T08:00:00.123456Z','2026-10-24T08:30:00.123456Z'],
    ['2026-10-24T09:00:03.123456Z','2026-10-24T09:00:03.123456Z'],
  ], { end: '2026-10-24T10:00Z', zone: 'Europe/Oslo', area, task: task.id })
  const [positive, zero] = source.segments
  const marker = () => result('select to_jsonb(c) as result from public.flow_timer_cutovers c')
  const cutover = await marker()

  await t.test('anonymous, other users, stale drafts and direct writes cannot remove the row', async () => {
    await as('', 'anon')
    await denied(remove(positive), '42501')
    await as(other)
    await denied(remove(positive), '42501')
    await as(owner)
    await denied(db.query('delete from public.flow_work_segments where id=$1', [positive.id]), '42501')
    await denied(db.query('update public.flow_work_days set deleted_segment_count=2 where id=$1', [source.work_day.id]), '23514')
    await denied(remove(positive, { ended_at: '2026-10-24T08:30:00.123457Z' }), '40001')
    assert.deepEqual(await daySnapshot(source.work_day.id), source)
  })

  await t.test('past zero and positive periods disappear from history and totals; the day stays closed across DST', async () => {
    assert.equal((await work('day', '2026-10-24')).total, 1800000)
    assert.equal((await remove(zero)).segments.length, 1)
    assert.equal((await work('total')).total, 1800000)
    const empty = await remove(positive)
    assert.deepEqual(empty.segments, [])
    assert.deepEqual(empty.work_day, { ...source.work_day, deleted_segment_count: 2 })
    assert.equal((Date.parse(empty.work_day.cutoff_at) - Date.parse(empty.work_day.boundary_at)) / 3600000, 25)
    for (const kind of ['day','week','month','total']) assert.equal((await work(kind, '2026-10-24')).total, 0)
    assert.equal((await result('select public.flow_task_time($1) as result', [task.id])).work_milliseconds, 0)
    assert.equal((await result("select public.flow_area_statistics($1,'UTC') as result", [area])).total.total, 0)
    assert.equal(await result('select status as result from public.flow_tasks where id=$1', [task.id]), task.status)
    assert.equal(await result('select name as result from public.flow_areas where id=$1', [area]), 'Area')
    const history = await result('select public.flow_history() as result')
    assert.deepEqual(history.rows[0].snapshot.segments, [])
    assert.equal((await act(source.work_day.id, 4, null, randomUUID())).work_day.ended_at, source.work_day.ended_at)
    assert.deepEqual(await marker(), cutover)
  })

  await t.test('a running period is untouched and the first remaining period defines the day start', async () => {
    const running = await makeDay([
      ['2026-12-09T08:00Z','2026-12-09T08:30Z'],
      ['2026-12-09T09:00Z',null],
    ])
    const [first, open] = running.segments
    await denied(remove(open), '22023')
    assert.deepEqual(await daySnapshot(running.work_day.id), running)
    const shortened = await remove(first)
    assert.deepEqual(shortened.segments, [open])
    assert.equal(shortened.work_day.started_at, open.started_at)
    assert.deepEqual(shortened.work_day, { ...running.work_day, started_at: open.started_at, deleted_segment_count: 1 })
    // The first removal advanced revision 2 -> 3. A paused tab's old
    // revision cannot match when the day later returns to the same row count.
    const paused = await act(running.work_day.id, 3, open.id, null)
    const empty = await remove(paused.segments[0])
    assert.equal(empty.work_day.ended_at, null)
    assert.deepEqual(empty.segments, [])
    const stale = await act(running.work_day.id, 2, null, randomUUID())
    assert.deepEqual(stale.segments, [])
    await clock('2026-12-09T12:15Z')
    const resumed = await act(running.work_day.id, 4, null, randomUUID())
    assert.equal(resumed.segments[0].ended_at, null)
    assert.equal(resumed.work_day.started_at, resumed.segments[0].started_at)
    assert.equal(resumed.work_day.cutoff_at, running.work_day.cutoff_at)
    assert.deepEqual(await marker(), cutover)
    const corrected = await result('select public.flow_work_segment_correct($1,$2,$3,null,null,null,$3,$3,null,null) as result',
      [resumed.segments[0].id,resumed.work_day.id,resumed.segments[0].started_at])
    assert.equal(corrected.segments[0].ended_at, resumed.segments[0].started_at)
  })
})
