import { useEffect, useState } from 'react'
import { errorMessage, papers, request, type Paper } from './libraryApi'
import { parseRun } from './researchApi'
import { useRun } from './useRun'
import { ArticleIdeaDescription, ResearchInputs, RunStatus } from './ResearchControls'

export default function PaperIdeaGenerator({ onGenerated }: { onGenerated: () => void }) {
  const [library, setLibrary] = useState<Paper[]>([])
  const [choice, setChoice] = useState('')
  const [interest, setInterest] = useState(''), [resources, setResources] = useState('')
  const [error, setError] = useState(''), [loading, setLoading] = useState(true)
  const [historyLoading, setHistoryLoading] = useState(false)
  const { job, restore, submit, retry, running, taskError } = useRun(next => {
    if (next.status === 'succeeded') onGenerated()
  })

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void papers('removed=false', signal).then(values => {
      if (signal.aborted) return
      setLibrary(values)
      setChoice(values.flatMap(p => p.documents).find(d => d.parse_status === 'parsed')?.id ?? '')
    }).catch(e => { if (!signal.aborted) setError(errorMessage(e)) })
      .finally(() => { if (!signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [])

  useEffect(() => {
    if (!choice) return
    const controller = new AbortController()
    const { signal } = controller
    restore(null); setError(''); setHistoryLoading(true)
    void request('/api/documents/' + choice + '/reading-runs', { signal }).then(values => {
      if (!Array.isArray(values)) throw Error('文章任务列表格式无效')
      const previous = values.map(parseRun).find(run => run.paperIdea)
      if (!signal.aborted && previous) restore(previous)
    }).catch(e => { if (!signal.aborted) setError(errorMessage(e)) })
      .finally(() => { if (!signal.aborted) setHistoryLoading(false) })
    return () => controller.abort()
  }, [choice])

  return <section className="paper-idea-generator" aria-label="AI 从文章生成 Idea">
    <h3>AI 研读文章并生成 Idea</h3>
    <ArticleIdeaDescription />
    <label>选择来源文章<select aria-label="Idea 来源文章" value={choice} disabled={running || loading} onChange={e => setChoice(e.target.value)}>
      <option value="">{loading ? '正在读取文献…' : '请选择有 PDF 原文的文献'}</option>
      {library.flatMap(paper => paper.documents.map(doc => <option key={doc.id} value={doc.id} disabled={doc.parse_status !== 'parsed'}>
        {paper.title || doc.original_name} · 文件 v{doc.version}{doc.parse_status !== 'parsed' ? '（暂无可用文字）' : ''}
      </option>))}
    </select></label>
    <ResearchInputs prefix="文章 Idea " interest={interest} resources={resources} onInterest={setInterest} onResources={setResources} disabled={running} />
    <button className="primary" disabled={running || loading || historyLoading || !choice}
      onClick={() => void submit('/api/documents/' + choice + '/idea-runs', { interest, resources })}>
      {running ? 'AI 正在研读并生成…' : 'AI 研读并生成 Idea'}
    </button>
    {job && <RunStatus job={job}>
      {job.status === 'failed' && job.canRetry && <button disabled={running} onClick={() => void retry()}>重试失败步骤（沿用原输入）</button>}
      {job.status === 'succeeded' && job.ideaId && <p>新 Idea 已保存到库中。<a href={'#ideas/' + job.ideaId}>查看生成的 Idea</a></p>}
    </RunStatus>}
    {(error || taskError) && <p role="alert" className="error-message">{error || taskError}</p>}
  </section>
}
