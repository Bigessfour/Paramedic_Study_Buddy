import { type ClientSchema, a, defineData } from '@aws-amplify/backend'
import { xaiStudy } from '../functions/xai-study/resource'

const schema = a.schema({
  Material: a
    .model({
      filename: a.string().required(),
      contentType: a.string().required(),
      sizeBytes: a.integer().required(),
      s3Key: a.string().required(),
      extractedText: a.string(),
      extractStatus: a.enum(['pending', 'ready', 'failed']),
      extractError: a.string(),
      uploadedAt: a.datetime().required(),
    })
    .authorization((allow) => [allow.owner()]),

  Attempt: a
    .model({
      scope: a.string().required(),
      questionCount: a.integer().required(),
      scorePercent: a.float().required(),
      mcCorrect: a.integer().required(),
      mcTotal: a.integer().required(),
      writtenAvgScore: a.float(),
      writtenTotal: a.integer().required(),
      usedSampleContext: a.boolean().required(),
      payloadJson: a.string().required(),
      /** JSON array of topic/chapter tags for weakness analytics */
      topicsJson: a.string(),
      completedAt: a.datetime().required(),
    })
    .authorization((allow) => [allow.owner()]),

  TutorThread: a
    .model({
      title: a.string().required(),
      messagesJson: a.string().required(),
      usedSampleContext: a.boolean().required(),
      updatedAt: a.datetime().required(),
    })
    .authorization((allow) => [allow.owner()]),

  Flashcard: a
    .model({
      front: a.string().required(),
      back: a.string().required(),
      topic: a.string().required(),
      sourceType: a.enum(['material', 'attempt', 'manual']),
      sourceId: a.string(),
      ease: a.float().required(),
      intervalDays: a.float().required(),
      repetitions: a.integer().required(),
      dueAt: a.datetime().required(),
      createdAt: a.datetime().required(),
    })
    .authorization((allow) => [allow.owner()]),

  /** RAG chunk + embedding vector (owner-isolated). Full chapter text stays in S3. */
  CourseChunk: a
    .model({
      chapter: a.string().required(),
      source: a.string().required(),
      tier: a.string(),
      text: a.string().required(),
      embeddingJson: a.string().required(),
      charStart: a.integer(),
      charEnd: a.integer(),
      chunkKey: a.string().required(),
    })
    .authorization((allow) => [allow.owner()]),

  /**
   * Shared class textbook library. Any signed-in classmate can read;
   * only the uploading owner can create/update/delete.
   */
  ClassMaterial: a
    .model({
      filename: a.string().required(),
      contentType: a.string().required(),
      sizeBytes: a.integer().required(),
      s3Key: a.string().required(),
      extractedText: a.string(),
      extractStatus: a.enum(['pending', 'ready', 'failed']),
      extractError: a.string(),
      uploadedAt: a.datetime().required(),
    })
    .authorization((allow) => [
      allow.owner(),
      allow.authenticated().to(['read']),
    ]),

  /** Shared class RAG chunks (authenticated read; owner write). */
  ClassChunk: a
    .model({
      chapter: a.string().required(),
      source: a.string().required(),
      tier: a.string(),
      text: a.string().required(),
      embeddingJson: a.string().required(),
      charStart: a.integer(),
      charEnd: a.integer(),
      chunkKey: a.string().required(),
    })
    .authorization((allow) => [
      allow.owner(),
      allow.authenticated().to(['read']),
    ]),

  /** Client-captured runtime errors (owner-isolated; no secrets). */
  ErrorLog: a
    .model({
      message: a.string().required(),
      stack: a.string(),
      route: a.string(),
      componentHint: a.string(),
      userAgent: a.string(),
      createdAt: a.datetime().required(),
    })
    .authorization((allow) => [allow.owner()]),

  /** Lightweight feature-usage analytics (owner-isolated). */
  UsageEvent: a
    .model({
      eventName: a.string().required(),
      metadataJson: a.string(),
      route: a.string(),
      createdAt: a.datetime().required(),
    })
    .authorization((allow) => [allow.owner()]),

  /** User feature ideas (owner-isolated list). */
  FeatureRequest: a
    .model({
      title: a.string().required(),
      description: a.string().required(),
      status: a.enum(['open', 'done']),
      createdAt: a.datetime().required(),
    })
    .authorization((allow) => [allow.owner()]),

  /**
   * Owner-private study identity + preferences (not shared with classmates).
   * One logical row per owner; client upserts via list-then-update/create.
   */
  StudentProfile: a
    .model({
      preferredName: a.string().required(),
      textScale: a.enum(['normal', 'large', 'xl']),
      defaultQuestionCount: a.integer(),
      tutorGreetByName: a.boolean(),
      tutorAskAboutTests: a.boolean(),
      /** 1 = struggling … 5 = confident */
      courseConfidence: a.integer(),
      selfWeakTopics: a.string(),
      notesForTutor: a.string(),
      updatedAt: a.datetime().required(),
    })
    .authorization((allow) => [allow.owner()]),

  /** Owner-private study check-ins (external exams, weekly feel, focus requests). */
  StudyCheckIn: a
    .model({
      kind: a.enum(['external_exam', 'weekly_feel', 'focus_request']),
      feeling: a.string().required(),
      relatedScope: a.string(),
      scoreOrOutcome: a.string(),
      createdAt: a.datetime().required(),
    })
    .authorization((allow) => [allow.owner()]),

  generatePracticeTest: a
    .mutation()
    .arguments({
      scope: a.string().required(),
      questionCount: a.integer().required(),
      mcPercent: a.integer().required(),
      context: a.string().required(),
      courseFormat: a.boolean(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(xaiStudy)),

  gradeWrittenAnswers: a
    .mutation()
    .arguments({
      context: a.string().required(),
      itemsJson: a.string().required(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(xaiStudy)),

  tutorChat: a
    .mutation()
    .arguments({
      message: a.string().required(),
      context: a.string().required(),
      historyJson: a.string(),
      /** Compact owner-private personalization summary (no email/secrets). */
      studentContext: a.string(),
      /** JSON catalog of [src-N] sources for citation resolution. */
      sourcesJson: a.string(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(xaiStudy)),

  generateFlashcards: a
    .mutation()
    .arguments({
      context: a.string().required(),
      count: a.integer(),
      topicHint: a.string(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(xaiStudy)),

  /**
   * Clinical scenario pack (vignette + ordered short-answer steps).
   * Server generate→verify→retry; only verified scenarios are returned (fail closed).
   */
  generateClinicalScenario: a
    .mutation()
    .arguments({
      scope: a.string().required(),
      context: a.string().required(),
      /** Pack size 1–5 (default 1). */
      count: a.integer(),
      /** Optional chapter label for prompting (e.g. "12"). */
      chapter: a.string(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(xaiStudy)),

  /**
   * Independent blind audit of objective answer keys (separate call so it
   * has its own AppSync time budget). Items whose key the auditor does not
   * reproduce are removed by the client before the student sees them.
   */
  verifyPracticeTest: a
    .mutation()
    .arguments({
      context: a.string().required(),
      questionsJson: a.string().required(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(xaiStudy)),

  /** Server-side semantic retrieval over the full (100%) course index in S3. */
  retrieveCourseContext: a
    .mutation()
    .arguments({
      query: a.string().required(),
      maxChars: a.integer(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(xaiStudy)),

  /** Returns a query embedding vector (Titan v2). */
  embedQuery: a
    .mutation()
    .arguments({
      query: a.string().required(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(xaiStudy)),
})

export type Schema = ClientSchema<typeof schema>

export const data = defineData({
  schema,
  authorizationModes: {
    defaultAuthorizationMode: 'userPool',
  },
})
