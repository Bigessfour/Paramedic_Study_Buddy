/**
 * Embedding coverage verification shared by embed / index / verify scripts.
 *
 * A source file is 100% covered when the union of its chunk ranges spans
 * [0, normalizedLength] with no gaps AND every chunk's text equals the
 * current normalized file text at that range (no stale chunks).
 */
import fs from 'node:fs/promises'
import path from 'node:path'

export function stripHeader(body) {
  return body.replace(/^---[\s\S]*?---\n*/, '')
}

/** Must match the normalization used when chunking (embed-course-context.mjs). */
export function normalizeText(body) {
  return stripHeader(body).replace(/\s+/g, ' ').trim()
}

export async function listCourseFiles(byChapterDir) {
  return (await fs.readdir(byChapterDir))
    .filter((n) => /^chapter-\d+/i.test(n) && n.endsWith('.md'))
    .sort()
}

/**
 * @param {string} byChapterDir
 * @param {Array<{source:string, charStart:number, charEnd:number, text:string, embedding?:unknown}>} rows
 */
export async function computeCoverage(byChapterDir, rows) {
  const bySource = new Map()
  for (const r of rows) {
    if (!bySource.has(r.source)) bySource.set(r.source, [])
    bySource.get(r.source).push(r)
  }
  const files = await listCourseFiles(byChapterDir)
  const perFile = []
  let chars = 0
  let coveredChars = 0
  for (const name of files) {
    const normalized = normalizeText(
      await fs.readFile(path.join(byChapterDir, name), 'utf8'),
    )
    const list = (bySource.get(name) ?? [])
      .slice()
      .sort((a, b) => a.charStart - b.charStart)
    let reach = 0
    let covered = 0
    let stale = 0
    let missingEmbedding = 0
    const gaps = []
    for (const r of list) {
      if (normalized.slice(r.charStart, r.charEnd) !== r.text) {
        stale += 1
        continue
      }
      if (!Array.isArray(r.embedding) || r.embedding.length === 0) {
        missingEmbedding += 1
        continue
      }
      if (r.charStart > reach) gaps.push([reach, r.charStart])
      if (r.charEnd > reach) {
        covered += r.charEnd - Math.max(reach, r.charStart)
        reach = r.charEnd
      }
    }
    if (reach < normalized.length) gaps.push([reach, normalized.length])
    chars += normalized.length
    coveredChars += covered
    perFile.push({
      file: name,
      chars: normalized.length,
      covered,
      percent: normalized.length ? (100 * covered) / normalized.length : 100,
      chunks: list.length,
      stale,
      missingEmbedding,
      gaps: gaps.slice(0, 3),
    })
  }
  const orphanSources = [...bySource.keys()].filter((s) => !files.includes(s))
  const complete = perFile.every(
    (f) => f.covered === f.chars && f.gaps.length === 0,
  )
  return {
    complete,
    files: perFile.length,
    chars,
    coveredChars,
    percent: chars ? (100 * coveredChars) / chars : 100,
    perFile,
    orphanSources,
  }
}

export function printCoverage(report, { verbose = false } = {}) {
  const incomplete = report.perFile.filter((f) => f.covered !== f.chars)
  const rows = verbose ? report.perFile : incomplete
  for (const f of rows) {
    console.log(
      `  ${f.percent.toFixed(1).padStart(6)}%  ${f.file}  (${f.covered}/${f.chars} chars, ${f.chunks} chunks${
        f.stale ? `, ${f.stale} stale` : ''
      }${f.missingEmbedding ? `, ${f.missingEmbedding} unembedded` : ''}${
        f.gaps.length ? `, first gap ${f.gaps[0][0]}–${f.gaps[0][1]}` : ''
      })`,
    )
  }
  console.log(
    `Coverage: ${report.percent.toFixed(2)}% of ${report.chars.toLocaleString()} chars across ${report.files} files` +
      (incomplete.length ? ` — ${incomplete.length} file(s) incomplete` : ' — complete'),
  )
  if (report.orphanSources.length) {
    console.log(
      `  note: ${report.orphanSources.length} chunk source(s) no longer exist in by-chapter and will be ignored`,
    )
  }
}
