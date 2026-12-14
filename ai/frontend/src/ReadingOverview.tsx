import { useEffect, useState } from 'react'
import { errorMessage, request } from './libraryApi'
import { activityChanged, parseActivity, statusLabels, summarize, type Activity, type ReadingStatus } from './readingActivity'
import './readingOverview.css'

const segments: ReadingStatus[] = ['read', 'reading', 'unread']
const shortDate = (date: string) => date.slice(5).replace('-', '/')
type Props = {
  active: boolean; refresh: number; selectedDate: string; selectedStatus: string
  onDate: (date: string) => void; onStatus: (status: string) => void
}

export default function ReadingOverview({ active, refresh, selectedDate, selectedStatus, onDate, onStatus }: Props) {
  const [activity, setActivity] = useState<Activity | null>(null)
  const [period, setPeriod] = useState<7 | 30>(7)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const reload = () => setRevision(value => value + 1)

  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    const { signal } = controller
    void request('/api/reading-activity', { signal }).then(raw => {
      if (!signal.aborted) { setActivity(parseActivity(raw)); setError('') }
    }).catch(e => { if (!signal.aborted) setError(errorMessage(e)) })
    const midnight = new Date()
    midnight.setHours(24, 0, 0, 100)
    const timer = window.setTimeout(reload, midnight.getTime() - Date.now())
    window.addEventListener(activityChanged, reload)
    window.addEventListener('focus', reload)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
      window.removeEventListener(activityChanged, reload)
      window.removeEventListener('focus', reload)
    }
  }, [active, refresh, revision])

  if (error) return <p role="alert" className="activity-error">阅读统计暂不可用。{error} <button onClick={reload}>重试统计</button></p>
  if (!activity) return <p role="status" className="overview-loading">正在读取研读记录…</p>
  const { days, today, readings, activeDays, peak, total } = summarize(activity, period)
  const read = total ? activity.read / total * 100 : 0
  const reading = total ? activity.reading / total * 100 : 0
  const ring = total ? `conic-gradient(var(--read) 0 ${read}%, var(--reading) 0 ${read + reading}%, var(--unread) 0)` : 'var(--border)'

  return <section className="reading-overview" aria-label="阅读概览">
    <section className="trend-panel" aria-label="阅读趋势">
      <div className="overview-heading">
        <h2>今日阅读</h2>
        <div className="period-switch" role="group" aria-label="趋势时间范围">
          {([7, 30] as const).map(value => <button key={value} aria-pressed={period === value}
            onClick={() => setPeriod(value)}>近 {value} 天</button>)}
        </div>
      </div>
      <div className="today-total">
        <strong>{today.count}</strong> 篇
        <span>{readings ? `共 ${readings} 篇次 · 阅读 ${activeDays} 天` : '在阅读器打开 PDF 后开始记录'}</span>
      </div>
      <div className={'daily-bars period-' + period} role="group" aria-label="每日读过的文献，选择日期筛选列表">
        {days.map(({ date, count }, index) => {
          const isToday = date === today.date
          const label = isToday ? '今天' : shortDate(date)
          const showDate = period === 7 || index % 6 === 0 || isToday
          return <button key={date} aria-label={`${date} 阅读 ${count} 篇`}
            aria-pressed={selectedDate === date} className={isToday ? 'is-today' : ''}
            onClick={() => onDate(date === selectedDate ? '' : date)}>
            <span className="bar-column">
              <span className="bar-fill" style={{ height: count / peak * 100 + '%' }}>
                {period === 7 && count > 0 && <span className="bar-value">{count}</span>}
              </span>
            </span>
            <span className="bar-caption">{showDate && label}</span>
            <span className="bar-hint" aria-hidden="true">{shortDate(date)} · {count} 篇</span>
          </button>
        })}
      </div>
    </section>
    <section className="progress-panel" aria-label="文献阅读状态">
      <div className="overview-heading">
        <h2>阅读进度</h2>
        <span>{total ? `已读 ${Math.round(read)}%` : '暂无文献'}</span>
      </div>
      <div className="status-distribution">
        <button className="status-ring" style={{ background: ring }} onClick={() => onStatus('')} aria-label={`显示全部 ${total} 篇文献`}>
          <span><strong>{total}</strong>全部文献</span>
        </button>
        <div className="status-legend" role="group" aria-label="按阅读状态筛选">
          {segments.map(key => <button key={key} aria-pressed={selectedStatus === key}
            onClick={() => onStatus(selectedStatus === key ? '' : key)}>
            <i style={{ background: 'var(--' + key + ')' }} />{statusLabels[key]}<b>{activity[key]}</b>
          </button>)}
        </div>
      </div>
    </section>
  </section>
}
