import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { errorMessage, post, request, type Result } from './libraryApi'
import { fields, kinds, note, origins, parseNotes, parseRun, statuses, type Note } from './researchApi'
import { inProgress, useRun } from './useRun'
import ExportActions from './ExportActions'
import { ArticleIdeaDescription, ResearchInputs, RunStatus, VerificationSummary } from './ResearchControls'

const actions = { reading: '精读', workflow: '完整流程', idea: '文章 Idea' }

export default function Notes({ visible, documentId, onEvidence, extraction, extractionError, extractionBusy, onReextract }: {
  visible: boolean; documentId: string; onEvidence: (id: string) => void; extraction: Result | null
  extractionError: string; extractionBusy: boolean; onReextract: () => Promise<void>
}) {
  const [versions, setVersions] = useState<Note[]>([])
  const [activeId, setActiveId] = useState('')
  const [draft, setDraft] = useState<Record<string, string>>({})
  const [dirty, setDirty] = useState(false)
  const editorId = useRef('')
  const [action, setAction] = useState<keyof typeof actions>('reading')
  const [mode, setMode] = useState('live')
  const [section, setSection] = useState('')
  const [query, setQuery] = useState('')
  const [revise, setRevise] = useState(true)
  const [interest, setInterest] = useState('')
  const [resources, setResources] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const active = versions.find(v => v.id === activeId)
  const entries = active ? [...active.items, ...active.writing_items] : []
  const hasEvidence = extraction?.document.parse_status === 'parsed' && extraction.evidence.length > 0
  const canReextract = extraction?.document.parse_status === 'failed' && extraction.evidence.length === 0
  const { job, restore, submit, retry, running, taskError } = useRun((next, previous) => {
    if (next.noteId !== previous.noteId || !inProgress(next)) setRefresh(v => v + 1)
  })
  const cannotRun = !hasEvidence || loading || busy || running
  const documentPath = '/api/documents/' + documentId
  // Follow the latest version unless the reader is editing or reviewing a historical one.
  const acceptVersions = useEffectEvent((saved: Note[]) => {
    if (!dirty && (!activeId || activeId === versions[0]?.id)) setActiveId(saved[0]?.id ?? '')
    setVersions(saved)
  })
  const refreshOnFocus = useEffectEvent(() => {
    if (!busy && !running && !loading) setRefresh(n => n + 1)
  })
  useEffect(() => {
    if (!visible) return
    const focus = () => refreshOnFocus()
    window.addEventListener('focus', focus)
    return () => window.removeEventListener('focus', focus)
  }, [visible])
  useEffect(() => {
    if (!visible) return
    let alive = true
    setLoading(true); setError('')
    void Promise.all([request(`/api/documents/${documentId}/notes`), request(`/api/documents/${documentId}/reading-runs`)])
      .then(([rawNotes, rawRuns]) => {
        const saved = parseNotes(rawNotes)
        if (!Array.isArray(rawRuns)) throw new Error('任务列表格式无效')
        const runs = rawRuns.map(parseRun)
        if (alive) { acceptVersions(saved); restore(runs[0] ?? null) }
      }).catch(e => { if (alive) setError(errorMessage(e)) }).finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [visible, documentId, refresh])
  useEffect(() => {
    if (active && editorId.current !== active.id) {
      setDraft(Object.fromEntries([...active.items, ...active.writing_items].map(i => [i.id, i.content]))); setDirty(false); editorId.current = active.id
    }
  }, [active])
  function selectVersion(id: string) {
    if (!dirty || window.confirm('切换版本会放弃尚未保存的修改，是否继续？')) setActiveId(id)
  }
  function start() {
    setError('')
    if (action === 'idea') return submit(documentPath + '/idea-runs', { interest, resources })
    if (action === 'workflow') return submit(documentPath + '/workflow-runs', { section, query, interest, resources, revise })
    return submit(documentPath + '/reading-runs', { mode, section, query })
  }
  async function save() {
    if (!active) return
    const changes = Object.fromEntries(entries.filter(i => draft[i.id] !== i.content).map(i => [i.id, draft[i.id]]))
    if (!Object.keys(changes).length) { setDirty(false); return }
    setBusy(true); setError('')
    try {
      const raw = await post(documentPath + '/notes', { base_note_id: active.id, changes })
      if (!note(raw)) throw new Error('保存后的笔记格式无效')
      setVersions(v => [raw, ...v]); setActiveId(raw.id); setDirty(false)
    } catch (e) { setError(errorMessage(e)) }
    finally { setBusy(false) }
  }
  function verify() {
    if (active) return submit(documentPath + '/verification-runs', { base_note_id: active.id, revise })
  }
  return <section className="reading-notes" aria-label="精读笔记">
    <h2>研究与写作</h2>
    {extraction ? <>
      <p>已提取 {extraction.report.extracted_pages.length} / {extraction.report.page_count ?? '未知'} 页 · {extraction.evidence.length} 条证据。
        {extraction.report.status === 'limited' && ' 当前为有限覆盖，精读仅使用已提取文字。'}</p>
      {extraction.report.error && <p role="alert">{extraction.report.error}</p>}
      {!!extraction.report.warnings.length && <p className="configuration-warning">{extraction.report.warnings[0]} 逐页限制见解析报告。</p>}
      {canReextract && <button disabled={extractionBusy} onClick={() => void onReextract()}>
        {extractionBusy ? '处理中…' : '重新提取文字'}
      </button>}
    </> : <p>{extractionError ? '读取解析报告失败，请重新打开文献。' : '正在读取解析报告…'}</p>}
    <div className="research-actions" role="group" aria-label="选择研读任务">
      {Object.entries(actions).map(([key, label]) => <button key={key} aria-pressed={key === action}
        onClick={() => setAction(key as keyof typeof actions)}>{label}</button>)}
    </div>
    {action === 'reading' && <label>精读模式<select aria-label="精读模式" value={mode} onChange={e => setMode(e.target.value)}>
      <option value="live">真实 API</option><option value="replay">固定样例回放（未调用模型）</option>
    </select></label>}
    {action !== 'idea' && <>
      <div className="filters">
        <label>章节候选筛选<input aria-label="精读章节" value={section} maxLength={200} onChange={e => setSection(e.target.value)} /></label>
        <label>证据文本筛选<input aria-label="精读关键词" value={query} maxLength={200} onChange={e => setQuery(e.target.value)} /></label>
      </div>
      <p>每次最多读取 40 个证据块、16000 字符。“未报告”仅指本次范围，引用检查不代表语义核查。</p>
    </>}
    {action !== 'reading' && <ResearchInputs prefix={action === 'idea' ? '文章 Idea ' : '流程'}
      interest={interest} resources={resources} onInterest={setInterest} onResources={setResources} />}
    {action === 'idea' ? <ArticleIdeaDescription /> : action === 'workflow' ?
      <p>将原文发送到已配置的模型，依次完成精读、写作分析、原文核查和 Idea。失败可按原输入恢复一次，含恢复最多 26 次真实 API 请求。</p>
      : mode === 'replay' ? <p className="configuration-warning">仅回放 fixtures/reader.pdf，不调用模型，结果不代表真实论文分析效果。</p>
      : <p>点击后会将所选原文发送到已配置的模型，每次任务最多两次 API 请求。</p>}
    <button className="primary" disabled={cannotRun || (dirty && action !== 'reading')} onClick={() => void start()}>
      {action === 'workflow' ? '运行精读→写作→核查→Idea' : action === 'idea' ? 'AI 研读并生成 Idea' : '运行精读 / 重新运行'}
    </button>
    <button disabled={loading || busy} onClick={() => setRefresh(v => v + 1)}>刷新笔记和任务</button>
    {(error || taskError) && <p role="alert" className="error-message">{error || taskError}</p>}
    {job && <RunStatus job={job} versions={versions}>
      {job.status === 'failed' && job.canRetry && <button disabled={cannotRun || dirty} onClick={() => void retry()}>重试失败节点（沿用原输入）</button>}
      {job.noteId && <button onClick={() => selectVersion(job.noteId ?? '')}>打开本次结果</button>}
      {job.ideaId && <a href={'#ideas/' + job.ideaId}>打开本次 Idea</a>}
    </RunStatus>}
    {loading ? <p>正在读取笔记…</p> : versions.length === 0 ? <p>{
      running ? '任务已排队或正在运行，完成后将显示笔记。'
        : job?.status === 'failed' ? '任务失败，未保存笔记。详情见上方任务状态。'
        : !hasEvidence ? '等待可用的原文证据，提取后可运行精读。'
        : '这份文件尚未生成笔记，可运行精读。'
    }</p> : <>
      <label>笔记版本<select aria-label="笔记版本" value={activeId} onChange={e => selectVersion(e.target.value)}>
        {versions.map(v => <option key={v.id} value={v.id}>v{v.version} {v.is_user_edited ? '人工修订' : '分析快照'} · {origins[v.source_mode] ?? '来源未知'}</option>)}</select></label>
      {active && <>
        <VerificationSummary entries={entries} draft={draft} />
        <ExportActions key={active.id} noteId={active.id} disabled={dirty} />
        <p className={active.source_mode === 'replay' ? 'configuration-warning' : ''}>初始精读来源：{origins[active.source_mode] ?? '来源未知'}{active.is_user_edited ? '，含人工修订' : ''}</p>
        {active.verification_run_id && <p>此版本含真实 API 核查记录；自动判断须由用户确认。</p>}
        <label><input aria-label="允许定向返工" type="checkbox" checked={revise && !active.is_user_edited} disabled={active.is_user_edited} onChange={e => setRevise(e.target.checked)} />问题条目最多定向返工一次</label>
        <p>{active.is_user_edited ? '人工修订只核查，不自动改写。' : '核查重新读取原文；返工后只复查问题条目。'} 最多六次 API 请求，结果保存新版本；缺失或不确定项继续显示。</p>
        {active !== versions[0] && <p className="configuration-warning">当前显示 v{active.version}，最新为 v{versions[0].version}。请切换到最新笔记版本后再核查。
          <button onClick={() => selectVersion(versions[0].id)}>查看最新版本</button></p>}
        <button disabled={cannotRun || dirty || active !== versions[0]} onClick={() => void verify()}>核查此版本（真实 API）</button>
        {dirty && <p>请先保存修改，再核查当前内容。</p>}
      </>}
      {entries.map(entry => <article key={entry.id} id={'note-' + entry.id} tabIndex={-1} className="note-item">
        <h3>{fields[entry.field] ?? entry.field} · {kinds[entry.content_type] ?? entry.content_type}</h3>
        <p>{draft[entry.id] !== undefined && draft[entry.id] !== entry.content ? '未保存的修改：尚未核查'
          : `${statuses[entry.verification_status] ?? entry.verification_status} · ${entry.verification_reason}`}</p>
        <textarea aria-label={'笔记'+entry.field} value={draft[entry.id] ?? entry.content} maxLength={10000}
          onChange={e => { setDraft({ ...draft, [entry.id]: e.target.value }); setDirty(true) }} />
        {entry.quotes.map((q, i) => <blockquote key={i}><button onClick={() => onEvidence(q.evidence_id)}>查看原文证据</button> {q.text}</blockquote>)}
        {!entry.quotes.length && entry.evidence_ids.map(id => <button key={id} onClick={() => onEvidence(id)}>查看原文证据</button>)}
      </article>)}
      <button disabled={busy || !dirty} onClick={() => void save()}>保存人工修订（新版本）</button>
      {dirty && <p>有尚未保存的修改；任务刷新不会自动替换当前编辑。</p>}
    </>}
  </section>
}
