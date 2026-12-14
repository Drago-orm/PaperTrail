import { useEffect, useEffectEvent, useRef, useState, type RefObject } from 'react'
import { errorMessage, record, request } from './libraryApi'
import { activityChanged } from './readingActivity'

// A downloaded PDF may still fail to render or belong to a hidden workspace.
export function useReadingDay(documentId: string, page: number, total: number, area: RefObject<HTMLElement | null>) {
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const seen = useRef(new Set<number>())
  const onPageVisible = useRef<() => void>(() => {})
  const currentPage = useEffectEvent(() => ({ page, total }))

  useEffect(() => {
    seen.current.clear()
  }, [documentId])

  useEffect(() => {
    const element = area.current
    if (!element) return
    let visible = false, active = true, lastAttempt = ''
    setError('')
    function logReading() {
      const { page, total } = currentPage()
      if (!visible || document.hidden || !page || !total) return
      seen.current.add(page)
      const progress = seen.current.size === total ? 'read' : 'reading'
      const key = new Date().toDateString() + progress
      if (key === lastAttempt) return
      lastAttempt = key
      void request('/api/documents/' + documentId + '/reading-day?progress=' + progress, { method: 'PUT' })
        .then(value => {
          if (active && lastAttempt === key) setError('')
          if (record(value) && typeof value.paper_id === 'string' && typeof value.reading_status === 'string') {
            window.dispatchEvent(new CustomEvent(activityChanged, { detail: value }))
          }
        })
        .catch(e => { if (active && lastAttempt === key) setError(errorMessage(e)) })
    }
    onPageVisible.current = logReading
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting && entry.intersectionRatio > 0
      logReading()
    }, { threshold: 0.01 })
    observer.observe(element)
    document.addEventListener('visibilitychange', logReading)
    // Resume after midnight on interaction, without counting an idle open tab.
    element.addEventListener('scroll', logReading)
    element.addEventListener('pointerdown', logReading)
    return () => {
      active = false
      onPageVisible.current = () => {}
      observer.disconnect()
      document.removeEventListener('visibilitychange', logReading)
      element.removeEventListener('scroll', logReading)
      element.removeEventListener('pointerdown', logReading)
    }
  }, [documentId, area, attempt])

  useEffect(() => onPageVisible.current(), [page, total])
  return { error, retry: () => setAttempt(value => value + 1) }
}
