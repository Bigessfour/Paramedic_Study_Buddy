import assert from 'node:assert/strict'
import { test } from 'node:test'
import { callXai } from './handler.ts'

test('callXai aborts when the response body stalls after headers', async () => {
  process.env.XAI_API_KEY = 'test-key'
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    // Headers arrive immediately; the body never finishes unless aborted.
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"choices":'))
        init?.signal?.addEventListener('abort', () =>
          controller.error(new DOMException('aborted', 'AbortError')),
        )
      },
    })
    return new Response(body, { status: 200 })
  }) as typeof fetch
  try {
    const started = Date.now()
    await assert.rejects(callXai('s', 'u', 0, 1000), /timed out/)
    assert.ok(Date.now() - started < 3000)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('callXai redacts keys in error bodies', async () => {
  process.env.XAI_API_KEY = 'test-key'
  const realFetch = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response('bad key xai-abc123SECRET', { status: 401 })) as typeof fetch
  try {
    await assert.rejects(callXai('s', 'u'), (err: Error) => {
      assert.match(err.message, /401/)
      assert.ok(!err.message.includes('abc123SECRET'))
      return true
    })
  } finally {
    globalThis.fetch = realFetch
  }
})
