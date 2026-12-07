#!/usr/bin/env node
/**
 * Build the server-side RAG index from course-context/embeddings/chunks.jsonl
 * and (optionally) upload it to the Amplify storage bucket under rag-index/.
 *
 * Refuses to build unless embedding coverage of course-context/by-chapter is
 * 100% (every character of every file, no stale chunks). Use --allow-partial
 * only for debugging.
 *
 * Usage:
 *   npm run rag:index                       # verify + build locally
 *   AWS_PROFILE=steve npm run rag:upload    # verify + build + upload
 *   node scripts/build-rag-index.mjs --upload --keep 2
 *
 * Upload uses your AWS CLI credentials (AWS_PROFILE), not a Cognito user:
 * no app user can read or write rag-index/. The xai-study Lambda has read
 * access via amplify/backend.ts.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  S3Client,
  PutObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
} from '@aws-sdk/client-s3'
import { computeCoverage, normalizeText, printCoverage } from './lib/coverage.mjs'

const ROOT = process.cwd()
const OUT_DIR = path.join(ROOT, 'course-context')
const BY_CHAPTER = path.join(OUT_DIR, 'by-chapter')
const EMBEDDINGS_FILE = path.join(OUT_DIR, 'embeddings', 'chunks.jsonl')
const INDEX_DIR = path.join(OUT_DIR, 'rag-index')
const PREFIX = 'rag-index/'

function parseArgs(argv) {
  const keepIdx = argv.indexOf('--keep')
  return {
    upload: argv.includes('--upload'),
    allowPartial: argv.includes('--allow-partial'),
    keep: keepIdx >= 0 ? Math.max(1, Number(argv[keepIdx + 1]) || 2) : 2,
  }
}

async function main() {
  const args = parseArgs(process.argv)
  const raw = await fs.readFile(EMBEDDINGS_FILE, 'utf8')
  const rows = raw
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))

  console.log(`Verifying coverage of ${rows.length} chunks…`)
  const coverage = await computeCoverage(BY_CHAPTER, rows)
  printCoverage(coverage)
  if (!coverage.complete && !args.allowPartial) {
    console.error('Refusing to build: coverage is not 100%. Run `npm run embed:course` first.')
    process.exit(2)
  }

  // Keep only fresh, embedded chunks of files that still exist.
  const files = new Set(coverage.perFile.map((f) => f.file))
  const texts = new Map()
  for (const f of files) {
    texts.set(f, normalizeText(await fs.readFile(path.join(BY_CHAPTER, f), 'utf8')))
  }
  const usable = rows
    .filter(
      (r) =>
        files.has(r.source) &&
        Array.isArray(r.embedding) &&
        r.embedding.length > 0 &&
        texts.get(r.source).slice(r.charStart, r.charEnd) === r.text,
    )
    .sort((a, b) => (a.source === b.source ? a.charStart - b.charStart : a.source < b.source ? -1 : 1))

  const dims = usable[0]?.embedding.length
  const models = new Set(usable.map((r) => r.model))
  if (!dims || usable.some((r) => r.embedding.length !== dims)) {
    throw new Error('Inconsistent embedding dimensions')
  }
  if (models.size !== 1) throw new Error(`Mixed embedding models: ${[...models].join(', ')}`)

  const vectors = new Float32Array(usable.length * dims)
  usable.forEach((r, i) => vectors.set(r.embedding, i * dims))
  const chunks = usable.map((r) => ({
    k: r.chunkKey,
    c: String(r.chapter),
    s: r.source,
    t: r.text,
    a: r.charStart,
    b: r.charEnd,
  }))

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const manifest = {
    version: 1,
    model: [...models][0],
    dims,
    count: chunks.length,
    chunksKey: `${PREFIX}${stamp}/chunks.json`,
    vectorsKey: `${PREFIX}${stamp}/vectors.f32`,
    generatedAt: new Date().toISOString(),
    coverage: {
      files: coverage.files,
      chars: coverage.chars,
      coveredChars: coverage.coveredChars,
      percent: Number(coverage.percent.toFixed(4)),
    },
  }

  const chunksJson = JSON.stringify(chunks)
  const vectorBytes = Buffer.from(vectors.buffer)
  await fs.rm(INDEX_DIR, { recursive: true, force: true })
  await fs.mkdir(path.join(INDEX_DIR, stamp), { recursive: true })
  await fs.writeFile(path.join(INDEX_DIR, stamp, 'chunks.json'), chunksJson)
  await fs.writeFile(path.join(INDEX_DIR, stamp, 'vectors.f32'), vectorBytes)
  await fs.writeFile(path.join(INDEX_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2))
  console.log(
    `Built index: ${chunks.length} chunks × ${dims} dims (${(vectorBytes.length / 1e6).toFixed(1)} MB vectors, ${(chunksJson.length / 1e6).toFixed(1)} MB text) → ${INDEX_DIR}`,
  )

  if (!args.upload) {
    console.log('Local build only. Re-run with --upload to publish to S3.')
    return
  }

  const outputs = JSON.parse(await fs.readFile(path.join(ROOT, 'amplify_outputs.json'), 'utf8'))
  const bucket = outputs?.storage?.bucket_name
  const region = outputs?.storage?.aws_region || 'us-east-2'
  if (!bucket) throw new Error('amplify_outputs.json missing storage.bucket_name')
  const s3 = new S3Client({ region })
  console.log(`Uploading to s3://${bucket}/${PREFIX} (AWS_PROFILE=${process.env.AWS_PROFILE ?? 'default'})…`)

  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: manifest.chunksKey,
      Body: chunksJson,
      ContentType: 'application/json; charset=utf-8',
    }),
  )
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: manifest.vectorsKey,
      Body: vectorBytes,
      ContentType: 'application/octet-stream',
    }),
  )
  // Manifest last: readers switch to the new version atomically.
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: `${PREFIX}manifest.json`,
      Body: JSON.stringify(manifest, null, 2),
      ContentType: 'application/json; charset=utf-8',
      CacheControl: 'no-cache',
    }),
  )
  console.log(`Published manifest → s3://${bucket}/${PREFIX}manifest.json (${manifest.generatedAt})`)

  // Prune old versions, keeping the newest `keep` (including this one).
  const listed = await s3.send(
    new ListObjectsV2Command({ Bucket: bucket, Prefix: PREFIX, Delimiter: '/' }),
  )
  const versions = (listed.CommonPrefixes ?? [])
    .map((p) => p.Prefix)
    .filter(Boolean)
    .sort()
    .reverse()
  for (const old of versions.slice(args.keep)) {
    const objs = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: old }))
    const keys = (objs.Contents ?? []).map((o) => ({ Key: o.Key }))
    if (keys.length) {
      await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys } }))
      console.log(`  pruned ${old}`)
    }
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
