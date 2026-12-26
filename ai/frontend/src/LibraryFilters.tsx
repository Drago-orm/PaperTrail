import { useState } from 'react'
import { statusLabels } from './readingActivity'

export const emptyFilters = { q: '', title: '', author: '', abstract: '', keyword: '', tag: '', year: '', reading_status: '', read_on: '' }
const labels = { title: '题目', author: '作者', abstract: '摘要', keyword: '论文关键词', tag: '标签', year:'出版年份' }
type Filters = typeof emptyFilters
type Props = {
  filters: Filters; onChange: (filters: Filters) => void; onReset: () => void
  removed: boolean; onRemoved: (removed: boolean) => void
}

export default function LibraryFilters({ filters, onChange, onReset, removed, onRemoved }: Props) {
  const [expanded, setExpanded] = useState(false)
  const extra = Object.keys(labels).filter(key => filters[key as keyof Filters]).length
  const change = (key: keyof Filters, value: string) => onChange({ ...filters, [key]: value })
  return <div className="library-filters">
    <div className="filter-bar">
      <label className="search-field">
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.8"/><path d="m16 16 5 5"/></svg>
        <input type="search" aria-label="关键词筛选" placeholder="搜索题目、作者、关键词或标签" value={filters.q}
          onChange={e => change('q', e.target.value)} />
      </label>
      <select aria-label="阅读状态筛选" value={filters.reading_status} onChange={e => change('reading_status', e.target.value)}>
        <option value="">全部状态</option>
        {Object.entries(statusLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
      <button aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h4m4 0h10M3 17h10m4 0h4"/><circle cx="9" cy="6" r="2"/><circle cx="15" cy="17" r="2"/></svg>
        筛选{extra > 0 ? ' · ' + extra : ''}
      </button>
      <button aria-label="清除筛选 / 刷新" title="清除筛选 / 刷新" onClick={onReset}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2 6M20 4v7h-7"/></svg>
      </button>
    </div>
    {expanded && <div className="advanced-filters">
      <div className="filters">
        {Object.entries(labels).map(([key, label]) => <label key={key}>{label}
          <input aria-label={label+'筛选'} value={filters[key as keyof Filters]} onChange={e => change(key as keyof Filters, e.target.value)} />
        </label>)}
      </div>
      <p className="muted">按文字匹配，同时满足所有条件的文献才会显示。</p>
    </div>}
    {(filters.read_on || removed || extra > 0) && <div className="applied-filters">
      {filters.read_on && <button onClick={() => change('read_on', '')}>{filters.read_on} 读过 ×</button>}
      {removed && <button onClick={() => onRemoved(false)}>移除区 ×</button>}
      {Object.entries(labels).map(([key, label]) => {
        const field = key as keyof Filters
        return filters[field] && <button key={key} onClick={() => change(field, '')}>{label} · {filters[field]} ×</button>
      })}
    </div>}
  </div>
}
