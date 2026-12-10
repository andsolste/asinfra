import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'

test('period notes use owner-only compare-and-set without affecting recorded work', async t => {
  const db = new PGlite()
  t.after(() => db.close())
  await db.exec("set timezone='UTC'")
  await db.exec(`create role anon nologin;create role authenticated nologin;
    create schema auth;create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    grant usage on schema auth,public to anon,authenticated;grant execute on function auth.uid() to anon,authenticated;
    alter default privileges in schema public grant all on tables to anon,authenticated;
    alter default privileges in schema public grant execute on functions to anon,authenticated;`)
  const directory = new URL('../migrations/', import.meta.url)
  for (const file of (await readdir(directory)).filter(name => name.endsWith('.sql')).sort()) {
    await db.exec(await readFile(new URL(file, directory), 'utf8'))
  }
  await db.exec(`create or replace function pg_catalog.clock_timestamp() returns timestamptz language sql volatile as $$ select current_setting('flow.test_now')::timestamptz $$;
    create or replace function pg_catalog.statement_timestamp() returns timestamptz language sql stable as $$ select current_setting('flow.test_now')::timestamptz $$;`)
  const owner = randomUUID(), other = randomUUID()
  await db.query('insert into auth.users values ($1),($2)', [owner, other])
  async function as(id, role = 'authenticated') {
    await db.exec('reset role')
    await db.query("select set_config('request.jwt.claim.sub',$1,false)", [id])
    await db.exec('set role ' + role)
  }
  const clock = time => db.query("select set_config('flow.test_now',$1,false)", [time])
  const result = async (sql, args = []) => (await db.query(sql, args)).rows[0].result
  const dayId = randomUUID(), first = randomUUID(), second = randomUUID(), third = randomUUID()
  const area = randomUUID(), task = randomUUID()
  const save = (id, expected, notes) => result('select public.flow_work_segment_save_notes($1,$2,$3) as result', [id,expected,notes])
  const snapshot = () => result('select public.flow_work_day_snapshot($1) as result', [dayId])
  const totals = () => result("select public.flow_statistics('total',null,'UTC') as result")
  const action = (revision, expected, next) => result(
    'select public.flow_work_activity($1,$2,$3,$4,$5,$6) as result', [dayId,expected,revision,next,area,task])
  const denied = (call, code) => assert.rejects(call, error => error.code === code)
  await as(owner)
  await clock('2026-12-09T10:00:00Z')
  await db.query("insert into public.subjects(id,name) values ($1,'Nettverk')", [area])
  await result("select public.flow_task_save($1,'Studieoppgave','',$2,null) as result", [task,area])
  const state = await result("select public.flow_work_state('UTC') as result")
  const started = await result("select public.flow_work_day_start($1,$2,'UTC',$3,$4,$5) as result", [dayId,first,state.next_boundary_at,area,task])
  assert.equal(started.segments[0].notes, null)

  await t.test('normal timer commands omit notes; saving while running leaves timing and statistics intact', async () => {
    await clock('2026-12-09T10:15:00Z')
    const before = await snapshot(), statsBefore = await totals()
    assert.deepEqual(await save(first, null, '  Leste kapittel 3\nGjorde to oppgaver \r\n'), {
      id: first, notes: 'Leste kapittel 3\nGjorde to oppgaver',
    })
    const after = await snapshot()
    assert.deepEqual(after.work_day, before.work_day)
    assert.deepEqual({ ...after.segments[0], notes: null }, before.segments[0])
    assert.deepEqual(await totals(), statsBefore)
    await clock('2026-12-09T10:30:00Z')
    assert.equal((await action(1, first, null)).segments[0].ended_at, '2026-12-09T10:30:00+00:00')
    await clock('2026-12-09T11:00:00Z')
    assert.equal((await action(1, null, second)).segments[1].notes, null)
    await clock('2026-12-09T11:45:00Z')
    const switched = await action(2, second, third)
    assert.equal(switched.segments[2].notes, null)
    assert.equal(switched.segments[1].ended_at, '2026-12-09T11:45:00+00:00')
  })

  await t.test('closed notes are readable in history and ordinary SQL, and do not get overwritten by corrections', async () => {
    await clock('2026-12-10T12:00:00Z')
    const closed = await snapshot()
    const original = closed.segments[0]
    await save(first, original.notes, 'Notat etter arbeidsdagen')
    const corrected = await result(`select public.flow_work_segment_correct($1,$2,$3,$4,$5,$6,
      $3,'2026-12-09T10:20:00Z',null,null) as result`,
    [first,dayId,original.started_at,original.ended_at,area,task])
    assert.equal(corrected.segments[0].notes, 'Notat etter arbeidsdagen')
    assert.equal(corrected.segments[0].area_id, null)
    await save(second, null, 'Gjennomgikk teorien')
    const day = (await result('select public.flow_history() as result')).rows[0].snapshot
    assert.equal(day.segments[1].notes, 'Gjennomgikk teorien')
    const query = `select d.logical_date::text as day,s.started_at,s.ended_at,s.notes,
        extract(epoch from s.ended_at-s.started_at)::int as seconds,a.name as area,t.title as task
      from public.flow_work_segments s join public.flow_work_days d on (d.id,d.user_id)=(s.work_day_id,s.user_id)
      left join public.flow_areas a on (a.id,a.user_id)=(s.area_id,s.user_id)
      left join public.flow_tasks t on (t.id,t.user_id)=(s.task_id,s.user_id)
      where s.user_id=auth.uid() and s.id=$1`
    const [record] = (await db.query(query, [second])).rows
    const { started_at, ended_at, ...details } = record
    assert.equal(new Date(started_at).toISOString(), '2026-12-09T11:00:00.000Z')
    assert.equal(new Date(ended_at).toISOString(), '2026-12-09T11:45:00.000Z')
    assert.deepEqual(details, { day: '2026-12-09', notes: 'Gjennomgikk teorien', seconds: 2700, area: 'Nettverk', task: 'Studieoppgave' })
  })

  await t.test('stale tab, excessive length, other users and direct writes are rejected', async () => {
    await denied(save(second, null, 'Utdatert versjon'), '40001')
    await denied(save(second, 'Gjennomgikk teorien', 'ø'.repeat(1001)), '22023')
    await denied(db.query("update public.flow_work_segments set notes='Omgå sammenligning' where id=$1", [second]), '42501')
    await denied(db.query("insert into public.flow_work_segments(work_day_id,started_at,notes) values($1,'2026-12-09T10:40Z','Omgå RPC')", [dayId]), '42501')
    await as(other)
    assert.deepEqual((await db.query('select notes from public.flow_work_segments where id=$1', [second])).rows, [])
    await denied(save(second, 'Gjennomgikk teorien', 'Annen bruker'), '42501')
    await as('', 'anon')
    await denied(db.query('select notes from public.flow_work_segments'), '42501')
    await denied(save(second, null, 'Anonym'), '42501')
    await as(owner)
    assert.equal((await snapshot()).segments[1].notes, 'Gjennomgikk teorien')
  })

  await t.test('blank notes are removed, and physical deletion removes an attached note', async () => {
    assert.deepEqual(await save(first, 'Notat etter arbeidsdagen', ' \n\t '), { id: first, notes: null })
    const segment = (await snapshot()).segments[1]
    const remaining = await result('select public.flow_work_segment_delete($1,$2,$3,$4,$5,$6) as result',
      [segment.id, dayId, segment.started_at, segment.ended_at, segment.area_id, segment.task_id])
    assert.ok(remaining.segments.every(s => s.id !== second))
    assert.deepEqual((await db.query('select notes from public.flow_work_segments where id=$1', [second])).rows, [])
  })
})
