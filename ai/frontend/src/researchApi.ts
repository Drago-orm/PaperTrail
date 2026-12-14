import { record, strings } from './libraryApi.ts'

export type Item = { id: string; field: string; content: string; content_type: string; verification_status: string; verification_reason: string;
  evidence_ids: string[]; quotes: { evidence_id: string; text: string }[] }
export type Note = { id: string; version: number; is_user_edited: boolean; source_mode: string; verification_run_id: string | null; items: Item[]; writing_items: Item[] }
type FlowNode = { role: string; status: string; cached: boolean; manual: boolean; pages: number[]; chars: number; version: number | null; error: string | null }
type Check = { item_id: string; status: string; reason: string }
type Round = { attempt: number; phase: string; items: Check[] }
export type Run = { cached: boolean; paperIdea: boolean; id: string; status: string; error: string | null; elapsed_ms: number | null;
  mode: string; stage: string; chars: number | null; pages: number[]; noteId: string | null;
  calls: number | null; usage: Record<string, unknown> | null; role: string;
  rounds: number | null; checks: Round[]; unresolved: number | null; usageComplete: boolean | null;
  nodes: FlowNode[]; canRetry: boolean; knownCalls: number | null; ideaId: string | null; conditions: { interest: string; resources: string } | null }
export const fields: Record<string, string> = { motivation: '动机', goal: '目标', method: '方法', dataset: '数据集',
  baseline: '基线', metric: '指标', ablation: '消融', result: '结果', limitation: '局限', conclusion: '结论', future_work: '未来工作',
  problem_introduction: '写作：问题引入', contribution_organization: '写作：贡献组织', method_explanation: '写作：方法说明',
  experiment_arrangement: '写作：实验安排', limitation_discussion: '写作：局限讨论' }
export const roles: Record<string, string> = { reading: '精读', writing: '写作分析', verification: '原文核查', idea: '待验证 Idea' }
export const kinds: Record<string, string> = { author_statement: '作者陈述', system_analysis: '系统判断', research_idea: '研究设想' }
export const statuses: Record<string, string> = { unchecked: '仍待核查', supported: '支持', partially_supported: '部分支持', unsupported: '不支持', not_reported: '本次范围未报告' }
export const origins: Record<string, string> = { live: '真实 API', replay: '样例回放（未调用模型）', unknown: '来源未知' }
export const stages: Record<string, string> = { queued: '排队', retrieving: '读取证据', calling_model: '调用模型',
  replaying: '加载固定回放', validating: '校验输出和引用', saved: '已保存新版本', failed: '失败',
  rereading: '重新读取原文', verifying: '逐条核查', revising: '定向返工一次', rereading_revision: '重新读取返工依据', rechecking: '复查问题条目',
  reading: '精读节点', writing: '写作分析节点', verification: '核查节点（含受控返工）', idea:'Idea 节点' }
export function item(value: unknown): value is Item {
  return record(value) && ['id','field','content','content_type','verification_status','verification_reason'].every(k => typeof value[k] === 'string')
    && strings(value.evidence_ids)
    && Array.isArray(value.quotes) && value.quotes.every(q => record(q) && typeof q.evidence_id === 'string' && typeof q.text === 'string')
}
export function note(value: unknown): value is Note {
  return record(value) && typeof value.id === 'string' && typeof value.version === 'number'
    && typeof value.is_user_edited === 'boolean' && typeof value.source_mode === 'string'
    && (value.verification_run_id === null || typeof value.verification_run_id === 'string')
    && Array.isArray(value.items) && value.items.every(item) && Array.isArray(value.writing_items) && value.writing_items.every(item)
}
export function parseNotes(value: unknown): Note[] {
  if (!Array.isArray(value) || !value.every(note)) throw new Error('笔记版本数据格式无效')
  return value
}
export function parseRun(value: unknown): Run {
  if (!record(value) || typeof value.id !== 'string' || typeof value.status !== 'string'
    || !['pending','running','succeeded','failed'].includes(value.status) || !record(value.input_scope)
    || !(value.error === null || typeof value.error === 'string')
    || !(value.elapsed_ms === null || typeof value.elapsed_ms === 'number')) throw new Error('任务状态格式无效')
  const scope = value.input_scope, output = record(value.output) ? value.output : {}
  if (typeof scope.mode !== 'string' || typeof scope.stage !== 'string') throw new Error('任务范围格式无效')
  const checks: Round[] = []
  const nodes: FlowNode[] = []
  if (output.nodes !== undefined) {
    if (!record(output.nodes)) throw new Error('流程节点格式无效')
    for (const [role, node] of Object.entries(output.nodes)) {
      if (!record(node) || typeof node.status !== 'string' || typeof node.cached !== 'boolean'
        || typeof node.context_chars !== 'number' || !Array.isArray(node.physical_pages)
        || !node.physical_pages.every(v => typeof v === 'number')) throw new Error('节点范围或状态格式无效')
      nodes.push({ role, status: node.status, cached: node.cached, manual: node.manual_preserved === true,
        pages: node.physical_pages, chars: node.context_chars, version: typeof node.input_note_version === 'number' ? node.input_note_version : null,
        error: typeof node.error === 'string' ? node.error : null })
    }
  }
  if (output.checks !== undefined) {
    if (!Array.isArray(output.checks)) throw new Error('核查记录格式无效')
    for (const round of output.checks) {
      if (!record(round) || typeof round.attempt !== 'number' || !Array.isArray(round.items)) throw new Error('核查轮次格式无效')
      const items: Check[] = []
      for (const entry of round.items) {
        if (!record(entry) || typeof entry.item_id !== 'string' || typeof entry.status !== 'string' || typeof entry.reason !== 'string') throw new Error('逐条核查记录格式无效')
        items.push({ item_id: entry.item_id, status: entry.status, reason: entry.reason })
      }
      checks.push({ attempt: round.attempt, phase: typeof round.phase === 'string' ? round.phase : 'unknown', items })
    }
  }
  const retriedReading = scope.role === 'reading' && scope.mode === 'live'
    && typeof output.api_calls === 'number' && output.api_calls > 1
  return { cached: output.cached === true, paperIdea: scope.paper_idea === true,
    id: value.id, status: value.status, error: value.error, elapsed_ms: value.elapsed_ms,
    mode: scope.mode, stage: scope.stage, chars: typeof scope.context_chars === 'number' ? scope.context_chars : null,
    pages: Array.isArray(scope.physical_pages) && scope.physical_pages.every(v => typeof v === 'number') ? scope.physical_pages : [],
    noteId: typeof output.note_id === 'string' ? output.note_id : null,
    calls: typeof output.api_calls === 'number' ? output.api_calls : null, usage: record(output.usage) ? output.usage : null,
    role: typeof scope.role === 'string' ? scope.role : 'reading', checks,
    rounds: typeof output.revision_rounds === 'number' ? output.revision_rounds : null,
    unresolved: Array.isArray(output.unresolved_item_ids) ? output.unresolved_item_ids.length : null,
    usageComplete: typeof output.usage_complete === 'boolean' ? output.usage_complete : retriedReading ? false : null, nodes,
    canRetry: scope.role === 'workflow' && scope.resume_count === 0,
    knownCalls: typeof output.known_api_calls === 'number' ? output.known_api_calls : null,
    ideaId: typeof output.idea_id==='string'?output.idea_id:null,
    conditions: record(scope.conditions) && typeof scope.conditions.interest === 'string' && typeof scope.conditions.resources === 'string'
      ? { interest: scope.conditions.interest, resources: scope.conditions.resources } : null }
}
