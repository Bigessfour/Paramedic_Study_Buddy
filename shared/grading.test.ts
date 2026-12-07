import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  correctOptionText,
  isObjectiveCorrect,
  quoteGroundedInContext,
  normalizeEvidenceText,
  resolveCorrectIndex,
  resolveTrueFalseIndex,
  scoreAttempt,
  splitRubric,
} from './grading.ts'

const VIGNETTE_OPTIONS = [
  'increase the oxygen flow rate',
  'insert a nasopharyngeal airway',
  'begin assisting ventilations with a bag-valve mask',
  'prepare for immediate intubation',
]

test('regression: no wrong option is ever graded correct (article "a" bug)', () => {
  for (let key = 0; key < VIGNETTE_OPTIONS.length; key += 1) {
    for (let pick = 0; pick < VIGNETTE_OPTIONS.length; pick += 1) {
      const q = { id: 'q1', type: 'multiple_choice', options: VIGNETTE_OPTIONS, correctIndex: key }
      assert.equal(
        isObjectiveCorrect(VIGNETTE_OPTIONS[pick], q),
        pick === key,
        `key=${key} pick=${pick}`,
      )
    }
  }
})

test('regression: legacy text-only keys with standalone letters grade strictly', () => {
  const options = ['vitamin B12 deficiency', 'hepatitis C infection', 'a viral infection', 'chronic hypoxia']
  for (const key of options) {
    for (const pick of options) {
      const q = { id: 'q', type: 'multiple_choice', options, correctAnswer: key }
      assert.equal(isObjectiveCorrect(pick, q), pick === key)
    }
  }
})

test('blank answer is incorrect; missing key is ungradable (null)', () => {
  const q = { id: 'q', type: 'multiple_choice', options: VIGNETTE_OPTIONS, correctIndex: 1 }
  assert.equal(isObjectiveCorrect('', q), false)
  assert.equal(isObjectiveCorrect(undefined, q), false)
  const legacyBad = { id: 'q', type: 'multiple_choice', options: VIGNETTE_OPTIONS, correctAnswer: 'Use a BVM' }
  assert.equal(isObjectiveCorrect(VIGNETTE_OPTIONS[2], legacyBad), null)
})

test('resolveCorrectIndex: paraphrase is rejected, never mapped to option A', () => {
  const r = resolveCorrectIndex({ correctAnswer: 'Begin assisting ventilations with a BVM' }, VIGNETTE_OPTIONS)
  assert.equal(r.ok, false)
})

test('resolveCorrectIndex: exact text, case/punctuation-insensitive', () => {
  const r = resolveCorrectIndex({ correctAnswer: 'Begin assisting ventilations with a bag valve mask.' }, VIGNETTE_OPTIONS)
  assert.deepEqual(r, { ok: true, index: 2 })
})

test('resolveCorrectIndex: bare letters and lettered echoes', () => {
  assert.deepEqual(resolveCorrectIndex({ correctAnswer: 'C' }, VIGNETTE_OPTIONS), { ok: true, index: 2 })
  assert.deepEqual(resolveCorrectIndex({ correctAnswer: 'Option d' }, VIGNETTE_OPTIONS), { ok: true, index: 3 })
  assert.deepEqual(
    resolveCorrectIndex({ correctAnswer: 'B) insert a nasopharyngeal airway' }, VIGNETTE_OPTIONS),
    { ok: true, index: 1 },
  )
  // Lettered echo whose text belongs to a different option is rejected.
  assert.equal(
    resolveCorrectIndex({ correctAnswer: 'A) insert a nasopharyngeal airway' }, VIGNETTE_OPTIONS).ok,
    false,
  )
  assert.equal(resolveCorrectIndex({ correctAnswer: 'E' }, VIGNETTE_OPTIONS).ok, false)
})

test('resolveCorrectIndex: index and text must agree', () => {
  assert.deepEqual(
    resolveCorrectIndex({ correctAnswer: VIGNETTE_OPTIONS[3], correctIndex: 3 }, VIGNETTE_OPTIONS),
    { ok: true, index: 3 },
  )
  assert.equal(
    resolveCorrectIndex({ correctAnswer: VIGNETTE_OPTIONS[3], correctIndex: 0 }, VIGNETTE_OPTIONS).ok,
    false,
  )
  assert.deepEqual(resolveCorrectIndex({ correctIndex: 1 }, VIGNETTE_OPTIONS), { ok: true, index: 1 })
  assert.equal(resolveCorrectIndex({ correctIndex: 4 }, VIGNETTE_OPTIONS).ok, false)
  assert.equal(resolveCorrectIndex({}, VIGNETTE_OPTIONS).ok, false)
})

test('resolveTrueFalseIndex is strict', () => {
  assert.equal(resolveTrueFalseIndex({ correctAnswer: 'True' }), 0)
  assert.equal(resolveTrueFalseIndex({ correctAnswer: 'false' }), 1)
  assert.equal(resolveTrueFalseIndex({ correctAnswer: true }), 0)
  assert.equal(resolveTrueFalseIndex({ correctIndex: 1 }), 1)
  assert.equal(resolveTrueFalseIndex({ correctAnswer: '' }), -1)
  assert.equal(resolveTrueFalseIndex({ correctAnswer: 'yes' }), -1)
  assert.equal(resolveTrueFalseIndex({ correctAnswer: 'True', correctIndex: 1 }), -1)
})

test('correctOptionText prefers the indexed option', () => {
  assert.equal(
    correctOptionText({ id: 'q', type: 'multiple_choice', options: VIGNETTE_OPTIONS, correctIndex: 2 }),
    VIGNETTE_OPTIONS[2],
  )
})

test('scoreAttempt: equal weighting, ungraded written excluded, ungradable objective excluded', () => {
  const questions = [
    { id: 'm1', type: 'multiple_choice', options: VIGNETTE_OPTIONS, correctIndex: 0 },
    { id: 'm2', type: 'multiple_choice', options: VIGNETTE_OPTIONS, correctIndex: 1 },
    { id: 't1', type: 'true_false', options: ['True', 'False'], correctIndex: 1 },
    { id: 'legacy', type: 'multiple_choice', options: VIGNETTE_OPTIONS, correctAnswer: 'nope' },
    { id: 'w1', type: 'written' },
    { id: 'w2', type: 'written' },
  ]
  const answers = { m1: VIGNETTE_OPTIONS[0], m2: VIGNETTE_OPTIONS[0], t1: 'False', legacy: VIGNETTE_OPTIONS[0], w1: 'x', w2: 'y' }
  const s = scoreAttempt(questions, answers, [{ id: 'w1', score: 50 }, { id: 'w2', score: null }])
  assert.equal(s.objectiveCorrect, 2)
  assert.equal(s.objectiveTotal, 3)
  assert.equal(s.objectiveUngradable, 1)
  assert.equal(s.writtenTotal, 2)
  assert.equal(s.writtenGraded, 1)
  assert.equal(s.writtenAvg, 50)
  assert.equal(s.overall, 62.5) // (200 + 50) / 4
})

test('quoteGroundedInContext requires verbatim words', () => {
  const ctx = normalizeEvidenceText(
    '[src-1] Source: chapter-12.md\nThe main stem bronchus ends at the level of the carina; it divides into the right and left bronchi.',
  )
  assert.equal(quoteGroundedInContext('The main stem bronchus ends at the level of the carina', ctx), true)
  assert.equal(quoteGroundedInContext('“the MAIN stem bronchus — ends at the level”', ctx), true)
  assert.equal(quoteGroundedInContext('The main bronchus ends at the carina', ctx), false)
  assert.equal(quoteGroundedInContext('the carina', ctx), false)
  // Must match on word boundaries.
  assert.equal(quoteGroundedInContext('ain stem bronchus ends at the level of', ctx), false)
})

test('splitRubric splits bullets, numbers, semicolons and sentences', () => {
  assert.deepEqual(splitRubric('- Open airway\n- Apply oxygen\n- Reassess SpO2'), ['Open airway', 'Apply oxygen', 'Reassess SpO2'])
  assert.deepEqual(splitRubric('1) Open airway 2) Apply oxygen'), ['Open airway', 'Apply oxygen'])
  assert.deepEqual(splitRubric('Open airway; apply oxygen'), ['Open airway', 'apply oxygen'])
  assert.deepEqual(splitRubric('Opens the airway. Applies high-flow oxygen.'), ['Opens the airway.', 'Applies high-flow oxygen.'])
})
