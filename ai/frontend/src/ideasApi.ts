import { record } from './libraryApi'

export type Source = { note_id: string | null; item_id: string | null; paper_id: string; document_id: string;
  paper_title: string; removed: boolean; file_version: number; note_version: number | null;
  content: string | null; content_type: string | null; source_mode?: string | null; evidence_id?: string | null; warning?: string | null }
export const ideaFields = {
  question: { label: '研究问题', limit: 800 },
  hypothesis: { label: '待验证假设', limit: 1200 },
  derivation: { label: '来源推导', limit: 1500 },
  difference: { label: '与原作的拟议差异', limit: 1000 },
  innovation: { label: '创新点', limit: 1500 },
}
export type IdeaContent = Record<keyof typeof ideaFields, string>
export type Idea = IdeaContent & { id: string; root_id: string; version: number; is_user_edited: boolean;
  generation_run_id: string | null; status: string; sources: Source[] }

function source(value: unknown): value is Source {
  return record(value) && ['paper_id','document_id','paper_title'].every(k=>typeof value[k]==='string')
    && ['note_id','item_id','content','content_type'].every(k=>value[k]===null || typeof value[k]==='string')
    && typeof value.removed==='boolean' && typeof value.file_version==='number'
    && (value.note_version===null || typeof value.note_version==='number')
}
export function sources(value: unknown): Source[] {
  if (!Array.isArray(value) || !value.every(source)) throw new Error('来源数据格式无效')
  return value
}
export function idea(value: unknown): Idea {
  if (!record(value) || !['id','root_id','status',...Object.keys(ideaFields)].every(k=>typeof value[k]==='string')
    || typeof value.version!=='number' || typeof value.is_user_edited!=='boolean'
    || !(value.generation_run_id===null || typeof value.generation_run_id==='string')) throw new Error('Idea数据格式无效，请确认后端已更新')
  return { id:String(value.id),root_id:String(value.root_id),version:value.version,is_user_edited:value.is_user_edited,
    generation_run_id:value.generation_run_id,question:String(value.question),hypothesis:String(value.hypothesis),derivation:String(value.derivation),
    difference:String(value.difference),innovation:String(value.innovation),status:String(value.status),sources:sources(value.sources) }
}
export function ideas(value: unknown): Idea[] {
  if (!Array.isArray(value)) throw new Error('Idea列表格式无效')
  return value.map(idea)
}
export const sourceKey = (source: Source) => `${source.note_id}:${source.item_id}`
