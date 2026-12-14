import { record } from './libraryApi.ts'

export const statusLabels = { unread: '未读', reading: '阅读中', read: '已读' }
export type ReadingStatus = keyof typeof statusLabels
export type Day = { date: string; count: number }
export type Activity = Record<ReadingStatus, number> & { daily: Day[] }
export const activityChanged = 'papertrail:reading-changed'

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function parseActivity(raw: unknown): Activity {
  if (!record(raw) || !count(raw.unread) || !count(raw.reading) || !count(raw.read)
      || !Array.isArray(raw.daily) || raw.daily.length !== 30) throw Error('阅读统计格式无效')
  let previous: number | undefined
  const daily = raw.daily.map(day => {
    if (!record(day) || !count(day.count) || typeof day.date !== 'string'
        || !/^\d{4}-\d{2}-\d{2}$/.test(day.date)) throw Error('每日阅读记录格式无效')
    const timestamp = Date.parse(day.date)
    if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== day.date
        || (previous !== undefined && timestamp - previous !== 86400000)) throw Error('阅读日期无效或不连续')
    previous = timestamp
    return { date: day.date, count: day.count }
  })
  return { unread: raw.unread, reading: raw.reading, read: raw.read, daily }
}

export function summarize(activity: Activity, period: 7 | 30) {
  const days = activity.daily.slice(-period)
  const total = activity.read + activity.reading + activity.unread
  return {
    days, total, today: days[days.length - 1],
    activeDays: days.filter(day => day.count > 0).length,
    readings: days.reduce((sum, day) => sum + day.count, 0),
    peak: Math.max(1, ...days.map(day => day.count)),
  }
}
