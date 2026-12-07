import type { Schema } from '../../amplify/data/resource'
import { dataClient } from '@/lib/amplifyData'
import { selectMaterialContext } from '@/lib/materialContext'
import type { TutorSource } from '@/lib/tutorSources'

export { chaptersFromScope, primaryChapterFromScope } from '../../shared/chapters.ts'

type Material = Schema['Material']['type']

export type RagSelection = {
  context: string
  usedSample: boolean
  matchedCount: number
  topics: string[]
  retrieval: 'semantic' | 'enhanced-lexical' | 'sample'
  /** True when context still looks like a table pointer without list body. */
  thinContext?: boolean
  /** Tagged sources for Tutor citation UI ([src-N] in context). */
  sources?: TutorSource[]
  /** Why semantic retrieval was not used (fallback paths only). */
  fallbackReason?: string
  /** Server index stats (semantic path only). */
  indexStats?: {
    indexChunks: number
    poolChunks: number
    indexGeneratedAt: string
    coveragePercent: number | null
  }
}

const TABLE_POINTER_RE = /refer to table\s*[\d.-]+/i
const LIST_PRESENT_RE =
  /manpower[\s\S]{0,200}training[\s\S]{0,200}communications/i

export function isThinCourseContext(context: string): boolean {
  if (!context.trim()) return true
  if (LIST_PRESENT_RE.test(context)) return false
  if (TABLE_POINTER_RE.test(context)) return true
  if (/15 required components/i.test(context) && !/manpower/i.test(context)) {
    return true
  }
  // Very short retrieved context is unlikely to ground a good answer.
  return context.replace(/\s+/g, ' ').trim().length < 400
}

type ServerRetrieval = {
  context?: string
  sources?: TutorSource[]
  topics?: string[]
  matchedCount?: number
  stats?: RagSelection['indexStats']
}

/**
 * Semantic retrieval over the full (100%-embedded) course pack, executed in
 * the xai-study Lambda against the S3 index. Falls back to keyword matching
 * over loaded materials if the server index is unavailable.
 */
export async function selectRagContext(
  materials: Material[],
  scope: string,
  maxChars = 20000,
): Promise<RagSelection> {
  const query = scope.trim() || 'paramedic course review'
  let fallbackReason = 'semantic retrieval unavailable'
  try {
    const { data, errors } = await dataClient.mutations.retrieveCourseContext({
      query,
      maxChars,
    })
    if (errors?.length) {
      throw new Error(errors.map((e) => e.message).join('; '))
    }
    const payload: ServerRetrieval =
      typeof data === 'string'
        ? (JSON.parse(data) as ServerRetrieval)
        : ((data ?? {}) as ServerRetrieval)
    const context = String(payload.context ?? '')
    if (context.trim()) {
      return {
        context,
        usedSample: false,
        matchedCount: Number(payload.matchedCount ?? payload.sources?.length ?? 0),
        topics: Array.isArray(payload.topics) ? payload.topics : [],
        retrieval: 'semantic',
        thinContext: isThinCourseContext(context),
        sources: Array.isArray(payload.sources) ? payload.sources : [],
        indexStats: payload.stats,
      }
    }
    fallbackReason = 'semantic retrieval returned no context'
  } catch (err) {
    fallbackReason =
      err instanceof Error ? err.message.slice(0, 200) : fallbackReason
  }

  const fallback = selectMaterialContext(materials, scope, maxChars)
  return {
    ...fallback,
    thinContext: isThinCourseContext(fallback.context),
    sources: fallback.sources,
    fallbackReason,
  }
}
