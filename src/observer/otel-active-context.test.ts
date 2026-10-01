import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { ROOT_CONTEXT, context, createContextKey, trace, type Context, type Span } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import type { WrapScope } from '@noetaris/harness'
import { createOtelObserver } from './otel-observer.js'
import type { OtelExtension } from './extension.js'
import { makeMockSpan, makeRecordingTracer } from './test-helpers.js'

const runCtx = (runId = 'R1', branchPath?: readonly string[], agentId = 'main') =>
  ({ agentId, sessionId: 'sess', runId, ...(branchPath !== undefined ? { branchPath } : {}) })
const stepCtx = (stepName: string, runId = 'R1', branchPath?: readonly string[]) =>
  ({ agentId: 'main', sessionId: 'sess', runId, stepName, ...(branchPath !== undefined ? { branchPath } : {}) })

const STEP: WrapScope = { kind: 'step' }
const activeSpan = () => trace.getSpan(context.active())

// An observer with run R1 started and step 'work' open.
function startedRun(extensions: OtelExtension[] = []) {
  const rec = makeRecordingTracer()
  const observer = createOtelObserver(rec.tracer, { extensions })
  observer.onRunStart!(runCtx())
  observer.onStepStart!(stepCtx('work'))
  return { ...rec, observer, stepSpan: rec.spanNamed('harness.step work') }
}

// An extension that claims `claims`, answers event scopes with `scope`, and records each
// claimed event's resolved parent and every scopeSpan question it is asked.
function probe(claims: string[], scope: (s: WrapScope) => Span | undefined = () => undefined, fail?: unknown) {
  const parents: Context[] = []
  const asked: WrapScope[] = []
  const extension: OtelExtension = () => ({
    name: 'probe',
    claims,
    createState: () => ({}),
    onEvent: (e) => { parents.push(e.parent) },
    scopeSpan: (s) => {
      asked.push(s)
      if (fail !== undefined) throw fail
      return scope(s)
    },
  })
  return { extension, parents, asked }
}

const TOOL_T1: WrapScope = { kind: 'event', type: 'tool.call', payload: { toolCallId: 't1' } }

describe('Observer.wrap — active context', () => {

  beforeAll(() => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  })

  afterAll(() => {
    context.disable()
  })

  it('makes the step span active for the step scope, across awaits', async () => {
    // arrange
    const { observer, stepSpan } = startedRun()

    // act
    const [before, after] = await observer.wrap!(stepCtx('work'), STEP, async () => {
      const first = activeSpan()
      await Promise.resolve()
      await new Promise(r => setTimeout(r, 0))
      return [first, activeSpan()]
    })

    // assert
    expect(before).toBe(stepSpan)
    expect(after).toBe(stepSpan)
  })

  it("resolves a branch step's scope to that branch's step span", async () => {
    // arrange
    const { tracer, spanNamed } = makeRecordingTracer()
    const observer = createOtelObserver(tracer)
    observer.onRunStart!(runCtx())
    observer.onStepStart!(stepCtx('f'))
    observer.onRunStart!(runCtx('R1', ['a']))
    observer.onStepStart!(stepCtx('sa', 'R1', ['a']))

    // act
    const active = await observer.wrap!(stepCtx('sa', 'R1', ['a']), STEP, async () => activeSpan())

    // assert
    expect(active).toBe(spanNamed('harness.step sa'))
    expect(active).not.toBe(spanNamed('harness.step f'))
  })

  it('runs fn in the unchanged context on a scope miss', async () => {
    // arrange
    const { observer, startSpan } = startedRun()
    const outerSpan = makeMockSpan()
    const misses: Array<[ReturnType<typeof stepCtx>, WrapScope]> = [
      [stepCtx('work'), { kind: 'event', type: 'tool.call', payload: { toolCallId: 'unknown' } }],
      [stepCtx('work'), { kind: 'event', type: 'llm.request', payload: {} }],
      [stepCtx('work'), { kind: 'event', type: 'custom.thing', payload: { id: 1 } }],
      [stepCtx('work', 'no-such-run'), STEP],
    ]
    const startsBefore = startSpan.mock.calls.length

    // act
    const results = await context.with(trace.setSpan(ROOT_CONTEXT, outerSpan), () =>
      Promise.all(misses.map(([ctx, scope]) => observer.wrap!(ctx, scope, async () => ({ active: activeSpan(), value: 'v' })))),
    )
    observer.onStepSettled!(stepCtx('work'), { outcome: 'ok', durationMs: 1, next: { kind: 'end' } })
    const noStepSpan = await context.with(trace.setSpan(ROOT_CONTEXT, outerSpan), () =>
      observer.wrap!(stepCtx('work'), STEP, async () => activeSpan()),
    )

    // assert
    for (const r of results) {
      expect(r.value).toBe('v')
      expect(r.active).toBe(outerSpan)
    }
    expect(noStepSpan).toBe(outerSpan)
    expect(startSpan.mock.calls.length).toBe(startsBefore)
  })

  it("returns fn's value and propagates its rejection", async () => {
    // arrange
    const { observer } = startedRun()
    const failure = new Error('step failed')

    // act
    const value = await observer.wrap!(stepCtx('work'), STEP, async () => 'v')
    const failed = observer.wrap!(stepCtx('work'), STEP, async () => { throw failure })

    // assert
    expect(value).toBe('v')
    await expect(failed).rejects.toBe(failure)
  })

  it('keeps other context entries while activating the span', async () => {
    // arrange
    const { observer, stepSpan } = startedRun()
    const key = createContextKey('test-key')

    // act
    const seen = await context.with(ROOT_CONTEXT.setValue(key, 'v'), () =>
      observer.wrap!(stepCtx('work'), STEP, async () => ({ value: context.active().getValue(key), active: activeSpan() })),
    )

    // assert
    expect(seen.value).toBe('v')
    expect(seen.active).toBe(stepSpan)
  })

  it('never starts or ends spans', async () => {
    // arrange
    const toolSpan = makeMockSpan()
    const { observer, startSpan, stepSpan, spanNamed } = startedRun([probe(['tool.call'], () => toolSpan).extension])
    const startsBefore = startSpan.mock.calls.length

    // act
    await observer.wrap!(stepCtx('work'), STEP, async () =>
      observer.wrap!(stepCtx('work'), TOOL_T1, async () => 1),
    )

    // assert
    expect(startSpan.mock.calls.length).toBe(startsBefore)
    expect(stepSpan.end).not.toHaveBeenCalled()
    expect(toolSpan.end).not.toHaveBeenCalled()
    expect(spanNamed('harness.run main').end).not.toHaveBeenCalled()
  })

  it('nests a sub agent root under the span active in the caller', async () => {
    // arrange
    const toolSpan = makeMockSpan()
    const { observer, startSpan, stepSpan } = startedRun([probe(['tool.call'], () => toolSpan).extension])
    const parentOf = (name: string) => {
      const i = startSpan.mock.calls.findIndex(c => c[0] === name)
      return trace.getSpan(startSpan.mock.calls[i]![2]!)
    }

    // act — one sub agent starts inside the step scope, another inside the tool scope
    await observer.wrap!(stepCtx('work'), STEP, async () => { observer.onRunStart!(runCtx('R2', undefined, 'fromStep')) })
    await observer.wrap!(stepCtx('work'), TOOL_T1, async () => { observer.onRunStart!(runCtx('R3', undefined, 'fromTool')) })

    // assert
    expect(parentOf('harness.run fromStep')).toBe(stepSpan)
    expect(parentOf('harness.run fromTool')).toBe(toolSpan)
  })

  it('activates the span of the first extension that answers an event scope, and never asks for the step scope', async () => {
    // arrange
    const x = makeMockSpan()
    const y = makeMockSpan()
    const a = probe([], () => undefined)
    const b = probe([], () => x)
    const c = probe([], () => y)
    const { observer, stepSpan } = startedRun([a.extension, b.extension, c.extension])

    // act
    const inEvent = await observer.wrap!(stepCtx('work'), TOOL_T1, async () => activeSpan())
    const inStep = await observer.wrap!(stepCtx('work'), STEP, async () => activeSpan())

    // assert
    expect(inEvent).toBe(x)
    expect(a.asked).toEqual([TOOL_T1])
    expect(b.asked).toEqual([TOOL_T1])
    expect(c.asked).toEqual([])
    expect(inStep).toBe(stepSpan)
  })

  it('throws before running fn when a scopeSpan throws', () => {
    // arrange
    const failure = new Error('scope failed')
    const { observer } = startedRun([probe([], () => undefined, failure).extension])
    let ran = false

    // act / assert
    expect(() => observer.wrap!(stepCtx('work'), TOOL_T1, async () => { ran = true })).toThrow(failure)
    expect(ran).toBe(false)
  })

  it('resolves an event parent to the ambient span: the step, an event scope, or an app span', async () => {
    // arrange
    const toolSpan = makeMockSpan()
    const appSpan = makeMockSpan()
    const p = probe(['llm.request', 'tool.call'], () => toolSpan)
    const { observer, stepSpan } = startedRun([p.extension])
    const emit = () => observer.onEvent!(stepCtx('work'), 'llm.request', { callId: 'c1' })

    // act
    await observer.wrap!(stepCtx('work'), STEP, async () => { emit() })
    await observer.wrap!(stepCtx('work'), TOOL_T1, async () => { emit() })
    context.with(trace.setSpan(ROOT_CONTEXT, appSpan), emit)

    // assert
    expect(p.parents.map(c => trace.getSpan(c))).toEqual([stepSpan, toolSpan, appSpan])
  })
})
