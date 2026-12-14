import assert from 'node:assert/strict'
import test from 'node:test'
import { parseActivity, summarize } from '../src/readingActivity.ts'
import { parseRun } from '../src/researchApi.ts'

const daily = Array.from({ length: 30 }, (_, i) => ({
  date: new Date(Date.UTC(2026, 11, 5 + i)).toISOString().slice(0, 10), count: 0,
}))
const empty = { unread: 0, reading: 0, read: 0, daily }

test('empty library has a zero count and finite chart scale', () => {
  const result = summarize(parseActivity(empty), 7)
  assert.equal(result.total, 0)
  assert.equal(result.readings, 0)
  assert.equal(result.days.length, 7)
  assert.equal(result.today.count / result.peak, 0)
})

test('the weekly window includes today and excludes the eighth day', () => {
  const input = structuredClone(empty)
  Object.assign(input, { read: 4, reading: 3, unread: 1 })
  input.daily[22].count = 8
  input.daily[23].count = 2
  input.daily[29].count = 3
  const week = summarize(parseActivity(input), 7)
  const month = summarize(parseActivity(input), 30)
  assert.deepEqual(week.today, { count: 3, date: '2027-01-03' })
  assert.deepEqual([week.total, week.readings, week.activeDays, week.peak], [8, 5, 2, 3])
  assert.deepEqual([month.total, month.readings, month.activeDays, month.peak], [8, 13, 3, 8])
})

test('incomplete or corrupted statistics cannot be shown as genuine zeros', () => {
  for (const bad of [null, { ...empty, daily: [] }, { ...empty, read: -1 }, { ...empty, unread: '4' }]) {
    assert.throws(() => parseActivity(bad))
  }
  for (const patch of [{ count: 0.5 }, { date: '2026-12-35' }, { date: daily[0].date }]) {
    const input = structuredClone(empty)
    Object.assign(input.daily[1], patch)
    assert.throws(() => parseActivity(input))
  }
})

test('shared task parser distinguishes retry, cached result, and replay', () => {
  const raw = { id: 'run', status: 'failed', elapsed_ms: 42, error: 'failure',
    input_scope: { stage: 'failed', mode: 'live', role: 'workflow', paper_idea: true, resume_count: 0 },
    output: { cached: true, nodes: { reading: {
      status: 'succeeded', cached: true, context_chars: 20, physical_pages: [1],
    } } } }
  const job = parseRun(raw)
  assert.ok(job.canRetry && job.paperIdea && job.cached && job.nodes[0].cached)
  raw.input_scope.resume_count = 1
  assert.equal(parseRun(raw).canRetry, false)
  const replay = parseRun({ ...raw, input_scope: { stage: 'saved', role: 'reading', mode: 'replay' },
    output: { api_calls: 0, note_id: 'fixture' }, status: 'succeeded', error: null })
  assert.deepEqual([replay.calls, replay.mode, replay.noteId, replay.canRetry], [0, 'replay', 'fixture', false])
  assert.throws(() => parseRun({ ...raw, status: 'unknown' }))
})
