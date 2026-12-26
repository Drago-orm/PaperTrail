import { useState } from 'react'
import type { Collection } from './Research'
import { readable, titleOf, type Paper } from './libraryApi'

const kinds = { related:'人工关联', version:'同研究不同版本', distinct:'非重复' }
const lower = (s:string) => s.trim().toLowerCase()

export default function KnowledgeGraph({ items, summary, targetId }: Collection & {targetId:string}) {
  const [search, setSearch] = useState('')
  const [kind, setKind] = useState('全部')
  const linked = summary.links[0]?.a ?? summary.origins[0]?.paper
  const focus = items.find(p=>p.id===(targetId || linked))
    ?? items.find(p=>p.keywords.length || p.tags.length || p.authors.length) ?? items[0]
  if (!focus) return <p className="library-panel library-body">还没有可展示的文献。<a href="#library">前往文献库导入</a></p>
  const topics = (p:Paper) => [...p.keywords,...p.tags]
  const own = summary.origins.filter(o=>o.paper===focus.id)
  const manual = new Map<string,string>()
  for (const {a,b,kind} of summary.links) {
    if (a===focus.id || b===focus.id) manual.set(a===focus.id?b:a,kinds[kind])
  }
  const topicKeys = new Set(topics(focus).map(lower))
  const authorKeys = new Set(focus.authors.map(lower))
  const related = items.filter(p=>p!==focus).map(p=>{
    const reasons = [
      ...[...new Set(topics(p))].filter(t=>t.trim() && topicKeys.has(lower(t))).map(text=>({type:'主题',text})),
      ...p.authors.filter(a=>a.trim() && authorKeys.has(lower(a))).map(text=>({type:'作者',text})),
    ]
    if (manual.has(p.id)) reasons.unshift({type:'文献关系',text:manual.get(p.id)!})
    if (summary.origins.some(o=>o.paper===p.id && own.some(i=>i.id===o.id))) reasons.push({type:'Idea',text:'共同支撑 Idea'})
    return {p, reasons: reasons.filter(r=>kind==='全部'||r.type===kind)}
  }).filter(n=>n.reasons.length).sort((a,b)=>b.reasons.length-a.reasons.length)
  const matches = items.filter(p=>lower([titleOf(p), ...topics(p), ...p.authors].join(' ')).includes(lower(search)))
  function center(id:string) {
    location.hash='graph/'+id
    setSearch('')
  }
  const topicLink = (text:string) => '#library?'+new URLSearchParams({[focus.keywords.includes(text)?'keyword':'tag']:text})
  const nodes = [
    ...related.slice(0,6).map(({p,reasons:[r]})=>({kind:r.type,label:r.type+' · '+r.text,title:titleOf(p),href:'#graph/'+p.id})),
    ...own.map(o=>({kind:'Idea',label:'衍生 Idea',title:o.question,href:'#ideas/'+o.id})),
    ...[...new Set(topics(focus))].map(title=>({kind:'主题',label:'主题',title,href:topicLink(title)})),
    ...[...new Set(focus.authors)].map(title=>({kind:'作者',label:'作者',title,href:'#library?'+new URLSearchParams({author:title})})),
  ].filter(n=>n.title.trim() && (kind==='全部'||kind===n.kind)).slice(0,6)
  const compare = [focus,...related.map(n=>n.p)].filter(readable).slice(0,6)
  const point = (i:number) => {
    const a = i * 2*Math.PI/nodes.length + (nodes.length===2 ? 0 : -Math.PI/2)
    return {x:50+34*Math.cos(a), y:50+35*Math.sin(a)}
  }
  return <div className="library-body library-panel graph-panel">
    <div className="graph-bar">
      <input type="search" aria-label="搜索图谱文献" placeholder="搜索题目、作者或主题" value={search} onChange={e=>setSearch(e.target.value)}
        onKeyDown={e=>{if(e.key==='Enter' && !e.nativeEvent.isComposing && matches.length) center(matches[0].id)}}/>
      <select aria-label="中心文献" value={matches.includes(focus)?focus.id:''} onChange={e=>center(e.target.value)}>
        <option disabled value="">{matches.length?'选择中心文献':'没有匹配的文献'}</option>
        {matches.map(p=><option key={p.id} value={p.id}>{titleOf(p)}</option>)}
      </select>
      <select aria-label="筛选关联类型" value={kind} onChange={e=>setKind(e.target.value)}>
        {['全部','主题','作者','文献关系','Idea'].map(k=><option key={k} value={k}>{k==='全部'?'全部关联':k}</option>)}
      </select>
    </div>
    <div className="graph-layout">
      <section>
        <div className="map-space" aria-label="文献关系网络">
          <svg width="100%" height="100%" aria-hidden="true">
            {nodes.map(({href},i)=><line key={href} x1="50%" y1="50%" x2={point(i).x+'%'} y2={point(i).y+'%'}/>)}
          </svg>
          <a className="map-node center" href={'#workbench/'+focus.id}><small>中心文献</small><strong>{titleOf(focus)}</strong></a>
          {nodes.map(({href,title,kind,label},i)=><a key={href} className="map-node" data-kind={kind}
            style={{left:point(i).x+'%',top:point(i).y+'%'}} href={href} title={title} onClick={()=>setSearch('')}>
            <small>{label}</small><strong>{title}</strong>
          </a>)}
          {!nodes.length && <p className="map-empty">暂无此类关联。可以在工作台补充关键词、标签或标记文献关系。</p>}
        </div>
        <p className="muted">点击外围文献切换中心，点击中心打开原文。最多展示 6 个关联节点，点击主题、作者或 Idea 可查看详情。</p>
      </section>
      <aside className="graph-info">
        <h2>{titleOf(focus)}</h2>
        <p className="muted">{[focus.year,...focus.authors].filter(Boolean).join(' · ')}</p>
        <div className="topic-links">{[...new Set(topics(focus))].slice(0,10).map(t=>
          <a key={t} href={topicLink(t)}>{t}</a>)}</div>
        {focus.abstract && <details><summary>摘要</summary><p>{focus.abstract}</p></details>}
        <div className="graph-actions"><a href={'#workbench/'+focus.id}>研读文献</a>
          {readable(focus) && <a href={'#assistant/'+compare.map(p=>p.id).join(',')}>{compare.length>1?'对比提问 · '+compare.length+' 篇':'向助手提问'}</a>}</div>
        {own.map(o=><p key={o.id}><a href={'#ideas/'+o.id}>Idea · {o.question}</a></p>)}
        <h3>关联文献 · {related.length}</h3>
        {related.map(({p,reasons})=><a className="related-item" key={p.id} href={'#graph/'+p.id} onClick={()=>setSearch('')}>
          {titleOf(p)}<small>{reasons.map(r=>r.type+' · '+r.text).join(' / ')}</small></a>)}
      </aside>
    </div>
  </div>
}
