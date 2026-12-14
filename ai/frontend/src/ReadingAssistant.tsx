import { useEffect, useRef, useState } from 'react'
import { errorMessage, post, record, strings, type Evidence, type Result } from './libraryApi'

type Attachment = { attachment_id: string; title: string; pages: number; page_count: number; configured: boolean }
type Turn = { question: string; answer: string; sources: Evidence[] }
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
  const [draft, setDraft] = useState('')
  const [pending, setPending] = useState('')
  const [turns, setTurns] = useState<Turn[]>([])
  const [error, setError] = useState('')
  const asking = useRef<AbortController | null>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const log = useRef<HTMLDivElement>(null)
  const url = report && '/api/documents/' + report.document.id + '/assistant'

  useEffect(() => {
    if (!url) return
    const controller = new AbortController()
    setFile(null)
    setLoadError('')
    void post(url, undefined, controller.signal).then(data => {
      if (!controller.signal.aborted) setFile(attachment(data))
    }).catch(e => { if (!controller.signal.aborted) setLoadError(errorMessage(e)) })
    return () => {
      controller.abort()
      asking.current?.abort()
      asking.current = null
    }
  }, [url, report?.report.status, attempt])

  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight
  }, [turns, pending])

  async function send() {
    const question = draft.trim()
    if (!file?.configured || !report || !url || !question || asking.current) return
    const controller = new AbortController()
    asking.current = controller
    setPending(question)
    setError('')
    setDraft('')
    try {
      const history = turns.slice(-3).map(turn => ({ question: turn.question, answer: turn.answer.slice(0, 1200) }))
      const data = await post(url + '/questions', { attachment_id: file.attachment_id, question, history }, controller.signal)
      if (controller.signal.aborted) return
      if (!record(data) || typeof data.answer !== 'string' || !strings(data.evidence_ids)) throw Error('回答格式无效，请重试')
      const sources = data.evidence_ids.map(id => {
        const block = report.evidence.find(value => value.id === id)
        if (!block) throw Error('引用与当前文件不符，请重新打开文献')
        return block
      })
      const turn = { question, answer: data.answer, sources }
      setTurns(current => [...current, turn])
    } catch (e) {
      if (!controller.signal.aborted) { setDraft(question); setError(errorMessage(e)) }
    } finally {
      if (asking.current === controller) {
        asking.current = null
        setPending('')
      }
    }
  }

  return <section className="reading-assistant" aria-label="阅读助手">
    <header>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h16a1 1 0 0 1 1 1v12H9l-6 4V5a1 1 0 0 1 1-1ZM7 9h10M7 13h6" /></svg>
      <h3>阅读助手</h3>
      {turns.length > 0 && <button type="button" disabled={!!pending}
        onClick={() => { setTurns([]); setError(''); input.current?.focus() }}>清空对话</button>}
    </header>
    {reportError || loadError ? <p className="error-message" role="alert">无法读取文献。{reportError || loadError}
      {!reportError && <button type="button" onClick={() => setAttempt(n => n + 1)}>重新读取</button>}</p>
      : !file ? <p className="muted" role="status">正在读取当前 PDF…</p> : <>
        <div className="assistant-file" role="status">
          <p>已读取文献：{title.trim() || report?.document.original_name || file.title}</p>
          <small>可定位文字覆盖 {file.pages} / {file.page_count} 页 · 仅依据当前文件回答</small>
        </div>
        {!file.configured ? <p className="configuration-warning">尚未配置可用模型。请按侧栏服务状态提示配置模型并重启后端。
          <button type="button" onClick={() => setAttempt(n => n + 1)}>重新检查</button></p> : <>
          {!turns.length && !pending && <div className="assistant-examples" aria-label="示例问题">
            {examples.map(example => <button type="button" key={example} onClick={() => {
              setDraft(example); input.current?.focus()
            }}>{example}</button>)}
          </div>}
          <div ref={log} role="log" aria-label="文献对话" className="assistant-log">
            {turns.map((turn, index) => <div key={index}>
              <p className="assistant-question">{turn.question}</p>
              <p className="assistant-answer">{turn.answer}</p>
              {turn.sources.map(block => <button key={block.id} type="button" className="assistant-source"
                title={block.text} onClick={() => onEvidence(block)}>
                <strong>第 {block.physical_page} 页</strong><span>{block.text}</span>
              </button>)}
            </div>)}
            {pending && <><p className="assistant-question">{pending}</p><p className="muted">正在查阅原文并生成回答…</p></>}
          </div>
          {error && <p className="error-message" role="alert">{error}</p>}
          <form onSubmit={event => { event.preventDefault(); void send() }}>
            <textarea ref={input} aria-label="向阅读助手提问" aria-describedby="assistant-disclosure"
              placeholder="输入关于本文的问题…" rows={2} maxLength={1000} value={draft} readOnly={!!pending}
              onChange={event => setDraft(event.target.value)} onKeyDown={event => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  void send()
                }
              }} />
            <footer>
              <small>Shift + Enter 换行</small>
              <button type="submit" disabled={!!pending || !draft.trim()}>{pending ? '回答中…' : '发送'}
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20V4M5 11l7-7 7 7" /></svg>
              </button>
            </footer>
          </form>
          <p id="assistant-disclosure">发送时，模型会收到问题、相关原文和最近 3 轮对话。请结合原文核对回答。</p>
        </>}
      </>}
  </section>
}
