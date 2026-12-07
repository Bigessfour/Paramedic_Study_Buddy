import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Loader2 } from 'lucide-react'
import { useSearchParams } from 'react-router-dom'
import { useStudentProfile } from '@/auth/StudentProfileProvider'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { dataClient } from '@/lib/amplifyData'
import { listStudyMaterials } from '@/lib/listAll'
import { primaryChapterFromScope, selectRagContext } from '@/lib/ragContext'
import { clampQuestionCount } from '@/lib/studentProfile'
import { track } from '@/lib/telemetry'
import { inferTopicsFromScope } from '@/lib/topics'
import type { Schema } from '../../amplify/data/resource'
import {
  correctOptionText,
  isObjectiveCorrect,
  isObjectiveType,
  scoreAttempt,
} from '../../shared/grading.ts'

function clampInt(value: number, min: number, max: number, fallback: number) {
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

type Material = Schema['Material']['type']

type Question = {
  id: string
  type: 'multiple_choice' | 'written' | 'true_false'
  stem: string
  options?: string[]
  /** 0-based answer key (validated server-side). */
  correctIndex?: number
  correctAnswer?: string
  rubric?: string
  rubricPoints?: string[]
  explanation?: string
  /** Verbatim course-text span that supports the key / rubric. */
  evidenceQuote?: string
}

type KeyAudit = { verified: number; removed: number; requested?: number }

type AuditResult = { id: string; verified: boolean; reason?: string }

type ScenarioStep = {
  id: string
  prompt: string
  expectedPoints?: string
  evidenceQuotes?: string[]
}

type VerifiedScenario = {
  vignette: string
  steps: ScenarioStep[]
  verified: boolean
  verificationNotes?: string
}

type WrittenGrade = {
  id: string
  score: number
  feedback: string
  pointsMet?: string[]
  pointsPartial?: string[]
  pointsMissed?: string[]
  criticalError?: boolean
}

type Phase = 'setup' | 'taking' | 'results'

function questionsForScenario(
  scenario: VerifiedScenario,
  packIndex: number,
): Question[] {
  return scenario.steps.map((s, i) => ({
    id: `v${packIndex + 1}_${String(s.id || `s${i + 1}`)}`,
    type: 'written' as const,
    stem: String(s.prompt ?? '').trim(),
    rubric: String(s.expectedPoints ?? '').trim() || undefined,
  }))
}

type PracticeMode = 'practice' | 'scenario'

export function PracticeTestPage() {
  const [searchParams] = useSearchParams()
  const { profile } = useStudentProfile()
  const [materials, setMaterials] = useState<Material[]>([])
  const [scope, setScope] = useState('Chapter 12 airway and ventilation')
  const [questionCount, setQuestionCount] = useState(5)
  const appliedProfileDefaults = useRef(false)
  const [mcPercent, setMcPercent] = useState(60)
  const [courseFormat, setCourseFormat] = useState(false)
  const [examMode, setExamMode] = useState(false)
  const [timeLimitMinutes, setTimeLimitMinutes] = useState(0)
  const [practiceMode, setPracticeMode] = useState<PracticeMode>('practice')
  const [phase, setPhase] = useState<Phase>('setup')
  const [busy, setBusy] = useState(false)
  const [contextLoading, setContextLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  /** Progress text for long steps (neutral, not an error). */
  const [status, setStatus] = useState<string | null>(null)
  const [questions, setQuestions] = useState<Question[]>([])
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [usedSample, setUsedSample] = useState(false)
  const [contextUsed, setContextUsed] = useState('')
  const [retrievalMode, setRetrievalMode] = useState<
    'semantic' | 'enhanced-lexical' | 'sample'
  >('sample')
  const [contextTopics, setContextTopics] = useState<string[]>([])
  const [retrievalNote, setRetrievalNote] = useState<string | null>(null)
  const [keyAudit, setKeyAudit] = useState<KeyAudit | null>(null)
  const [writtenGrades, setWrittenGrades] = useState<WrittenGrade[]>([])
  const [mcCorrect, setMcCorrect] = useState(0)
  const [mcTotal, setMcTotal] = useState(0)
  const [scorePercent, setScorePercent] = useState(0)
  const [vignette, setVignette] = useState('')
  const [scenarioPack, setScenarioPack] = useState<VerifiedScenario[]>([])
  const [scenarioIndex, setScenarioIndex] = useState(0)
  /** Default 1 keeps each AppSync call under the ~30s resolver limit. */
  const [packSize, setPackSize] = useState(1)
  const [scenarioVerified, setScenarioVerified] = useState(false)
  const [scenarioChapter, setScenarioChapter] = useState<string | undefined>()
  const [verificationNotes, setVerificationNotes] = useState<string | undefined>()
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null)
  const [startedAt, setStartedAt] = useState<number | null>(null)
  const autoSubmitRef = useRef(false)
  const submitRef = useRef<
    ((opts?: { forcePartial?: boolean }) => Promise<void>) | null
  >(null)

  const currentScenarioQuestions = useMemo(() => {
    if (practiceMode !== 'scenario' || scenarioPack.length === 0) {
      return questions
    }
    const prefix = `v${scenarioIndex + 1}_`
    return questions.filter((q) => q.id.startsWith(prefix))
  }, [practiceMode, scenarioPack.length, scenarioIndex, questions])

  useEffect(() => {
    const scopeParam = searchParams.get('scope')
    if (scopeParam?.trim()) setScope(scopeParam.trim())
    const modeParam = searchParams.get('mode')
    if (modeParam === 'scenario') setPracticeMode('scenario')
    const countParam = searchParams.get('count')
    if (countParam) {
      setQuestionCount(clampInt(Number(countParam), 3, 15, 5))
    }
    const courseFormatParam = searchParams.get('courseFormat')
    if (courseFormatParam === '1' || courseFormatParam === 'true') {
      setCourseFormat(true)
    }
  }, [searchParams])

  useEffect(() => {
    if (appliedProfileDefaults.current || !profile) return
    if (searchParams.get('count')) {
      appliedProfileDefaults.current = true
      return
    }
    if (typeof profile.defaultQuestionCount === 'number') {
      setQuestionCount(clampQuestionCount(profile.defaultQuestionCount))
    }
    appliedProfileDefaults.current = true
  }, [profile, searchParams])

  useEffect(() => {
    void (async () => {
      setContextLoading(true)
      try {
        const mats = await listStudyMaterials()
        setMaterials(mats)
      } catch (err) {
        setMaterials([])
        setError(
          err instanceof Error
            ? `Could not load materials: ${err.message}`
            : 'Could not load materials',
        )
      }
      setContextLoading(false)
    })()
  }, [])

  const readyCount = useMemo(
    () =>
      materials.filter(
        (m) => m.extractStatus === 'ready' && (m.extractedText?.trim()?.length ?? 0) > 0,
      ).length,
    [materials],
  )

  useEffect(() => {
    if (phase !== 'taking' || !examMode || !timeLimitMinutes || secondsLeft == null) {
      return
    }
    if (secondsLeft <= 0) {
      if (!autoSubmitRef.current) {
        autoSubmitRef.current = true
        void submitRef.current?.({ forcePartial: true })
      }
      return
    }
    const id = window.setTimeout(() => {
      setSecondsLeft((s) => (s == null ? s : s - 1))
    }, 1000)
    return () => window.clearTimeout(id)
  }, [phase, examMode, timeLimitMinutes, secondsLeft])

  async function gradeWritten(
    written: Question[],
    context: string,
  ): Promise<WrittenGrade[]> {
    if (written.length === 0) return []
    const items = written.map((q) => ({
      id: q.id,
      stem: q.stem,
      rubric: q.rubric ?? '',
      rubricPoints: q.rubricPoints,
      answer: answers[q.id] ?? '',
    }))
    const { data, errors } = await dataClient.mutations.gradeWrittenAnswers({
      context,
      itemsJson: JSON.stringify(items),
    })
    if (errors?.length) {
      throw new Error(errors.map((e) => e.message).join('; '))
    }
    const payload =
      typeof data === 'string'
        ? (JSON.parse(data) as { grades?: WrittenGrade[] })
        : ((data ?? {}) as { grades?: WrittenGrade[] })
    const byId = new Map<string, WrittenGrade>()
    for (const g of Array.isArray(payload.grades) ? payload.grades : []) {
      const id = String(g.id ?? '').trim()
      if (!id) continue
      const scoreNum = Number(g.score)
      if (!Number.isFinite(scoreNum)) continue
      byId.set(id, {
        id,
        score: Math.min(100, Math.max(0, Math.round(scoreNum))),
        feedback: String(g.feedback ?? ''),
        pointsMet: Array.isArray(g.pointsMet) ? g.pointsMet : undefined,
        pointsPartial: Array.isArray(g.pointsPartial) ? g.pointsPartial : undefined,
        pointsMissed: Array.isArray(g.pointsMissed) ? g.pointsMissed : undefined,
        criticalError: g.criticalError === true,
      })
    }
    // Never score a missing grade as 0: fail so the student can resubmit.
    const missing = written.filter((q) => !byId.has(q.id))
    if (missing.length > 0) {
      throw new Error(
        `Grading did not return a score for ${missing.length} written answer(s). Your answers are kept — submit again.`,
      )
    }
    return written.map((q) => byId.get(q.id)!)
  }

  async function finishAttempt(opts: {
    questions: Question[]
    grades: WrittenGrade[]
    correct: number
    objectiveCount: number
    overall: number
    writtenAvg: number | null
    writtenCount: number
    mode: 'practice' | 'exam' | 'scenario'
    vignetteText?: string
    verified?: boolean
    chapter?: string
    vignettes?: string[]
    verificationNotes?: string
  }) {
    const topics = [
      ...new Set([...inferTopicsFromScope(scope), ...contextTopics]),
    ].slice(0, 10)
    const elapsedSeconds =
      startedAt != null ? Math.max(0, Math.round((Date.now() - startedAt) / 1000)) : undefined

    const payloadJson = JSON.stringify({
      questions: opts.questions,
      answers,
      grades: opts.grades,
      usedSample,
      topics,
      retrieval: retrievalMode,
      mode: opts.mode,
      examMode: examMode || opts.mode === 'exam',
      timeLimitMinutes: timeLimitMinutes > 0 ? timeLimitMinutes : undefined,
      elapsedSeconds,
      vignette: opts.vignetteText,
      verified: opts.verified,
      chapter: opts.chapter,
      vignettes: opts.vignettes,
      verificationNotes: opts.verificationNotes,
      gradingVersion: 2,
      keyAudit: keyAudit ?? undefined,
      retrievalNote: retrievalNote ?? undefined,
    })

    const { errors: saveErrors } = await dataClient.models.Attempt.create({
      scope: scope.trim(),
      questionCount: opts.questions.length,
      scorePercent: Math.round(opts.overall * 10) / 10,
      mcCorrect: opts.correct,
      mcTotal: opts.objectiveCount,
      writtenAvgScore: opts.writtenAvg ?? undefined,
      writtenTotal: opts.writtenCount,
      usedSampleContext: usedSample,
      payloadJson,
      topicsJson: JSON.stringify(topics),
      completedAt: new Date().toISOString(),
    })
    if (saveErrors?.length) {
      throw new Error(saveErrors.map((e) => e.message).join('; '))
    }

    setMcCorrect(opts.correct)
    setMcTotal(opts.objectiveCount)
    setWrittenGrades(opts.grades)
    setScorePercent(Math.round(opts.overall * 10) / 10)
    setPhase('results')
  }

  async function onGenerate(event: FormEvent) {
    event.preventDefault()
    setError(null)
    setBusy(true)
    autoSubmitRef.current = false
    try {
      setKeyAudit(null)
      setStatus('Searching the course textbook…')
      const selected = await selectRagContext(materials, scope)
      setRetrievalNote(
        selected.retrieval === 'semantic'
          ? null
          : `Keyword fallback: ${selected.fallbackReason ?? 'semantic search unavailable'}`,
      )
      setUsedSample(selected.usedSample)
      setContextUsed(selected.context)
      setRetrievalMode(selected.retrieval)
      setContextTopics(selected.topics)

      if (practiceMode === 'scenario') {
        const chapter = primaryChapterFromScope(scope)
        if (!chapter) {
          throw new Error(
            'Clinical scenarios need a chapter in the scope (e.g. “Chapter 12”).',
          )
        }
        const safePack = clampInt(packSize, 1, 5, 1)
        setPackSize(safePack)

        // One vignette per AppSync call to stay under the ~30s resolver limit.
        const pack: VerifiedScenario[] = []
        for (let i = 0; i < safePack; i += 1) {
          setStatus(
            safePack > 1
              ? `Generating verified vignette ${i + 1} of ${safePack}…`
              : 'Generating a verified clinical scenario…',
          )
          const { data, errors } =
            await dataClient.mutations.generateClinicalScenario({
              scope: scope.trim(),
              context: selected.context,
              count: 1,
              chapter,
            })
          if (errors?.length) {
            throw new Error(errors.map((e) => e.message).join('; '))
          }
          const payload =
            typeof data === 'string'
              ? (JSON.parse(data) as {
                  verified?: boolean
                  vignette?: string
                  steps?: ScenarioStep[]
                  scenarios?: VerifiedScenario[]
                  verificationNotes?: string
                })
              : ((data ?? {}) as {
                  verified?: boolean
                  vignette?: string
                  steps?: ScenarioStep[]
                  scenarios?: VerifiedScenario[]
                  verificationNotes?: string
                })

          let batch: VerifiedScenario[] = Array.isArray(payload.scenarios)
            ? payload.scenarios
            : []
          if (
            batch.length === 0 &&
            payload.vignette &&
            Array.isArray(payload.steps)
          ) {
            batch = [
              {
                vignette: String(payload.vignette).trim(),
                steps: payload.steps,
                verified: payload.verified === true,
                verificationNotes: payload.verificationNotes,
              },
            ]
          }

          const normalized = batch
            .map((s) => ({
              vignette: String(s.vignette ?? '').trim(),
              steps: Array.isArray(s.steps) ? s.steps : [],
              verified: s.verified === true,
              verificationNotes:
                s.verificationNotes ?? payload.verificationNotes,
            }))
            .filter((s) => s.vignette && s.steps.length > 0)

          if (
            payload.verified !== true ||
            normalized.length === 0 ||
            normalized.some((s) => !s.verified)
          ) {
            throw new Error(
              'Scenario verification failed. Nothing was shown — try again.',
            )
          }
          pack.push(...normalized)
        }

        if (pack.length === 0) {
          throw new Error(
            'No verified scenarios were returned. Try again or use a clearer chapter scope.',
          )
        }

        const nextQuestions = pack.flatMap((s, idx) =>
          questionsForScenario(s, idx),
        )
        setScenarioPack(pack)
        setScenarioIndex(0)
        setScenarioVerified(true)
        setScenarioChapter(chapter)
        setVerificationNotes(pack[0]?.verificationNotes)
        setVignette(pack[0].vignette)
        setQuestions(nextQuestions)
        setAnswers({})
        setWrittenGrades([])
        setStartedAt(Date.now())
        setSecondsLeft(
          examMode && timeLimitMinutes > 0 ? timeLimitMinutes * 60 : null,
        )
        track('practice_test_generated', {
          mode: 'scenario',
          questionCount: nextQuestions.length,
          packSize: pack.length,
          examMode,
          verified: true,
        })
        setPhase('taking')
        return
      }

      const safeCount = clampInt(questionCount, 3, 15, 5)
      const safeMc = courseFormat
        ? 100
        : clampInt(mcPercent, 0, 100, 60)
      setQuestionCount(safeCount)
      if (!courseFormat) {
        setMcPercent(safeMc)
      }

      setStatus('Writing questions from the course text…')
      const { data, errors } = await dataClient.mutations.generatePracticeTest({
        scope: scope.trim(),
        questionCount: safeCount,
        mcPercent: safeMc,
        context: selected.context,
        ...(courseFormat ? { courseFormat: true } : {}),
      })
      if (errors?.length) {
        throw new Error(errors.map((e) => e.message).join('; '))
      }

      const payload =
        typeof data === 'string'
          ? (JSON.parse(data) as { questions?: Question[] })
          : ((data ?? {}) as { questions?: Question[] })

      const generated = Array.isArray(payload.questions)
        ? payload.questions
        : []
      if (generated.length === 0) {
        throw new Error('No questions were generated. Try a broader scope.')
      }

      // Independent blind audit of every objective answer key. Items the
      // auditor cannot reproduce from the course text are removed.
      const objectiveForAudit = generated.filter((q) => isObjectiveType(q.type))
      let nextQuestions = generated
      if (objectiveForAudit.length > 0) {
        setStatus('Verifying answer keys against the course text…')
        const audit = await dataClient.mutations.verifyPracticeTest({
          context: selected.context,
          questionsJson: JSON.stringify(
            objectiveForAudit.map((q) => ({
              id: q.id,
              type: q.type,
              stem: q.stem,
              options: q.options,
              correctIndex: q.correctIndex,
            })),
          ),
        })
        if (audit.errors?.length) {
          throw new Error(
            `Answer-key verification failed: ${audit.errors.map((e) => e.message).join('; ')}. Try again.`,
          )
        }
        const auditPayload =
          typeof audit.data === 'string'
            ? (JSON.parse(audit.data) as { results?: AuditResult[] })
            : ((audit.data ?? {}) as { results?: AuditResult[] })
        const verifiedIds = new Set(
          (auditPayload.results ?? []).filter((r) => r.verified).map((r) => r.id),
        )
        nextQuestions = generated.filter(
          (q) => !isObjectiveType(q.type) || verifiedIds.has(q.id),
        )
        const removed = generated.length - nextQuestions.length
        setKeyAudit({ verified: verifiedIds.size, removed, requested: safeCount })
        if (nextQuestions.length < Math.min(3, safeCount)) {
          throw new Error(
            `Only ${nextQuestions.length} question(s) passed independent answer-key verification. Try again or narrow the scope to a chapter.`,
          )
        }
      }

      setVignette('')
      setScenarioPack([])
      setScenarioIndex(0)
      setScenarioVerified(false)
      setScenarioChapter(undefined)
      setVerificationNotes(undefined)
      setQuestions(nextQuestions)
      setAnswers({})
      setWrittenGrades([])
      setStartedAt(Date.now())
      setSecondsLeft(
        examMode && timeLimitMinutes > 0 ? timeLimitMinutes * 60 : null,
      )
      track('practice_test_generated', {
        mode: examMode ? 'exam' : 'practice',
        questionCount: nextQuestions.length,
        examMode,
        courseFormat,
      })
      setPhase('taking')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Generation failed')
    } finally {
      setStatus(null)
      setBusy(false)
    }
  }

  async function onSubmitTest(opts?: { forcePartial?: boolean }) {
    setError(null)

    const isScenarioPack =
      practiceMode === 'scenario' && scenarioPack.length > 0
    const onLastVignette =
      !isScenarioPack || scenarioIndex >= scenarioPack.length - 1

    if (isScenarioPack && !onLastVignette && !opts?.forcePartial) {
      setError('Finish all vignettes in the pack before submitting.')
      return
    }

    // Exam timer mid-pack: only score vignettes the student has reached.
    const questionsToScore =
      isScenarioPack && opts?.forcePartial && !onLastVignette
        ? questions.filter((q) => {
            const maxShown = scenarioIndex + 1
            for (let i = 1; i <= maxShown; i += 1) {
              if (q.id.startsWith(`v${i}_`)) return true
            }
            return false
          })
        : questions

    if (isScenarioPack && !opts?.forcePartial) {
      const unanswered = questionsToScore.some(
        (q) => !(answers[q.id] ?? '').trim(),
      )
      if (unanswered) {
        setError('Answer each step before submitting.')
        return
      }
    }

    setBusy(true)
    try {
      const written = questionsToScore.filter((q) => q.type === 'written')
      setStatus(
        written.length > 0
          ? 'Grading your written answers against the course text…'
          : 'Scoring your answers…',
      )
      const grades = await gradeWritten(written, contextUsed)
      const score = scoreAttempt(questionsToScore, answers, grades)
      const correct = score.objectiveCorrect
      const objectiveCount = score.objectiveTotal
      const writtenAvg = score.writtenAvg
      const overall = score.overall

      const mode: 'practice' | 'exam' | 'scenario' =
        practiceMode === 'scenario'
          ? 'scenario'
          : examMode
            ? 'exam'
            : 'practice'

      const vignettesScored =
        mode === 'scenario' && scenarioPack.length > 0
          ? scenarioPack
              .slice(
                0,
                opts?.forcePartial && !onLastVignette
                  ? scenarioIndex + 1
                  : scenarioPack.length,
              )
              .map((s) => s.vignette)
          : undefined

      await finishAttempt({
        questions: questionsToScore,
        grades,
        correct,
        objectiveCount,
        overall,
        writtenAvg,
        writtenCount: written.length,
        mode,
        vignetteText:
          vignettesScored?.[0] || vignette || undefined,
        verified: mode === 'scenario' ? scenarioVerified : undefined,
        chapter: mode === 'scenario' ? scenarioChapter : undefined,
        vignettes: vignettesScored,
        verificationNotes:
          mode === 'scenario' ? verificationNotes : undefined,
      })
      if (mode === 'scenario') {
        track('scenario_completed', {
          questionCount: questionsToScore.length,
          packSize: vignettesScored?.length || scenarioPack.length || 1,
          verified: scenarioVerified,
          partial: Boolean(opts?.forcePartial && !onLastVignette),
          scorePercent: Math.round(overall * 10) / 10,
        })
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Submit failed')
    } finally {
      setStatus(null)
      setBusy(false)
    }
  }

  submitRef.current = onSubmitTest

  function setAnswer(id: string, value: string) {
    setAnswers((prev) => ({ ...prev, [id]: value }))
  }

  function formatTimer(total: number) {
    const m = Math.floor(total / 60)
    const s = total % 60
    return `${m}:${s.toString().padStart(2, '0')}`
  }

  const sourceWeakness = searchParams.get('source') === 'weakness'

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Practice Test</h1>
        <p className="text-muted-foreground text-sm">
          Generate MC, true/false, and written questions from your materials
          (or sample notes until textbooks are uploaded).
        </p>
      </div>

      {contextLoading ? (
        <Alert>
          <AlertTitle>Loading course context…</AlertTitle>
          <AlertDescription>
            Materials load first; embeddings may take a moment for semantic
            retrieval.
          </AlertDescription>
        </Alert>
      ) : readyCount === 0 ? (
        <Alert>
          <AlertTitle>No textbook materials yet</AlertTitle>
          <AlertDescription>
            Generation will use labeled sample paramedic notes so you can test
            the flow. Upload PDFs/DOCX on Materials when you have access.
          </AlertDescription>
        </Alert>
      ) : (
        <Alert>
          <AlertTitle>{readyCount} material(s) ready</AlertTitle>
          <AlertDescription>
            Questions are drawn from a semantic search of the full course
            textbook and lectures; every answer key is checked against the
            course text before you see it.
          </AlertDescription>
        </Alert>
      )}

      {error ? (
        <Alert variant="destructive">
          <AlertTitle>Error</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : status ? (
        <Alert role="status" aria-live="polite">
          <AlertTitle className="flex items-center gap-2">
            <Loader2 className="size-4 animate-spin" aria-hidden />
            {status}
          </AlertTitle>
          <AlertDescription>
            This can take up to about 30 seconds.
          </AlertDescription>
        </Alert>
      ) : null}

      {phase === 'setup' ? (
        <Card>
          <CardHeader>
            <CardTitle>Exam scope</CardTitle>
            <CardDescription>
              {sourceWeakness
                ? 'Scoped from your weakest topics. Adjust before generating.'
                : 'Describe what the next exam covers. Optional exam mode defers feedback until submit.'}
            </CardDescription>
          </CardHeader>
          <form onSubmit={onGenerate}>
            <CardContent className="flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <Label htmlFor="scope">Scope / topics</Label>
                <textarea
                  id="scope"
                  required
                  rows={4}
                  className="border-input bg-background focus-visible:ring-ring min-h-24 w-full rounded-md border px-3 py-2 text-sm outline-none focus-visible:ring-2"
                  value={scope}
                  onChange={(e) => setScope(e.target.value)}
                />
              </div>

              <div className="flex flex-wrap gap-4">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="practiceMode"
                    checked={practiceMode === 'practice'}
                    onChange={() => setPracticeMode('practice')}
                  />
                  Standard practice
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="practiceMode"
                    checked={practiceMode === 'scenario'}
                    onChange={() => {
                      setPracticeMode('scenario')
                      if (!primaryChapterFromScope(scope)) {
                        setScope('Chapter 12 airway and ventilation')
                      }
                    }}
                  />
                  Clinical scenario
                </label>
              </div>

              {practiceMode === 'practice' ? (
                <>
                  {profile?.selfWeakTopics?.trim() &&
                  !searchParams.get('scope')?.trim() ? (
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="text-muted-foreground">
                        From Settings:
                      </span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          setScope(profile.selfWeakTopics!.trim())
                        }
                      >
                        Use my focus areas
                      </Button>
                    </div>
                  ) : null}
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="count">Number of questions</Label>
                      <Input
                        id="count"
                        type="number"
                        min={3}
                        max={15}
                        value={questionCount}
                        onChange={(e) =>
                          setQuestionCount(
                            clampInt(Number(e.target.value), 3, 15, 5),
                          )
                        }
                        onBlur={() =>
                          setQuestionCount((n) => clampInt(n, 3, 15, 5))
                        }
                      />
                    </div>
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="mc">Multiple choice %</Label>
                      <Input
                        id="mc"
                        type="number"
                        min={0}
                        max={100}
                        disabled={courseFormat}
                        value={courseFormat ? 100 : mcPercent}
                        onChange={(e) =>
                          setMcPercent(
                            clampInt(Number(e.target.value), 0, 100, 60),
                          )
                        }
                        onBlur={() =>
                          setMcPercent((n) => clampInt(n, 0, 100, 60))
                        }
                      />
                    </div>
                  </div>
                  <label className="flex items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={courseFormat}
                      onChange={(e) => setCourseFormat(e.target.checked)}
                    />
                    <span>
                      <span className="font-medium">Match course format</span>
                      <span className="text-muted-foreground mt-1 block text-xs">
                        {courseFormat
                          ? 'Questions will mirror the Navigate2-style exam: 100% select-one multiple choice (recall sentence-completion and reassessment clinical scenarios with four plausible options).'
                          : 'Optional: align with the course platform’s all–multiple-choice exam style.'}
                      </span>
                    </span>
                  </label>
                </>
              ) : (
                <div className="space-y-3">
                  <p className="text-muted-foreground text-sm">
                    Generates a chapter vignette pack with ordered written
                    decision steps. Each scenario is checked against your course
                    material before you see it (study aid — not instructor
                    sign-off).
                  </p>
                  <p className="text-muted-foreground text-xs">
                    Scope must name a chapter (example:{' '}
                    <span className="text-foreground">Chapter 12 airway</span>
                    ). Packs larger than 1 generate one verified vignette per
                    request (avoids AppSync timeouts).
                  </p>
                  <div className="flex flex-col gap-2 sm:max-w-xs">
                    <Label htmlFor="packSize">Vignettes in pack</Label>
                    <Input
                      id="packSize"
                      type="number"
                      min={1}
                      max={5}
                      value={packSize}
                      onChange={(e) =>
                        setPackSize(
                          clampInt(Number(e.target.value), 1, 5, 1),
                        )
                      }
                      onBlur={() =>
                        setPackSize((n) => clampInt(n, 1, 5, 1))
                      }
                    />
                  </div>
                </div>
              )}

              <div className="border-border space-y-3 rounded-md border p-3">
                <label className="flex items-center gap-2 text-sm font-medium">
                  <input
                    type="checkbox"
                    checked={examMode}
                    onChange={(e) => setExamMode(e.target.checked)}
                  />
                  Exam mode (hide feedback until submit)
                </label>
                <div className="flex flex-col gap-2 sm:max-w-xs">
                  <Label htmlFor="timer">Time limit (minutes, 0 = none)</Label>
                  <Input
                    id="timer"
                    type="number"
                    min={0}
                    max={180}
                    disabled={!examMode}
                    value={timeLimitMinutes}
                    onChange={(e) =>
                      setTimeLimitMinutes(
                        clampInt(Number(e.target.value), 0, 180, 0),
                      )
                    }
                  />
                </div>
              </div>
            </CardContent>
            <CardFooter>
              <Button type="submit" disabled={busy || contextLoading}>
                {contextLoading
                  ? 'Loading context…'
                  : busy
                    ? 'Generating…'
                    : practiceMode === 'scenario'
                      ? 'Generate verified pack'
                      : 'Generate practice test'}
              </Button>
            </CardFooter>
          </form>
        </Card>
      ) : null}

      {phase === 'taking' ? (
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault()
            void onSubmitTest()
          }}
        >
          <div className="flex flex-wrap items-center gap-2">
            {usedSample ? (
              <Badge variant="outline">Using sample context</Badge>
            ) : (
              <Badge variant="secondary">
                {retrievalMode === 'semantic'
                  ? 'Semantic retrieval'
                  : 'Using your materials'}
              </Badge>
            )}
            {keyAudit ? (
              <Badge
                variant="secondary"
                title="Every answer key was matched to course text and independently re-answered from it. Questions that failed were removed."
              >
                Answer keys verified
                {keyAudit.requested && questions.length < keyAudit.requested
                  ? ` · ${questions.length} of ${keyAudit.requested} questions passed`
                  : ''}
              </Badge>
            ) : null}
            {retrievalNote ? (
              <Badge variant="outline" title={retrievalNote}>
                Keyword fallback
              </Badge>
            ) : null}
            {examMode ? <Badge>Exam mode</Badge> : null}
            {practiceMode === 'scenario' ? (
              <Badge variant="outline">Scenario</Badge>
            ) : null}
            {practiceMode === 'scenario' && scenarioVerified ? (
              <Badge variant="secondary">Checked against course material</Badge>
            ) : null}
            {practiceMode === 'scenario' && scenarioPack.length > 1 ? (
              <Badge variant="outline">
                Vignette {scenarioIndex + 1} of {scenarioPack.length}
              </Badge>
            ) : null}
            {secondsLeft != null ? (
              <Badge variant={secondsLeft <= 60 ? 'destructive' : 'secondary'}>
                Time left {formatTimer(secondsLeft)}
              </Badge>
            ) : null}
          </div>

          {vignette ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Clinical vignette</CardTitle>
                {scenarioVerified ? (
                  <CardDescription>
                    Automated grounding check passed
                    {scenarioChapter ? ` · Chapter ${scenarioChapter}` : ''}
                  </CardDescription>
                ) : null}
              </CardHeader>
              <CardContent>
                <p className="whitespace-pre-wrap text-sm">{vignette}</p>
              </CardContent>
            </Card>
          ) : null}

          {examMode ? (
            <Alert>
              <AlertTitle>Exam in progress</AlertTitle>
              <AlertDescription>
                Correctness and explanations stay hidden until you submit.
              </AlertDescription>
            </Alert>
          ) : null}

          {(practiceMode === 'scenario'
            ? currentScenarioQuestions
            : questions
          ).map((q, index) => (
            <Card key={q.id}>
              <CardHeader>
                <CardTitle className="text-base">
                  {index + 1}. {q.stem}
                </CardTitle>
                <CardDescription className="capitalize">
                  {q.type.replace('_', ' ')}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-2">
                {q.type === 'written' ? (
                  <textarea
                    required
                    rows={4}
                    className="border-input bg-background focus-visible:ring-ring w-full rounded-md border px-3 py-2 text-sm outline-none focus-visible:ring-2"
                    value={answers[q.id] ?? ''}
                    onChange={(e) => setAnswer(q.id, e.target.value)}
                  />
                ) : (
                  (q.options ?? []).map((option) => (
                    <label
                      key={option}
                      className="border-border hover:bg-muted/40 flex items-center gap-2 rounded-md border px-3 py-2 text-sm"
                    >
                      <input
                        type="radio"
                        name={q.id}
                        required
                        value={option}
                        checked={(answers[q.id] ?? '') === option}
                        onChange={() => setAnswer(q.id, option)}
                      />
                      {option}
                    </label>
                  ))
                )}
              </CardContent>
            </Card>
          ))}
          <div className="flex flex-wrap gap-2">
            {practiceMode === 'scenario' &&
            scenarioIndex < scenarioPack.length - 1 ? (
              <Button
                type="button"
                disabled={busy}
                onClick={() => {
                  const unanswered = currentScenarioQuestions.some(
                    (q) => !(answers[q.id] ?? '').trim(),
                  )
                  if (unanswered) {
                    setError('Answer each step before the next vignette.')
                    return
                  }
                  setError(null)
                  const next = scenarioIndex + 1
                  setScenarioIndex(next)
                  setVignette(scenarioPack[next]?.vignette ?? '')
                  setVerificationNotes(
                    scenarioPack[next]?.verificationNotes ?? verificationNotes,
                  )
                }}
              >
                Next vignette
              </Button>
            ) : (
              <Button type="submit" disabled={busy}>
                {busy ? 'Scoring…' : 'Submit answers'}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setPhase('setup')
                setQuestions([])
                setAnswers({})
                setWrittenGrades([])
                setVignette('')
                setScenarioPack([])
                setScenarioIndex(0)
                setScenarioVerified(false)
                setScenarioChapter(undefined)
                setVerificationNotes(undefined)
                setSecondsLeft(null)
                setStartedAt(null)
                setError(null)
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      ) : null}

      {phase === 'results' ? (
        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle>Results</CardTitle>
              <CardDescription>
                Overall score {scorePercent}% · Objective {mcCorrect}/{mcTotal}
                {writtenGrades.length
                  ? ` · Written avg ${Math.round(
                      writtenGrades.reduce((s, g) => s + g.score, 0) /
                        writtenGrades.length,
                    )}%`
                  : ''}
              </CardDescription>
            </CardHeader>
            <CardContent className="text-muted-foreground text-sm">
              Attempt saved to your history.
            </CardContent>
            <CardFooter>
              <Button
                type="button"
                onClick={() => {
                  setPhase('setup')
                  setSecondsLeft(null)
                  setStartedAt(null)
                }}
              >
                New practice test
              </Button>
            </CardFooter>
          </Card>

          {scenarioVerified ? (
            <Badge variant="secondary" className="w-fit">
              Checked against course material
              {scenarioChapter ? ` · Chapter ${scenarioChapter}` : ''}
            </Badge>
          ) : null}

          {(scenarioPack.length > 0
            ? scenarioPack.map((s) => s.vignette)
            : vignette
              ? [vignette]
              : []
          ).map((text, i) => (
            <Card key={`vignette-${i}`}>
              <CardHeader>
                <CardTitle className="text-base">
                  {scenarioPack.length > 1
                    ? `Vignette ${i + 1}`
                    : 'Vignette'}
                </CardTitle>
              </CardHeader>
              <CardContent>
                <p className="whitespace-pre-wrap text-sm">{text}</p>
              </CardContent>
            </Card>
          ))}

          {questions.map((q) => {
            const grade = writtenGrades.find((g) => g.id === q.id)
            const given = (answers[q.id] ?? '').trim()
            const expected = correctOptionText(q)
            const isObjective = isObjectiveType(q.type)
            const objectiveOk =
              isObjective && isObjectiveCorrect(given, q) === true
            return (
              <Card key={q.id}>
                <CardHeader>
                  <CardTitle className="text-base">{q.stem}</CardTitle>
                  <CardDescription>
                    Your answer: {given || '—'}
                    {isObjective ? (
                      <>
                        {' '}
                        · Correct: {expected || '—'}{' '}
                        <Badge variant={objectiveOk ? 'secondary' : 'destructive'}>
                          {objectiveOk ? 'Correct' : 'Incorrect'}
                        </Badge>
                      </>
                    ) : null}
                  </CardDescription>
                </CardHeader>
                <CardContent className="text-sm">
                  {grade ? (
                    <div className="space-y-1">
                      <p>
                        Written score {grade.score}/100 — {grade.feedback}
                      </p>
                      {grade.pointsMet?.length ? (
                        <p className="text-muted-foreground text-xs">
                          Met: {grade.pointsMet.join('; ')}
                        </p>
                      ) : null}
                      {grade.pointsPartial?.length ? (
                        <p className="text-muted-foreground text-xs">
                          Partial: {grade.pointsPartial.join('; ')}
                        </p>
                      ) : null}
                      {grade.pointsMissed?.length ? (
                        <p className="text-muted-foreground text-xs">
                          Missed: {grade.pointsMissed.join('; ')}
                        </p>
                      ) : null}
                      {grade.criticalError ? (
                        <p className="text-destructive text-xs">
                          Capped at 50: answer contained a clinical error.
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                  {q.explanation ? (
                    <p className="text-muted-foreground mt-2">{q.explanation}</p>
                  ) : null}
                  {q.evidenceQuote ? (
                    <p className="text-muted-foreground mt-2 border-l-2 pl-2 text-xs italic">
                      Course text: “{q.evidenceQuote}”
                    </p>
                  ) : null}
                </CardContent>
              </Card>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
