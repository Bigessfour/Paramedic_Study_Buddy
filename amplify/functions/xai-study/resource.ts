import { defineFunction, secret } from '@aws-amplify/backend'

export const xaiStudy = defineFunction({
  name: 'xai-study',
  entry: './handler.ts',
  // Verified vignette packs: generate + verify (+ retries) per scenario.
  timeoutSeconds: 180,
  // Holds the full-course RAG index (~17k chunks × 1024 dims) in memory.
  memoryMB: 1536,
  environment: {
    XAI_API_KEY: secret('XAI_API_KEY'),
    XAI_MODEL: 'grok-3-mini',
    EMBEDDING_PROVIDER: 'bedrock',
    EMBEDDING_MODEL: 'amazon.titan-embed-text-v2:0',
    BEDROCK_REGION: 'us-east-2',
  },
})
