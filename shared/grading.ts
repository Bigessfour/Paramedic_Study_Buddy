/**
 * Single source of truth for objective answer keys and attempt scoring.
 * Shared by the SPA (results, history, export, flashcards, analytics) and
 * the xai-study Lambda (answer-key resolution during generation).
 *
 * Objective questions are keyed by option index. A student's answer is the
 * exact option text they clicked; it is mapped back to an index and compared.
 * There is no fuzzy/contains/letter-in-sentence matching anywhere.
 */

export type ObjectiveType = 'multiple_choice' | 'true_false'

export type GradableQuestion = {
  id: string
  type: string
  options?: string[]
  /** 0-based index into options (authoritative when present). */
  correctIndex?: number | null
  /** Option text of the key (display + legacy payloads). */
  correctAnswer?: string | null
}

export type WrittenGradeLike = {
  id: string
  score: number | null | undefined
}

export function isObjectiveType(type: string): type is ObjectiveType {
  return type === 'multiple_choice' || type === 'true_false'
}

/** Lowercase, unify quotes/dashes, strip punctuation, collapse whitespace. */
export function normalizeAnswerText(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‘’‛′]/g, "'")
    .replace(/[“”″]/g, '"')
    .replace(/[‐-―]/g, '-')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/** Index of the option whose normalized text equals value, or -1. */
export function indexOfOption(options: string[], value: string | null | undefined): number {
  if (value == null) return -1
  const target = normalizeAnswerText(String(value))
  if (!target) return -1
  return options.findIndex((opt) => normalizeAnswerText(opt) === target)
}

/** A bare letter key such as "C", "(c)", "C.", "Option C", "answer: c". */
const LETTER_ONLY_RE = /^\s*(?:(?:option|answer|choice)\s*[:-]?\s*)?\(?([a-z])\)?[.):]?\s*$/i
/** A lettered option echo such as "C) begin ventilations" or "c. text". */
const LETTER_PREFIX_RE = /^\s*\(?([a-z])[.)]\s+(.+)$/i

function letterIndex(letter: string, optionCount: number): number {
  const idx = letter.toUpperCase().charCodeAt(0) - 65
  return idx >= 0 && idx < optionCount ? idx : -1
}

function validIndex(value: unknown, optionCount: number): number {
  if (value === null || value === undefined || value === '') return -1
  const n = typeof value === 'number' ? value : Number(String(value).trim())
  return Number.isInteger(n) && n >= 0 && n < optionCount ? n : -1
}

export type KeyResolution =
  | { ok: true; index: number }
  | { ok: false; reason: string }

/**
 * Resolve a model-produced answer key to an option index, strictly.
 * - Exact (normalized) option text wins.
 * - A bare letter ("C", "Option C") or lettered echo ("C) text" whose text
 *   matches that option) is accepted.
 * - correctIndex (0-based) is accepted alone, but if both text and index are
 *   present they must agree; otherwise the key is rejected as ambiguous.
 */
export function resolveCorrectIndex(
  raw: { correctAnswer?: unknown; correctIndex?: unknown },
  options: string[],
): KeyResolution {
  const n = options.length
  if (n < 2) return { ok: false, reason: 'fewer than 2 options' }
  const text = raw.correctAnswer == null ? '' : String(raw.correctAnswer).trim()
  const fromIndex = validIndex(raw.correctIndex, n)

  let fromText = -1
  if (text) {
    fromText = indexOfOption(options, text)
    if (fromText < 0) {
      const letterOnly = text.match(LETTER_ONLY_RE)
      if (letterOnly) {
        fromText = letterIndex(letterOnly[1], n)
      } else {
        const prefixed = text.match(LETTER_PREFIX_RE)
        if (prefixed) {
          const idx = letterIndex(prefixed[1], n)
          if (idx >= 0 && normalizeAnswerText(options[idx]) === normalizeAnswerText(prefixed[2])) {
            fromText = idx
          }
        }
      }
    }
    if (fromText < 0 && fromIndex < 0) {
      return { ok: false, reason: 'correctAnswer does not match any option' }
    }
  }

  if (fromText >= 0 && fromIndex >= 0 && fromText !== fromIndex) {
    return { ok: false, reason: 'correctAnswer and correctIndex disagree' }
  }
  const index = fromText >= 0 ? fromText : fromIndex
  if (index < 0) return { ok: false, reason: 'missing answer key' }
  return { ok: true, index }
}

/** Strict true/false key parsing. Returns 0 (True), 1 (False) or -1. */
export function resolveTrueFalseIndex(raw: {
  correctAnswer?: unknown
  correctIndex?: unknown
}): number {
  if (raw.correctAnswer === true) return 0
  if (raw.correctAnswer === false) return 1
  const text = raw.correctAnswer == null ? '' : normalizeAnswerText(String(raw.correctAnswer))
  const fromText = text === 'true' || text === 't' ? 0 : text === 'false' || text === 'f' ? 1 : -1
  const fromIndex = validIndex(raw.correctIndex, 2)
  if (fromText >= 0 && fromIndex >= 0 && fromText !== fromIndex) return -1
  if (text && fromText < 0) return -1
  return fromText >= 0 ? fromText : fromIndex
}

/** The key's option index for a stored question, or -1 if unknown. */
export function expectedIndex(q: GradableQuestion): number {
  const options = q.options ?? []
  const idx = validIndex(q.correctIndex, options.length)
  if (idx >= 0) return idx
  return indexOfOption(options, q.correctAnswer ?? null)
}

/**
 * true/false = graded; null = cannot be graded (no usable key — only
 * possible for legacy attempts saved before keys were validated).
 */
export function isObjectiveCorrect(
  given: string | null | undefined,
  q: GradableQuestion,
): boolean | null {
  const options = q.options ?? []
  const key = expectedIndex(q)
  if (key < 0) return null
  const answer = (given ?? '').trim()
  if (!answer) return false
  return indexOfOption(options, answer) === key
}

/** Display text for the key. */
export function correctOptionText(q: GradableQuestion): string {
  const options = q.options ?? []
  const key = expectedIndex(q)
  if (key >= 0) return options[key]
  return String(q.correctAnswer ?? '').trim()
}

export type AttemptScore = {
  objectiveCorrect: number
  /** Objective questions with a usable key. */
  objectiveTotal: number
  /** Objective questions that could not be graded (legacy only). */
  objectiveUngradable: number
  writtenTotal: number
  /** Written items with a numeric grade. */
  writtenGraded: number
  writtenAvg: number | null
  /** 0–100, one decimal. Each gradable question weighs the same. */
  overall: number
}

export function scoreAttempt(
  questions: GradableQuestion[],
  answers: Record<string, string | undefined>,
  grades: WrittenGradeLike[],
): AttemptScore {
  const gradeById = new Map<string, number>()
  for (const g of grades) {
    const s = Number(g.score)
    if (g.id && g.score != null && Number.isFinite(s)) {
      gradeById.set(g.id, Math.min(100, Math.max(0, s)))
    }
  }

  let objectiveCorrect = 0
  let objectiveTotal = 0
  let objectiveUngradable = 0
  let writtenTotal = 0
  const writtenScores: number[] = []

  for (const q of questions) {
    if (isObjectiveType(q.type)) {
      const result = isObjectiveCorrect(answers[q.id], q)
      if (result === null) {
        objectiveUngradable += 1
        continue
      }
      objectiveTotal += 1
      if (result) objectiveCorrect += 1
    } else {
      writtenTotal += 1
      const s = gradeById.get(q.id)
      if (s !== undefined) writtenScores.push(s)
    }
  }

  const writtenSum = writtenScores.reduce((sum, s) => sum + s, 0)
  const gradedN = objectiveTotal + writtenScores.length
  const overall =
    gradedN > 0 ? Math.round(((objectiveCorrect * 100 + writtenSum) / gradedN) * 10) / 10 : 0

  return {
    objectiveCorrect,
    objectiveTotal,
    objectiveUngradable,
    writtenTotal,
    writtenGraded: writtenScores.length,
    writtenAvg:
      writtenScores.length > 0 ? Math.round((writtenSum / writtenScores.length) * 10) / 10 : null,
    overall,
  }
}

/** Normalize text for evidence matching (quotes must be verbatim words). */
export function normalizeEvidenceText(text: string): string {
  return normalizeAnswerText(text)
}

/**
 * Evidence quote must appear in the context word-for-word (punctuation,
 * case and whitespace ignored) and be substantive (>= 4 words, >= 20 chars).
 */
export function quoteGroundedInContext(quote: string, normalizedContext: string): boolean {
  const q = normalizeEvidenceText(quote)
  if (q.length < 20 || q.split(' ').length < 4) return false
  return ` ${normalizedContext} `.includes(` ${q} `)
}

/**
 * Split a free-text rubric into gradable key points (deterministic).
 * Bullets/newlines/semicolons first; falls back to sentences.
 */
export function splitRubric(rubric: string): string[] {
  const clean = rubric.replace(/\r/g, '').trim()
  if (!clean) return []
  let parts = clean
    .split(/\n+|;\s+|\s+(?=\(?\d{1,2}[.)]\s)|\s*•\s*/)
    .map((p) => p.replace(/^\s*(?:[-*•]|\(?\d{1,2}[.)])\s*/, '').trim())
    .filter((p) => p.length >= 3)
  if (parts.length <= 1) {
    parts = clean
      .split(/(?<=[.!?])\s+(?=[A-Z])/)
      .map((p) => p.trim())
      .filter((p) => p.length >= 3)
  }
  return parts.slice(0, 8)
}
