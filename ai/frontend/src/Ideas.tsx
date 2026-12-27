import { useEffect, useRef, useState } from 'react'
import Reader from './Reader'
import { replaceHash } from './navigation'
import ExportActions from './ExportActions'
import PaperIdeaGenerator from './PaperIdeaGenerator'
import { errorMessage, onPaperDeleted, post, request, result, type Evidence } from './libraryApi'
import { useRun } from './useRun'
import { RunStatus } from './ResearchControls'
import { kinds, origins } from './researchApi'
import { idea, ideaFields, ideas, sources, type IdeaContent, sourceKey, type Idea, type Source } from './ideasApi'

const states: Record<string,string> = { draft:'草稿',confirmed:'用户已确认',testing:'验证中',archived:'已归档' }
const versionLabel = (value:Idea) => value.is_user_edited?'人工编辑':value.generation_run_id?'模型草稿':'来源未记录'
const fields = Object.keys(ideaFields) as (keyof IdeaContent)[]
const blank = (): IdeaContent => ({ question:'', hypothesis:'', derivation:'', difference:'', innovation:'' })

export default function Ideas({ targetId, active }: { targetId: string; active: boolean }) {
  const [list,setList] = useState<Idea[]>([]), [options,setOptions] = useState<Source[]>([])
  const [selected,setSelected] = useState<Idea|null>(null), [versions,setVersions] = useState<Idea[]>([])
  const [form,setForm] = useState<IdeaContent>(blank), [checked,setChecked] = useState<string[]>([])
  const [pinned,setPinned] = useState<Source[]>([])
  const [exportIds,setExportIds] = useState<string[]>([])
  const [status,setStatus] = useState('draft'), [q,setQ] = useState(''), [filter,setFilter] = useState('')
  const [error,setError] = useState(''), [notice,setNotice] = useState(''), [busy,setBusy] = useState(false)
  const [loading,setLoading] = useState(true), [refresh,setRefresh] = useState(0), [dirty,setDirty] = useState(false)
  const dirtyRef = useRef(false)
  const openSequence = useRef(0)
  const { job, running, submit, taskError } = useRun(next => {
    if (next.status !== 'succeeded') return
    setRefresh(v => v + 1)
    setNotice(next.cached ? '已复用已有草稿，未调用模型。人工版本保留。' : '新草稿已生成，原有 Idea 和人工修订保留。')
    if (next.ideaId && !dirtyRef.current) void open(next.ideaId, false)
  })
  const [reader,setReader] = useState<{source:Source; evidence:Evidence|null}|null>(null)
  const root = versions.find(value=>value.version===1)
  const pool = [...options,...(selected?.sources??[]),...pinned].filter((s,i,a)=>s.note_id && s.item_id && a.findIndex(v=>sourceKey(v)===sourceKey(s))===i)
  useEffect(()=>{dirtyRef.current=dirty},[dirty])
  useEffect(() => onPaperDeleted((_, documents) => {
    const removed = new Set(pinned.filter(s => documents.has(s.document_id)).map(sourceKey))
    setChecked(current => current.filter(key => !removed.has(key)))
    setPinned(current => current.filter(s => !documents.has(s.document_id)))
    setReader(current => current && documents.has(current.source.document_id) ? null : current)
  }), [pinned])
  useEffect(()=>{
    if(!active)return
    let alive=true;setLoading(true);setError('')
    void Promise.all([request('/api/ideas?'+new URLSearchParams({q,status:filter})),request('/api/idea-sources')]).then(([a,b])=>{
      const saved=ideas(a), available=sources(b);if(alive){setList(saved);setOptions(available)}
    }).catch(e=>{if(alive)setError(errorMessage(e))}).finally(()=>{if(alive)setLoading(false)})
    return()=>{alive=false}
  },[active,q,filter,refresh])
  function apply(value:Idea, history:Idea[]){
    setSelected(value);setVersions(history);setStatus(value.status)
    if (location.hash.split('/')[0] === '#ideas') replaceHash('#ideas/'+value.id)
    const {question, hypothesis, derivation, difference, innovation} = value
    setForm({question, hypothesis, derivation, difference, innovation})
    setChecked([...new Set(value.sources.filter(s=>s.note_id && s.item_id).map(sourceKey))]);setPinned(value.sources);setDirty(false);setReader(null)
  }
  async function open(id:string, confirm=true){
    if(confirm && dirtyRef.current && !window.confirm('切换Idea会放弃尚未保存的编辑，是否继续？'))return
    const sequence=++openSequence.current
    setError('');setBusy(true)
    try{const [a,b]=await Promise.all([request('/api/ideas/'+id),request('/api/ideas/'+id+'/versions')]);if(sequence===openSequence.current)apply(idea(a),ideas(b))}
    catch(e){if(sequence===openSequence.current)setError(errorMessage(e))}finally{if(sequence===openSequence.current)setBusy(false)}
  }
  useEffect(()=>{if(active && targetId && targetId!==selected?.id)void open(targetId)},[active,targetId])
  useEffect(()=>{
    if(!active || !selected)return
    let alive=true
    void request('/api/ideas/'+selected.id+'/versions').then(raw=>{
      if (!alive) return
      const history = ideas(raw)
      setVersions(history)
      setSelected(current => history.find(value => value.id === current?.id) ?? current)
    })
      .catch(e=>{if(alive)setError(errorMessage(e))})
    return()=>{alive=false}
  },[active,refresh,selected?.id])
  function chosen(){return pool.filter(value=>checked.includes(sourceKey(value))).map(value=>({note_id:value.note_id,item_id:value.item_id}))}
  function generate() {
    setError(''); setNotice('')
    return submit('/api/idea-runs', { sources: chosen() })
  }
  async function save(){
    setBusy(true);setError('')
    try{
      const draft = { ...form, sources: chosen() }
      const saved = idea(await post('/api/ideas', { draft, status, base_idea_id: selected?.id ?? null }))
      const history=ideas(await request('/api/ideas/'+saved.id+'/versions'));apply(saved,history);setRefresh(v=>v+1);setNotice('已保存为新的Idea版本。')
    }catch(e){setError(errorMessage(e))}finally{setBusy(false)}
  }
  async function locate(source:Source){
    setError('');setReader(null)
    try{
      const data=result(await request('/api/documents/'+source.document_id))
      const block=source.evidence_id?data.evidence.find(value=>value.id===source.evidence_id):null
      if(source.evidence_id && !block)throw new Error('来源证据已缺失，无法提供高亮')
      setReader({source,evidence:block?{...block}:null})
    }catch(e){setError(errorMessage(e))}
  }
  return <section className="library-panel library-body idea-library" aria-label="Idea库">
    <div className="idea-layout">
    <aside className="idea-list" aria-label="已存 Idea">
      <div className="collection-header">
        <h2>我的 Idea</h2>
        <button className="primary" disabled={busy} onClick={()=>{
          if (dirty && !window.confirm('放弃当前未保存编辑？')) return
          replaceHash('#ideas')
          setSelected(null); setVersions([]); setForm(blank()); setDirty(false); setStatus('draft')
          setPinned([]); setChecked([]); setReader(null); setError(''); setNotice('')
          document.getElementById('idea-question')?.focus()
        }}>新增 Idea</button>
      </div>
      <input type="search" aria-label="Idea筛选" placeholder="搜索研究问题或假设" value={q} onChange={e=>setQ(e.target.value)}/>
      <div className="idea-toolbar">
        <select aria-label="Idea状态筛选" value={filter} onChange={e=>setFilter(e.target.value)}><option value="">全部状态</option>{Object.entries(states).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select>
        <button onClick={()=>setRefresh(v=>v+1)}>刷新</button>
      </div>
      {loading?<p>正在读取 Idea…</p>:list.length===0?<p className="muted">暂无符合条件的 Idea。</p>:<ul className="paper-list">{list.map(value=><li key={value.id} aria-current={selected?.root_id===value.root_id || undefined}>
        <input type="checkbox" aria-label={'导出 Idea '+value.id} title="勾选后可批量导出" checked={exportIds.includes(value.id)}
          disabled={!exportIds.includes(value.id) && exportIds.length>=10} onChange={e=>setExportIds(ids=>e.target.checked?[...ids,value.id]:ids.filter(id=>id!==value.id))}/>
        <button disabled={busy} onClick={()=>void open(value.id)}>{value.question}<span>v{value.version} · {states[value.status]} · {versionLabel(value)}</span></button>
      </li>)}</ul>}
      {exportIds.length>0 && <>
        <ExportActions key={exportIds.join(',')} ideaIds={exportIds} disabled={dirty} />
        <button onClick={()=>setExportIds([])}>清空导出选择（{exportIds.length}）</button>
      </>}
    </aside>
    <section className="idea-editor" aria-label="Idea 编辑">
      <details className="idea-tools">
        <summary>从文献生成 Idea</summary>
        {active && <PaperIdeaGenerator onGenerated={() => setRefresh(v => v + 1)} />}
      </details>
      <div className="idea-toolbar">
        <h2>{selected?'编辑 Idea':'新增 Idea'}</h2>
        {selected && <select aria-label="Idea版本" value={selected.id} disabled={busy} onChange={e=>void open(e.target.value)}>
          {versions.map(v=><option key={v.id} value={v.id}>v{v.version} · {versionLabel(v)}</option>)}
        </select>}
        <select aria-label="Idea状态" disabled={busy} value={status} onChange={e=>{setStatus(e.target.value);setDirty(true)}}>
          {Object.entries(states).map(([k,v])=><option key={k} value={k}>{v}</option>)}
        </select>
      </div>
      {selected && <p className="muted">初始来源为{root?.generation_run_id?'模型生成':root?.is_user_edited?'人工新增':'未记录'}。修订后将保存为新版本。</p>}
      <form onSubmit={event=>{event.preventDefault();void save()}}>
        <div className="idea-fields">
          {fields.map(key=><label key={key}>{ideaFields[key].label}
            <textarea id={'idea-'+key} aria-label={ideaFields[key].label} disabled={busy} required maxLength={ideaFields[key].limit} value={form[key]}
              onChange={e=>{const text=e.target.value;setForm(current=>({...current,[key]:text}));setDirty(true)}}/>
          </label>)}
        </div>
        <div className="idea-toolbar">
          <p className="muted">{dirty ? '有未保存的编辑' : '创新点仍需查新和验证。'}</p>
          <button className="primary" type="submit" disabled={busy || !dirty || fields.some(key=>!form[key].trim())}>{selected?'保存新版本':'保存 Idea'}</button>
        </div>
      </form>
      {error && <p className="error-message" role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
      <details className="idea-tools">
        <summary>关联已核查的来源（选填，已选 {checked.length} 条）</summary>
    <h3>已支持的来源条目（最多6条／3个文件）</h3>
    {!pool.length && <p>暂无可用来源，请先完成原文核查；部分支持条目不作为生成依据。</p>}
    {pool.map(value=><label className="idea-source" key={sourceKey(value)}><input type="checkbox" aria-label={'来源 '+sourceKey(value)} checked={checked.includes(sourceKey(value))}
      disabled={busy || !checked.includes(sourceKey(value)) && checked.length>=6} onChange={e=>{setChecked(v=>e.target.checked?[...v,sourceKey(value)]:v.filter(k=>k!==sourceKey(value)));
        setPinned(v=>e.target.checked?[...v.filter(s=>sourceKey(s)!==sourceKey(value)),value]:v.filter(s=>sourceKey(s)!==sourceKey(value)));
        setDirty(!!selected || Object.values(form).some(v=>v!==''))}}/>
      {value.paper_title||'题目未提供'} · 文件v{value.file_version}／笔记v{value.note_version} · 初始精读{origins[value.source_mode??'']??'未记录'} · {kinds[value.content_type??'']??'类型未记录'}：{value.content}</label>)}
    <p>生成会将所选来源与原文发送到已配置模型，每次任务最多两次请求。已有人工版本保留；新结果为草稿。</p>
    <button disabled={busy || checked.length===0 || running} onClick={()=>void generate()}>根据来源生成 Idea（真实 API）</button>
      </details>
    {taskError && <p className="error-message" role="alert">{taskError}</p>}
    {job && <RunStatus job={job}>
      {job.ideaId && <button onClick={() => void open(job.ideaId ?? '')}>打开本次 Idea</button>}
    </RunStatus>}
    {selected && <ExportActions key={selected.id} ideaIds={[selected.id]} disabled={dirty} />}
    {selected && selected.sources.length > 0 && <><h3>本版本保存的来源</h3>{selected.sources.map((source,i)=><article key={i}><p>{source.paper_title||'题目未提供'} · 文件v{source.file_version}／笔记v{source.note_version??'未记录'}{source.removed?' · 文献已软移除，来源仍保留':''}</p>
      <p>初始精读来源：{origins[source.source_mode??'']??'未记录'}；{kinds[source.content_type??'']??'类型未记录'}：{source.content??'来源条目内容未记录'}</p>{source.warning && <p role="alert">{source.warning}</p>}
      <button onClick={()=>void locate(source)}>定位来源原文</button></article>)}</>}
    {reader && <><h3>来源原文 · 文件v{reader.source.file_version}／笔记v{reader.source.note_version??'未记录'}</h3><p>{reader.source.content??'未保存具体条目'}</p>
      <Reader key={reader.source.document_id} documentId={reader.source.document_id} selected={reader.evidence}/></>}
    </section>
    </div>
  </section>
}
