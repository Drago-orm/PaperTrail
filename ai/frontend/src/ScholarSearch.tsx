import { useEffect, useState, type FormEvent } from 'react'
import { record, strings } from './libraryApi'
import './scholarSearch.css'

type Work = { doi: string; title: string; authors: string[]; year?: number; venue?: string }
const limit = 12

function parseWorks(data: unknown, exact: boolean): Work[] {
  if (!record(data) || !record(data.message)) {
    throw Error('检索服务返回了无效数据')
  }
  const items: unknown = exact ? [data.message] : data.message.items
  if (!Array.isArray(items)) throw Error('检索服务返回了无效数据')
  return items.flatMap((item: unknown) => {
    if (!record(item) || typeof item.DOI !== 'string' || !strings(item.title) || !item.title[0]?.trim()) return []
    const authors = Array.isArray(item.author) ? item.author.filter(record).map(author =>
      [author.given, author.family, author.name].filter(value => typeof value === 'string').join(' ')).filter(Boolean) : []
    const dates = record(item.issued) ? item.issued['date-parts'] : null
    const year: unknown = Array.isArray(dates) && Array.isArray(dates[0]) ? dates[0][0] : null
    return [{ doi: item.DOI, title: item.title[0], authors, year: typeof year === 'number' ? year : undefined,
      venue: strings(item['container-title']) ? item['container-title'][0] : undefined }]
  })
}

const baidu = (query: string) => 'https://xueshu.baidu.com/s?' + new URLSearchParams({ wd: query })
const doiPath = (doi: string) => doi.split('/').map(encodeURIComponent).join('/')
const doiUrl = (doi: string) => 'https://doi.org/' + doiPath(doi)

export default function ScholarSearch() {
  const [input, setInput] = useState('')
  const [search, setSearch] = useState<{ query: string; offset: number } | null>(null)
  const [works, setWorks] = useState<Work[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!search) return
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12000)])
    const doi = search.query.replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, '')
    const exact = /^10\.\d{4,9}\/\S+$/i.test(doi)
    const params = new URLSearchParams({
      'query.bibliographic': search.query,
      rows: String(limit),
      offset: String(search.offset),
      filter: 'type:journal-article,type:proceedings-article,type:posted-content',
      select: 'DOI,title,author,issued,container-title',
    })
    setLoading(true); setWorks([]); setError('')
    const path = exact ? '/' + encodeURIComponent(doi) : '?' + params
    void fetch('https://api.crossref.org/works' + path, { signal, credentials: 'omit' }).then(async response => {
      if (exact && response.status === 404) return
      if (!response.ok) throw Error('Crossref HTTP ' + response.status)
      const results = parseWorks(await response.json(), exact)
      if (!controller.signal.aborted) setWorks(results)
    }).catch(() => {
      if (!controller.signal.aborted) setError('暂时无法连接 Crossref，请重试或在百度学术中查看。')
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => controller.abort()
  }, [search])

  function submit(event: FormEvent) {
    event.preventDefault()
    const query = input.trim()
    if (query) setSearch({ query, offset: 0 })
  }

  return <section className="library-panel library-body scholar-search" aria-label="文献搜索">
    <form onSubmit={submit} role="search">
      <label>按题名、作者或 DOI 搜索
        <input type="search" value={input} onChange={event => setInput(event.target.value)}
          placeholder="输入论文题名、作者或 DOI" maxLength={250} required />
      </label>
      <div className="scholar-actions">
        <button className="primary" disabled={!input.trim()} type="submit">搜索文献</button>
        {input.trim() && <a href={baidu(input.trim())} target="_blank" rel="noreferrer">在百度学术搜索 ↗</a>}
      </div>
    </form>
    <p className="muted">站内结果来自 Crossref。百度学术会在新标签页打开。</p>
    {loading && <p role="status">正在检索…</p>}
    {error && <p role="alert" className="error-message">{error}</p>}
    {search && !loading && <>
      <div className="scholar-results-header">
        <h2>{search.query} · Crossref</h2>
        {!error && !works.length && <p>没有匹配的文献。</p>}
      </div>
      <ol className="scholar-results" start={search.offset + 1}>
        {works.map(work => <li key={work.doi}>
          <h3><a href={doiUrl(work.doi)} target="_blank" rel="noreferrer">{work.title}</a></h3>
          <p className="muted">{[work.authors.slice(0, 6).join('、') + (work.authors.length > 6 ? ' 等' : ''), work.venue, work.year].filter(Boolean).join(' · ')}</p>
          <p className="muted">DOI {work.doi}</p>
        </li>)}
      </ol>
      {search.offset > 0 && <button onClick={() => setSearch({ ...search, offset: search.offset - limit })}>上一页</button>}
      {works.length >= limit && search.offset < 9960 &&
        <button onClick={() => setSearch({ ...search, offset: search.offset + limit })}>下一页</button>}
      {error && <button onClick={() => setSearch({ ...search })}>重试</button>}
    </>}
  </section>
}
