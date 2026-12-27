import test from 'node:test'
import assert from 'node:assert/strict'
import { citationRange, evidenceClauses } from '../src/evidence.ts'

const line = (id, text, top, x = 50, page = 1) => ({
  id, text, physical_page: page, bbox: [x, top, x + 180, top + 10], page_width: 600, page_height: 800,
})

test('joins wrapped clauses and keeps original offsets and source ids', () => {
  const lines = [line('a', 'We used trans-', 40), line('b', 'formers, with 1,200 samples. Next', 53),
    line('c', 'we measured 1.25 ms. Fig. 2 shows results.', 66)]
  const parts = evidenceClauses(lines)
  assert.deepEqual(parts.map(p => p.text), ['We used transformers,', 'with 1,200 samples.', 'Next we measured 1.25 ms.', 'Fig. 2 shows results.'])
  assert.deepEqual(parts[0].spans.map(s => s.line.id), ['a', 'b'])
  assert.equal(parts[1].spans[0].from, 9)
  assert.equal(lines[0].text, 'We used trans-')
  assert.deepEqual(citationRange(lines, 'a', 'c').spans.map(s => s.line.id), ['a', 'b', 'c'])
})

test('Chinese punctuation, headings, columns and pages delimit independent evidence', () => {
  const lines = [line('a', '研究方法', 30), line('b', '我们采', 43), line('c', '用模型，比较结果。下一栏', 56),
    line('d', '保留分栏', 65, 320), line('e', '下一页', 78, 320, 2)]
  assert.deepEqual(evidenceClauses(lines).map(p => p.text), ['研究方法', '我们采用模型，', '比较结果。', '下一栏', '保留分栏', '下一页'])
  assert.equal(citationRange(lines, 'd', 'e'), lines[3])
})
