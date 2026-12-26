import ReadingOverview from './ReadingOverview'
import { statuses } from './researchApi'
import type { Collection } from './Research'

type Counts = Record<string, number>
const total = (data:Counts) => Object.values(data).reduce((a,b)=>a+b,0)
const filter = (name:string, value:string) => '#library?' + new URLSearchParams({[name]:value})
const ordered = (data:Counts) => Object.entries(data).sort((a,b)=>b[1]-a[1])

function Bars({data, field}: {data:Counts; field?:string}) {
  const rows = ordered(data)
  return <div className="rank-bars">
    {!rows.length && <p className="muted">暂无记录</p>}
    {rows.map(([key,count])=>{
      const row = <><span>{field ? key : statuses[key]}</span><i><b style={{width:100*count/rows[0][1]+'%'}}/></i><strong>{count}</strong></>
      return field ? <a key={key} href={filter(field,key)}>{row}</a> : <div key={key}>{row}</div>
    })}
  </div>
}

export default function Dashboard({items,summary}:Collection) {
  const {today,days,seconds,ideas,checks} = summary
  const years:Counts = Object.create(null), topics:Counts = Object.create(null)
  for (const p of items) {
    if (p.year) years[p.year] = (years[p.year]??0)+1
    for (const word of new Set(p.keywords.map(w=>w.trim()).filter(Boolean))) topics[word]=(topics[word]??0)+1
  }
  const words = ordered(topics).slice(0,20)
  const end = Date.parse(today)
  const dates = Array.from({length:182},(_,i)=>new Date(end-(181-i)*86400000).toISOString().slice(0,10))
  const months = Array.from({length:6},(_,i)=>new Date(Date.UTC(Number(today.slice(0,4)),Number(today.slice(5,7))-6+i,1)).toISOString().slice(0,7))
  const peak = Math.max(1,...months.map(month=>ideas[month]??0))
  const duration = seconds<60 ? seconds+' 秒' : Math.floor(seconds/3600)+' 小时 '+Math.floor(seconds%3600/60)+' 分'
  return <section className="research-board">
    <ReadingOverview active refresh={0} selectedDate="" selectedStatus=""
      onDate={day=>{location.hash=filter('read_on',day)}} onStatus={status=>{location.hash=filter('reading_status',status)}}/>
    <div className="board-grid">
      <section className="library-panel">
        <div className="collection-header"><h2>阅读日历</h2><span>近 26 周 · {Object.keys(days).length} 天</span></div>
        <div className="calendar" aria-label="阅读热力图">{dates.map(day=>{
          const count = days[day]??0, title = day+' 阅读 '+count+' 篇'
          return <a key={day} title={title} aria-label={title} data-level={Math.min(4,count)} href={filter('read_on',day)}/>
        })}</div>
        <div className="collection-header"><span>{dates[0]} 至 {today}</span><span>颜色越深，阅读篇数越多</span></div>
        <p>累计阅读 <strong>{duration}</strong></p>
        <small>从启用计时起统计前台阅读时长，连续 60 秒无操作暂停。</small>
      </section>
      <section className="library-panel">
        <div className="collection-header"><h2>Idea 新增趋势</h2><a href="#ideas">共 {total(ideas)} 个 ↗</a></div>
        <div className="idea-trend">{months.map(month=><div key={month} title={month}>
          <strong>{ideas[month]??0}</strong><i style={{height:100*(ideas[month]??0)/peak+'px'}}/>{month.slice(-2)} 月
        </div>)}</div>
        <small>按首次保存的月份统计，修订不重复计数。</small>
      </section>
      <section className="library-panel">
        <div className="collection-header"><h2>研究主题</h2><a href="#graph">探索图谱 ↗</a></div>
        <div className="topic-links">{words.map(([word,n])=><a key={word} href={filter('keyword',word)}
          style={{fontSize:12+8*n/words[0][1]}}>{word} · {n}</a>)}</div>
        {!words.length && <p className="muted">在工作台添加论文关键词后，这里会显示高频主题。</p>}
        <small>按关键词覆盖的文献篇数排列，最多显示 20 个。</small>
      </section>
      <section className="library-panel"><h2>发表年份</h2><Bars data={years} field="year"/>
        <small>已填写年份 {total(years)} / {items.length} 篇，点击年份查看文献。</small></section>
      <section className="library-panel"><h2>证据核验 · {total(checks)} 项</h2><Bars data={checks}/>
        <small>按各附件最新版笔记中的精读与写作条目统计。</small></section>
    </div>
  </section>
}
