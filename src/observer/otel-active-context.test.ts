import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { ROOT_CONTEXT, context, createContextKey, trace } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import type { WrapScope } from '@noetaris/harness'
import { createOtelObserver } from './otel-observer.js'
import { makeMockSpan, makeRecordingTracer } from './test-helpers.js'

const runCtx = (runId = 'R1', branchPath?: readonly string[], agentId = 'main') =>
  ({ agentId, sessionId: 'sess', runId, ...(branchPath !== undefined ? { branchPath } : {}) })
const stepCtx = (stepName: string, runId = 'R1', branchPath?: readonly string[]) =>
  ({ agentId: 'main', sessionId: 'sess', runId, stepName, ...(branchPath !== undefined ? { branchPath } : {}) })

const STEP: WrapScope = { kind: 'step' }
const activeSpan = () => trace.getSpan(context.active())

// An observer with run R1 started and step 'work' open.
function startedRun() {
  const rec = makeRecordingTracer()
  const observer = createOtelObserver(rec.tracer)
  observer.onRunStart!(runCtx())
  observer.onStepStart!(stepCtx('work'))
  return { ...rec, observer, stepSpan: rec.spanNamed('harness.step work') }
}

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

  it('makes the tool span active for tool.call by toolCallId', async () => {
    // arrange
    const { observer, spanNamed } = startedRun()
    observer.onEvent!(stepCtx('work'), 'tool.call', { toolName: 'search', toolCallId: 't1' })

    // act
    const active = await observer.wrap!(stepCtx('work'), { kind: 'event', type: 'tool.call', payload: { toolCallId: 't1' } }, async () => activeSpan())

    // assert
    expect(active).toBe(spanNamed('execute_tool search'))
  })

  it('makes the chat span active for llm.request by callId', async () => {
    // arrange
    const { observer, spanNamed } = startedRun()
    observer.onEvent!(stepCtx('work'), 'llm.request', { modelId: 'm', providerName: 'p', callId: 'c1' })

    // act
    const active = await observer.wrap!(stepCtx('work'), { kind: 'event', type: 'llm.request', payload: { callId: 'c1' } }, async () => activeSpan())

    // assert
    expect(active).toBe(spanNamed('chat m'))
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
    const { observer, startSpan, stepSpan, spanNamed } = startedRun()
    observer.onEvent!(stepCtx('work'), 'tool.call', { toolName: 'search', toolCallId: 't1' })
    const startsBefore = startSpan.mock.calls.length

    // act
    await observer.wrap!(stepCtx('work'), STEP, async () =>
      observer.wrap!(stepCtx('work'), { kind: 'event', type: 'tool.call', payload: { toolCallId: 't1' } }, async () => 1),
    )

    // assert
    expect(startSpan.mock.calls.length).toBe(startsBefore)
    expect(stepSpan.end).not.toHaveBeenCalled()
    expect(spanNamed('execute_tool search').end).not.toHaveBeenCalled()
    expect(spanNamed('invoke_agent main').end).not.toHaveBeenCalled()
  })

  it('nests a sub agent root under the span active in the caller', async () => {
    // arrange
    const { observer, startSpan, stepSpan, spanNamed } = startedRun()
    observer.onEvent!(stepCtx('work'), 'tool.call', { toolName: 'search', toolCallId: 't1' })
    const parentOf = (name: string) => {
      const i = startSpan.mock.calls.findIndex(c => c[0] === name)
      return trace.getSpan(startSpan.mock.calls[i]![2]!)
    }

    // act — one sub agent starts inside the step scope, another inside the tool scope
    await observer.wrap!(stepCtx('work'), STEP, async () => { observer.onRunStart!(runCtx('R2', undefined, 'fromStep')) })
    await observer.wrap!(stepCtx('work'), { kind: 'event', type: 'tool.call', payload: { toolCallId: 't1' } }, async () => {
      observer.onRunStart!(runCtx('R3', undefined, 'fromTool'))
    })

    // assert
    expect(parentOf('invoke_agent fromStep')).toBe(stepSpan)
    expect(parentOf('invoke_agent fromTool')).toBe(spanNamed('execute_tool search'))
  })
})
