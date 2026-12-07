import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chaptersFromScope, primaryChapterFromScope } from './chapters.ts'

const set = (s: string) => {
  const r = chaptersFromScope(s)
  return r ? [...r].sort((a, b) => Number(a) - Number(b)) : null
}

test('single chapter', () => {
  assert.deepEqual(set('Chapter 12 airway and ventilation'), ['12'])
  assert.deepEqual(set('ch. 5 shock'), ['5'])
  assert.deepEqual(set('Ch 07'), ['7'])
})

test('question counts and other numbers are ignored', () => {
  assert.deepEqual(set('Chapter 12, 15 questions'), ['12'])
  assert.deepEqual(set('Chapter 12 airway, 2 scenarios over 30 minutes'), ['12'])
  assert.equal(set('15 questions on shock'), null)
  assert.equal(set('EMS Systems Act of 1973'), null)
})

test('ranges and lists', () => {
  assert.deepEqual(set('chapters 5-8'), ['5', '6', '7', '8'])
  assert.deepEqual(set('Chapters 5 – 8'), ['5', '6', '7', '8'])
  assert.deepEqual(set('chapters 21 through 23'), ['21', '22', '23'])
  assert.deepEqual(set('Chapters 5, 6 and 9'), ['5', '6', '9'])
  assert.deepEqual(set('Chapter 3 and chapter 10'), ['3', '10'])
})

test('primaryChapterFromScope picks the lowest', () => {
  assert.equal(primaryChapterFromScope('chapters 9, 4'), '4')
  assert.equal(primaryChapterFromScope('airway'), undefined)
})
