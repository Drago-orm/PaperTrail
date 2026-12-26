import { useEffect, useState } from 'react'
import { errorMessage, papers, record, request, type Paper } from './libraryApi'
import Dashboard from './Dashboard'
import KnowledgeGraph from './KnowledgeGraph'
import ResearchAssistant from './ResearchAssistant'
import './research.css'

export type Summary = {
  today: string; days: Record<string,number>; seconds: number
  ideas: Record<string,number>; checks: Record<string,number>
  links: { a:string; b:string; kind:'version'|'related'|'distinct' }[]
  origins: { paper:string; id:string; question:string }[]
}
export type Collection = { items: Paper[]; summary: Summary }
export default function Research({page, targetId}: {page: string; targetId: string}) {
  const [data, setData] = useState<Collection>()
  const [error,setError] = useState('')
  const [revision, refresh] = useState(0)
  const active = ['dashboard','assistant','graph'].includes(page)
  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    const {signal} = controller
    setError('')
    void Promise.all([papers('removed=false',signal),request('/api/research/summary',{signal})])
      .then(([items, summary]) => {
        if (!record(summary) || typeof summary.today !== 'string' || !Number.isFinite(Date.parse(summary.today))
          || typeof summary.seconds !== 'number' || !record(summary.days) || !record(summary.ideas)
          || !record(summary.checks) || !Array.isArray(summary.links) || !Array.isArray(summary.origins)) {
          throw Error('科研统计格式无效')
        }
        if (!signal.aborted) setData({items, summary:summary as Summary})
      }).catch(e=>{if (!signal.aborted) setError(errorMessage(e))})
    return () => controller.abort()
  },[active,page,revision])
  if (!data && !active) return null
  if (active && error) return <p role="alert" className="error-message">科研数据加载失败。{error} <button onClick={()=>refresh(n=>n+1)}>重试</button></p>
  if (!data) return <p role="status">正在读取文献库…</p>
  return <>
    {page==='dashboard' && <Dashboard {...data}/>}
    {page==='graph' && <KnowledgeGraph {...data} targetId={targetId}/>}
    <div hidden={page!=='assistant'}>
      <ResearchAssistant items={data.items} active={page==='assistant'} targetId={targetId}/>
    </div>
  </>
}
