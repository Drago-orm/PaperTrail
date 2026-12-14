import { fields, roles, stages, statuses, type Item, type Note, type Run } from './researchApi'

export function ResearchInputs({ prefix, interest, resources, onInterest, onResources, disabled }: {
  prefix: string; interest: string; resources: string; disabled?: boolean
  onInterest: (value: string) => void; onResources: (value: string) => void
}) {
  return <div className="filters">
    <label>研究兴趣（选填）<input aria-label={prefix + '兴趣'} value={interest} maxLength={1000} disabled={disabled}
      onChange={e => onInterest(e.target.value)} /></label>
    <label>资源条件（选填）<input aria-label={prefix + '资源'} value={resources} maxLength={1000} disabled={disabled}
      onChange={e => onResources(e.target.value)} /></label>
  </div>
}

export function ArticleIdeaDescription() {
  return <p>优先读取结论、局限和未来工作，结合方法与结果核查依据，生成待验证的 Idea 草稿。点击后会向配置的模型服务发送最多 40 条、16000 字符的原文。</p>
}

const runLabels: Record<string, string> = { pending: '排队中', running: '进行中', succeeded: '已完成', failed: '失败' }
const taskLabels: Record<string, string> = { reading: '精读', workflow: '研读流程', verification: '原文核查', idea: 'Idea 生成' }

export function RunStatus({ job, versions = [], children }: {
  job: Run; versions?: Note[]; children?: React.ReactNode
}) {
  const label = job.paperIdea ? '从文章生成 Idea' : taskLabels[job.role] ?? job.role
  const itemFields = new Map(versions.flatMap(v => [...v.items, ...v.writing_items].map(i => [i.id, i.field] as const)))
  return <div className="run-status" role="status">
    <strong>{label} · {runLabels[job.status]}</strong>
    <p>{job.mode === 'replay' ? '样例回放（未调用模型）' : job.cached ? '复用已有结果，未调用模型' : '真实 API'}
      {' · '}{stages[job.stage] ?? job.stage}{job.elapsed_ms !== null && ' · ' + job.elapsed_ms + ' ms'}</p>
    {job.nodes.map(node => <details key={node.role} className={'run-node ' + node.status}>
      <summary>{roles[node.role] ?? node.role} · {runLabels[node.status] ?? node.status}
        {node.cached ? ' · 复用结果，未调用模型' : node.manual ? ' · 保留人工内容，未调用模型' : ''}</summary>
      <p>输入笔记 {node.version === null ? '无' : 'v' + node.version} · 原文物理页 {node.pages.join('、')}，{node.chars} 字符。</p>
      {node.error && <p className="error-message">{node.error}</p>}
    </details>)}
    <details><summary>输入范围与 API 用量</summary>
      <p>{job.chars === null ? '尚未读取原文' : job.role === 'idea' ? `来源原文共 ${job.chars} 字符，文件与页码见 Idea 来源` : `本次读取 ${job.chars} 字符，物理页 ${job.pages.join('、')}`}</p>
      {job.conditions && <p>研究兴趣为 {job.conditions.interest || '未提供'}，资源条件为 {job.conditions.resources || '未提供'}。</p>}
      {job.mode === 'replay' ? <p>未调用 API，无调用用量</p> : <>
        <p>任务累计请求 {job.calls ?? '未知'} 次 · 已返回用量 {job.usage ? JSON.stringify(job.usage) : '服务未报告，费用未知'}</p>
        {job.calls === null && job.knownCalls !== null && <p>已记录请求 {job.knownCalls} 次，中断时未返回的请求数未知。</p>}
        {job.usageComplete !== true && <p>失败或重试的用量可能缺失，费用未知。</p>}
      </>}
    </details>
    {(job.role === 'verification' || job.checks.length > 0) &&
      <p>定向返工 {job.rounds ?? 0} / 1 轮 · 待解决 {job.unresolved ?? '未知'} 项。请对照原文确认核查结果。</p>}
    {job.checks.map(round => <details key={round.attempt}>
      <summary>{round.phase === 'initial' ? '初查' : round.phase === 'recheck' ? '复查' : '核查'}记录（批次 {round.attempt}）</summary>
      {round.items.map(check => <p key={check.item_id}>{fields[itemFields.get(check.item_id) ?? ''] ?? '条目'} · {statuses[check.status] ?? check.status}　{check.reason}</p>)}
    </details>)}
    {job.error && <p role="alert" className="error-message">{job.error}</p>}
    {children}
  </div>
}

export function VerificationSummary({ entries, draft }: { entries: Item[]; draft: Record<string, string> }) {
  const groups = new Map<string, Item[]>()
  for (const entry of entries) {
    const status = (draft[entry.id] ?? entry.content) === entry.content ? entry.verification_status : 'unchecked'
    if (!groups.has(status)) groups.set(status, [])
    groups.get(status)!.push(entry)
  }
  if (!entries.length) return null
  return <div className="verification-summary">
    <h3>证据核查 · {entries.length} 项</h3>
    <div className="verification-bar" aria-hidden="true">
      {[...groups].map(([key, items]) => <span key={key} className={key} style={{ flex: items.length }}/>)}
    </div>
    {[...groups].map(([key, items]) => <button key={key} className={key}
      onClick={() => document.getElementById('note-' + items[0].id)?.focus()}>
      <i/>{statuses[key] ?? key} {items.length}
    </button>)}
  </div>
}
