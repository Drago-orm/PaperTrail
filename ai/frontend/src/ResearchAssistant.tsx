import { useState } from 'react'
import { Conversation } from './ReadingAssistant'
import { post, readable, record, titleOf, type Paper } from './libraryApi'

const questions = ['这些论文的主要研究方法有哪些异同？', '哪些实验结果支持作者的结论？', '这些研究有哪些共同局限？']

export default function ResearchAssistant({items,active,targetId}: {items:Paper[]; active:boolean; targetId:string}) {
  const [scope,setScope] = useState('')
  const [search,setSearch] = useState('')
  if (active && scope !== targetId) setScope(targetId)
  const choices = scope ? scope.split(',') : []
  const available = items.filter(readable)
  const selected = available.filter(p=>choices.includes(p.id))
  const invalid = selected.length !== choices.length || choices.length > 6
  const papers = choices.length ? selected : available
  const signature = papers.flatMap(p=>p.documents.map(d=>d.id)).sort().join(',')
  const matches = available.filter(p=>[titleOf(p),...p.keywords,...p.authors].join(' ').toLowerCase().includes(search.trim().toLowerCase()))

  async function ask(query:object, signal:AbortSignal, searchOnly:boolean) {
    const data = await post('/api/research/questions',{...query,paper_ids:choices,search_only:searchOnly},signal)
    if (!record(data) || typeof data.answer!=='string' || !Array.isArray(data.sources)) throw Error('问答结果格式异常')
    const sources = data.sources.map((source:unknown)=>{
      if (!record(source) || typeof source.id!=='string' || typeof source.text!=='string' || typeof source.paper!=='number'
        || typeof source.physical_page!=='number' || typeof source.document_id!=='string') throw Error('引文格式异常')
      const paper = papers.find(p=>p.id===source.paper_id && p.documents.some(doc=>doc.id===source.document_id))
      if (!paper) throw Error('引文超出当前文献范围，请刷新后再试')
      const params = new URLSearchParams({doc:source.document_id, evidence:source.id})
      if (typeof source.end_id === 'string') params.set('end', source.end_id)
      return {id:source.id, text:source.text, physical_page:source.physical_page, title:source.paper+' · '+titleOf(paper),
        href:'#workbench/'+paper.id+'?'+params}
    })
    return {answer:data.answer,sources}
  }

  return <div className="global-layout library-body library-panel">
    <aside className="scope-list">
      <div className="collection-header"><h2>检索范围</h2><a href="#assistant">全库</a></div>
      <p className="muted">{choices.length ? '已选 '+choices.length+' / 6 篇' : '全部 '+available.length+' 篇可检索文献'} · 切换范围清空对话</p>
      <input type="search" placeholder="筛选文献、作者或关键词" aria-label="筛选可提问文献" value={search} onChange={e=>setSearch(e.target.value)}/>
      <div className="scope-options">
        {matches.map(p=><div key={p.id}>
          <label><input type="checkbox" checked={choices.includes(p.id)} disabled={choices.length>=6 && !choices.includes(p.id)}
            onChange={e=>{const next=e.target.checked?[...choices,p.id]:choices.filter(id=>id!==p.id)
              location.hash=next.length?'assistant/'+next.join(','):'assistant'}}/>{titleOf(p)}</label>
          <div><a href={'#workbench/'+p.id}>研读</a><a href={'#graph/'+p.id}>图谱</a></div>
        </div>)}
        {!matches.length && <p className="muted">暂无匹配的文字型 PDF。</p>}
      </div>
    </aside>
    <Conversation key={scope+':'+signature} global heading="全局文献问答" suggestions={questions}
      enabled={!invalid && papers.length>0} ask={ask}>
      {invalid ? <p role="alert">所选文献已不可用，请<a href="#assistant">重新选择</a>。</p>
        : !papers.length ? <p><a href="#library">导入含文字的 PDF</a> 后即可检索。</p>
        : <p className="muted">在{choices.length?'所选文献':'整个文献库'}中查找依据，每轮最多取 6 篇、16,000 字符。仅检索原文时不调用模型。</p>}
    </Conversation>
  </div>
}
