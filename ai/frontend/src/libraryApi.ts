export type Document = { id: string; paper_id: string; version: number; original_name: string; parse_status: string; sha256: string }
export type Paper = {
  id: string; title: string; authors: string[]; abstract: string; keywords: string[]; tags: string[];
  reading_status: string; removed: boolean; documents: Document[]
  doi: string; year: number | null; identifiers: Record<string,string[]>
}
// The Idea and comparison editors stay mounted while the library is open.
export const paperDeleted = 'papertrail:paper-deleted'
export function onPaperDeleted(update: (paperId: string, documents: Set<string>) => void) {
  const deleted = (event: Event) => {
    const paper = (event as CustomEvent<Paper>).detail
    update(paper.id, new Set(paper.documents.map(doc => doc.id)))
  }
  window.addEventListener(paperDeleted, deleted)
  return () => window.removeEventListener(paperDeleted, deleted)
}
export type Evidence = {
  id: string; physical_page: number; text: string; bbox: number[]; page_width: number; page_height: number
}
export const metadataFields = ['title', 'authors', 'keywords', 'abstract'] as const
export type MetadataField = typeof metadataFields[number]
type MetadataCandidate = { values: string[]; source: 'embedded' | 'first_page' | 'ai'; status: 'ready' | 'review'; evidence?: string | null }
export type MetadataPreview = { candidates: Partial<Record<MetadataField, MetadataCandidate[]>>; error: string | null }
export type Result = { document: Document; reused: boolean; evidence: Evidence[]; report: {
  status: string; page_count: number | null; extracted_pages: number[]; warnings: string[]; error: string | null
  metadata_candidates: Record<string, string | null>
  metadata: MetadataPreview
} }
export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
export function identifiers(value:unknown):value is Record<string,string[]> {
  return record(value)&&Object.values(value).every(strings)
}
export const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(v => typeof v === 'string')
export function isDocument(value: unknown): value is Document {
  return record(value) && typeof value.id === 'string' && typeof value.version === 'number'
    && typeof value.paper_id === 'string' && typeof value.sha256 === 'string'
    && typeof value.original_name === 'string' && typeof value.parse_status === 'string'
}
function paper(value: unknown): value is Paper {
  return record(value) && typeof value.id === 'string' && typeof value.title === 'string'
    && typeof value.abstract === 'string' && strings(value.authors) && strings(value.keywords) && strings(value.tags)
    && typeof value.reading_status === 'string' && typeof value.removed === 'boolean'
    && typeof value.doi === 'string' && (value.year === null || typeof value.year === 'number' && Number.isInteger(value.year))
    && identifiers(value.identifiers)
    && Array.isArray(value.documents) && value.documents.every(isDocument)
}
function evidence(value: unknown): value is Evidence {
  return record(value) && typeof value.id === 'string' && typeof value.physical_page === 'number'
    && typeof value.text === 'string' && Array.isArray(value.bbox) && value.bbox.length === 4
    && value.bbox.every(v => typeof v === 'number' && Number.isFinite(v))
    && typeof value.page_width === 'number' && typeof value.page_height === 'number'
}
class HttpError extends Error {
  readonly status: number
  constructor(status: number, message = `请求失败 HTTP ${status}`) {
    super(message)
    this.status = status
  }
}

export async function request(url: string, options?: RequestInit): Promise<unknown> {
  const response = await fetch(url, options)
  const data: unknown = await response.json().catch((error: unknown) => {
    if (!response.ok && error instanceof SyntaxError) throw new HttpError(response.status)
    throw error
  })
  if (!response.ok) {
    if (record(data) && typeof data.detail === 'string') throw new HttpError(response.status, data.detail)
    if (record(data) && Array.isArray(data.detail)) {
      const issues = data.detail.filter(record).filter(value=>typeof value.msg==='string' && Array.isArray(value.loc))
        .slice(0,8).map(value=>`${(value.loc as unknown[]).join('.')}: ${String(value.msg)}`)
      if (issues.length) throw new HttpError(response.status, issues.join('；'))
    }
    throw new HttpError(response.status)
  }
  return data
}
export async function requestMetadata(path: string, options?: RequestInit): Promise<MetadataPreview> {
  try {
    return metadataPreview(await request(path, options))
  } catch (error) {
    if (error instanceof HttpError) {
      if (error.status === 404 && (error.message === 'Not Found' || error.message === '请求失败 HTTP 404')) {
        throw new HttpError(404, 'PDF 元数据接口未加载（HTTP 404）。请检查代理端口并重启当前仓库的后端。')
      }
      if ([500, 502, 503, 504].includes(error.status) && error.message === `请求失败 HTTP ${error.status}`) {
        throw new HttpError(error.status, `PDF 元数据接口暂不可用（HTTP ${error.status}），请检查 Vite 后端代理。`)
      }
    }
    throw error
  }
}
export const lines = (value: string) => value.split('\n').map(v => v.trim()).filter(Boolean)

export function post(url: string, body?: unknown, signal?: AbortSignal) {
  return request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal })
}

export async function getPaper(id: string, signal?: AbortSignal): Promise<Paper> {
  const value = await request('/api/papers/' + encodeURIComponent(id), { signal })
  if (!paper(value)) throw Error('文献数据格式无效')
  return value
}

export async function papers(query: string, signal?: AbortSignal): Promise<Paper[]> {
  const data = await request('/api/papers?' + query, { signal })
  if (!Array.isArray(data)) throw new Error('文献列表格式无效')
  // Older running backends predate imported identifiers; absence means none recorded.
  const items = data.map(value => record(value) && !('identifiers' in value)
    ? { ...value, identifiers: {} } : value)
  if (!items.every(paper)) throw new Error('文献列表格式无效')
  return items
}
export function result(data: unknown): Result {
  if (!record(data) || !isDocument(data.document) || typeof data.reused !== 'boolean' || !Array.isArray(data.evidence) || !data.evidence.every(evidence)
    || !record(data.report) || typeof data.report.status !== 'string' || !strings(data.report.warnings)
    || !(data.report.page_count === null || positivePage(data.report.page_count))
    || !Array.isArray(data.report.extracted_pages) || !data.report.extracted_pages.every(positivePage)
    || !(data.report.error === null || typeof data.report.error === 'string') || !record(data.report.metadata_candidates)
    || !Object.values(data.report.metadata_candidates).every(v => v === null || typeof v === 'string')) {
    throw new Error('解析报告格式无效')
  }
  const candidates: Record<string, string | null> = {}
  for (const [key, value] of Object.entries(data.report.metadata_candidates)) {
    if (value === null || typeof value === 'string') candidates[key] = value
  }
  return { document: data.document, reused: data.reused, evidence: data.evidence, report: {
    status: data.report.status, page_count: data.report.page_count, extracted_pages: data.report.extracted_pages,
    warnings: data.report.warnings, error: data.report.error, metadata_candidates: candidates,
    // Legacy reports omit metadata; optional candidates must not block PDF uploads.
    metadata: 'metadata' in data.report ? metadataPreview(data.report.metadata) : { candidates: {}, error: null },
  } }
}
function metadataCandidate(value: unknown): value is MetadataCandidate {
  return record(value) && strings(value.values) && value.values.length > 0 && value.values.every(text => !!text.trim())
    && (value.source === 'ai'
      ? value.status === 'review' && typeof value.evidence === 'string' && !!value.evidence.trim()
      : (value.source === 'embedded' || value.source === 'first_page')
        && (value.status === 'ready' || value.status === 'review')
        && (value.evidence == null || typeof value.evidence === 'string'))
}
export function metadataPreview(data: unknown): MetadataPreview {
  if (!record(data) || !record(data.candidates) || !(data.error === null || typeof data.error === 'string')) {
    throw new Error('PDF 元数据响应格式无效')
  }
  const candidates: MetadataPreview['candidates'] = {}
  for (const field of metadataFields) {
    const values = data.candidates[field]
    if (values === undefined) continue
    if (!Array.isArray(values) || !values.every(metadataCandidate)) throw new Error('PDF 元数据候选格式无效')
    candidates[field] = values
  }
  return { candidates, error: data.error }
}
function positivePage(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}
export const errorMessage = (error: unknown) => error instanceof Error ? error.message : '未知错误'

export const titleOf = (paper: Paper) => paper.title.trim() || paper.documents[0]?.original_name || '未命名文献'
export const readable = (paper: Paper) => paper.documents.some(doc => doc.parse_status === 'parsed')
