/**
 * Chapter parsing for exam scopes. Shared by the SPA and the xai-study Lambda.
 *
 * Only numbers that follow "chapter" / "ch" (or continue a list/range that
 * started with one) count. Counts like "15 questions" are ignored.
 */

const MAX_CHAPTER = 99
const MAX_RANGE_SPAN = 30

const NUMBER = String.raw`\d{1,2}(?!\d)(?!\s*(?:questions?|items?|qs?\b|minutes?|mins?\b|%))`
const RANGE = String.raw`${NUMBER}(?:\s*(?:-|–|—|to|through|thru)\s*${NUMBER})?`
const LIST = String.raw`${RANGE}(?:\s*(?:,|&|\/|\band\b|\bor\b)\s*${RANGE})*`
const SCOPE_RE = new RegExp(
  String.raw`\b(?:chapters?|chaps?\.?|chs?\.?)\s*#?\s*(${LIST})`,
  'gi',
)

function addChapter(out: Set<string>, n: number) {
  if (Number.isInteger(n) && n >= 1 && n <= MAX_CHAPTER) out.add(String(n))
}

/** Returns chapter labels like {"5","6","7"} or null when none are named. */
export function chaptersFromScope(scope: string): Set<string> | null {
  const found = new Set<string>()
  for (const match of scope.matchAll(SCOPE_RE)) {
    const list = match[1] ?? ''
    const parts = list.split(/\s*(?:,|&|\/|\band\b|\bor\b)\s*/i)
    for (const part of parts) {
      const range = part.match(
        /^(\d{1,2})\s*(?:-|–|—|to|through|thru)\s*(\d{1,2})/i,
      )
      if (range) {
        const a = Number(range[1])
        const b = Number(range[2])
        const lo = Math.min(a, b)
        const hi = Math.max(a, b)
        if (hi - lo <= MAX_RANGE_SPAN) {
          for (let n = lo; n <= hi; n += 1) addChapter(found, n)
        } else {
          addChapter(found, a)
          addChapter(found, b)
        }
        continue
      }
      const single = part.match(/^(\d{1,2})/)
      if (single) addChapter(found, Number(single[1]))
    }
  }
  return found.size > 0 ? found : null
}

export function primaryChapterFromScope(scope: string): string | undefined {
  const set = chaptersFromScope(scope)
  if (!set || set.size === 0) return undefined
  return [...set].sort((a, b) => Number(a) - Number(b))[0]
}
