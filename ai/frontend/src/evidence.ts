import type { Evidence } from './libraryApi'

type Span = { line: Evidence; from: number; to: number }
export type Selection = Evidence & { spans?: Span[] }

const heading = /^(?:\d+(?:\.\d+)*\.?\s+[A-Z\u3400-\u9fff].{0,70}|abstract|introduction|methods?|references|摘要|引言|研究方法|参考文献)$/i
const abbreviation = /(?:\b(?:e\.g|i\.e|et al|fig|eq|dr|mr|mrs|vs|no)|\b[A-Z](?:\.[A-Z])*)\.$/i

function continues(a: Evidence, b: Evidence) {
  const [x, y, right, bottom] = a.bbox
  const [left, top, end] = b.bbox
  return a.physical_page === b.physical_page && top > y && top - bottom <= (bottom - y) * 1.2
    && Math.min(right, end) > Math.max(x, left) && Math.abs(x - left) < 30
    && !heading.test(a.text) && !heading.test(b.text)
}

// The stored lines and their IDs stay intact for existing citations and notes.
export function evidenceClauses(lines: Evidence[]) {
  const result: Selection[] = []
  let spans: Span[] = []
  let text = ''
  function flush() {
    if (text) result.push({ ...spans[0].line, text, spans })
    spans = []
    text = ''
  }
  for (const line of lines) {
    if (spans.length && !continues(spans[spans.length - 1].line, line)) flush()
    let start = 0
    function append(to: number) {
      const part = line.text.slice(start, to).trimStart()
      if (!part) return
      spans.push({line, from: to - part.length, to})
      if (/[a-z]-$/i.test(text) && /^[a-z]/.test(part)) text = text.slice(0, -1)
      else if (text && !/[\u3400-\u9fff]$/.test(text) && !/^[\u3400-\u9fff，。；]/.test(part)) text += ' '
      text += part
    }
    for (const match of line.text.matchAll(/[，。；！？,;!?]|\.(?![a-z0-9])/gi)) {
      const end = match.index + 1
      if (match[0] === ',' && /\d,\d/.test(line.text.slice(end - 2, end + 1))) continue
      if (match[0] === '.' && abbreviation.test(line.text.slice(0, end))) continue
      append(end)
      flush()
      start = end
    }
    append(line.text.length)
  }
  flush()
  return result
}

export function citationRange(lines: Evidence[], first: string, last: string | null): Selection | undefined {
  const start = lines.findIndex(line => line.id === first)
  const stop = last ? lines.findIndex(line => line.id === last) : start
  const block = lines[start]
  if (!block || stop <= start || lines[stop].physical_page !== block.physical_page) return block
  const spans = lines.slice(start, stop + 1).map(line => ({line, from: 0, to: line.text.length}))
  return { ...block, spans }
}
