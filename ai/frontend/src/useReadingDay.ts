import { useEffect, useState, type RefObject } from 'react'
import { errorMessage, request } from './libraryApi'
import { activityChanged } from './readingActivity'

// A downloaded PDF may still fail to render or belong to a hidden workspace.
export function useReadingDay(renderedId: string, area: RefObject<HTMLElement | null>) {
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const element = area.current
    if (!renderedId || !element) return
    let visible = false, active = true, lastDay = ''
    setError('')
    function record() {
      if (!visible || document.hidden) return
      const day = new Date().toDateString()
      if (day === lastDay) return
      lastDay = day
      void request('/api/documents/' + renderedId + '/reading-day', { method: 'PUT' })
        .then(() => {
          if (active) setError('')
          window.dispatchEvent(new Event(activityChanged))
        })
        .catch(e => { if (active) setError(errorMessage(e)) })
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting && entry.intersectionRatio > 0
      record()
    }, { threshold: 0.01 })
    observer.observe(element)
    document.addEventListener('visibilitychange', record)
    // Resume after midnight on interaction, without counting an idle open tab.
    element.addEventListener('scroll', record)
    element.addEventListener('pointerdown', record)
    return () => {
      active = false
      observer.disconnect()
      document.removeEventListener('visibilitychange', record)
      element.removeEventListener('scroll', record)
      element.removeEventListener('pointerdown', record)
    }
  }, [renderedId, area, attempt])
  return { error, retry: () => setAttempt(value => value + 1) }
}
