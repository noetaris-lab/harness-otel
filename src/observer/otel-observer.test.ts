import { describe, it, expect, vi, afterEach } from 'vitest'
import { type Span, type SpanContext, type Context, type MeterProvider, type Attributes, SpanStatusCode, SpanKind, ROOT_CONTEXT, context, trace, createTraceState } from '@opentelemetry/api'
import { createAgent, createHarness, type StepSettledEvent, type WrapScope } from '@noetaris/harness'
import { createOtelObserver } from './otel-observer.js'
import type { LineageInfo, OtelExtension, OtelExtensionHooks } from './extension.js'
import { PACKAGE_VERSION } from './version.js'
import { makeMockSpan, makeRecordingTracer } from './test-helpers.js'

// ---- Context builders ----

function runCtx(o: { agentId?: string; sessionId?: string; runId?: string; branchPath?: readonly string[]; parentRunId?: string; instanceId?: string } = {}) {
  return {
    agentId: o.agentId ?? 'agent-1',
    sessionId: o.sessionId ?? 'sess-1',
    runId: o.runId ?? 'run-1',
    ...(o.parentRunId !== undefined ? { parentRunId: o.parentRunId } : {}),
    ...(o.instanceId !== undefined ? { instanceId: o.instanceId } : {}),
    ...(o.branchPath !== undefined ? { branchPath: o.branchPath } : {}),
  }
}

function stepCtx(o: { stepName?: string; runId?: string; branchPath?: readonly string[] } = {}) {
  return {
    agentId: 'agent-1',
    sessionId: 'sess-1',
    runId: o.runId ?? 'run-1',
    stepName: o.stepName ?? 'step-1',
    ...(o.branchPath !== undefined ? { branchPath: o.branchPath } : {}),
  }
}

// A StepSettledEvent for driving onStepSettled directly.
function settled(outcome: StepSettledEvent['outcome'], extra: Partial<Omit<StepSettledEvent, 'outcome'>> = {}): StepSettledEvent {
  return { outcome, durationMs: 1, next: { kind: 'step', name: 'next' }, ...extra }
}

function makeMeterProvider() {
  const histogram = { record: vi.fn() }
  const createHistogram = vi.fn().mockReturnValue(histogram)
  const getMeter = vi.fn().mockReturnValue({ createHistogram })
  return { meterProvider: { getMeter } as unknown as MeterProvider, getMeter, createHistogram, histogram } // as: partial stub
}

const ended = (span: Span) => vi.mocked(span.end).mock.calls.length
const endOrder = (span: Span) => vi.mocked(span.end).mock.invocationCallOrder[0]!
const parentSpanOf = (ctx: Context | undefined) => (ctx === undefined ? undefined : trace.getSpan(ctx))

// ---- Fake extension ----

interface FakeState {
  ext: string
  lineage: LineageInfo
  events: string[]
  own: number
  rolledUp: number
}

type Hook = 'decorateRun' | 'createState' | 'onEvent' | 'scopeSpan' | 'onRunEnd'

interface FakeOptions {
  claims?: string[]
  decorate?: { name?: string; attributes?: Attributes }
  /** Throw this value from a hook; a function decides per call (e.g. per lineage). */
  throwIn?: Partial<Record<Hook, unknown>>
  throwWhen?: (hook: Hook, arg: unknown) => boolean
  scope?: (scope: WrapScope) => Span | undefined
}

type LogEntry = [ext: string, hook: string, arg: unknown]

/**
 * An extension that logs every hook into `log` and keeps every state it created in `states`.
 * Claimed events count into `own`; onRunEnd rolls `own + rolledUp` into the container's state.
 */
function fakeExtension(name: string, log: LogEntry[], o: FakeOptions = {}) {
  const states: FakeState[] = []
  const envs: unknown[] = []
  const fails = (hook: Hook, arg: unknown) =>
    o.throwIn !== undefined && hook in o.throwIn && (o.throwWhen === undefined || o.throwWhen(hook, arg))
  const extension: OtelExtension = (env) => {
    envs.push(env)
    const hooks: OtelExtensionHooks<FakeState> = {
      name,
      claims: o.claims ?? [],
      decorateRun(ctx) {
        log.push([name, 'decorateRun', ctx])
        if (fails('decorateRun', ctx)) throw o.throwIn!.decorateRun
        return o.decorate ?? {}
      },
      createState(lineage) {
        log.push([name, 'createState', lineage])
        if (fails('createState', lineage)) throw o.throwIn!.createState
        const state: FakeState = { ext: name, lineage, events: [], own: 0, rolledUp: 0 }
        states.push(state)
        return state
      },
      onEvent(e) {
        log.push([name, 'onEvent', e])
        e.state.events.push(e.type)
        e.state.own++
        if (fails('onEvent', e)) throw o.throwIn!.onEvent
      },
      scopeSpan(scope, state) {
        log.push([name, 'scopeSpan', { scope, state }])
        if (fails('scopeSpan', scope)) throw o.throwIn!.scopeSpan
        return o.scope?.(scope)
      },
      onRunEnd(e) {
        log.push([name, 'onRunEnd', { ...e, spanEndedBefore: e.span === undefined ? undefined : ended(e.span) }])
        if (e.parent !== undefined) e.parent.rolledUp += e.state.own + e.state.rolledUp
        if (fails('onRunEnd', e)) throw o.throwIn!.onRunEnd
      },
    }
    return hooks
  }
  return { extension, states, envs }
}

const hooksOf = (log: LogEntry[], hook: string) => log.filter(([, h]) => h === hook)
const runEndsOf = (log: LogEntry[], ext: string) =>
  log.filter(([e, h]) => e === ext && h === 'onRunEnd').map(([, , a]) => a as Record<string, unknown>)

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

// ---- Root span ----

describe('root span', () => {

  it('starts "harness.run {agentId}" as INTERNAL under the active context with exactly the harness attributes', () => {
    const { tracer, startSpan } = makeRecordingTracer()
    const activeCtx = { _active: 1 } as unknown as Context // as: sentinel for identity check
    vi.spyOn(context, 'active').mockReturnValue(activeCtx)
    const observer = createOtelObserver(tracer)

    observer.onRunStart!(runCtx({ agentId: 'agent-1', sessionId: 'sess-abc', runId: 'R1' }))

    expect(startSpan).toHaveBeenCalledWith(
      'harness.run agent-1',
      { kind: SpanKind.INTERNAL, attributes: { 'harness.agent.id': 'agent-1', 'harness.session.id': 'sess-abc', 'harness.run.id': 'R1' } },
      activeCtx,
    )
  })

  it('adds harness.parent_run.id and harness.instance.id only when the run has them', () => {
    const { tracer, startSpan } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)

    observer.onRunStart!(runCtx({ runId: 'R1', parentRunId: 'P1', instanceId: 'I1' }))
    observer.onRunStart!(runCtx({ runId: 'R2' }))

    const attrs = (i: number) => (startSpan.mock.calls[i]![1] as { attributes: Attributes }).attributes
    expect(attrs(0)).toMatchObject({ 'harness.parent_run.id': 'P1', 'harness.instance.id': 'I1' })
    expect(attrs(1)).not.toHaveProperty('harness.parent_run.id')
    expect(attrs(1)).not.toHaveProperty('harness.instance.id')
  })

  it('uses options.parentContext as the root parent', () => {
    const { tracer, startSpan } = makeRecordingTracer()
    const explicit = { _explicit: 1 } as unknown as Context // as: sentinel for identity check
    const observer = createOtelObserver(tracer, { parentContext: explicit })

    observer.onRunStart!(runCtx())

    expect(startSpan.mock.calls[0]![2]).toBe(explicit)
  })

  it('merges options.attributes under the built-ins', () => {
    const { tracer, startSpan } = makeRecordingTracer()
    const observer = createOtelObserver(tracer, { attributes: { 'service.version': '1.2.3', 'harness.agent.id': 'OVERRIDDEN' } })

    observer.onRunStart!(runCtx({ agentId: 'real' }))

    expect((startSpan.mock.calls[0]![1] as { attributes: Attributes }).attributes).toMatchObject({ 'service.version': '1.2.3', 'harness.agent.id': 'real' })
  })

  it.each(['done', '$interrupt', '$stopped'])('records signal %s on the root and sets no status', (signal) => {
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx())

    observer.onRunEnd!(runCtx(), { signal, durationMs: 1 })

    const root = spanNamed('harness.run agent-1')
    expect(root.setAttribute).toHaveBeenCalledWith('harness.run.signal', signal)
    expect(root.setStatus).not.toHaveBeenCalled()
    expect(root.end).toHaveBeenCalledOnce()
  })

  it.each([
    ['a TypeError', new TypeError('t'), 'TypeError'],
    ['a plain Error', new Error('e'), 'Error'],
    ['a string', 'boom', '_OTHER'],
    ['undefined', undefined, '_OTHER'],
    ['an anonymous Error subclass', new (class extends Error {})('anon'), '_OTHER'],
  ])('marks the root ERROR with error.type when the run ends with %s', (_name, error, errorType) => {
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx())

    observer.onRunEnd!(runCtx(), { signal: '$error', durationMs: 1, error })

    const root = spanNamed('harness.run agent-1')
    expect(root.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: String(error) })
    expect(root.setAttribute).toHaveBeenCalledWith('error.type', errorType)
    expect(root.setAttribute).toHaveBeenCalledWith('harness.run.signal', '$error')
  })

  it('does not mark the root ERROR for a $error signal that carries no error', () => {
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx())

    observer.onRunEnd!(runCtx(), { signal: '$error', durationMs: 1 })

    const root = spanNamed('harness.run agent-1')
    expect(root.setStatus).not.toHaveBeenCalled()
    expect(root.setAttribute).not.toHaveBeenCalledWith('error.type', expect.anything())
  })

  it('is reusable across sequential runs after onRunEnd', () => {
    const log: LogEntry[] = []
    const a = fakeExtension('A', log)
    const { tracer, startSpan, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer, { extensions: [a.extension] })

    observer.onRunStart!(runCtx())
    observer.onRunEnd!(runCtx(), { signal: 'done', durationMs: 1 })
    observer.onRunStart!(runCtx())
    observer.onRunEnd!(runCtx(), { signal: 'done', durationMs: 1 })

    expect(startSpan).toHaveBeenCalledTimes(2)
    expect(spanNamed('harness.run agent-1', 0).end).toHaveBeenCalledOnce()
    expect(spanNamed('harness.run agent-1', 1).end).toHaveBeenCalledOnce()
    expect(runEndsOf(log, 'A').map(e => e.signal)).toEqual(['done', 'done'])
  })
})

// ---- Step span ----

describe('step span', () => {

  it('opens "harness.step {name}" under the root with harness.step.name', () => {
    const { tracer, startSpan, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx())

    observer.onStepStart!(stepCtx({ stepName: 'call-llm' }))

    const call = startSpan.mock.calls[1]!
    expect(call[0]).toBe('harness.step call-llm')
    expect(call[1]).toEqual({ kind: SpanKind.INTERNAL, attributes: { 'harness.step.name': 'call-llm' } })
    expect(parentSpanOf(call[2])).toBe(spanNamed('harness.run agent-1'))
  })

  it('settles ok: records the outcome, sets no status and ends the span once', () => {
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx())
    observer.onStepStart!(stepCtx())

    observer.onStepSettled!(stepCtx(), settled('ok'))
    observer.onStepSettled!(stepCtx(), settled('ok'))

    const step = spanNamed('harness.step step-1')
    expect(step.setAttribute).toHaveBeenCalledWith('harness.step.outcome', 'ok')
    expect(step.setStatus).not.toHaveBeenCalled()
    expect(step.end).toHaveBeenCalledOnce()
    expect(spanNamed('harness.run agent-1').end).not.toHaveBeenCalled()
  })

  it('settles error: ERROR status with the error text and error.type', () => {
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx())
    observer.onStepStart!(stepCtx())

    observer.onStepSettled!(stepCtx(), settled('error', { error: new RangeError('r'), next: { kind: 'pause' } }))

    const step = spanNamed('harness.step step-1')
    expect(step.setAttribute).toHaveBeenCalledWith('harness.step.outcome', 'error')
    expect(step.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'RangeError: r' })
    expect(step.setAttribute).toHaveBeenCalledWith('error.type', 'RangeError')
    expect(step.end).toHaveBeenCalledOnce()
  })

  it.each(['interrupt', 'stopped'] as const)('settles %s: records the outcome and sets no status', (outcome) => {
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx())
    observer.onStepStart!(stepCtx())

    observer.onStepSettled!(stepCtx(), settled(outcome, { next: { kind: 'pause' } }))

    const step = spanNamed('harness.step step-1')
    expect(step.setAttribute).toHaveBeenCalledWith('harness.step.outcome', outcome)
    expect(step.setStatus).not.toHaveBeenCalled()
    expect(step.end).toHaveBeenCalledOnce()
  })

  it('stays open through onStepEnd, onStepError and onInterrupt until onStepSettled', () => {
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx())
    observer.onStepStart!(stepCtx())

    observer.onStepEnd?.(stepCtx(), { durationMs: 1 })
    observer.onStepError?.(stepCtx(), { error: new Error('e'), durationMs: 1 })
    observer.onInterrupt?.(stepCtx(), { prompt: {}, interruptId: 'i' })
    expect(spanNamed('harness.step step-1').end).not.toHaveBeenCalled()

    observer.onStepSettled!(stepCtx(), settled('ok'))
    expect(spanNamed('harness.step step-1').end).toHaveBeenCalledOnce()
  })

  it('onRunEnd ends a still-open step span of its lineage before the lineage span', () => {
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx())
    observer.onStepStart!(stepCtx({ stepName: 'review' }))
    observer.onRunStart!(runCtx({ branchPath: ['credit'] }))
    observer.onStepStart!(stepCtx({ stepName: 'checkCredit', branchPath: ['credit'] }))

    observer.onRunEnd!(runCtx({ branchPath: ['credit'] }), { signal: '$interrupt', durationMs: 1 })
    observer.onRunEnd!(runCtx(), { signal: '$interrupt', durationMs: 2 })

    const branchStep = spanNamed('harness.step checkCredit')
    const forkStep = spanNamed('harness.step review')
    expect(branchStep.end).toHaveBeenCalledOnce()
    expect(forkStep.end).toHaveBeenCalledOnce()
    expect(endOrder(branchStep)).toBeLessThan(endOrder(spanNamed('harness.branch credit')))
    expect(endOrder(forkStep)).toBeLessThan(endOrder(spanNamed('harness.run agent-1')))
    expect(branchStep.setStatus).not.toHaveBeenCalled()
  })

  it('a fork paused on an interrupt: the fork step span ends after its branch spans and before the root', () => {
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)

    observer.onRunStart!(runCtx())
    observer.onStepStart!(stepCtx({ stepName: 'callSubs' }))
    observer.onRunStart!(runCtx({ branchPath: ['s1'] }))
    observer.onStepStart!(stepCtx({ stepName: 'callSub1', branchPath: ['s1'] }))
    observer.onRunStart!(runCtx({ branchPath: ['s2'] }))
    observer.onStepStart!(stepCtx({ stepName: 'callSub2', branchPath: ['s2'] }))
    observer.onStepSettled!(stepCtx({ stepName: 'callSub2', branchPath: ['s2'] }), settled('ok', { next: { kind: 'end' } }))
    observer.onRunEnd!(runCtx({ branchPath: ['s2'] }), { signal: 'ok', durationMs: 1 })
    observer.onStepSettled!(stepCtx({ stepName: 'callSub1', branchPath: ['s1'] }), settled('interrupt', { next: { kind: 'pause' } }))
    observer.onRunEnd!(runCtx({ branchPath: ['s1'] }), { signal: '$interrupt', durationMs: 1 })
    observer.onStepSettled!(stepCtx({ stepName: 'callSubs' }), settled('interrupt', {
      next: { kind: 'pause' },
      fork: { branches: [{ name: 's1', status: 'paused', touchedKeys: [] }, { name: 's2', status: 'done', touchedKeys: [] }] },
    }))
    observer.onRunEnd!(runCtx(), { signal: '$interrupt', durationMs: 3 })

    const forkStep = spanNamed('harness.step callSubs')
    expect(forkStep.end).toHaveBeenCalledOnce()
    expect(forkStep.setAttribute).toHaveBeenCalledWith('harness.step.outcome', 'interrupt')
    expect(endOrder(forkStep)).toBeGreaterThan(endOrder(spanNamed('harness.branch s1')))
    expect(endOrder(forkStep)).toBeGreaterThan(endOrder(spanNamed('harness.branch s2')))
    expect(endOrder(forkStep)).toBeLessThan(endOrder(spanNamed('harness.run agent-1')))
  })

  it('opens no step span for a run that never started', () => {
    const { tracer, startSpan } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)

    observer.onStepStart!(stepCtx())

    expect(startSpan).not.toHaveBeenCalled()
  })
})

// ---- Step span: signal and next ----

// The attributes set on a span after it started (at settle), as one object.
const stepAttrs = (span: Span): Record<string, unknown> =>
  Object.fromEntries(vi.mocked(span.setAttribute).mock.calls)

// Start a run and one step, settle it with the given event, and return that step's span.
function settleOne(event: StepSettledEvent, stepName = 'step-1'): Span {
  const { tracer, spanNamed } = makeRecordingTracer()
  const observer = createOtelObserver(tracer)
  observer.onRunStart!(runCtx())
  observer.onStepStart!(stepCtx({ stepName }))
  observer.onStepSettled!(stepCtx({ stepName }), event)
  return spanNamed(`harness.step ${stepName}`)
}

describe('step span signal and next', () => {

  it('a routed step records its signal and the next step', () => {
    const span = settleOne(settled('ok', { signal: 'go', next: { kind: 'step', name: 'b' } }))

    expect(stepAttrs(span)).toEqual({
      'harness.step.outcome': 'ok',
      'harness.step.signal': 'go',
      'harness.step.next.kind': 'step',
      'harness.step.next.name': 'b',
    })
  })

  it('an .end() step records its signal and next kind end, with no next name', () => {
    const span = settleOne(settled('ok', { signal: 'done', next: { kind: 'end' } }))

    expect(stepAttrs(span)).toEqual({
      'harness.step.outcome': 'ok',
      'harness.step.signal': 'done',
      'harness.step.next.kind': 'end',
    })
  })

  it('a step with no route records no signal', () => {
    const span = settleOne(settled('ok', { next: { kind: 'step', name: 'c' } }))

    expect(stepAttrs(span)).toEqual({
      'harness.step.outcome': 'ok',
      'harness.step.next.kind': 'step',
      'harness.step.next.name': 'c',
    })
  })

  it('a paused step records next kind pause and nothing from the interrupt', () => {
    const span = settleOne(settled('interrupt', { next: { kind: 'pause' }, interrupt: { interruptId: 'q1', prompt: 'secret?' } }))

    expect(stepAttrs(span)).toEqual({
      'harness.step.outcome': 'interrupt',
      'harness.step.next.kind': 'pause',
    })
  })

  it('a fork node records the join as next and nothing from its branches', () => {
    const span = settleOne(settled('ok', {
      next: { kind: 'step', name: 'merge' },
      fork: { branches: [{ name: 'x', status: 'done', touchedKeys: ['xs'] }] },
    }), 'fan')

    expect(stepAttrs(span)).toEqual({
      'harness.step.outcome': 'ok',
      'harness.step.next.kind': 'step',
      'harness.step.next.name': 'merge',
    })
  })

  it('a step whose signal has no transition records the signal and next kind throw', () => {
    const span = settleOne(settled('error', { signal: 'oops', error: new Error('x'), next: { kind: 'throw' } }))

    const attrs = stepAttrs(span)
    expect(attrs['harness.step.outcome']).toBe('error')
    expect(attrs['harness.step.signal']).toBe('oops')
    expect(attrs['harness.step.next.kind']).toBe('throw')
    expect(attrs).not.toHaveProperty(['harness.step.next.name'])
    expect(attrs['error.type']).toBe('Error')
  })

  it('never records the update', () => {
    const span = settleOne(settled('ok', { update: { secret: 'pii' }, signal: 'go', next: { kind: 'step', name: 'b' } }))

    const attrs = stepAttrs(span)
    expect(Object.keys(attrs).sort()).toEqual([
      'harness.step.next.kind', 'harness.step.next.name', 'harness.step.outcome', 'harness.step.signal',
    ])
    expect(Object.values(attrs)).not.toContain('pii')
    expect(span.setAttributes).not.toHaveBeenCalled()
  })

  it("a branch step's next kind end is set on the branch's own step span", () => {
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx())
    observer.onStepStart!(stepCtx({ stepName: 'fan' }))
    observer.onRunStart!(runCtx({ branchPath: ['x'] }))
    observer.onStepStart!(stepCtx({ stepName: 'sx', branchPath: ['x'] }))

    observer.onStepSettled!(stepCtx({ stepName: 'sx', branchPath: ['x'] }), settled('ok', { signal: 'done', next: { kind: 'end' } }))

    expect(stepAttrs(spanNamed('harness.step sx'))).toEqual({
      'harness.step.outcome': 'ok',
      'harness.step.signal': 'done',
      'harness.step.next.kind': 'end',
    })
    expect(stepAttrs(spanNamed('harness.step fan'))).toEqual({})
  })
})

describe('step span signal and next with a real agent', () => {

  it('sets signal and next from a real run', async () => {
    const { tracer, spanNamed } = makeRecordingTracer()
    const harness = createHarness<Record<string, never>>()({}).loop((l: any) => { // any: loop builder inferred per harness
      l.start()
        .step('prep', { run: async () => ({ prepared: true }) })
        .fork('fan')
        .branch('x', (br: any) => br.start() // any: branch builder
          .step('sx', { run: async () => ({ xs: 1 }), route: () => 'done' })
          .on('done').end())
        .branch('y', (br: any) => br.start() // any: branch builder
          .step('sy1', { run: async () => ({ ys: 1 }) })
          .step('sy2', { run: async () => ({ ys: 2 }), route: () => 'done' })
          .on('done').end())
        .step('merge', { run: async () => ({ merged: true }), route: () => 'go' })
        .on('go').to('fin')
        .step('fin', { run: async () => ({}), route: () => 'done' })
        .on('done').end()
    })

    await createAgent('otel-agent', harness, {}).run({}, { observer: createOtelObserver(tracer) })

    const at = (step: string) => stepAttrs(spanNamed(`harness.step ${step}`))
    expect(at('prep')).toEqual({ 'harness.step.outcome': 'ok', 'harness.step.next.kind': 'step', 'harness.step.next.name': 'fan' })
    expect(at('sx')).toEqual({ 'harness.step.outcome': 'ok', 'harness.step.signal': 'done', 'harness.step.next.kind': 'end' })
    expect(at('sy1')).toEqual({ 'harness.step.outcome': 'ok', 'harness.step.next.kind': 'step', 'harness.step.next.name': 'sy2' })
    expect(at('fan')).toEqual({ 'harness.step.outcome': 'ok', 'harness.step.next.kind': 'step', 'harness.step.next.name': 'merge' })
    expect(at('merge')).toEqual({
      'harness.step.outcome': 'ok', 'harness.step.signal': 'go', 'harness.step.next.kind': 'step', 'harness.step.next.name': 'fin',
    })
    expect(at('fin')).toEqual({ 'harness.step.outcome': 'ok', 'harness.step.signal': 'done', 'harness.step.next.kind': 'end' })
  })
})

// ---- Branch span ----

describe('branch span', () => {

  it('opens "harness.branch {name}" under the containing step span with the branch attributes', () => {
    const { tracer, startSpan, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx())
    observer.onStepStart!(stepCtx({ stepName: 'review' }))

    observer.onRunStart!(runCtx({ branchPath: ['credit'] }))

    const call = startSpan.mock.calls[2]!
    expect(call[0]).toBe('harness.branch credit')
    expect(call[1]).toEqual({ kind: SpanKind.INTERNAL, attributes: { 'harness.branch.name': 'credit', 'harness.branch.path': ['credit'] } })
    expect(parentSpanOf(call[2])).toBe(spanNamed('harness.step review'))
    expect(spanNamed('harness.run agent-1').end).not.toHaveBeenCalled()
  })

  it("keeps two sibling branches' step spans apart when interleaved", () => {
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx())
    observer.onStepStart!(stepCtx({ stepName: 'review' }))

    observer.onRunStart!(runCtx({ branchPath: ['credit'] }))
    observer.onRunStart!(runCtx({ branchPath: ['fraud'] }))
    observer.onStepStart!(stepCtx({ stepName: 'checkCredit', branchPath: ['credit'] }))
    observer.onStepStart!(stepCtx({ stepName: 'checkFraud', branchPath: ['fraud'] }))
    observer.onStepSettled!(stepCtx({ stepName: 'checkCredit', branchPath: ['credit'] }), settled('ok'))

    expect(spanNamed('harness.step checkCredit').end).toHaveBeenCalledOnce()
    expect(spanNamed('harness.step checkFraud').end).not.toHaveBeenCalled()
    expect(spanNamed('harness.branch credit').end).not.toHaveBeenCalled()
  })

  it("parents a nested branch under the containing branch's current step span", () => {
    const { tracer, startSpan, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx())
    observer.onRunStart!(runCtx({ branchPath: ['outer'] }))
    observer.onStepStart!(stepCtx({ stepName: 'innerReview', branchPath: ['outer'] }))

    observer.onRunStart!(runCtx({ branchPath: ['outer', 'inner'] }))

    const call = startSpan.mock.calls.at(-1)!
    expect(call[0]).toBe('harness.branch inner')
    expect(parentSpanOf(call[2])).toBe(spanNamed('harness.step innerReview'))
  })

  it("a branch's onRunEnd ends only its span, records its signal and no metric; the top-level end records it", () => {
    const { tracer, spanNamed } = makeRecordingTracer()
    const { meterProvider, histogram } = makeMeterProvider()
    const observer = createOtelObserver(tracer, { meterProvider })
    observer.onRunStart!(runCtx())
    observer.onStepStart!(stepCtx({ stepName: 'review' }))
    observer.onRunStart!(runCtx({ branchPath: ['credit'] }))

    observer.onRunEnd!(runCtx({ branchPath: ['credit'] }), { signal: 'done', durationMs: 5 })

    const branch = spanNamed('harness.branch credit')
    expect(branch.end).toHaveBeenCalledOnce()
    expect(branch.setAttribute).toHaveBeenCalledWith('harness.run.signal', 'done')
    expect(histogram.record).not.toHaveBeenCalled()
    expect(spanNamed('harness.run agent-1').end).not.toHaveBeenCalled()

    observer.onStepSettled!(stepCtx({ stepName: 'review' }), settled('ok'))
    observer.onRunEnd!(runCtx(), { signal: 'done', durationMs: 20 })
    expect(histogram.record).toHaveBeenCalledOnce()
  })

  it('marks a branch ERROR with error.type when it ends with an error', () => {
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx())
    observer.onStepStart!(stepCtx({ stepName: 'review' }))
    observer.onRunStart!(runCtx({ branchPath: ['credit'] }))

    observer.onRunEnd!(runCtx({ branchPath: ['credit'] }), { signal: '$error', durationMs: 1, error: new SyntaxError('s') })

    const branch = spanNamed('harness.branch credit')
    expect(branch.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'SyntaxError: s' })
    expect(branch.setAttribute).toHaveBeenCalledWith('error.type', 'SyntaxError')
  })
})

// ---- Lineages keyed by run ----

describe('run links', () => {
  const TRACE = '0af7651916cd43dd8448eb211c80319c'
  const SPAN = 'b7ad6b7169203331'
  const carrier = { traceparent: `00-${TRACE}-${SPAN}-01` }
  const remote = { traceId: TRACE, spanId: SPAN, traceFlags: 1, isRemote: true }

  type Options = { attributes: Attributes; links?: unknown[] }
  const optionsOf = (startSpan: ReturnType<typeof makeRecordingTracer>['startSpan'], i = 0): Options =>
    startSpan.mock.calls[i]![1] as Options

  it('links a resumed run to the carried root context and records the run it resumes', () => {
    const { tracer, startSpan } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)

    observer.onRunStart!({ ...runCtx({ runId: 'R2' }), resumedFrom: { runId: 'R1', carrier } })

    const options = optionsOf(startSpan)
    expect(options.links).toEqual([{ context: expect.objectContaining(remote), attributes: { 'harness.link.type': 'resumed_from' } }])
    expect(options.attributes['harness.resumed_from.run_id']).toBe('R1')
  })

  it('links a branched run to its source and records the source session and run', () => {
    const { tracer, startSpan } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)

    observer.onRunStart!({ ...runCtx({ runId: 'R2' }), branchedFrom: { sessionId: 'S0', runId: 'R0', carrier } })

    const options = optionsOf(startSpan)
    expect(options.links).toEqual([{ context: expect.objectContaining(remote), attributes: { 'harness.link.type': 'branched_from' } }])
    expect(options.attributes['harness.branched_from.session_id']).toBe('S0')
    expect(options.attributes['harness.branched_from.run_id']).toBe('R0')
    expect(options.attributes).not.toHaveProperty('harness.resumed_from.run_id')
  })

  it.each([
    { name: 'no carrier', ref: { runId: 'R1' } },
    { name: 'a malformed carrier', ref: { runId: 'R1', carrier: { traceparent: 'garbage' } } },
  ])('records the resumed run but adds no link for $name', ({ ref }) => {
    const { tracer, startSpan } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)

    expect(() => observer.onRunStart!({ ...runCtx({ runId: 'R2' }), resumedFrom: ref })).not.toThrow()

    const options = optionsOf(startSpan)
    expect(options.attributes['harness.resumed_from.run_id']).toBe('R1')
    expect('links' in options).toBe(false)
  })

  it('prefers resumedFrom when both references are present', () => {
    const { tracer, startSpan } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)

    observer.onRunStart!({ ...runCtx({ runId: 'R2' }), resumedFrom: { runId: 'R1', carrier }, branchedFrom: { sessionId: 'S0', runId: 'R0', carrier } })

    const options = optionsOf(startSpan)
    expect(options.links).toEqual([{ context: expect.objectContaining(remote), attributes: { 'harness.link.type': 'resumed_from' } }])
    expect(options.attributes['harness.resumed_from.run_id']).toBe('R1')
    expect(options.attributes).not.toHaveProperty('harness.branched_from.session_id')
    expect(options.attributes).not.toHaveProperty('harness.branched_from.run_id')
  })

  it('links a new turn to the previous run and records the run it continues', () => {
    const { tracer, startSpan } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)

    observer.onRunStart!({ ...runCtx({ runId: 'R2' }), continuedFrom: { runId: 'R1', carrier } })

    const options = optionsOf(startSpan)
    expect(options.links).toEqual([{ context: expect.objectContaining(remote), attributes: { 'harness.link.type': 'continued_from' } }])
    expect(options.attributes['harness.continued_from.run_id']).toBe('R1')
    expect(options.attributes).not.toHaveProperty('harness.resumed_from.run_id')
    expect(options.attributes).not.toHaveProperty('harness.branched_from.session_id')
    expect(options.attributes).not.toHaveProperty('harness.branched_from.run_id')
  })

  it.each([
    { name: 'no carrier', ref: { runId: 'R1' } },
    { name: 'a malformed carrier', ref: { runId: 'R1', carrier: { traceparent: 'garbage' } } },
  ])('records the continued run but adds no link for $name', ({ ref }) => {
    const { tracer, startSpan } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)

    expect(() => observer.onRunStart!({ ...runCtx({ runId: 'R2' }), continuedFrom: ref })).not.toThrow()

    const options = optionsOf(startSpan)
    expect(options.attributes['harness.continued_from.run_id']).toBe('R1')
    expect('links' in options).toBe(false)
  })

  it('records harness.request.id on the root span only when the run has a requestId', () => {
    const { tracer, startSpan } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)

    observer.onRunStart!({ ...runCtx({ runId: 'R1' }), requestId: 'q1' })
    observer.onRunStart!(runCtx({ runId: 'R2' }))

    expect(optionsOf(startSpan, 0).attributes['harness.request.id']).toBe('q1')
    expect(optionsOf(startSpan, 1).attributes).not.toHaveProperty('harness.request.id')
  })

  it.each([
    { name: 'resumedFrom', ref: { resumedFrom: { runId: 'R1', carrier } }, attribute: 'harness.resumed_from.run_id' },
    { name: 'continuedFrom', ref: { continuedFrom: { runId: 'R1', carrier } }, attribute: 'harness.continued_from.run_id' },
  ])('records harness.request.id together with $name', ({ ref, attribute }) => {
    const { tracer, startSpan } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)

    observer.onRunStart!({ ...runCtx({ runId: 'R2' }), requestId: 'q1', ...ref })

    const options = optionsOf(startSpan)
    expect(options.attributes['harness.request.id']).toBe('q1')
    expect(options.attributes[attribute]).toBe('R1')
  })

  it('keeps the request id and the continued run out of harness.run.duration', () => {
    const { tracer } = makeRecordingTracer()
    const { meterProvider, histogram } = makeMeterProvider()
    const observer = createOtelObserver(tracer, { meterProvider })
    const ctx = { ...runCtx({ runId: 'R2' }), requestId: 'q1', continuedFrom: { runId: 'R1', carrier } }
    observer.onRunStart!(ctx)

    observer.onRunEnd!(ctx, { signal: 'done', durationMs: 1000 })

    expect(histogram.record).toHaveBeenCalledWith(1, { 'harness.agent.id': 'agent-1', 'harness.run.signal': 'done' })
  })

  it('never gives a branch span a link, the continued run or the request id', () => {
    const { tracer, startSpan } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx({ runId: 'R2' }))
    observer.onStepStart!(stepCtx({ runId: 'R2', stepName: 'fork' }))

    observer.onRunStart!({ ...runCtx({ runId: 'R2', branchPath: ['a'] }), requestId: 'q1', continuedFrom: { runId: 'R1', carrier } })

    const branchOptions = optionsOf(startSpan, 2)
    expect(startSpan.mock.calls[2]![0]).toBe('harness.branch a')
    expect('links' in branchOptions).toBe(false)
    expect(branchOptions.attributes).not.toHaveProperty('harness.continued_from.run_id')
    expect(branchOptions.attributes).not.toHaveProperty('harness.request.id')
  })

  it.each([
    {
      name: 'resumedFrom over continuedFrom',
      refs: { resumedFrom: { runId: 'R1', carrier }, continuedFrom: { runId: 'R0', carrier } },
      type: 'resumed_from',
      kept: { 'harness.resumed_from.run_id': 'R1' },
      dropped: ['harness.continued_from.run_id'],
    },
    {
      name: 'branchedFrom over continuedFrom',
      refs: { branchedFrom: { sessionId: 'S0', runId: 'R1', carrier }, continuedFrom: { runId: 'R0', carrier } },
      type: 'branched_from',
      kept: { 'harness.branched_from.session_id': 'S0', 'harness.branched_from.run_id': 'R1' },
      dropped: ['harness.continued_from.run_id'],
    },
  ])('takes the link and the attributes from the same reference: $name', ({ refs, type, kept, dropped }) => {
    const { tracer, startSpan } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)

    observer.onRunStart!({ ...runCtx({ runId: 'R2' }), ...refs })

    const options = optionsOf(startSpan)
    expect(options.links).toEqual([{ context: expect.objectContaining(remote), attributes: { 'harness.link.type': type } }])
    for (const [key, value] of Object.entries(kept)) expect(options.attributes[key]).toBe(value)
    for (const key of dropped) expect(options.attributes).not.toHaveProperty(key)
  })

  it('never links a branch span or gives it reference attributes', () => {
    const { tracer, startSpan } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx({ runId: 'R2' }))
    observer.onStepStart!(stepCtx({ runId: 'R2', stepName: 'fork' }))

    observer.onRunStart!({ ...runCtx({ runId: 'R2', branchPath: ['a'] }), resumedFrom: { runId: 'R1', carrier } })

    const branchOptions = optionsOf(startSpan, 2)
    expect(startSpan.mock.calls[2]![0]).toBe('harness.branch a')
    expect('links' in branchOptions).toBe(false)
    expect(branchOptions.attributes).not.toHaveProperty('harness.resumed_from.run_id')
  })

  it('carry returns the root span context as traceparent and tracestate', () => {
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx({ runId: 'R1' }))
    vi.mocked(spanNamed('harness.run agent-1').spanContext).mockReturnValue({ traceId: TRACE, spanId: SPAN, traceFlags: 1, traceState: createTraceState('vendor1=a') })

    expect(observer.carry!(runCtx({ runId: 'R1' }))).toEqual({ traceparent: `00-${TRACE}-${SPAN}-01`, tracestate: 'vendor1=a' })
  })

  it('carry still carries a root that is not recording, with its sampled bit unset', () => {
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx({ runId: 'R1' }))
    const root = spanNamed('harness.run agent-1')
    vi.mocked(root.isRecording).mockReturnValue(false)
    vi.mocked(root.spanContext).mockReturnValue({ traceId: TRACE, spanId: SPAN, traceFlags: 0 })

    expect(observer.carry!(runCtx({ runId: 'R1' }))).toEqual({ traceparent: `00-${TRACE}-${SPAN}-00` })
  })

  it.each([
    { name: 'the root span context is not valid', ctx: runCtx({ runId: 'R1' }) },
    { name: 'the context is a branch', ctx: runCtx({ runId: 'R1', branchPath: ['a'] }) },
    { name: 'no run with that id started', ctx: runCtx({ runId: 'unknown' }) },
  ])('carry returns undefined when $name', ({ ctx }) => {
    const { tracer } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx({ runId: 'R1' }))

    expect(observer.carry!(ctx)).toBeUndefined()
  })

  it('carry returns each run its own root context when one observer serves two runs', () => {
    const { tracer, startSpan } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx({ runId: 'R1' }))
    observer.onRunStart!(runCtx({ runId: 'R2' }))
    const rootOf = (i: number): Span => startSpan.mock.results[i]!.value as Span
    vi.mocked(rootOf(0).spanContext).mockReturnValue({ traceId: TRACE, spanId: '1111111111111111', traceFlags: 1 })
    vi.mocked(rootOf(1).spanContext).mockReturnValue({ traceId: TRACE, spanId: '2222222222222222', traceFlags: 1 })

    expect(observer.carry!(runCtx({ runId: 'R1' }))).toEqual({ traceparent: `00-${TRACE}-1111111111111111-01` })
    expect(observer.carry!(runCtx({ runId: 'R2' }))).toEqual({ traceparent: `00-${TRACE}-2222222222222222-01` })
  })

  it('a carried context comes back as the next run\'s link', () => {
    const { tracer, startSpan } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx({ runId: 'R1' }))
    const rootContext = { traceId: TRACE, spanId: SPAN, traceFlags: 1, traceState: createTraceState('vendor1=a') }
    vi.mocked((startSpan.mock.results[0]!.value as Span).spanContext).mockReturnValue(rootContext)
    const carried = observer.carry!(runCtx({ runId: 'R1' }))!

    observer.onRunStart!({ ...runCtx({ runId: 'R2' }), resumedFrom: { runId: 'R1', carrier: carried } })

    const link = (optionsOf(startSpan, 1).links as Array<{ context: SpanContext }>)[0]!
    expect(link.context).toMatchObject({ traceId: TRACE, spanId: SPAN, traceFlags: 1, isRemote: true })
    expect(link.context.traceState!.serialize()).toBe('vendor1=a')
  })
})

describe('lineages keyed by run', () => {

  it('keeps two runs sharing one observer in separate trees', () => {
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    const r1 = runCtx({ agentId: 'main', runId: 'R1' })
    const r2 = runCtx({ agentId: 'sub', runId: 'R2' })
    observer.onRunStart!(r1)
    observer.onStepStart!(stepCtx({ stepName: 's', runId: 'R1' }))

    observer.onRunStart!(r2)
    observer.onStepStart!(stepCtx({ stepName: 's', runId: 'R2' }))
    observer.onStepSettled!(stepCtx({ stepName: 's', runId: 'R2' }), settled('ok'))
    observer.onRunEnd!(r2, { signal: 'done', durationMs: 1 })

    expect(spanNamed('harness.step s', 1).end).toHaveBeenCalledOnce()
    expect(spanNamed('harness.run sub').end).toHaveBeenCalledOnce()
    expect(spanNamed('harness.step s', 0).end).not.toHaveBeenCalled()
    expect(spanNamed('harness.run main').end).not.toHaveBeenCalled()
  })

  it('does not collide branch paths that join to the same string', () => {
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx())
    observer.onStepStart!(stepCtx({ stepName: 'f' }))
    observer.onRunStart!(runCtx({ branchPath: ['a'] }))
    observer.onStepStart!(stepCtx({ stepName: 'g', branchPath: ['a'] }))
    observer.onRunStart!(runCtx({ branchPath: ['a', 'b'] }))
    observer.onRunStart!(runCtx({ branchPath: ['a/b'] }))
    observer.onStepStart!(stepCtx({ stepName: 'x', branchPath: ['a', 'b'] }))
    observer.onStepStart!(stepCtx({ stepName: 'y', branchPath: ['a/b'] }))

    observer.onStepSettled!(stepCtx({ stepName: 'x', branchPath: ['a', 'b'] }), settled('ok'))

    expect(spanNamed('harness.step x').end).toHaveBeenCalledOnce()
    expect(spanNamed('harness.step y').end).not.toHaveBeenCalled()
  })

  it("restarting an open run ends that run's lineages only", () => {
    const { tracer, startSpan, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx({ agentId: 'main', runId: 'R1' }))
    observer.onStepStart!(stepCtx({ stepName: 'work', runId: 'R1' }))
    observer.onRunStart!(runCtx({ agentId: 'main', runId: 'R1', branchPath: ['x'] }))
    observer.onStepStart!(stepCtx({ stepName: 'bx', runId: 'R1', branchPath: ['x'] }))
    observer.onRunStart!(runCtx({ agentId: 'other', runId: 'R2' }))
    observer.onStepStart!(stepCtx({ stepName: 'o', runId: 'R2' }))
    const r1Spans = [spanNamed('harness.run main'), spanNamed('harness.step work'), spanNamed('harness.branch x'), spanNamed('harness.step bx')]
    const r2Spans = [spanNamed('harness.run other'), spanNamed('harness.step o')]
    const startsBefore = startSpan.mock.calls.length

    observer.onRunStart!(runCtx({ agentId: 'main', runId: 'R1' }))

    for (const span of r1Spans) expect(span.end).toHaveBeenCalledOnce()
    for (const span of r2Spans) expect(span.end).not.toHaveBeenCalled()
    expect(startSpan.mock.calls.length).toBe(startsBefore + 1)
  })

  it('restarting an open branch ends that branch and its nested branches only', () => {
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx())
    observer.onStepStart!(stepCtx({ stepName: 'f' }))
    observer.onRunStart!(runCtx({ branchPath: ['x'] }))
    observer.onStepStart!(stepCtx({ stepName: 'g', branchPath: ['x'] }))
    observer.onRunStart!(runCtx({ branchPath: ['x', 'y'] }))
    observer.onRunStart!(runCtx({ branchPath: ['z'] }))

    observer.onRunStart!(runCtx({ branchPath: ['x'] }))

    expect(spanNamed('harness.branch x', 0).end).toHaveBeenCalledOnce()
    expect(spanNamed('harness.step g').end).toHaveBeenCalledOnce()
    expect(spanNamed('harness.branch y').end).toHaveBeenCalledOnce()
    expect(spanNamed('harness.run agent-1').end).not.toHaveBeenCalled()
    expect(spanNamed('harness.step f').end).not.toHaveBeenCalled()
    expect(spanNamed('harness.branch z').end).not.toHaveBeenCalled()
  })

  it('does not isolate runs with an empty runId', () => {
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx({ agentId: 'first', runId: '' }))

    observer.onRunStart!(runCtx({ agentId: 'second', runId: '' }))

    expect(spanNamed('harness.run first').end).toHaveBeenCalledOnce()
  })
})

// ---- Metric ----

describe('harness.run.duration', () => {

  it('creates one meter and one histogram at construction, scoped to the package version', () => {
    const { tracer } = makeRecordingTracer()
    const { meterProvider, getMeter, createHistogram } = makeMeterProvider()

    createOtelObserver(tracer, { meterProvider })

    expect(getMeter).toHaveBeenCalledOnce()
    expect(getMeter).toHaveBeenCalledWith('@noetaris/harness-otel', PACKAGE_VERSION)
    expect(createHistogram).toHaveBeenCalledOnce()
    expect(createHistogram).toHaveBeenCalledWith('harness.run.duration', { unit: 's' })
  })

  it('records a top-level run in seconds with the agent id and signal', () => {
    const { tracer } = makeRecordingTracer()
    const { meterProvider, histogram } = makeMeterProvider()
    const observer = createOtelObserver(tracer, { meterProvider })
    observer.onRunStart!(runCtx())

    observer.onRunEnd!(runCtx(), { signal: 'done', durationMs: 2500 })

    expect(histogram.record).toHaveBeenCalledWith(2.5, { 'harness.agent.id': 'agent-1', 'harness.run.signal': 'done' })
  })

  it('records nothing and does not throw without a meterProvider', () => {
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx())

    expect(() => observer.onRunEnd!(runCtx(), { signal: 'done', durationMs: 500 })).not.toThrow()
    expect(spanNamed('harness.run agent-1').end).toHaveBeenCalledOnce()
  })
})

// ---- Events nobody claims ----

describe('unclaimed events', () => {

  it('adds the event name to the step span, or the run span when no step is open, without the payload', () => {
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx())

    observer.onEvent!(stepCtx(), 'custom.before', { secret: 1 })
    observer.onStepStart!(stepCtx())
    observer.onEvent!(stepCtx(), 'custom.during', { secret: 2 })

    expect(spanNamed('harness.run agent-1').addEvent).toHaveBeenCalledWith('custom.before')
    expect(spanNamed('harness.step step-1').addEvent).toHaveBeenCalledWith('custom.during')
    expect(vi.mocked(spanNamed('harness.step step-1').addEvent).mock.calls[0]).toHaveLength(1)
  })

  it('does nothing for an event outside any started run', () => {
    const { tracer, startSpan } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)

    expect(() => observer.onEvent!(stepCtx(), 'custom', {})).not.toThrow()
    expect(startSpan).not.toHaveBeenCalled()
  })

  it.each([
    ['llm.request', { callId: 'c1', modelId: 'm', providerName: 'p' }],
    ['llm.response', { callId: 'c1', modelId: 'm', providerName: 'p', stopReason: 'end', tokens: { input: 1, output: 1 } }],
    ['llm.error', { callId: 'c1', modelId: 'm', providerName: 'p', error: new Error('x') }],
    ['tool.call', { toolName: 'search', toolCallId: 't1' }],
    ['tool.result', { toolName: 'search', toolCallId: 't1', durationMs: 1 }],
  ])('treats %s like any other event without an extension', (type, payload) => {
    const { tracer, startSpan, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx())
    observer.onStepStart!(stepCtx())
    const startsBefore = startSpan.mock.calls.length

    observer.onEvent!(stepCtx(), type, payload)

    expect(spanNamed('harness.step step-1').addEvent).toHaveBeenCalledWith(type)
    expect(startSpan.mock.calls.length).toBe(startsBefore)
  })

  it('writes no gen_ai.* attribute anywhere in a run', () => {
    const { tracer, startSpan } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx())
    observer.onStepStart!(stepCtx({ stepName: 'review' }))
    observer.onEvent!(stepCtx({ stepName: 'review' }), 'llm.request', { callId: 'c1', modelId: 'm', providerName: 'p' })
    observer.onEvent!(stepCtx({ stepName: 'review' }), 'llm.response', { callId: 'c1', modelId: 'm', providerName: 'p', stopReason: 'end', tokens: { input: 1, output: 1 } })
    observer.onEvent!(stepCtx({ stepName: 'review' }), 'tool.call', { toolName: 'search', toolCallId: 't1' })
    observer.onEvent!(stepCtx({ stepName: 'review' }), 'tool.result', { toolName: 'search', toolCallId: 't1', durationMs: 1 })
    observer.onRunStart!(runCtx({ branchPath: ['credit'] }))
    observer.onRunEnd!(runCtx({ branchPath: ['credit'] }), { signal: 'done', durationMs: 1 })
    observer.onStepSettled!(stepCtx({ stepName: 'review' }), settled('error', { error: new Error('e') }))
    observer.onRunEnd!(runCtx(), { signal: '$error', durationMs: 1, error: new Error('e') })

    const keys: string[] = []
    startSpan.mock.calls.forEach((call, i) => {
      keys.push(...Object.keys((call[1] as { attributes?: Attributes } | undefined)?.attributes ?? {}))
      const span = startSpan.mock.results[i]!.value as Span
      keys.push(...vi.mocked(span.setAttribute).mock.calls.map(c => c[0]))
      keys.push(...vi.mocked(span.setAttributes).mock.calls.flatMap(c => Object.keys(c[0])))
    })
    expect(keys.length).toBeGreaterThan(0)
    expect(keys.filter(k => k.startsWith('gen_ai.'))).toEqual([])
  })
})

// ---- Extension contract ----

describe('extensions', () => {

  it('calls each factory once per observer, with the tracer and meterProvider', () => {
    const log: LogEntry[] = []
    const a = fakeExtension('A', log)
    const { tracer } = makeRecordingTracer()
    const { meterProvider } = makeMeterProvider()

    const first = createOtelObserver(tracer, { meterProvider, extensions: [a.extension] })
    const second = createOtelObserver(tracer, { extensions: [a.extension] })
    first.onRunStart!(runCtx({ runId: 'R1' }))
    first.onRunStart!(runCtx({ runId: 'R2' }))
    second.onRunStart!(runCtx({ runId: 'R1' }))

    expect(a.envs).toEqual([{ tracer, meterProvider }, { tracer, meterProvider: undefined }])
    expect(a.states).toHaveLength(3)
    // each observer drives its own lineage for R1: no '$abandoned' crosses observers
    expect(hooksOf(log, 'onRunEnd')).toEqual([])
  })

  it('opens a run in order: decorateRun of each extension, the root span, then createState of each', () => {
    const log: LogEntry[] = []
    const a = fakeExtension('A', log)
    const b = fakeExtension('B', log)
    const { tracer, startSpan } = makeRecordingTracer()
    startSpan.mockImplementation((name: string) => { log.push(['tracer', 'startSpan', name]); return makeMockSpan() })
    const observer = createOtelObserver(tracer, { extensions: [a.extension, b.extension] })

    observer.onRunStart!(runCtx())

    expect(log.map(([e, h, arg]) => (e === 'tracer' ? `startSpan ${String(arg)}` : `${e}.${h}`)))
      .toEqual(['A.decorateRun', 'B.decorateRun', 'startSpan harness.run agent-1', 'A.createState', 'B.createState'])
  })

  it.each([
    ['both name it: the later one wins', { name: 'from A' }, { name: 'from B' }, 'from B'],
    ['only the earlier one names it', { name: 'from A' }, { attributes: { b: 1 } }, 'from A'],
    ['nobody names it', { attributes: { a: 1 } }, {}, 'harness.run agent-1'],
  ])('names the root when %s', (_case, decorateA, decorateB, expected) => {
    const log: LogEntry[] = []
    const { tracer, startSpan } = makeRecordingTracer()
    const observer = createOtelObserver(tracer, {
      extensions: [fakeExtension('A', log, { decorate: decorateA }).extension, fakeExtension('B', log, { decorate: decorateB }).extension],
    })

    observer.onRunStart!(runCtx())

    expect(startSpan.mock.calls[0]![0]).toBe(expected)
  })

  it('merges root attributes as user < built-ins < earlier extension < later extension', () => {
    const log: LogEntry[] = []
    const { tracer, startSpan } = makeRecordingTracer()
    const observer = createOtelObserver(tracer, {
      attributes: { user: 'u', 'harness.agent.id': 'user', clash: 'user' },
      extensions: [
        fakeExtension('A', log, { decorate: { attributes: { 'harness.agent.id': 'A', clash: 'A', a: 'a' } } }).extension,
        fakeExtension('B', log, { decorate: { attributes: { clash: 'B' } } }).extension,
      ],
    })

    observer.onRunStart!(runCtx())

    expect((startSpan.mock.calls[0]![1] as { attributes: Attributes }).attributes).toEqual({
      user: 'u', 'harness.agent.id': 'A', clash: 'B', a: 'a', 'harness.session.id': 'sess-1', 'harness.run.id': 'run-1',
    })
  })

  it('decorates only the top-level run and gives createState the lineage identity only', () => {
    const log: LogEntry[] = []
    const a = fakeExtension('A', log)
    const { tracer } = makeRecordingTracer()
    const observer = createOtelObserver(tracer, { extensions: [a.extension] })

    observer.onRunStart!(runCtx({ runId: 'R1', parentRunId: 'P', instanceId: 'I' }))
    observer.onStepStart!(stepCtx({ stepName: 'review', runId: 'R1' }))
    observer.onRunStart!(runCtx({ runId: 'R1', branchPath: ['credit'], parentRunId: 'P', instanceId: 'I' }))

    expect(hooksOf(log, 'decorateRun')).toHaveLength(1)
    expect(hooksOf(log, 'createState').map(([, , arg]) => arg)).toEqual([
      { agentId: 'agent-1', sessionId: 'sess-1', runId: 'R1' },
      { agentId: 'agent-1', sessionId: 'sess-1', runId: 'R1', branchPath: ['credit'] },
    ])
  })

  it('routes a claimed event to every claimer with its lineage state, and not to addEvent', () => {
    const log: LogEntry[] = []
    const a = fakeExtension('A', log, { claims: ['tool.call'] })
    const b = fakeExtension('B', log, { claims: ['tool.call', 'llm.request'] })
    const c = fakeExtension('C', log, { claims: ['other'] })
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer, { extensions: [a.extension, b.extension, c.extension] })
    observer.onRunStart!(runCtx())
    observer.onStepStart!(stepCtx())
    const payload = { toolName: 'search', toolCallId: 't1' }

    observer.onEvent!(stepCtx(), 'tool.call', payload)

    const events = hooksOf(log, 'onEvent')
    expect(events.map(([e]) => e)).toEqual(['A', 'B'])
    const [, , arg] = events[0]!
    const e = arg as { ctx: unknown; type: string; payload: unknown; state: FakeState; parent: Context }
    expect(e.ctx).toEqual(stepCtx())
    expect(e.type).toBe('tool.call')
    expect(e.payload).toBe(payload)
    expect(e.state).toBe(a.states[0])
    expect(spanNamed('harness.step step-1').addEvent).not.toHaveBeenCalled()
  })

  it('resolves the parent to the step span, else the run span, else the active context, without a context manager', () => {
    const log: LogEntry[] = []
    const a = fakeExtension('A', log, { claims: ['x'] })
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer, { extensions: [a.extension] })
    const parents = () => hooksOf(log, 'onEvent').map(([, , arg]) => (arg as { parent: Context }).parent)

    observer.onRunStart!(runCtx({ runId: 'R1' }))
    observer.onEvent!(stepCtx({ runId: 'R1' }), 'x', {})
    observer.onStepStart!(stepCtx({ runId: 'R1' }))
    observer.onEvent!(stepCtx({ runId: 'R1' }), 'x', {})
    observer.onStepStart!(stepCtx({ runId: 'ORPHAN' }))
    observer.onEvent!(stepCtx({ runId: 'ORPHAN' }), 'x', {})

    const [beforeStep, inStep, orphan] = parents()
    expect(trace.getSpan(beforeStep!)).toBe(spanNamed('harness.run agent-1'))
    expect(trace.getSpan(inStep!)).toBe(spanNamed('harness.step step-1'))
    expect(orphan).toBe(context.active())
    expect(orphan).toBe(ROOT_CONTEXT)
  })

  it('ends a lineage with the extensions first, in order, then the core; the error key only when the run had one', () => {
    const log: LogEntry[] = []
    const a = fakeExtension('A', log)
    const b = fakeExtension('B', log)
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer, { extensions: [a.extension, b.extension] })
    observer.onRunStart!(runCtx({ runId: 'R1' }))
    observer.onRunStart!(runCtx({ runId: 'R2' }))
    const failure = new Error('boom')

    observer.onRunEnd!(runCtx({ runId: 'R1' }), { signal: 'done', durationMs: 7 })
    observer.onRunEnd!(runCtx({ runId: 'R2' }), { signal: '$error', durationMs: 8, error: failure })

    expect(hooksOf(log, 'onRunEnd').map(([e]) => e)).toEqual(['A', 'B', 'A', 'B'])
    const [r1, r2] = runEndsOf(log, 'A')
    expect(r1).toEqual({
      lineage: { agentId: 'agent-1', sessionId: 'sess-1', runId: 'R1' },
      signal: 'done', durationMs: 7, span: spanNamed('harness.run agent-1', 0), state: a.states[0], parent: undefined,
      spanEndedBefore: 0,
    })
    expect('error' in r1!).toBe(false)
    expect(r2!.error).toBe(failure)
    expect(r2!.spanEndedBefore).toBe(0)
    expect(spanNamed('harness.run agent-1', 1).end).toHaveBeenCalledOnce()
  })

  it("gives a branch's onRunEnd the containing lineage's state for the same extension, for roll-ups", () => {
    const log: LogEntry[] = []
    const a = fakeExtension('A', log, { claims: ['x'] })
    const b = fakeExtension('B', log, { claims: ['x'] })
    const { tracer } = makeRecordingTracer()
    const observer = createOtelObserver(tracer, { extensions: [a.extension, b.extension] })
    observer.onRunStart!(runCtx())
    observer.onStepStart!(stepCtx({ stepName: 'review' }))
    observer.onRunStart!(runCtx({ branchPath: ['credit'] }))
    observer.onEvent!(stepCtx({ branchPath: ['credit'] }), 'x', {})
    observer.onEvent!(stepCtx({ branchPath: ['credit'] }), 'x', {})
    observer.onEvent!(stepCtx({ stepName: 'review' }), 'x', {})

    observer.onRunEnd!(runCtx({ branchPath: ['credit'] }), { signal: 'done', durationMs: 1 })
    observer.onRunEnd!(runCtx(), { signal: 'done', durationMs: 1 })

    const [aRoot, aBranch] = a.states
    expect(runEndsOf(log, 'A')[0]!.parent).toBe(aRoot)
    expect(runEndsOf(log, 'B')[0]!.parent).toBe(b.states[0])
    expect(aRoot!.rolledUp).toBe(2)
    expect(aBranch!.own).toBe(2)
    expect(aRoot!.own).toBe(1)
  })

  it('creates state for an orphan lineage and still ends it with the extensions', () => {
    const log: LogEntry[] = []
    const a = fakeExtension('A', log)
    const { tracer } = makeRecordingTracer()
    const observer = createOtelObserver(tracer, { extensions: [a.extension] })

    observer.onStepStart!(stepCtx({ runId: 'R1' }))
    observer.onRunEnd!(runCtx({ runId: 'R1' }), { signal: 'done', durationMs: 1 })
    observer.onRunStart!(runCtx({ runId: 'R1' }))

    expect(hooksOf(log, 'createState')).toHaveLength(2)
    const ends = runEndsOf(log, 'A')
    expect(ends).toHaveLength(1)
    expect(ends[0]!.span).toBeUndefined()
    expect(ends[0]!.signal).toBe('done')
  })

  it('abandons a restarted run and its open branches, deepest first, telling the extensions', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000)
    const log: LogEntry[] = []
    const a = fakeExtension('A', log)
    const { tracer, spanNamed } = makeRecordingTracer()
    const { meterProvider, histogram } = makeMeterProvider()
    const observer = createOtelObserver(tracer, { meterProvider, extensions: [a.extension] })
    observer.onRunStart!(runCtx({ runId: 'R1' }))
    observer.onStepStart!(stepCtx({ stepName: 'review', runId: 'R1' }))
    observer.onRunStart!(runCtx({ runId: 'R1', branchPath: ['credit'] }))
    vi.setSystemTime(1_250)

    observer.onRunStart!(runCtx({ runId: 'R1' }))

    const [branchEnd, runEnd] = runEndsOf(log, 'A')
    expect((branchEnd!.lineage as LineageInfo).branchPath).toEqual(['credit'])
    expect((runEnd!.lineage as LineageInfo).branchPath).toBeUndefined()
    for (const end of [branchEnd!, runEnd!]) {
      expect(end.signal).toBe('$abandoned')
      expect(end.durationMs).toBe(250)
      expect('error' in end).toBe(false)
      expect(end.spanEndedBefore).toBe(0)
    }
    expect(branchEnd!.parent).toBe(a.states[0])
    expect(runEnd!.parent).toBeUndefined()
    expect(spanNamed('harness.branch credit').setAttribute).toHaveBeenCalledWith('harness.run.signal', '$abandoned')
    expect(spanNamed('harness.run agent-1', 0).setAttribute).toHaveBeenCalledWith('harness.run.signal', '$abandoned')
    expect(spanNamed('harness.run agent-1', 0).end).toHaveBeenCalledOnce()
    expect(histogram.record).not.toHaveBeenCalled()
  })

  it('keeps serving the other claimers when one throws in onEvent, then rethrows the first error', () => {
    const log: LogEntry[] = []
    const errA = new Error('A failed')
    const errB = new Error('B failed')
    const a = fakeExtension('A', log, { claims: ['x'], throwIn: { onEvent: errA } })
    const b = fakeExtension('B', log, { claims: ['x'], throwIn: { onEvent: errB } })
    const { tracer } = makeRecordingTracer()
    const observer = createOtelObserver(tracer, { extensions: [a.extension, b.extension] })
    observer.onRunStart!(runCtx())

    let thrown: unknown
    try { observer.onEvent!(stepCtx(), 'x', {}) } catch (e) { thrown = e }

    expect(hooksOf(log, 'onEvent').map(([e]) => e)).toEqual(['A', 'B'])
    expect(thrown).toBe(errA)
  })

  it('still ends the root when extensions throw in onRunEnd, then rethrows the first error', () => {
    const log: LogEntry[] = []
    const errA = new Error('A failed')
    const errB = new Error('B failed')
    const a = fakeExtension('A', log, { throwIn: { onRunEnd: errA } })
    const b = fakeExtension('B', log, { throwIn: { onRunEnd: errB } })
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer, { extensions: [a.extension, b.extension] })
    observer.onRunStart!(runCtx())

    let thrown: unknown
    try { observer.onRunEnd!(runCtx(), { signal: 'done', durationMs: 1 }) } catch (e) { thrown = e }

    expect(thrown).toBe(errA)
    expect(hooksOf(log, 'onRunEnd').map(([e]) => e)).toEqual(['A', 'B'])
    const root = spanNamed('harness.run agent-1')
    expect(root.setAttribute).toHaveBeenCalledWith('harness.run.signal', 'done')
    expect(root.end).toHaveBeenCalledOnce()
    // the lineage is gone: a new start is not a restart
    observer.onRunStart!(runCtx())
    expect(hooksOf(log, 'onRunEnd')).toHaveLength(2)
  })

  it('still starts the root and creates every state when decorateRun throws, then rethrows', () => {
    const log: LogEntry[] = []
    const errA = new Error('decorate failed')
    const a = fakeExtension('A', log, { throwIn: { decorateRun: errA }, decorate: { name: 'never' } })
    const b = fakeExtension('B', log)
    const { tracer, startSpan } = makeRecordingTracer()
    const observer = createOtelObserver(tracer, { extensions: [a.extension, b.extension] })

    expect(() => observer.onRunStart!(runCtx())).toThrow(errA)

    expect(startSpan.mock.calls[0]![0]).toBe('harness.run agent-1')
    expect(a.states).toHaveLength(1)
    expect(b.states).toHaveLength(1)
  })

  it('skips an extension for a lineage whose createState threw, and serves the others', () => {
    const log: LogEntry[] = []
    const errA = new Error('state failed')
    const a = fakeExtension('A', log, { claims: ['x'], throwIn: { createState: errA }, scope: () => makeMockSpan() })
    const b = fakeExtension('B', log, { claims: ['x'] })
    const { tracer } = makeRecordingTracer()
    const observer = createOtelObserver(tracer, { extensions: [a.extension, b.extension] })

    expect(() => observer.onRunStart!(runCtx())).toThrow(errA)
    observer.onStepStart!(stepCtx())
    observer.onEvent!(stepCtx(), 'x', {})
    void observer.wrap!(stepCtx(), { kind: 'event', type: 'x', payload: {} }, async () => undefined)
    observer.onRunEnd!(runCtx(), { signal: 'done', durationMs: 1 })

    expect(log.filter(([e, h]) => e === 'A' && h !== 'decorateRun' && h !== 'createState')).toEqual([])
    expect(hooksOf(log, 'onEvent').map(([e]) => e)).toEqual(['B'])
    expect(runEndsOf(log, 'B')).toHaveLength(1)
  })

  it('serves an extension that has only createState: claimed events are swallowed and runs still end', () => {
    const minimal: OtelExtension = () => ({ name: 'minimal', claims: ['x'], createState: () => ({}) })
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer, { extensions: [minimal] })
    observer.onRunStart!(runCtx())
    observer.onStepStart!(stepCtx())

    expect(() => observer.onEvent!(stepCtx(), 'x', {})).not.toThrow()
    observer.onStepSettled!(stepCtx(), settled('ok'))
    expect(() => observer.onRunEnd!(runCtx(), { signal: 'done', durationMs: 1 })).not.toThrow()

    expect(spanNamed('harness.step step-1').addEvent).not.toHaveBeenCalled()
    expect(spanNamed('harness.run agent-1').end).toHaveBeenCalledOnce()
  })

  it('throws from createOtelObserver when a factory throws', () => {
    const failure = new Error('factory failed')
    const { tracer } = makeRecordingTracer()
    const broken: OtelExtension = () => { throw failure }

    expect(() => createOtelObserver(tracer, { extensions: [broken] })).toThrow(failure)
  })

  it('calls no extension for an event outside any started run', () => {
    const log: LogEntry[] = []
    const a = fakeExtension('A', log, { claims: ['x'] })
    const { tracer } = makeRecordingTracer()
    const observer = createOtelObserver(tracer, { extensions: [a.extension] })

    expect(() => observer.onEvent!(stepCtx(), 'x', {})).not.toThrow()

    expect(hooksOf(log, 'onEvent')).toEqual([])
  })

  it('parents a branch under the container root span when no step is open there', () => {
    const { tracer, startSpan, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx())

    observer.onRunStart!(runCtx({ branchPath: ['credit'] }))

    const call = startSpan.mock.calls[1]!
    expect(call[0]).toBe('harness.branch credit')
    expect(parentSpanOf(call[2])).toBe(spanNamed('harness.run agent-1'))
  })

  it('starts no span for a branch with no containing lineage, but still gives it state', () => {
    const log: LogEntry[] = []
    const a = fakeExtension('A', log)
    const { tracer, startSpan } = makeRecordingTracer()
    const observer = createOtelObserver(tracer, { extensions: [a.extension] })

    observer.onRunStart!(runCtx({ branchPath: ['credit'] }))
    observer.onRunEnd!(runCtx({ branchPath: ['credit'] }), { signal: 'done', durationMs: 1 })

    expect(startSpan).not.toHaveBeenCalled()
    expect(a.states).toHaveLength(1)
    const [end] = runEndsOf(log, 'A')
    expect(end!.span).toBeUndefined()
    expect(end!.parent).toBeUndefined()
  })

  it("gives no parent state to a branch whose container's createState threw for that extension", () => {
    const log: LogEntry[] = []
    const errA = new Error('state failed')
    const a = fakeExtension('A', log, {
      throwIn: { createState: errA },
      throwWhen: (_hook, arg) => (arg as LineageInfo).branchPath === undefined,
    })
    const b = fakeExtension('B', log)
    const { tracer } = makeRecordingTracer()
    const observer = createOtelObserver(tracer, { extensions: [a.extension, b.extension] })
    expect(() => observer.onRunStart!(runCtx())).toThrow(errA)
    observer.onStepStart!(stepCtx({ stepName: 'review' }))
    observer.onRunStart!(runCtx({ branchPath: ['credit'] }))

    observer.onRunEnd!(runCtx({ branchPath: ['credit'] }), { signal: 'done', durationMs: 1 })

    expect(runEndsOf(log, 'A')[0]!.parent).toBeUndefined()
    expect(runEndsOf(log, 'B')[0]!.parent).toBe(b.states[0])
  })

  it('does nothing for onRunEnd of a run that never started', () => {
    const log: LogEntry[] = []
    const a = fakeExtension('A', log)
    const { tracer } = makeRecordingTracer()
    const observer = createOtelObserver(tracer, { extensions: [a.extension] })

    expect(() => observer.onRunEnd!(runCtx(), { signal: 'done', durationMs: 1 })).not.toThrow()

    expect(hooksOf(log, 'onRunEnd')).toEqual([])
  })
})
