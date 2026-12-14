import { useEffect, useState } from 'react'
import Library from './Library'
import ScholarSearch from './ScholarSearch'
import Ideas from './Ideas'
import Comparisons from './Comparisons'

import ServiceStatus from './ServiceStatus'

const pages = [
  { key: 'library', label: '文献库', icon: 'M3 4h4v16H3z M10 4h3v16h-3z M16 5l3-1 3 15-3 1z' },
  { key: 'workbench', label: '研读工作台', icon: 'M3 5h18v12H3z M8 21h8m-4-4v4M7 9h10m-10 4h7' },
  { key: 'search', label: '文献搜索', icon: 'M16 16l5 5M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0z' },
  { key: 'compare', label: '多文献比较', icon: 'M3 4h18v16H3z M3 9h18m-9 0v11M3 14h18' },
  { key: 'ideas', label: 'Idea 库', icon: 'M9 18h6m-5 4h4m-5-7v-1a6 6 0 1 1 6 0v1' },
] as const

export default function App() {
  const [route, setRoute] = useState(window.location.hash)
  const [key, targetId = ''] = route.slice(1).split('/')
  const current = pages.find(page => page.key === key) ?? pages[0]
  useEffect(() => {
    const change = () => setRoute(window.location.hash)
    window.addEventListener('hashchange', change)
    return () => window.removeEventListener('hashchange', change)
  }, [])
  useEffect(() => {
    document.title = current.label + ' · 研迹 PaperTrail'
    window.scrollTo(0, 0)
  }, [current])

  return <div className="workspace">
    <aside className="sidebar" aria-label="工作空间导航">
      <a className="brand" href="#library" aria-label="研迹 PaperTrail 首页">
        <svg className="brand-mark" viewBox="0 0 42 42" aria-hidden="true">
          <rect width="42" height="42" rx="12" fill="currentColor"/>
          <path d="M9 11q7-1 12 4 5-5 12-4v18q-7-1-12 3-5-4-12-3zM21 15v17" fill="none" stroke="white" strokeWidth="2" strokeLinejoin="round"/>
          <path d="M26 9v12l3-2 3 2V9z" fill="#ffcd7d"/>
        </svg>
        <span><strong>研迹</strong><small>PaperTrail</small></span>
      </a>
      <nav className="workspace-nav" aria-label="工作空间">
        <p className="nav-label">研究空间</p>
        {pages.map(page => <a key={page.key} className="nav-link" href={'#' + page.key}
          aria-current={page === current ? 'page' : undefined} onClick={() => window.scrollTo(0, 0)}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d={page.icon} /></svg>
          {page.label}
        </a>)}
      </nav>
      <ServiceStatus />
    </aside>
    <main>
      {current.key !== 'library' && <header className="page-header"><h1>{current.label}</h1></header>}
      <div hidden={current.key !== 'library' && current.key !== 'workbench'}><Library active={current.key === 'library'} workbench={current.key === 'workbench'} targetId={current.key === 'workbench' ? targetId : ''} /></div>
      {current.key === 'search' && <ScholarSearch />}
      <div hidden={current.key !== 'ideas'}><Ideas active={current.key === 'ideas'} targetId={targetId} /></div>
      <div hidden={current.key !== 'compare'}><Comparisons active={current.key === 'compare'} targetId={targetId} /></div>
    </main>
  </div>
}
