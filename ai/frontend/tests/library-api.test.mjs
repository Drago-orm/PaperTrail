import assert from 'node:assert/strict'
import test from 'node:test'
import { metadataPreview, papers, result } from '../src/libraryApi.ts'

const paper = {
  id: 'paper-1', title: 'Example', authors: [], abstract: '', keywords: [], tags: [],
  reading_status: 'unread', removed: false, documents: [], doi: '', year: null,
}

const imported = {
  document: { id: 'document-1', paper_id: paper.id, version: 1, original_name: 'example.pdf', parse_status: 'parsed', sha256: 'a'.repeat(64) },
  reused: false,
  evidence: [],
  report: { status: 'parsed', page_count: 1, extracted_pages: [1], warnings: [], error: null, metadata_candidates: { title: 'Example' } },
}

test('accepts uploaded PDF reports from older backends without metadata', () => {
  const parsed = result(imported)
  assert.deepEqual(parsed.report.metadata, { candidates: {}, error: null })
  assert.deepEqual(parsed.document, imported.document)
  assert.deepEqual(parsed.report.metadata_candidates, imported.report.metadata_candidates)
})

test('preserves current PDF metadata and rejects malformed metadata', () => {
  const metadata = { candidates: { title: [{ values: ['Example'], source: 'embedded', status: 'ready' }] }, error: null }
  assert.deepEqual(result({ ...imported, report: { ...imported.report, metadata } }).report.metadata, metadata)
  for (const invalid of [null, {}, { candidates: {}, error: 123 }]) {
    assert.throws(() => result({ ...imported, report: { ...imported.report, metadata: invalid } }), /PDF 元数据响应格式无效/)
  }
})

test('requires evidence and manual review for AI metadata candidates', () => {
  const item = { values: ['An original title'], source: 'ai', status: 'review', evidence: 'An original title' }
  const preview = candidate => ({ candidates: { title: [candidate] }, error: null })
  assert.deepEqual(metadataPreview(preview(item)), preview(item))
  for (const invalid of [{ ...item, evidence: '' }, { ...item, evidence: null }, { ...item, status: 'ready' }]) {
    assert.throws(() => metadataPreview(preview(invalid)), /PDF 元数据候选格式无效/)
  }
})

test('lists papers from older backends without imported identifiers', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json([paper]))
  assert.deepEqual(await papers('removed=false'), [{ ...paper, identifiers: {} }])
})

test('preserves imported identifiers from current backends', async t => {
  const current = { ...paper, identifiers: { isbn: ['9781234567890'] } }
  t.mock.method(globalThis, 'fetch', async () => Response.json([current]))
  assert.deepEqual(await papers(''), [current])
})

test('still rejects malformed lists, metadata and identifiers', async t => {
  for (const data of [
    {}, [null], [{ ...paper, title: null }],
    [{ ...paper, identifiers: null }], [{ ...paper, identifiers: { isbn: 'invalid' } }],
    [paper, { ...paper, identifiers: { isbn: [123] } }],
  ]) {
    const mock = t.mock.method(globalThis, 'fetch', async () => Response.json(data))
    await assert.rejects(papers(''), /文献列表格式无效/)
    mock.mock.restore()
  }
})
