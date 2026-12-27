import { useEffect, useEffectEvent, useRef, useState, type RefObject } from 'react'
import { errorMessage, record, request } from './libraryApi'
import { activityChanged } from './readingActivity'

// A downloaded PDF may still fail to render or belong to a hidden workspace.
export function useReadingDay(documentId: string, page: number, total: number, area: RefObject<HTMLElement | null>) {
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const finished = useRef(false)
  const onPageVisible = useRef<() => void>(() => {})
  const currentPage = useEffectEvent(() => ({ page, total }))

  useEffect(() => {
    finished.current = false
  }, [documentId])

  useEffect(() => {
    const element = area.current
    if (!element) return
    let visible = false, active = true, lastAttempt = ''
    let ticking = 0, lastInteraction = performance.now()
    function flush() {
      if (!ticking) return
      const seconds = Math.floor((Math.min(performance.now(), lastInteraction + 60_000) - ticking) / 1000)
      ticking = 0
      if (seconds > 0) void fetch('/api/documents/' + documentId + '/reading-time?seconds=' + Math.min(seconds, 30),
        { method: 'POST', keepalive: true }).catch(() => {})
    }
    function tick() {
      const { page, total } = currentPage()
      const now = performance.now()
      if (!visible || document.hidden || !document.hasFocus() || !page || !total || now - lastInteraction >= 60_000) flush()
      else if (!ticking) ticking = now
    }
    setError('')
    function logReading() {
      lastInteraction = performance.now()
      tick()
      const { page, total } = currentPage()
      if (!visible || document.hidden || !page || !total) return
      if (page === total) finished.current = true
      const progress = finished.current ? 'read' : 'reading'
      const key = new Date().toDateString() + progress
      if (key === lastAttempt) return
      lastAttempt = key
      void request('/api/documents/' + documentId + '/reading-day?progress=' + progress, { method: 'PUT' })
        .then(value => {
          if (lastAttempt !== key) return
          if (active) setError('')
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
    const interval = window.setInterval(() => { flush(); tick() }, 15000)
    window.addEventListener('blur', flush)
    window.addEventListener('focus', logReading)
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', logReading)
    // Resume after midnight on interaction, without counting an idle open tab.
    element.addEventListener('scroll', logReading)
    element.addEventListener('pointerdown', logReading)
    return () => {
      flush()
      window.clearInterval(interval)
      window.removeEventListener('blur', flush)
      window.removeEventListener('focus', logReading)
      window.removeEventListener('pagehide', flush)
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
