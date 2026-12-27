import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { citationRange, evidenceClauses, type Selection } from './evidence'
import Reader from './Reader'
import { replaceHash } from './navigation'
import ReadingAssistant from './ReadingAssistant'
import Notes from './Notes'
import Duplicates from './Duplicates'
import DeletePaperDialog from './DeletePaperDialog'
import Bibliography from './Bibliography'
import ReadingOverview from './ReadingOverview'
import LibraryFilters, { emptyFilters } from './LibraryFilters'
import { activityChanged, statusLabels } from './readingActivity'
import { errorMessage, getPaper, lines, metadataFields, paperDeleted, papers, readable, request, requestMetadata, result, type Evidence, type MetadataField, type MetadataPreview, type Paper, type Result } from './libraryApi'

const statuses: Record<string, string> = statusLabels
type Draft = { title: string; authors: string; abstract: string; keywords: string; tags: string; doi: string; year: string }
const toDraft = (paper:Paper):Draft=>({title:paper.title,authors:paper.authors.join('\n'),abstract:paper.abstract,
  keywords:paper.keywords.join('\n'),tags:paper.tags.join('\n'),doi:paper.doi,year:paper.year===null?'':String(paper.year)})
const metadataLabels = { title: '题目', authors: '作者', keywords: '关键词', abstract: '摘要' }

export default function Library({ active, workbench, targetId, query }: { active: boolean; workbench: boolean; targetId: string; query: string }) {
  const [filters, setFilters] = useState(emptyFilters)
  const [removed, setRemoved] = useState(false)
  const [deleting, setDeleting] = useState<Paper | null>(null)
  const [items, setItems] = useState<Paper[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [selectionError, setSelectionError] = useState('')
  const [statusError, setStatusError] = useState('')
  const [selected, setSelected] = useState<Paper | null>(null)
  const [{draft, filled}, setEditor] = useState<{draft: Draft | null; filled: MetadataField[]}>({draft:null, filled:[]})
  const setDraft = (value: Draft | null) => setEditor(current => ({ ...current, draft: value }))
  const [documentId, setDocumentId] = useState('')
  const [loadedReport, setReport] = useState<Result | null>(null)
  const report = loadedReport?.document.id === documentId ? loadedReport : null
  const [reportError, setReportError] = useState('')
  const [evidence, setEvidence] = useState<Selection | null>(null)
  const clauses = useMemo(() => evidenceClauses(report?.evidence ?? []), [report])
  const [preview, setPreview] = useState<{ documentId: string; mode: 'local' | 'ai'; data: MetadataPreview } | null>(null)
  const [metadataError, setMetadataError] = useState('')
  const aiRequest = useRef<AbortController | null>(null)
  const [aiBusy, setAiBusy] = useState(false)
  const metadata = preview?.documentId === documentId ? preview.data : report?.report.metadata
  const savedMetadata = selected ? toDraft(selected) : null
  const localMetadata = preview?.mode === 'local' && preview.documentId === documentId ? preview.data : report?.report.metadata
  const aiFields = metadataFields.filter(field => draft && savedMetadata && !draft[field].trim() && !savedMetadata[field].trim()
    && (field === 'abstract' || !localMetadata?.candidates[field]?.some(item => item.status === 'ready')))
  const [focused, setFocused] = useState(false)
  const sourcePane = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    setAiBusy(false)
    return () => { aiRequest.current?.abort(); aiRequest.current = null }
  }, [documentId])

  function jumpToEvidence(block: Evidence) {
    setEvidence({ ...block })
    const pane = sourcePane.current
    if (pane && getComputedStyle(pane).position !== 'sticky') pane.scrollIntoView({ block: 'start' })
  }

  useEffect(() => {
    const updated = (event: Event) => {
      const { paper_id, reading_status } = (event as CustomEvent<{ paper_id: string; reading_status: string }>).detail
      setSelected(paper => {
        if (!paper || paper.id !== paper_id || paper.reading_status === 'read') return paper
        return { ...paper, reading_status }
      })
      setRefresh(value => value + 1)
    }
    window.addEventListener(activityChanged, updated)
    return () => window.removeEventListener(activityChanged, updated)
  }, [])

  const params = new URLSearchParams(query)
  const attachment = params.get('doc')
  const citation = params.get('evidence')
  const lastCitation = params.get('end')
  useEffect(() => {
    if (!active || !query) return
    const values = new URLSearchParams(query)
    const next = { ...emptyFilters }
    for (const key of Object.keys(next) as (keyof typeof next)[]) next[key] = values.get(key) ?? ''
    setFilters(next); setRemoved(false)
  }, [active, query])

  useEffect(() => {
    setSelectionError('')
    if (!workbench || !targetId) return
    if (targetId === selected?.id) {
      if (attachment && selected.documents.some(doc => doc.id === attachment)) setDocumentId(attachment)
      else if (attachment) setSelectionError('引用的文件已不在当前文献中')
      return
    }
    const controller = new AbortController()
    void getPaper(targetId, controller.signal).then(paper => {
      if (!controller.signal.aborted) applySelection(paper, paper.documents.find(doc => doc.id === attachment)?.id)
    }).catch(error => {
      if (!controller.signal.aborted) setSelectionError(errorMessage(error))
    })
    return () => controller.abort()
  }, [workbench, targetId, selected?.id, attachment])

  useEffect(() => {
    if (!workbench || !citation || report?.document.id !== attachment || selected?.id !== targetId) return
    const block = citationRange(report.evidence, citation, lastCitation)
    if (block) jumpToEvidence(block)
    else setSelectionError('该引用已失效，请重新检索')
  }, [workbench, citation, lastCitation, report, attachment, targetId, selected?.id])

  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    const { signal } = controller
    const params = new URLSearchParams({ removed: String(removed) })
    for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value)
    setLoading(true); setError('')
    const timer = window.setTimeout(() => {
      void papers(params.toString(), signal).then(value => { if (!signal.aborted) setItems(value) })
        .catch(e => { if (!signal.aborted) setError(errorMessage(e)) })
        .finally(() => { if (!signal.aborted) setLoading(false) })
    }, Object.values(filters).some(Boolean) ? 160 : 0)
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [active, filters, removed, refresh])

  useEffect(() => {
    let active = true
    setReport(null); setEvidence(null); setReportError(''); setMetadataError(''); setPreview(null)
    if (documentId) void request('/api/documents/' + documentId).then(data => {
      if (active) setReport(result(data))
    }).catch(e => { if (active) setReportError(errorMessage(e)) })
    return () => { active = false }
  }, [documentId])

  async function reextract() {
    setBusy(true); setReportError('')
    try {
      const fresh = result(await request(`/api/documents/${documentId}/reextract`, { method: 'POST' }))
      setReport(fresh)
      setSelected(paper => paper && { ...paper, documents: paper.documents.map(doc => doc.id === fresh.document.id ? fresh.document : doc) })
    } catch (e) { setReportError(errorMessage(e)) }
    finally { setBusy(false) }
  }

  function applySelection(paper: Paper, attachmentId = paper.documents[0]?.id ?? '') {
    setSelected(paper)
    setStatusError('')
    setEvidence(null)
    setEditor({ draft: toDraft(paper), filled: [] })
    setDocumentId(attachmentId)
    setNotice('')
  }

  function choose(paper: Paper, attachmentId?: string) {
    applySelection(paper, attachmentId)
    window.location.hash = 'workbench/' + paper.id
  }

  async function upload(file: File) {
    setBusy(true); setError(''); setNotice('')
    try {
      const body = new FormData(); body.append('file', file)
      const data = result(await request('/api/documents', { method: 'POST', body }))
      setFilters(emptyFilters); setRemoved(false)
      const all = await papers('removed=false')
      const owner = all.find(p => p.documents.some(d => d.id === data.document.id))
      if (owner) choose(owner, data.document.id)
      else setSelected(null)
      setRefresh(v => v + 1)
      setNotice(owner ? data.reused ? '检测到相同SHA256，已复用原文件版本；没有创建重复附件。' : '文件已入库，请核对解析覆盖及元数据候选。' : '同文件已在移除区，请在移除区选择恢复。')
    } catch (e) { setError(errorMessage(e)) }
    finally { setBusy(false) }
  }

  function fillDraft(values: Partial<Record<MetadataField, string[]>>) {
    if (!selected) return
    const saved = toDraft(selected)
    setEditor(current => {
      if (!current.draft) return current
      const next = { ...current.draft }
      const changed: MetadataField[] = []
      for (const field of metadataFields) {
        if (!saved[field].trim() && !next[field].trim() && values[field]) {
          next[field] = values[field].join(field === 'title' ? ' ' : '\n')
          changed.push(field)
        }
      }
      return { draft: next, filled: changed }
    })
  }

  async function fillFromPdf() {
    setBusy(true); setMetadataError('')
    setPreview(null)
    try {
      const data = await requestMetadata(`/api/documents/${documentId}/metadata`)
      setPreview({ documentId, mode: 'local', data })
      fillDraft(Object.fromEntries(metadataFields.flatMap(field => {
        const candidate = data.candidates[field]?.find(value => value.status === 'ready')
        return candidate ? [[field, candidate.values]] : []
      })))
    } catch (e) { setMetadataError(errorMessage(e)) }
    finally { setBusy(false) }
  }

  async function identifyWithAI() {
    if (aiRequest.current || !aiFields.length) return
    const controller = new AbortController()
    aiRequest.current = controller
    setAiBusy(true); setMetadataError(''); setPreview(null)
    try {
      const data = await requestMetadata(`/api/documents/${documentId}/metadata/ai`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: aiFields }),
        signal: controller.signal,
      })
      if (aiRequest.current === controller) {
        setEditor(current => ({ ...current, filled: [] }))
        setPreview({ documentId, mode: 'ai', data })
      }
    } catch (e) {
      if (aiRequest.current === controller) setMetadataError(errorMessage(e))
    } finally {
      if (aiRequest.current === controller) {
        aiRequest.current = null
        setAiBusy(false)
      }
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault()
    if (!selected || !draft) return
    setBusy(true); setError(''); setNotice('')
    try {
      if(draft.year.trim()&&!/^[1-9]\d{3}$/.test(draft.year.trim()))throw Error('年份须为四位整数；未知请留空')
      const values = { ...draft, year: draft.year.trim() ? Number(draft.year) : null,
        authors: lines(draft.authors), keywords: lines(draft.keywords), tags: lines(draft.tags) }
      await saveFields(selected, values)
      setDraft(toDraft({ ...selected, ...values }))
      setNotice('元数据已保存。')
    } catch (e) { setError(errorMessage(e)) }
    finally { setBusy(false) }
  }

  async function saveFields(paper: Paper, values: Partial<Paper>) {
    await request('/api/papers/' + paper.id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(values) })
    setSelected({ ...paper, ...values })
    setRefresh(v => v + 1)
  }

  async function changeStatus(reading_status: string) {
    if (!selected) return
    setBusy(true); setStatusError('')
    try { await saveFields(selected, { reading_status }) }
    catch (e) { setStatusError(errorMessage(e)) }
    finally { setBusy(false) }
  }

  async function refreshSelection() {
    const all = await papers('removed='+String(removed))
    const owner = all.find(p=>p.documents.some(d=>d.id===documentId))
    // Undo can restore the currently open attachment to a different visibility group.
    const other = documentId&&!owner ? await papers('removed='+String(!removed)) : []
    const fresh = owner ?? other.find(p=>p.documents.some(d=>d.id===documentId)) ?? all.find(p=>p.id===selected?.id)
    setRefresh(v => v + 1)
    if(fresh&&fresh.removed!==removed)setRemoved(fresh.removed)
    if (fresh) {
      setSelected(fresh); setDraft(toDraft(fresh))
      if (!documentId) setDocumentId(fresh.documents[0]?.id ?? '')
      if (fresh.id !== selected?.id) window.location.hash = 'workbench/' + fresh.id
    }
    else{setSelected(null);setDraft(null);setDocumentId('')}
  }

  function removeFromList(paper: Paper, message: string) {
    if (selected?.id === paper.id) { setSelected(null); setDraft(null); setDocumentId('') }
    setItems(current => current.filter(item => item.id !== paper.id))
    setRefresh(v => v + 1)
    setNotice(message)
  }

  async function changeVisibility(paper: Paper) {
    setBusy(true); setError('')
    try {
      await request(`/api/papers/${paper.id}/visibility?removed=${!paper.removed}`, { method: 'PUT' })
      removeFromList(paper, paper.removed ? '所选文献已恢复。' : '所选文献已移至移除区，可恢复。原文件及证据仍保留。')
    } catch (e) { setError(errorMessage(e)) }
    finally { setBusy(false) }
  }

  function updateFilters(next: typeof emptyFilters) {
    setFilters(next)
    if (!active || !query) return
    const search = new URLSearchParams(Object.entries(next).filter(([, value]) => value))
    replaceHash(search.size ? '#library?' + search : '#library')
  }

  function showLibrary(values: Partial<typeof emptyFilters> = {}) {
    setRemoved(false)
    updateFilters({ ...emptyFilters, ...values })
  }

  function toggleRemoved(value: boolean) {
    setRemoved(value)
    setNotice('')
    updateFilters({ ...emptyFilters })
  }

  return <>
    <section aria-label="文献库" hidden={!active}>
    <header className="page-header">
      <h1>文献库</h1>
      <label className="upload-button">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V3m-5 5 5-5 5 5M4 16v4h16v-4" /></svg>
        {busy ? '处理中…' : '上传 PDF'}
        <input aria-label="上传 PDF" type="file" accept="application/pdf,.pdf" disabled={busy} onChange={e => {
          const file = e.target.files?.[0]; if (file) void upload(file); e.target.value = ''
        }} />
      </label>
    </header>
    <ReadingOverview active={active} refresh={refresh} selectedDate={filters.read_on}
      selectedStatus={removed ? '' : filters.reading_status}
      onDate={read_on => showLibrary({ read_on })} onStatus={reading_status => showLibrary({ reading_status })} />
    <div className="library-panel library-body">
      <div className="collection-header">
        <h2>{removed ? '移除区' : '我的文献'} <small>{loading ? '…' : items.length}</small></h2>
        <label className="removed-control"><input type="checkbox" checked={removed} onChange={e => toggleRemoved(e.target.checked)} />显示移除区</label>
      </div>
      <LibraryFilters filters={filters} onChange={updateFilters} removed={removed} onRemoved={toggleRemoved}
        onReset={() => { showLibrary(); setRefresh(v => v + 1) }} />
      <Bibliography items={items} selected={selected} disabled={busy||loading} onImported={() => { showLibrary(); setRefresh(v => v + 1) }}
        onChoose={async id=>{const all=await papers('removed=false');const paper=all.find(p=>p.id===id);if(!paper)throw Error('导入条目已移除或合并，请刷新文献库');setFilters(emptyFilters);setRemoved(false);choose(paper);setRefresh(v=>v+1)}}/>
      {error && <p role="alert" className="error-message">{error} <button onClick={() => setRefresh(v => v + 1)}>重试列表</button></p>}
      {notice && <p role="status">{notice}</p>}
      {loading ? <p role="status">正在加载文献…</p> : error ? null : items.length === 0 ? <div className="empty-library">
        <svg viewBox="0 0 64 52" aria-hidden="true">
          <path d="M9 15h45v31H9z" fill="var(--soft)" stroke="currentColor" strokeWidth="2" />
          <path d="M15 39V8h21l7 7v24M23 20h12m-12 6h9" fill="white" stroke="currentColor" strokeWidth="2"/>
          <path d="M4 29h18l4 6h12l4-6h18l-5 18H9z" fill="#d4e9e1" stroke="currentColor" strokeWidth="2"/>
        </svg>
        <h3>{removed ? '移除区暂无匹配的文献' : Object.values(filters).some(Boolean) ? '暂无符合条件的文献' : '还没有文献'}</h3>
        <p className="muted">{removed || Object.values(filters).some(Boolean) ? '试试调整筛选条件。' : '上传第一篇 PDF，或从 BibTeX、RIS 文件导入文献信息。'}</p>
      </div> :
        <ul className="paper-list library-paper-list">{items.map(paper => <li key={paper.id} aria-current={selected?.id === paper.id ? 'true' : undefined}>
          <svg className="file-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M5 2h9l5 5v15H5z M14 2v6h5M9 12h6m-6 4h4"/>
          </svg>
          <div>
            <button className="paper-title" disabled={busy} onClick={() => choose(paper)}>{paper.title || paper.documents[0]?.original_name || '题目未提供'}</button>
            <span>{paper.authors.join('、') || '作者未提供'}{paper.year && ' · ' + paper.year} · {paper.documents.length ? paper.documents.length + ' 个文件版本' : '仅元数据'}</span>
          </div>
          <span className={'paper-status ' + paper.reading_status}>{statuses[paper.reading_status]}</span>
          <button className="paper-action" disabled={busy} onClick={() => void changeVisibility(paper)}>{paper.removed ? '恢复' : '移除'}</button>
          {removed && paper.removed && <button className="paper-action delete-paper" disabled={busy}
            onClick={() => setDeleting(paper)}>永久删除</button>}
        </li>)}</ul>}
      {deleting && <DeletePaperDialog paperId={deleting.id} onCancel={() => setDeleting(null)} onDeleted={cleanupPending => {
        removeFromList(deleting, cleanupPending
          ? '文献记录已删除。部分文件仍被占用，请释放文件并重启后端，系统会重试清理。' : '文献已永久删除。')
        window.dispatchEvent(new CustomEvent(paperDeleted, { detail: deleting }))
        setDeleting(null)
      }} />}
    </div>
    </section>
    <section aria-label="研读工作台" hidden={!workbench} className="library-panel library-body">
      <div className="workbench-links"><a href="#library">← 返回文献库</a>
        {selected && !selected.removed && <><a href={'#graph/'+selected.id}>查看图谱</a>
          {readable(selected) && <a href={'#assistant/'+selected.id}>跨文献提问</a>}</>}
      </div>
      {workbench && selectionError && <p className="error-message" role="alert">{selectionError}</p>}
      {workbench && (!selected || (targetId && targetId !== selected.id)) && !selectionError &&
        <p>{targetId ? '正在加载文献…' : '从文献库选择一篇文献，开始研读。'}</p>}
      {selected && draft && <div className="paper-detail" hidden={Boolean(targetId && targetId !== selected.id)}>
        {notice && <p role="status">{notice}</p>}
        {error && workbench && <p role="alert" className="error-message">{error}</p>}
        <header className="reading-header">
          <div>
            <p className="eyebrow">研读工作台</p>
            <h2>{selected.title || '题目未提供'}</h2>
          </div>
          <label className="quick-status">阅读状态 · 可手动调整<select aria-label="阅读状态" value={selected.reading_status} disabled={busy}
            onChange={e => void changeStatus(e.target.value)}>
            {Object.entries(statuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          {statusError && <p role="alert" className="error-message">{statusError}</p>}
          <label>文件版本<select aria-label="文件版本" value={documentId} disabled={busy} onChange={e => { setEvidence(null); setDocumentId(e.target.value) }}>
            {selected.documents.map(doc => <option key={doc.id} value={doc.id}>原文件v{doc.version} · {doc.original_name} · {doc.paper_id===selected.id?'当前条目':'合并来源 '+doc.paper_id.slice(0,8)} · {doc.parse_status}</option>)}</select></label>
          {!documentId && <p>此文献没有原文件。</p>}
        </header>
        {documentId && <div className={focused ? 'reading-workbench is-focused' : 'reading-workbench'}>
          <section ref={sourcePane} className="reading-source" aria-label="原文 PDF">
            <header className="reading-source-header">
              <h3>原文 PDF</h3>
              <button type="button" aria-controls="reading-analysis" aria-expanded={!focused} onClick={() => setFocused(value => !value)}>
                {focused ? '显示助手与笔记' : '专注阅读'}
              </button>
            </header>
            <Reader key={documentId} documentId={documentId} selected={evidence} fitWidth />
          </section>
          <div id="reading-analysis" className="reading-analysis" hidden={focused}>
            <ReadingAssistant key={'assistant-' + documentId} title={selected.title} report={report}
              reportError={reportError} onEvidence={jumpToEvidence} />
            <section className="reading-evidence" aria-label="原文证据">
              <h3>原文证据</h3>
              <p className="muted">选择一条证据，在 PDF 中查看对应位置。</p>
              {reportError && <p role="alert">{reportError}</p>}
              {!report && !reportError && <p role="status">正在加载原文证据…</p>}
              {report?.evidence.length === 0 && <p>没有可靠证据块，请查看文献信息中的解析报告。</p>}
              {!!clauses.length && <ul className="evidence-list">{clauses.map((block, i) => <li key={i}>
                <button data-evidence-id={block.id} aria-current={(evidence?.spans ? evidence.spans === block.spans : evidence?.id === block.id) || undefined} onClick={() => jumpToEvidence(block)}>
                  <strong>第 {block.physical_page} 页</strong> · {block.text}
                </button>
              </li>)}</ul>}
            </section>
            <Notes key={documentId} visible={workbench} documentId={documentId} extraction={report} extractionError={reportError}
              extractionBusy={busy} onReextract={reextract} onEvidence={id => {
              const block = report?.evidence.find(b => b.id === id)
              if (block) jumpToEvidence(block)
              else setReportError('引用证据尚未载入或已缺失，请重新选择文件版本')
            }} />
          </div>
        </div>}
        <details className="reading-metadata" key={selected.id} open={!documentId || undefined}>
          <summary>文献信息、解析报告与去重</summary>
          {documentId && <>
            {reportError ? <p role="alert">{reportError}</p> : !report ? <p>正在加载解析报告…</p> : <>
              <p>解析覆盖：{report.report.status} {report.report.error}</p>
              {report.report.warnings.map((warning, i) => <p key={i} className="configuration-warning">{warning}</p>)}
            </>}
            <button type="button" disabled={busy} onClick={() => void fillFromPdf()}>从当前 PDF 补填空白字段</button>
            {(aiFields.length > 0 || aiBusy) && <>
              <p id="metadata-ai-disclosure">优先在本地提取标注的摘要，必要时读取第二页续文。AI 识别仅发送首页最多 6000 个字符和待识别字段，结果需人工确认。</p>
              <button type="button" disabled={busy || aiBusy} aria-describedby="metadata-ai-disclosure" onClick={() => void identifyWithAI()}>
                {aiBusy ? 'AI 识别中…' : 'AI 识别空白字段'}
              </button>
            </>}
            {metadataError && <p className="metadata-error" role="alert">{metadataError}</p>}
            {preview?.documentId === documentId && metadata && <p className="metadata-outcome" role="status">
              {filled.length ? `已补填${filled.map(field => metadataLabels[field]).join('、')}，核对后保存。`
                : preview.mode === 'local' && Object.values(metadata.candidates).some(list => list.some(value => value.status === 'ready'))
                  ? '可补填的字段已有内容，草稿保持原样。'
                  : Object.keys(metadata.candidates).length ? '仅有待人工确认的候选。' : metadata.error || '未提取到候选。'}
            </p>}
            {metadata?.error && (!preview || Object.keys(metadata.candidates).length > 0) && <p>{metadata.error}</p>}
            {metadataFields.flatMap(field => (metadata?.candidates[field] ?? []).map(candidate => <p key={field+candidate.source}>
              {metadataLabels[field]} · {candidate.source === 'ai' ? 'AI 首页识别' : candidate.source === 'embedded' ? 'PDF 内嵌' : field === 'abstract' ? 'PDF 摘要段' : 'PDF 首页'}
              {candidate.status === 'review' ? ' · 待人工确认' : ''}：{candidate.values.join('；')}
              {candidate.evidence && <><br/>核对原文{field === 'authors' && '（可能包含单位）'} <q>{candidate.evidence}</q></>}
              {candidate.status === 'review' && <button type="button"
                disabled={busy || !!draft[field].trim() || !!savedMetadata?.[field].trim()}
                onClick={() => fillDraft({ [field]: candidate.values })}>采用候选</button>}
            </p>))}
            {!Object.keys(metadata?.candidates ?? {}).length && !preview && report &&
              (report.report.metadata_candidates.title || report.report.metadata_candidates.author) &&
              <p>旧解析候选：{report.report.metadata_candidates.title ?? '标题未提供'} / {report.report.metadata_candidates.author ?? '作者未提供'}。可从当前 PDF 重新提取。</p>}
          </>}
          <form onSubmit={e => void save(e)}>
            {(['title', 'authors', 'abstract', 'keywords', 'tags'] as const).map(key => <label key={key}>
              {{ title: '题目', authors: '作者（每行一个）', abstract: '摘要', keywords: '关键词（每行一个）', tags: '标签（每行一个）' }[key]}
              <textarea aria-label={'编辑'+key} value={draft[key]} onChange={e => setDraft({ ...draft, [key]: e.target.value })} />
            </label>)}
            <label>DOI（未知留空）<input aria-label="编辑doi" value={draft.doi} maxLength={300} onChange={e=>setDraft({...draft,doi:e.target.value})}/></label>
            <label>出版年份（未知留空）<input aria-label="编辑year" inputMode="numeric" value={draft.year} maxLength={4} onChange={e=>setDraft({...draft,year:e.target.value})}/></label>
            <p>DOI和年份由用户核对；候选匹配只检查DOI形态，不联网验证注册信息。</p>
            {Object.entries(selected.identifiers).map(([key,values])=><p key={key}>导入标识符 {key}：{values.join('；')}</p>)}
            <button disabled={busy} type="submit">保存元数据</button>
          </form>
          <Duplicates key={selected.id} paperId={selected.id} refresh={refresh} disabled={busy||JSON.stringify(draft)!==JSON.stringify(toDraft(selected))} onChanged={refreshSelection}/>
        </details>
      </div>}
    </section>
  </>
}
