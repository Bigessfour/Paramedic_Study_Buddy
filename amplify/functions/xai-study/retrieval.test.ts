import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildIndex, retrieveFromIndex, type IndexChunk } from './retrieval.ts'

const DIMS = 4

function makeIndex(rows: Array<IndexChunk & { v: number[] }>) {
  const vec = new Float32Array(rows.length * DIMS)
  rows.forEach((r, i) => vec.set(r.v, i * DIMS))
  return buildIndex(
    {
      version: 1,
      model: 'm',
      dims: DIMS,
      count: rows.length,
      chunksKey: 'c',
      vectorsKey: 'v',
      generatedAt: 't',
      coverage: { files: 1, chars: 1, coveredChars: 1, percent: 100 },
    },
    rows.map(({ v: _v, ...c }) => c),
    new Uint8Array(vec.buffer),
  )
}

const text = (prefix: string, n = 300) => `${prefix} ${'lorem '.repeat(n / 6)}`.slice(0, n)

test('chapter scope restricts pool; merges overlapping chunks; extras capped', () => {
  const ch12a = text('airway A', 300)
  // Overlaps the last 50 chars of ch12a.
  const ch12b = ch12a.slice(250) + text(' airway B', 250)
  const index = makeIndex([
    { k: '1', c: '12', s: 'chapter-12.md', t: ch12a, a: 0, b: 300, v: [1, 0, 0, 0] },
    { k: '2', c: '12', s: 'chapter-12.md', t: ch12b, a: 250, b: 550, v: [0.9, 0.1, 0, 0] },
    { k: '3', c: '30', s: 'chapter-30.md', t: text('cardiac', 300), a: 0, b: 300, v: [1, 0, 0, 0] },
    { k: '4', c: '0', s: 'chapter-00-142-airway.md', t: text('lecture airway', 300), a: 0, b: 300, v: [0.95, 0, 0, 0] },
  ])
  const r = retrieveFromIndex(index, [1, 0, 0, 0], 'Chapter 12 airway', 2000)
  assert.deepEqual(r.chapters, ['12'])
  assert.ok(!r.context.includes('chapter-30.md'), 'other chapters excluded')
  // Two overlapping ch12 chunks merged into one block spanning 0–550.
  assert.match(r.context, /chapter-12\.md \(Chapter 12, chars 0–550\)/)
  assert.equal(r.context.match(/chapter-12\.md/g)!.length, 1)
  assert.ok(r.context.includes('lecture airway'), 'extras still eligible')
  assert.equal(r.sources[0].id, 'src-1')
  assert.equal(r.stats.coveragePercent, 100)
})

test('no chapter → global ranking by similarity', () => {
  const index = makeIndex([
    { k: '1', c: '12', s: 'chapter-12.md', t: text('airway'), a: 0, b: 300, v: [0, 1, 0, 0] },
    { k: '2', c: '30', s: 'chapter-30.md', t: text('cardiac'), a: 0, b: 300, v: [1, 0, 0, 0] },
  ])
  const r = retrieveFromIndex(index, [1, 0, 0, 0], 'heart rhythms', 400)
  assert.ok(r.context.startsWith('[src-1] Source: chapter-30.md'))
  assert.equal(r.sources.length, 1)
})

test('unknown chapter falls back to global search', () => {
  const index = makeIndex([
    { k: '1', c: '12', s: 'chapter-12.md', t: text('airway'), a: 0, b: 300, v: [1, 0, 0, 0] },
  ])
  const r = retrieveFromIndex(index, [1, 0, 0, 0], 'chapter 77', 1000)
  assert.deepEqual(r.chapters, [])
  assert.equal(r.sources.length, 1)
})

test('buildIndex rejects mismatched sizes', () => {
  assert.throws(() =>
    buildIndex(
      { version: 1, model: 'm', dims: 4, count: 2, chunksKey: '', vectorsKey: '', generatedAt: '' },
      [],
      new Uint8Array(32),
    ),
  )
})
