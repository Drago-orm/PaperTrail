import { useEffect, useEffectEvent, useState } from 'react'
import { errorMessage, post, request } from './libraryApi'
import { parseRun, type Run } from './researchApi'

export const inProgress = (run: Run | null) => run?.status === 'pending' || run?.status === 'running'

// Each reader or Idea editor owns its task. Only the active task can publish a poll result.
export function useRun(onUpdate: (next: Run, previous: Run) => void) {
  const [job, setJob] = useState<Run | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [taskError, setTaskError] = useState('')
  const updated = useEffectEvent(onUpdate)

  useEffect(() => {
    if (!job || !inProgress(job)) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: number
    const poll = async () => {
      try {
        const next = parseRun(await request('/api/reading-runs/' + job.id, { signal }))
        if (signal.aborted) return
        setTaskError('')
        setJob(next)
        updated(next, job)
      } catch (e) {
        if (signal.aborted) return
        setTaskError('任务状态刷新失败，稍后重试。' + errorMessage(e))
        timer = window.setTimeout(poll, 4000)
      }
    }
    timer = window.setTimeout(poll, 900)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [job])

  async function submit(url: string, body?: unknown) {
    setSubmitting(true)
    setTaskError('')
    try {
      setJob(parseRun(await post(url, body)))
    } catch (e) { setTaskError(errorMessage(e)) }
    finally { setSubmitting(false) }
  }
  function restore(saved: Run | null) {
    setJob(saved)
    setTaskError('')
  }
  const retry = () => job?.canRetry && submit('/api/workflow-runs/' + job.id + '/retry')
  return { job, restore, submit, retry, taskError, running: submitting || inProgress(job) }
}
