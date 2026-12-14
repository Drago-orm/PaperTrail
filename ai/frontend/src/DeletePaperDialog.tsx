import { useEffect, useRef, useState } from 'react'
import { errorMessage, record, request } from './libraryApi'

type Preview = {
  title: string
  papers: number
  documents: number
  notes: number
  ideas: number
  confirmation_token: string
}

function isPreview(value: unknown): value is Preview {
  return record(value) && typeof value.title === 'string' && typeof value.confirmation_token === 'string'
    && ['papers', 'documents', 'notes', 'ideas'].every(key => Number.isSafeInteger(value[key]))
}

export default function DeletePaperDialog({ paperId, onCancel, onDeleted }: {
  paperId: string
  onCancel: () => void
  onDeleted: (cleanupPending: boolean) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [error, setError] = useState('')
  const [deleting, setDeleting] = useState(false)
  const url = '/api/papers/' + paperId

  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    const controller = new AbortController()
    void request(url + '/deletion', { signal: controller.signal }).then(value => {
      if (!isPreview(value)) throw Error('无法确认删除范围，请刷新重试')
      if (!controller.signal.aborted) setPreview(value)
    }).catch(e => { if (!controller.signal.aborted) setError(errorMessage(e)) })
    return () => { controller.abort(); element.close() }
  }, [url])

  async function confirm() {
    if (deleting || !preview) return
    setDeleting(true)
    try {
      const data = await request(url + '?' + new URLSearchParams({ confirmation_token: preview.confirmation_token }), { method: 'DELETE' })
      if (!record(data) || data.deleted !== true) throw Error('删除结果未知，请刷新移除区')
      onDeleted(data.cleanup_pending === true)
    } catch (e) {
      setError(errorMessage(e))
      setDeleting(false)
    }
  }

  return <dialog ref={dialog} className="delete-dialog" aria-labelledby="delete-title" aria-describedby="delete-scope"
    onCancel={event => { event.preventDefault(); if (!deleting) onCancel() }}>
    <h2 id="delete-title">永久删除文献？</h2>
    <div id="delete-scope">
      {!preview && !error && <p role="status">正在核对删除范围…</p>}
      {preview && <>
        <strong>{preview.title}</strong>
        {preview.papers > 1 && <p className="error-message">此操作会删除合并组内全部 {preview.papers} 条文献。要保留其中一条，请先撤销合并。</p>}
        <p>将删除文献信息、{preview.documents} 个 PDF 文件版本、{preview.notes} 份笔记以及对应的证据、阅读记录、任务和翻译缓存。</p>
        {preview.ideas > 0 && <p>{preview.ideas} 个 Idea 版本将失去这篇文献的来源关联，正文会保留。</p>}
        <p>已有导出和比较快照会保留，未保存的本文比较摘录会清除。删除后无法恢复。</p>
      </>}
      {error && <p role="alert" className="error-message">{error}</p>}
    </div>
    <footer>
      <button type="button" disabled={deleting} onClick={onCancel}>{error ? '关闭' : '取消'}</button>
      {!error && <button className="confirm-delete" type="button" disabled={deleting || !preview}
        onClick={() => void confirm()}>{deleting ? '正在删除…' : '确认永久删除'}</button>}
    </footer>
  </dialog>
}
