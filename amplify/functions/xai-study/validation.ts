/**
 * Pure validation for generated questions, answer-key audits and written
 * grading. No network calls — unit-tested in validation.test.ts.
 */
import {
  normalizeAnswerText,
  normalizeEvidenceText,
  quoteGroundedInContext,
  resolveCorrectIndex,
  resolveTrueFalseIndex,
  splitRubric,
} from '../../../shared/grading.ts'

export type QuestionType = 'multiple_choice' | 'written' | 'true_false'

export type ValidatedQuestion = {
  id: string
  type: QuestionType
  stem: string
  options?: string[]
  /** 0-based index of the key (MC / TF). */
  correctIndex?: number
  /** Key option text (display; always equals options[correctIndex]). */
  correctAnswer?: string
  /** Written: rubric text (bulleted) and the points it is graded on. */
  rubric?: string
  rubricPoints?: string[]
  explanation?: string
  /** Verbatim course-text span that supports the key / rubric. */
  evidenceQuote: string
}

export type DroppedQuestion = { index: number; reason: string }

function asType(raw: unknown): QuestionType | null {
  const t = String(raw ?? '').trim().toLowerCase()
  if (t === 'multiple_choice' || t === 'mc' || t === 'multiple choice') return 'multiple_choice'
  if (t === 'true_false' || t === 'true/false' || t === 'tf') return 'true_false'
  if (t === 'written' || t === 'short_answer' || t === 'short answer') return 'written'
  return null
}

/** Strip "A) " / "B. " prefixes only when every option carries them in order. */
export function stripOptionLetters(options: string[]): string[] {
  const re = /^\s*\(?([A-Ha-h])[.)]\s+/
  const allLettered = options.every((o, i) => {
    const m = o.match(re)
    return m && m[1].toUpperCase().charCodeAt(0) - 65 === i
  })
  return allLettered ? options.map((o) => o.replace(re, '').trim()) : options
}

function evidenceCandidates(item: Record<string, unknown>): string[] {
  const out: unknown[] = []
  for (const value of [item.evidenceQuote, item.evidence, item.evidenceQuotes, item.quotes]) {
    if (Array.isArray(value)) out.push(...value)
    else out.push(value)
  }
  return out
    .filter((q): q is string => typeof q === 'string')
    .map((q) => q.trim())
    .filter(Boolean)
}

export function validateGeneratedQuestions(
  raw: unknown,
  opts: { context: string; courseFormat: boolean; maxCount: number },
): { questions: ValidatedQuestion[]; dropped: DroppedQuestion[] } {
  if (!Array.isArray(raw)) {
    return { questions: [], dropped: [{ index: -1, reason: 'model JSON missing questions array' }] }
  }
  const normalizedContext = normalizeEvidenceText(opts.context)
  const questions: ValidatedQuestion[] = []
  const dropped: DroppedQuestion[] = []
  const seenStems = new Set<string>()

  raw.forEach((value, index) => {
    if (questions.length >= opts.maxCount) return
    const drop = (reason: string) => dropped.push({ index, reason })
    if (!value || typeof value !== 'object') return drop('not an object')
    const item = value as Record<string, unknown>

    const type = asType(item.type)
    if (!type) return drop(`unsupported type "${String(item.type)}"`)
    if (opts.courseFormat && type !== 'multiple_choice') return drop('course format allows MC only')

    const stem = String(item.stem ?? item.question ?? '').trim()
    if (stem.length < 10) return drop('missing stem')
    const stemKey = normalizeAnswerText(stem)
    if (seenStems.has(stemKey)) return drop('duplicate question')

    const evidence = evidenceCandidates(item).find((q) => quoteGroundedInContext(q, normalizedContext))
    if (!evidence) return drop('evidence quote not found verbatim in course text')

    const explanation =
      typeof item.explanation === 'string' && item.explanation.trim()
        ? item.explanation.trim()
        : undefined

    const base = { id: `q${questions.length + 1}`, type, stem, explanation, evidenceQuote: evidence }

    if (type === 'multiple_choice') {
      const rawOptions = Array.isArray(item.options)
        ? item.options.map((o) => String(o ?? '').trim())
        : []
      const options = stripOptionLetters(rawOptions)
      if (options.length !== 4 || options.some((o) => !o)) return drop('MC needs exactly 4 options')
      if (new Set(options.map(normalizeAnswerText)).size !== 4) return drop('duplicate options')
      const key = resolveCorrectIndex(
        { correctAnswer: item.correctAnswer ?? item.answer, correctIndex: item.correctIndex },
        options,
      )
      if (!key.ok) return drop(`answer key rejected: ${key.reason}`)
      seenStems.add(stemKey)
      questions.push({ ...base, options, correctIndex: key.index, correctAnswer: options[key.index] })
      return
    }

    if (type === 'true_false') {
      const idx = resolveTrueFalseIndex({
        correctAnswer: item.correctAnswer ?? item.answer,
        correctIndex: item.correctIndex,
      })
      if (idx < 0) return drop('true/false key is not clearly True or False')
      const options = ['True', 'False']
      seenStems.add(stemKey)
      questions.push({ ...base, options, correctIndex: idx, correctAnswer: options[idx] })
      return
    }

    const pointsRaw = Array.isArray(item.rubricPoints)
      ? item.rubricPoints.map((p) => String(p ?? '').trim()).filter((p) => p.length >= 3)
      : []
    const rubricPoints = (
      pointsRaw.length > 0 ? pointsRaw : splitRubric(String(item.rubric ?? item.correctAnswer ?? ''))
    ).slice(0, 6)
    if (rubricPoints.length === 0 || rubricPoints.join(' ').length < 15) {
      return drop('written question needs rubric key points')
    }
    seenStems.add(stemKey)
    questions.push({
      ...base,
      rubricPoints,
      rubric: rubricPoints.map((p) => `- ${p}`).join('\n'),
    })
  })

  return { questions, dropped }
}

/* ------------------------------------------------------------------ */
/* Independent answer-key audit                                        */
/* ------------------------------------------------------------------ */

export type AuditItem = { id: string; options: string[]; correctIndex: number }

export type AuditResult = {
  id: string
  verified: boolean
  auditorIndex: number | null
  reason: string
}

const AUDIT_LETTER_RE = /^\s*\(?([A-Ha-h])\)?[.):]?\s*$/

/** Compare blind auditor picks to the keys. Anything unclear fails closed. */
export function compareAudit(items: AuditItem[], rawAnswers: unknown): AuditResult[] {
  const byId = new Map<string, Record<string, unknown>>()
  if (Array.isArray(rawAnswers)) {
    for (const a of rawAnswers) {
      if (a && typeof a === 'object') {
        const row = a as Record<string, unknown>
        const id = String(row.id ?? '').trim()
        if (id && !byId.has(id)) byId.set(id, row)
      }
    }
  }
  return items.map((item) => {
    const row = byId.get(item.id)
    if (!row) return { id: item.id, verified: false, auditorIndex: null, reason: 'auditor skipped item' }
    const choice = row.choice ?? row.answer
    let idx: number | null = null
    if (typeof choice === 'string') {
      const m = choice.match(AUDIT_LETTER_RE)
      if (m) {
        const n = m[1].toUpperCase().charCodeAt(0) - 65
        idx = n >= 0 && n < item.options.length ? n : null
      }
    }
    const reason = String(row.reason ?? '').trim().slice(0, 240)
    if (idx === null) {
      return { id: item.id, verified: false, auditorIndex: null, reason: reason || 'material does not support a single answer' }
    }
    return {
      id: item.id,
      verified: idx === item.correctIndex,
      auditorIndex: idx,
      reason: idx === item.correctIndex ? reason : `auditor chose ${String.fromCharCode(65 + idx)}: ${reason}`,
    }
  })
}

/* ------------------------------------------------------------------ */
/* Written grading                                                     */
/* ------------------------------------------------------------------ */

export type WrittenItem = {
  id: string
  stem: string
  points: string[]
  answer: string
}

export type WrittenGrade = {
  id: string
  score: number
  feedback: string
  pointsMet: string[]
  pointsPartial: string[]
  pointsMissed: string[]
  criticalError: boolean
}

const MAX_ANSWER_CHARS = 3000

export function parseWrittenItems(raw: unknown): WrittenItem[] {
  if (!Array.isArray(raw)) throw new Error('itemsJson must be a JSON array')
  const seen = new Set<string>()
  const items: WrittenItem[] = []
  for (const value of raw.slice(0, 30)) {
    if (!value || typeof value !== 'object') continue
    const row = value as Record<string, unknown>
    const id = String(row.id ?? '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const pointsRaw = Array.isArray(row.rubricPoints)
      ? row.rubricPoints.map((p) => String(p ?? '').trim()).filter((p) => p.length >= 3)
      : []
    const points = (pointsRaw.length ? pointsRaw : splitRubric(String(row.rubric ?? ''))).slice(0, 8)
    items.push({
      id,
      stem: String(row.stem ?? '').trim().slice(0, 1500),
      points: points.map((p) => p.slice(0, 400)),
      answer: String(row.answer ?? '').trim().slice(0, MAX_ANSWER_CHARS),
    })
  }
  if (items.length === 0) throw new Error('No gradable items supplied')
  return items
}

/** Escape so student text cannot close or forge prompt tags. */
export function escapeForPrompt(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function blankGrade(item: WrittenItem): WrittenGrade {
  return {
    id: item.id,
    score: 0,
    feedback: 'No answer submitted.',
    pointsMet: [],
    pointsPartial: [],
    pointsMissed: item.points,
    criticalError: false,
  }
}

/**
 * Score = (met + 0.5 × partial) / points × 100, capped at 50 on a critical
 * clinical error. Returns null when the model's verdicts are incomplete.
 */
export function gradeFromVerdicts(item: WrittenItem, raw: Record<string, unknown>): WrittenGrade | null {
  const n = item.points.length
  const verdicts = new Array<string | null>(n).fill(null)
  if (Array.isArray(raw.points)) {
    for (const p of raw.points) {
      if (!p || typeof p !== 'object') continue
      const row = p as Record<string, unknown>
      const k = Number(row.n ?? row.point ?? row.index)
      const v = String(row.verdict ?? row.status ?? '').trim().toLowerCase()
      if (Number.isInteger(k) && k >= 1 && k <= n && ['met', 'partial', 'missed'].includes(v)) {
        verdicts[k - 1] = v
      }
    }
  }
  if (n === 0 || verdicts.some((v) => v === null)) return null
  const met = item.points.filter((_, i) => verdicts[i] === 'met')
  const partial = item.points.filter((_, i) => verdicts[i] === 'partial')
  const missed = item.points.filter((_, i) => verdicts[i] === 'missed')
  const criticalError = raw.criticalError === true
  let score = Math.round(((met.length + 0.5 * partial.length) / n) * 100)
  if (criticalError) score = Math.min(score, 50)
  const feedback = String(raw.feedback ?? '').trim().slice(0, 800)
  return {
    id: item.id,
    score,
    feedback: feedback || (missed.length ? `Missed: ${missed.join('; ')}` : 'All key points addressed.'),
    pointsMet: met,
    pointsPartial: partial,
    pointsMissed: missed,
    criticalError,
  }
}
