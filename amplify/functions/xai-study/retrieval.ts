/**
 * Server-side semantic retrieval over the full course pack.
 *
 * The index is built by scripts/build-rag-index.mjs from 100% of
 * course-context/by-chapter (coverage-verified) and uploaded to
 * s3://$RAG_BUCKET/$RAG_INDEX_PREFIX:
 *   manifest.json   { version, model, dims, count, chunksKey, vectorsKey, generatedAt, coverage }
 *   <stamp>/chunks.json   [{ k, c, s, t, a, b }]  (chunkKey, chapter, source, text, charStart, charEnd)
 *   <stamp>/vectors.f32   Float32 little-endian, count * dims (Titan v2, normalized)
 */
import { chaptersFromScope } from '../../../shared/chapters.ts'

export type IndexChunk = {
  k: string
  c: string
  s: string
  t: string
  a: number
  b: number
}

export type RagManifest = {
  version: number
  model: string
  dims: number
  count: number
  chunksKey: string
  vectorsKey: string
  generatedAt: string
  coverage?: { files: number; chars: number; coveredChars: number; percent: number }
}

export type RagIndex = {
  manifest: RagManifest
  chunks: IndexChunk[]
  vectors: Float32Array
  norms: Float32Array
}

export type CourseSource = {
  id: string
  kind: 'course'
  label: string
  detail: string
  excerpt: string
  href: string
}

export type RetrievalResult = {
  context: string
  sources: CourseSource[]
  topics: string[]
  matchedCount: number
  retrieval: 'semantic'
  chapters: string[]
  stats: {
    indexChunks: number
    poolChunks: number
    indexGeneratedAt: string
    coveragePercent: number | null
  }
}

const STOP = new Set([
  'that', 'this', 'with', 'from', 'have', 'what', 'when', 'where', 'which',
  'about', 'into', 'your', 'their', 'them', 'then', 'than', 'also', 'only',
  'some', 'such', 'chapter', 'chapters', 'exam', 'test', 'study', 'topic',
  'topics', 'questions', 'question', 'practice', 'quiz', 'review', 'and',
  'the', 'for', 'are', 'how', 'why', 'does',
])

export function tokenizeQuery(scope: string): string[] {
  return [
    ...new Set(
      scope
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length > 2 && !STOP.has(t) && !/^\d+$/.test(t)),
    ),
  ]
}

/** Bounded keyword bonus (0 – 0.25) so lexical hits refine, not dominate. */
export function lexicalBonus(text: string, terms: string[]): number {
  if (terms.length === 0) return 0
  const lower = text.toLowerCase()
  let score = 0
  for (const term of terms) {
    let idx = 0
    let hits = 0
    while (hits < 4) {
      const found = lower.indexOf(term, idx)
      if (found < 0) break
      hits += 1
      idx = found + term.length
    }
    score += hits * (term.length > 5 ? 3 : 2)
  }
  return Math.min(0.25, score / 60)
}

function dot(vectors: Float32Array, dims: number, row: number, query: Float32Array): number {
  let sum = 0
  const base = row * dims
  for (let i = 0; i < dims; i += 1) sum += vectors[base + i] * query[i]
  return sum
}

export function computeNorms(vectors: Float32Array, dims: number, count: number): Float32Array {
  const norms = new Float32Array(count)
  for (let r = 0; r < count; r += 1) {
    let s = 0
    const base = r * dims
    for (let i = 0; i < dims; i += 1) s += vectors[base + i] * vectors[base + i]
    norms[r] = Math.sqrt(s)
  }
  return norms
}

type Ranked = { row: number; score: number }

export type RankOptions = { chapters: Set<string> | null }

/**
 * Rank every chunk in scope. When chapters are named, chunks from those
 * chapters form the primary pool and chapter "0" course extras form a
 * secondary pool (both returned, ranked separately).
 */
export function rankChunks(
  index: RagIndex,
  queryVec: number[],
  scope: string,
  opts: RankOptions,
): { primary: Ranked[]; extras: Ranked[]; poolSize: number } {
  const { dims } = index.manifest
  const q = new Float32Array(dims)
  let qn = 0
  for (let i = 0; i < dims; i += 1) {
    q[i] = queryVec[i] ?? 0
    qn += q[i] * q[i]
  }
  qn = Math.sqrt(qn) || 1
  const terms = tokenizeQuery(scope)
  const primary: Ranked[] = []
  const extras: Ranked[] = []

  for (let row = 0; row < index.chunks.length; row += 1) {
    const chunk = index.chunks[row]
    const inChapter = opts.chapters ? opts.chapters.has(chunk.c) : true
    const isExtra = opts.chapters ? chunk.c === '0' : false
    if (!inChapter && !isExtra) continue
    const n = index.norms[row] || 1
    const semantic = dot(index.vectors, dims, row, q) / (n * qn)
    const score = semantic + lexicalBonus(chunk.t, terms)
    ;(isExtra ? extras : primary).push({ row, score })
  }
  primary.sort((a, b) => b.score - a.score)
  extras.sort((a, b) => b.score - a.score)
  return { primary, extras, poolSize: primary.length + extras.length }
}

type Block = {
  source: string
  chapter: string
  a: number
  b: number
  text: string
  score: number
}

/** Merge overlapping/adjacent chunks of the same source into blocks. */
export function mergeIntoBlocks(index: RagIndex, picked: Ranked[]): Block[] {
  const bySource = new Map<string, Ranked[]>()
  for (const p of picked) {
    const s = index.chunks[p.row].s
    if (!bySource.has(s)) bySource.set(s, [])
    bySource.get(s)!.push(p)
  }
  const blocks: Block[] = []
  for (const [source, list] of bySource) {
    list.sort((x, y) => index.chunks[x.row].a - index.chunks[y.row].a)
    let cur: Block | null = null
    for (const p of list) {
      const ch = index.chunks[p.row]
      if (cur && ch.a <= cur.b) {
        if (ch.b > cur.b) {
          cur.text += ch.t.slice(cur.b - ch.a)
          cur.b = ch.b
        }
        cur.score = Math.max(cur.score, p.score)
      } else {
        if (cur) blocks.push(cur)
        cur = { source, chapter: ch.c, a: ch.a, b: ch.b, text: ch.t, score: p.score }
      }
    }
    if (cur) blocks.push(cur)
  }
  blocks.sort((x, y) => y.score - x.score)
  return blocks
}

function chapterLabel(chapter: string): string {
  return chapter === '0' ? 'Course extras' : `Chapter ${chapter}`
}

/** Pick ranked chunks until their (pre-merge) size covers the char budget. */
function takeForBudget(index: RagIndex, ranked: Ranked[], budget: number): Ranked[] {
  const out: Ranked[] = []
  let size = 0
  for (const r of ranked) {
    if (size >= budget * 1.25) break
    out.push(r)
    size += index.chunks[r.row].t.length
  }
  return out
}

export function assembleContext(
  index: RagIndex,
  ranked: { primary: Ranked[]; extras: Ranked[]; poolSize: number },
  opts: { maxChars: number; chapters: Set<string> | null },
): RetrievalResult {
  const { maxChars, chapters } = opts
  const extrasShare = chapters ? 0.25 : 0
  const primaryBudget = Math.floor(maxChars * (1 - extrasShare))
  const primaryBlocks = mergeIntoBlocks(index, takeForBudget(index, ranked.primary, maxChars))
  const extraBlocks = extrasShare
    ? mergeIntoBlocks(index, takeForBudget(index, ranked.extras, maxChars * extrasShare))
    : []

  const parts: string[] = []
  const sources: CourseSource[] = []
  const topics = new Set<string>()
  let total = 0
  let n = 1

  const emit = (block: Block, budget: number): boolean => {
    const id = `src-${n}`
    const label = chapterLabel(block.chapter)
    const header = `[${id}] Source: ${block.source} (${label}, chars ${block.a}–${block.b})\n`
    const remaining = budget - total - header.length
    if (remaining < 200) return false
    const body = block.text.slice(0, remaining)
    parts.push(header + body)
    sources.push({
      id,
      kind: 'course',
      label: `${block.source} (${label})`,
      detail: label,
      excerpt: body.slice(0, 500),
      href: `/materials?file=${encodeURIComponent(block.source)}`,
    })
    topics.add(label)
    total += header.length + body.length + 7
    n += 1
    return true
  }

  const usedPrimary = new Set<Block>()
  for (const block of primaryBlocks) {
    if (total >= primaryBudget) break
    if (emit(block, primaryBudget)) usedPrimary.add(block)
  }
  for (const block of extraBlocks) {
    if (total >= maxChars) break
    emit(block, maxChars)
  }
  for (const block of primaryBlocks) {
    if (total >= maxChars) break
    if (!usedPrimary.has(block)) emit(block, maxChars)
  }

  return {
    context: parts.join('\n\n---\n\n'),
    sources,
    topics: [...topics].slice(0, 12),
    matchedCount: sources.length,
    retrieval: 'semantic',
    chapters: chapters ? [...chapters].sort((a, b) => Number(a) - Number(b)) : [],
    stats: {
      indexChunks: index.chunks.length,
      poolChunks: ranked.poolSize,
      indexGeneratedAt: index.manifest.generatedAt,
      coveragePercent: index.manifest.coverage?.percent ?? null,
    },
  }
}

export function retrieveFromIndex(
  index: RagIndex,
  queryVec: number[],
  scope: string,
  maxChars: number,
): RetrievalResult {
  let chapters = chaptersFromScope(scope)
  if (chapters && !index.chunks.some((c) => chapters!.has(c.c))) {
    // Named chapters that are not in the index: search everything instead.
    chapters = null
  }
  const ranked = rankChunks(index, queryVec, scope, { chapters })
  return assembleContext(index, ranked, { maxChars, chapters })
}

/* ------------------------------------------------------------------ */
/* S3 loading with warm-container cache                               */
/* ------------------------------------------------------------------ */

const MANIFEST_TTL_MS = 5 * 60 * 1000
let cached: RagIndex | null = null
let cachedCheckedAt = 0
let inflight: Promise<RagIndex> | null = null

export function buildIndex(
  manifest: RagManifest,
  chunks: IndexChunk[],
  vectorBytes: Uint8Array,
): RagIndex {
  if (!Array.isArray(chunks) || chunks.length !== manifest.count) {
    throw new Error(`RAG index chunk count mismatch (${chunks?.length} vs ${manifest.count})`)
  }
  const expected = manifest.count * manifest.dims * 4
  if (vectorBytes.byteLength !== expected) {
    throw new Error(`RAG index vector size mismatch (${vectorBytes.byteLength} vs ${expected})`)
  }
  const copy = vectorBytes.slice().buffer
  const vectors = new Float32Array(copy)
  return {
    manifest,
    chunks,
    vectors,
    norms: computeNorms(vectors, manifest.dims, manifest.count),
  }
}

async function fetchIndex(previous: RagIndex | null): Promise<RagIndex> {
  const bucket = process.env.RAG_BUCKET
  const prefix = process.env.RAG_INDEX_PREFIX || 'rag-index/'
  if (!bucket) throw new Error('RAG_BUCKET is not configured on the server')

  const { S3Client, GetObjectCommand } = await import('@aws-sdk/client-s3')
  const s3 = new S3Client({})
  const getText = async (Key: string) => {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key }))
    if (!res.Body) throw new Error(`Empty S3 object ${Key}`)
    return res.Body.transformToString('utf-8')
  }
  const manifest = JSON.parse(await getText(`${prefix}manifest.json`)) as RagManifest
  if (previous && previous.manifest.generatedAt === manifest.generatedAt) {
    return previous
  }
  const expectedModel = process.env.EMBEDDING_MODEL || 'amazon.titan-embed-text-v2:0'
  if (manifest.model !== expectedModel) {
    throw new Error(
      `RAG index model ${manifest.model} does not match query model ${expectedModel}`,
    )
  }
  const [chunksText, vectorRes] = await Promise.all([
    getText(manifest.chunksKey),
    s3.send(new GetObjectCommand({ Bucket: bucket, Key: manifest.vectorsKey })),
  ])
  if (!vectorRes.Body) throw new Error('Empty RAG vector object')
  const bytes = await vectorRes.Body.transformToByteArray()
  return buildIndex(manifest, JSON.parse(chunksText) as IndexChunk[], bytes)
}

export async function loadRagIndex(): Promise<RagIndex> {
  const now = Date.now()
  if (cached && now - cachedCheckedAt < MANIFEST_TTL_MS) return cached
  if (!inflight) {
    inflight = fetchIndex(cached)
      .then((idx) => {
        cached = idx
        cachedCheckedAt = Date.now()
        return idx
      })
      .catch((err) => {
        // Keep serving a previously loaded index if a refresh fails.
        if (cached) {
          cachedCheckedAt = Date.now()
          return cached
        }
        throw err
      })
      .finally(() => {
        inflight = null
      })
  }
  return inflight
}
