#!/usr/bin/env node
/**
 * Report embedding coverage of course-context/by-chapter.
 * Exits 0 only when every file is 100% covered by fresh, embedded chunks.
 *
 *   npm run verify:embedding            # incomplete files + summary
 *   npm run verify:embedding -- --verbose
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { computeCoverage, printCoverage } from './lib/coverage.mjs'

const ROOT = process.cwd()
const BY_CHAPTER = path.join(ROOT, 'course-context', 'by-chapter')
const EMBEDDINGS_FILE = path.join(ROOT, 'course-context', 'embeddings', 'chunks.jsonl')

const raw = await fs.readFile(EMBEDDINGS_FILE, 'utf8')
const rows = raw
  .split('\n')
  .filter(Boolean)
  .map((line) => JSON.parse(line))
const report = await computeCoverage(BY_CHAPTER, rows)
printCoverage(report, { verbose: process.argv.includes('--verbose') })
process.exit(report.complete ? 0 : 2)
