import './reader.css'
import { useEffect, useRef, useState } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { highlightBox } from './coordinates'
import { errorMessage } from './libraryApi'
import type { Selection } from './evidence'
import Bilingual from './Bilingual'
import { useReadingDay } from './useReadingDay'

export default function Reader({ documentId, selected: supplied, fitWidth = false }: { documentId: string; selected: Selection | null; fitWidth?: boolean }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null)
  const [location, setLocation] = useState({ page: supplied?.physical_page ?? 1, selected: supplied })
  const [pageDraft, setPageDraft] = useState<string | null>(null)
  const [bilingual, setBilingual] = useState(false)
  const [scale, setScale] = useState<number | null>(fitWidth ? null : 1)
  const [availableWidth, setAvailableWidth] = useState(0)
  const [rotation, setRotation] = useState(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(true)
  const stage = useRef<HTMLDivElement>(null)
  const scrollArea = useRef<HTMLDivElement>(null)
  const [rendered, setRendered] = useState<{ id: string; page: number } | null>(null)
  const total = pdf?.numPages ?? 0
  const activity = useReadingDay(documentId, rendered?.id === documentId ? rendered.page : 0, total, scrollArea)
  const bound = (page: number) => Math.max(1, Math.min(total, Math.trunc(page)))
  const pageNumber = bound(location.page)
  const selected = location.selected

  function turnPage(change: (page: number) => number) {
    if (!total) return
    setPageDraft(null)
    setLocation(current => ({ page: bound(change(bound(current.page))), selected: null }))
    scrollArea.current?.scrollTo({ top: 0, left: 0, behavior: 'instant' })
  }

  function openEvidence(block: Selection) {
    setPageDraft(null)
    setLocation({ page: block.physical_page, selected: block })
  }

  function commitPage() {
    if (pageDraft !== null) {
      const page = Number(pageDraft)
      if (pageDraft.trim() && Number.isFinite(page)) turnPage(() => page)
      else setPageDraft(null)
    }
  }
  useEffect(() => {
    const area = scrollArea.current
    if (scale !== null || !area) return
    const measure = () => setAvailableWidth(area.clientWidth)
    const observer = new ResizeObserver(measure)
    observer.observe(area)
    measure()
    return () => observer.disconnect()
  }, [scale])
  useEffect(() => {
    let active = true
    setRendered(null)
    setPdf(null); setError(''); setBusy(true); setLocation({ page: 1, selected: null }); setRotation(0); setPageDraft(null)
    let task: import('pdfjs-dist').PDFDocumentLoadingTask | undefined
    void import('pdfjs-dist').then(async ({ getDocument, GlobalWorkerOptions }) => {
      if (!active) return
      GlobalWorkerOptions.workerSrc = workerUrl
      task = getDocument({ url: '/api/documents/' + documentId + '/file' })
      const value = await task.promise
      if (active) setPdf(value)
    }).catch(e => { if (active) { setError(errorMessage(e)); setBusy(false) } })
    return () => { active = false; void task?.destroy() }
  }, [documentId])
  useEffect(() => {
    if (supplied) openEvidence(supplied)
    else setLocation(current => ({ ...current, selected: null }))
  }, [supplied, documentId])
  useEffect(() => {
    const area = scrollArea.current
    if (!pdf || !stage.current || !area || (scale === null && !availableWidth)) return
    const scroller = area
    let cancelled = false
    let render: ReturnType<Awaited<ReturnType<PDFDocumentProxy['getPage']>>['render']> | undefined
    const host = stage.current
    setBusy(true); setError(''); host.replaceChildren()
    async function draw() {
      try {
        const page = await pdf!.getPage(pageNumber)
        if (cancelled) return
        const base = page.getViewport({ scale: 1 })
        const angle = (page.rotate + rotation) % 360
        const zoom = scale ?? availableWidth / page.getViewport({ scale: 1, rotation: angle }).width
        const viewport = page.getViewport({ scale: zoom, rotation: angle })
        const canvas = document.createElement('canvas')
        const ratio = window.devicePixelRatio || 1
        canvas.width = Math.ceil(viewport.width * ratio); canvas.height = Math.ceil(viewport.height * ratio)
        canvas.style.width = `${viewport.width}px`; canvas.style.height = `${viewport.height}px`
        host.style.width = `${viewport.width}px`; host.style.height = `${viewport.height}px`
        host.append(canvas)
        render = page.render({ canvas, viewport, transform: [ratio, 0, 0, ratio, 0, 0] })
        await render.promise
        if (cancelled) return
        setRendered({ id: documentId, page: pageNumber })
        if (selected?.physical_page === pageNumber) {
          if (Math.abs(selected.page_width - base.width) > 1 || Math.abs(selected.page_height - base.height) > 1) {
            throw new Error('证据页面尺寸与原文不一致，未显示高亮')
          }
          const ctx = canvas.getContext('2d')!
          for (const {line, from, to} of selected.spans ?? [{line: selected, from: 0, to: selected.text.length}]) {
            const [x, y, right, bottom] = line.bbox
            // Approximate a partial line within its original PDF coordinates, before rotation.
            const at = (i: number) => x + (right - x) * ctx.measureText(line.text.slice(0, i)).width / ctx.measureText(line.text).width
            const bounds = from || to < line.text.length ? [at(from), y, at(to), bottom] : line.bbox
            const box = highlightBox(bounds, base, viewport)
            const marker = document.createElement('div')
            marker.className = 'evidence-highlight'; marker.dataset.evidenceId = line.id
            Object.assign(marker.style, Object.fromEntries(Object.entries(box).map(([key, value]) => [key, `${value}px`])))
            host.append(marker)
          }
          const visible = scroller.getBoundingClientRect()
          const target = host.querySelector('.evidence-highlight')!.getBoundingClientRect()
          // Seek within the PDF only; keep the evidence and notes in view.
          scroller.scrollBy({
            top: target.top - visible.top - Math.max(8, (scroller.clientHeight - target.height) / 2),
            left: target.left - visible.left - Math.max(8, (scroller.clientWidth - target.width) / 2),
            behavior: 'instant',
          })
        }
        setBusy(false)
      } catch (e) { if (!cancelled) { setError(errorMessage(e)); setBusy(false) } }
    }
    void draw()
    return () => { cancelled = true; render?.cancel() }
  }, [pdf, pageNumber, scale, rotation, selected, availableWidth, documentId])
  return <section className="pdf-reader" aria-label="PDF 阅读器">
    <div className="reader-controls">
      <label>缩放 <select value={scale ?? 'fit'} onChange={e => setScale(e.target.value === 'fit' ? null : Number(e.target.value))}>
        <option value="fit">适应宽度</option>
        {[.5, 1, 1.5, 2].map(v => <option key={v} value={v}>{v * 100}%</option>)}</select></label>
      <button onClick={() => setRotation(v => (v + 90) % 360)}>旋转 90°</button>
      <a href={`/api/documents/${documentId}/file`} target="_blank" rel="noreferrer">打开原文件</a>
      <button onClick={()=>setBilingual(value=>!value)}>{bilingual?'收起双语阅读':'展开双语阅读'}</button>
    </div>
    {busy && <p role="status">正在读取 PDF…</p>}
    {error && <p role="alert" className="error-message">{error}</p>}
    {activity.error && <p role="alert" className="error-message">
      阅读记录保存失败。{activity.error} <button onClick={activity.retry}>重试记录</button>
    </p>}
    <div ref={scrollArea} className="pdf-scroll" tabIndex={0} role="region" aria-label="PDF 页面"><div ref={stage} className="pdf-stage" /></div>
    <nav className="pdf-page-nav" aria-label="PDF 翻页">
      <button type="button" disabled={!total || pageNumber <= 1} onClick={() => turnPage(page => page - 1)}>上一页</button>
      <label><input aria-label="物理页" type="number" min={1} max={total || 1} disabled={!total}
        value={total ? pageDraft ?? pageNumber : ''} onChange={e => setPageDraft(e.target.value)}
        onBlur={commitPage} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }} />
        <span>/ {total || '—'}</span></label>
      <button type="button" disabled={!total || pageNumber >= total} onClick={() => turnPage(page => page + 1)}>下一页</button>
    </nav>
    {bilingual&&<Bilingual documentId={documentId} selected={selected} pageNumber={pageNumber} onSelect={openEvidence}/>}
  </section>
}
