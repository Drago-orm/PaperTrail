import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { errorMessage, post, record, strings, type Evidence, type Result } from './libraryApi'

type Attachment = { attachment_id: string; title: string; pages: number; page_count: number; configured: boolean }
type Reference = Pick<Evidence,'id'|'physical_page'|'text'> & {title?:string; href?:string}
type Turn = { question: string; answer: string; sources: Reference[] }
type Query = {question:string; history:{question:string; answer:string}[]}
const examples = ['这篇文献的主要贡献是什么？', '作者如何验证研究结果？', '研究有哪些局限？']

function attachment(data: unknown): Attachment {
  if (!record(data) || typeof data.attachment_id !== 'string' || typeof data.title !== 'string'
    || typeof data.pages !== 'number' || typeof data.page_count !== 'number' || typeof data.configured !== 'boolean') {
    throw Error('未能确认当前文件，请重新读取')
  }
  return { attachment_id: data.attachment_id, title: data.title, pages: data.pages,
    page_count: data.page_count, configured: data.configured }
}

export default function ReadingAssistant({ title, report, reportError, onEvidence }: {
  title: string
  report: Result | null
  reportError: string
  onEvidence: (source: Evidence) => void
}) {
  const [file, setFile] = useState<Attachment | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [loadError, setLoadError] = useState('')
  const url = report && '/api/documents/' + report.document.id + '/assistant'

  useEffect(() => {
    if (!url) return
    const controller = new AbortController()
    setFile(null)
    setLoadError('')
    void post(url, undefined, controller.signal).then(data => {
      if (!controller.signal.aborted) setFile(attachment(data))
    }).catch(e => { if (!controller.signal.aborted) setLoadError(errorMessage(e)) })
    return () => controller.abort()
  }, [url, report?.report.status, attempt])

  return <Conversation key={file?.attachment_id ?? 'loading'} heading="阅读助手" suggestions={examples}
    enabled={!!file?.configured && !!report && !reportError} onEvidence={id=>{
      const block = report?.evidence.find(item=>item.id===id)
      if (block) onEvidence(block)
    }} ask={async (query, signal) => {
      const data = await post(url + '/questions', { attachment_id: file!.attachment_id, ...query }, signal)
      if (!record(data) || typeof data.answer !== 'string' || !strings(data.evidence_ids)) throw Error('回答格式无效，请重试')
      const sources = data.evidence_ids.map(id => {
        const block = report!.evidence.find(value => value.id === id)
        if (!block) throw Error('引用与当前文件不符，请重新打开文献')
        return block
      })
      return { answer: data.answer, sources }
    }}>
    {reportError || loadError ? <p className="error-message" role="alert">无法读取文献。{reportError || loadError}
      {!reportError && <button type="button" onClick={() => setAttempt(n => n + 1)}>重新读取</button>}</p>
      : !file ? <p className="muted" role="status">正在读取当前 PDF…</p> : <>
        <div className="assistant-file" role="status">
          <p>已读取文献：{title.trim() || report?.document.original_name || file.title}</p>
          <small>可定位文字覆盖 {file.pages} / {file.page_count} 页 · 仅依据当前文件回答</small>
        </div>
        {!file.configured ? <p className="configuration-warning">尚未配置可用模型。请按侧栏服务状态提示配置模型并重启后端。
          <button type="button" onClick={() => setAttempt(n => n + 1)}>重新检查</button></p> : null}
      </>}
  </Conversation>
}

export function Conversation({heading, suggestions, enabled, children, ask, onEvidence, global = false}: {
  heading: string; suggestions: string[]; enabled: boolean; children: ReactNode; global?: boolean
  ask: (query: Query, signal: AbortSignal, searchOnly:boolean) => Promise<Omit<Turn,'question'>>
  onEvidence?: (id:string) => void
}) {
  const disclosure = useId()
  const [draft, setDraft] = useState('')
  const [pending, setPending] = useState('')
  const [turns, setTurns] = useState<(Turn & {searchOnly:boolean})[]>([])
  const [error, setError] = useState('')
  const asking = useRef<AbortController | null>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const log = useRef<HTMLDivElement>(null)
  useEffect(()=>()=>{asking.current?.abort(); asking.current=null},[])
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight
  }, [turns, pending])

  async function send(searchOnly = false) {
    const question = draft.trim()
    if (!enabled || !question || asking.current) return
    const controller = new AbortController()
    asking.current = controller
    setPending(question)
    setError('')
    setDraft('')
    try {
      const history = searchOnly ? [] : turns.filter(t=>!t.searchOnly).slice(-3).map(turn => ({ question: turn.question, answer: turn.answer.slice(0, 1200) }))
      const reply = await ask({ question, history }, controller.signal, searchOnly)
      if (!controller.signal.aborted) setTurns(current => [...current, {question, searchOnly, ...reply}])
    } catch (e) {
      if (!controller.signal.aborted) { setDraft(question); setError(errorMessage(e)) }
    } finally {
      if (asking.current === controller) {
        asking.current = null
        setPending('')
      }
    }
  }

  return <section className="reading-assistant" aria-label={heading}>
    <header>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h16a1 1 0 0 1 1 1v12H9l-6 4V5a1 1 0 0 1 1-1ZM7 9h10M7 13h6" /></svg>
      <h3>{heading}</h3>
      {turns.length > 0 && <button type="button" disabled={!!pending}
        onClick={() => { setTurns([]); setError(''); input.current?.focus() }}>清空对话</button>}
    </header>
    {children}
    {enabled && <>
          {!turns.length && !pending && <div className="assistant-examples" aria-label="示例问题">
            {suggestions.map(example => <button type="button" key={example} onClick={() => {
              setDraft(example); input.current?.focus()
            }}>{example}</button>)}
          </div>}
          <div ref={log} role="log" aria-label="文献对话" className="assistant-log">
            {turns.map((turn, index) => <div key={index}>
              <p className="assistant-question">{turn.question}</p>
              <p className="assistant-answer">{turn.answer}</p>
              {turn.sources.map(block => block.href
                ? <a key={block.id} className="global-source" href={block.href}>
                    <strong>{block.title} · 第 {block.physical_page} 页 ↗</strong><span>{block.text}</span>
                  </a>
                : <button key={block.id} type="button" className="assistant-source"
                title={block.text} onClick={() => onEvidence?.(block.id)}>
                <strong>第 {block.physical_page} 页</strong><span>{block.text}</span>
              </button>)}
            </div>)}
            {pending && <><p className="assistant-question">{pending}</p><p className="muted">正在查阅原文并生成回答…</p></>}
          </div>
          {error && <p className="error-message" role="alert">{error}</p>}
          <form onSubmit={event => { event.preventDefault(); void send() }}>
            <textarea ref={input} aria-label={global?'向科研助手提问':'向阅读助手提问'} aria-describedby={disclosure}
              placeholder={global?"向文献库提问，或输入术语检索原文…":"输入关于本文的问题…"} rows={2} maxLength={1000} value={draft} readOnly={!!pending}
              onChange={event => setDraft(event.target.value)} onKeyDown={event => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  void send()
                }
              }} />
            <footer>
              <small>Shift + Enter 换行</small>
              {global && <button type="button" disabled={!!pending || !draft.trim()} onClick={()=>void send(true)}>仅检索原文</button>}
              <button type="submit" disabled={!!pending || !draft.trim()}>{pending ? '回答中…' : '发送'}
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20V4M5 11l7-7 7 7" /></svg>
              </button>
            </footer>
          </form>
          <p id={disclosure} className="assistant-disclosure">发送时，模型会收到问题、{global && '相关题名、'}相关原文和最近 3 轮模型对话。请结合原文核对回答。</p>
    </>}
  </section>
}
