import type { Tracer, MeterProvider, Context, Attributes, Span, Histogram } from '@opentelemetry/api'
import { SpanStatusCode, SpanKind, context, trace } from '@opentelemetry/api'
import type { Observer, RunContext, StepContext, StepSettledEvent, WrapScope } from '@noetaris/harness'

/**
 * Options for {@link createOtelObserver}.
 */
export interface OtelObserverOptions {
  /** OTel MeterProvider for metrics. If absent, metrics are skipped. */
  meterProvider?: MeterProvider
  /**
   * Explicit parent context for the root span. When provided, the root span is
   * created as a child of this context. When absent, `context.active()` is used.
   */
  parentContext?: Context
  /** Extra attributes merged onto the root span; built-in attributes win on conflict. */
  attributes?: Attributes
  /**
   * When `true`, serialises `messages` from `"llm.request"` into a
   * `gen_ai.content.prompt` span event. Default: `false`.
   */
  captureInputs?: boolean
  /**
   * When `true`, serialises `output` from `"llm.response"` into a
   * `gen_ai.content.completion` span event. Default: `false`.
   */
  captureOutputs?: boolean
  /**
   * When `true`, serialises `input` / `result` from `"tool.call"` / `"tool.result"`
   * into `gen_ai.tool.input` / `gen_ai.tool.output` span events. Default: `false`.
   */
  captureToolIO?: boolean
  /**
   * Maximum characters for any serialised content-capture payload.
   * Payloads longer than this are truncated with a `…` suffix. Default: `8192`.
   */
  maxContentLength?: number
}

// Local shape guards — avoid importing @noetaris/harness-types
type LLMRequestShape  = { modelId?: unknown; providerName?: unknown; messages?: unknown; callId?: unknown }
type LLMResponseShape = { modelId?: unknown; providerName?: unknown; stopReason?: unknown; tokens?: { input?: unknown; output?: unknown } | null; output?: unknown; callId?: unknown }
type ToolCallShape    = { toolName?: unknown; toolCallId?: unknown; input?: unknown }
type ToolResultShape  = { toolCallId?: unknown; error?: unknown; result?: unknown }

/**
 * Create an {@link Observer} that records traces and metrics via OpenTelemetry
 * following the GenAI semantic conventions.
 *
 * **Spans produced:**
 * - `invoke_agent {agentId}` — root span, one per `agent.run()`.
 * - `harness.step {stepName}` — child span, one per step.
 * - `chat {modelId}` — INTERNAL child span, opened on `"llm.request"`, closed on `"llm.response"`.
 * - `execute_tool {toolName}` — INTERNAL child span, one per `"tool.call"`.
 *
 * **Metrics produced** (requires `options.meterProvider`):
 * - `gen_ai.client.token.usage` (histogram, `{token}`) — input/output tokens per inference call.
 * - `gen_ai.client.operation.duration` (histogram, `s`) — agent invocation duration.
 *
 * **Active context:** `wrap` makes the step span active while a step runs, and the matching
 * `execute_tool` / `chat` span active inside `ctx.within('tool.call' | 'llm.request', …)`, so
 * auto-instrumented calls and sub agents started there nest under them.
 *
 * One instance may be shared by several runs (e.g. a caller and its sub agents): each run keeps
 * its own spans, keyed by `runId`. Runs driven without a runId (`''`, direct `runLoop` use) share
 * one key and are not isolated from each other.
 */
/**
 * Per-"lineage" span state: one per run, and one per fork branch inside a run (a branch is its
 * own nested runLoop call), so concurrent runs and sibling branches never share mutable state.
 * `span` is the lineage's own "run" span (the root span for a top-level run, a `branch {name}`
 * span for a branch); `stepSpan` is whatever step is currently running inside that lineage.
 */
interface Lineage {
  runId: string
  branchPath: readonly string[]
  span: Span | undefined
  stepSpan: Span | undefined
  /** LIFO pairing for inference events that carry no callId. */
  llmCallCounter: number
  inferenceSpans: Map<number, Span>
  inferenceByCallId: Map<string, Span>
  toolSpans: Map<string, Span>
}

function newLineage(runId: string, branchPath: readonly string[] | undefined, span?: Span): Lineage {
  return {
    runId, branchPath: branchPath ?? [], span, stepSpan: undefined,
    llmCallCounter: 0, inferenceSpans: new Map(), inferenceByCallId: new Map(), toolSpans: new Map(),
  }
}

/** Identity of one lineage: the run plus the branch path inside it. JSON keeps it injective. */
function lineageKey(runId: string, branchPath: readonly string[] | undefined): string {
  return JSON.stringify([runId, ...(branchPath ?? [])])
}

/** `inner` is `outer` itself or a branch nested (at any depth) inside it. */
function isWithin(inner: Lineage, outer: Lineage): boolean {
  return inner.runId === outer.runId
    && inner.branchPath.length >= outer.branchPath.length
    && outer.branchPath.every((name, i) => inner.branchPath[i] === name)
}

/** End every span a lineage still holds open, innermost first. */
function endLineage(lineage: Lineage): void {
  for (const span of lineage.toolSpans.values()) span.end()
  for (const span of lineage.inferenceByCallId.values()) span.end()
  for (const span of lineage.inferenceSpans.values()) span.end()
  lineage.stepSpan?.end()
  lineage.span?.end()
}

/** The span a wrap scope activates in this lineage, if the event that opens it was seen. */
function scopeSpan(lineage: Lineage, scope: WrapScope): Span | undefined {
  if (scope.kind === 'step') return lineage.stepSpan
  const id = (key: string): unknown => (scope.payload as Record<string, unknown> | null | undefined)?.[key]
  if (scope.type === 'tool.call') {
    const toolCallId = id('toolCallId')
    return typeof toolCallId === 'string' ? lineage.toolSpans.get(toolCallId) : undefined
  }
  if (scope.type === 'llm.request') {
    const callId = id('callId')
    return typeof callId === 'string' ? lineage.inferenceByCallId.get(callId) : undefined
  }
  return undefined
}

export function createOtelObserver(tracer: Tracer, options?: OtelObserverOptions): Observer {
  const lineages = new Map<string, Lineage>()

  let tokenHistogram:    Histogram | undefined
  let durationHistogram: Histogram | undefined

  const maxLen = options?.maxContentLength ?? 8192

  function truncate(s: string): string {
    return s.length > maxLen ? s.slice(0, maxLen) + '…' : s
  }

  if (options?.meterProvider) {
    const meter = options.meterProvider.getMeter('@noetaris/harness-otel', '0.1.0')
    tokenHistogram    = meter.createHistogram('gen_ai.client.token.usage',        { unit: '{token}' })
    durationHistogram = meter.createHistogram('gen_ai.client.operation.duration', { unit: 's' })
  }

  return {
    onRunStart(ctx: RunContext): void {
      const key = lineageKey(ctx.runId, ctx.branchPath)
      const stale = lineages.get(key)
      if (stale) {
        // Reentrancy guard: this run (or branch) started again without onRunEnd. End its spans and
        // those of every branch nested in it, rather than leak them; other runs are never touched.
        for (const [k, lineage] of lineages) {
          if (!isWithin(lineage, stale)) continue
          endLineage(lineage)
          lineages.delete(k)
        }
      }

      if (ctx.branchPath === undefined) {
        const builtIn: Attributes = {
          'gen_ai.agent.id':        ctx.agentId,
          'gen_ai.conversation.id': ctx.sessionId,
          'gen_ai.operation.name':  'invoke_agent',
        }
        const merged    = { ...options?.attributes, ...builtIn }
        const parentCtx = options?.parentContext ?? context.active()
        const rootSpan  = tracer.startSpan(`invoke_agent ${ctx.agentId}`, { attributes: merged }, parentCtx)
        lineages.set(key, newLineage(ctx.runId, undefined, rootSpan))
        return
      }

      // A fork branch: its own nested run, attached under its containing lineage's
      // current step span (the fork node's own span) — never directly under the
      // top-level root, so nested fork-in-branch parents correctly too.
      const parent = lineages.get(lineageKey(ctx.runId, ctx.branchPath.slice(0, -1)))
      const parentSpan = parent?.stepSpan ?? parent?.span
      if (!parentSpan) {
        lineages.set(key, newLineage(ctx.runId, ctx.branchPath))
        return
      }
      const branchName = ctx.branchPath[ctx.branchPath.length - 1]!
      const childCtx = trace.setSpan(context.active(), parentSpan)
      const branchSpan = tracer.startSpan(
        `branch ${branchName}`,
        { attributes: { 'gen_ai.branch.name': branchName, 'gen_ai.branch.path': [...ctx.branchPath] } },
        childCtx,
      )
      lineages.set(key, newLineage(ctx.runId, ctx.branchPath, branchSpan))
    },

    onRunEnd(ctx: RunContext, event: { signal: string; durationMs: number }): void {
      const key = lineageKey(ctx.runId, ctx.branchPath)
      const lineage = lineages.get(key)
      if (!lineage?.span) return
      // Safety net: every step, tool and inference span should have ended before its run ends.
      // Any that did not are ended here rather than dropped open with the lineage.
      endLineage(lineage)
      lineages.delete(key)
      // Only the real top-level run counts as an agent invocation for this metric — recording
      // it per-branch too would conflate branch sub-runs with real invocations in aggregate.
      if (ctx.branchPath === undefined) {
        durationHistogram?.record(event.durationMs / 1000, { 'gen_ai.operation.name': 'invoke_agent' })
      }
    },

    onStepStart(ctx: StepContext): void {
      const key = lineageKey(ctx.runId, ctx.branchPath)
      let lineage = lineages.get(key)
      if (!lineage) {
        lineage = newLineage(ctx.runId, ctx.branchPath)
        lineages.set(key, lineage)
      }
      lineage.llmCallCounter = 0  // unconditional reset, scoped to this lineage only
      if (!lineage.span) return
      const childCtx = trace.setSpan(context.active(), lineage.span)
      lineage.stepSpan = tracer.startSpan(
        `harness.step ${ctx.stepName}`,
        { attributes: { 'gen_ai.step.name': ctx.stepName } },
        childCtx,
      )
    },

    onStepSettled(ctx: StepContext, event: StepSettledEvent): void {
      // The single place a step span ends — every path (ok, error, interrupt, a paused or
      // failed fork, a route-only step) settles exactly once, and the span covers route().
      const lineage = lineages.get(lineageKey(ctx.runId, ctx.branchPath))
      if (!lineage?.stepSpan) return
      const span = lineage.stepSpan
      lineage.stepSpan = undefined
      span.setAttribute('gen_ai.step.outcome', event.outcome)
      if (event.outcome === 'error') {
        span.setStatus({ code: SpanStatusCode.ERROR, message: String(event.error) })
      }
      span.end()
    },

    wrap<T>(ctx: StepContext, scope: WrapScope, fn: () => Promise<T>): Promise<T> {
      // Only activates a span an event already opened; never starts or ends one. A miss (no such
      // lineage or span) is a normal state — fn runs in the unchanged context.
      const lineage = lineages.get(lineageKey(ctx.runId, ctx.branchPath))
      const span = lineage === undefined ? undefined : scopeSpan(lineage, scope)
      if (span === undefined) return fn()
      return context.with(trace.setSpan(context.active(), span), fn)
    },

    onEvent(ctx: StepContext, type: string, payload: unknown): void {
      const lineage = lineages.get(lineageKey(ctx.runId, ctx.branchPath))

      // ── "llm.request" — open inference span ──────────────────────────────────
      if (type === 'llm.request') {
        const shaped = payload as LLMRequestShape
        if (typeof shaped?.modelId !== 'string' || typeof shaped?.providerName !== 'string') return

        const parentSpan = lineage?.stepSpan ?? lineage?.span
        if (!parentSpan || !lineage) return

        const childCtx       = trace.setSpan(context.active(), parentSpan)
        const inferenceSpan  = tracer.startSpan(`chat ${shaped.modelId}`, { kind: SpanKind.INTERNAL }, childCtx)
        if (typeof shaped.callId === 'string') {
          lineage.inferenceByCallId.set(shaped.callId, inferenceSpan)
        } else {
          lineage.llmCallCounter++
          lineage.inferenceSpans.set(lineage.llmCallCounter, inferenceSpan)
        }

        if (options?.captureInputs && shaped.messages !== undefined) {
          try {
            inferenceSpan.addEvent('gen_ai.content.prompt', { 'gen_ai.prompt': truncate(JSON.stringify(shaped.messages)) })
          } catch { /* non-serialisable payload — skip event */ }
        }
        return
      }

      // ── "llm.response" — close inference span ────────────────────────────────
      if (type === 'llm.response') {
        const shaped = payload as LLMResponseShape

        // token histogram — independent of span logic
        if (tokenHistogram && typeof shaped?.tokens?.input === 'number' && typeof shaped?.tokens?.output === 'number') {
          tokenHistogram.record(shaped.tokens.input,  { 'gen_ai.token.type': 'input' })
          tokenHistogram.record(shaped.tokens.output, { 'gen_ai.token.type': 'output' })
        }

        if (typeof shaped?.modelId !== 'string' || typeof shaped?.providerName !== 'string') return

        let inferenceSpan: Span | undefined
        if (typeof shaped.callId === 'string') {
          // Paired by callId, whatever order concurrent calls complete in.
          inferenceSpan = lineage?.inferenceByCallId.get(shaped.callId)
          lineage?.inferenceByCallId.delete(shaped.callId)
        } else {
          // LIFO lookup within this lineage: retrieve the most-recently-opened inference span
          inferenceSpan = lineage?.inferenceSpans.get(lineage.llmCallCounter)
          if (inferenceSpan && lineage) {
            lineage.inferenceSpans.delete(lineage.llmCallCounter)
            lineage.llmCallCounter--
          }
        }
        if (!inferenceSpan) {
          // legacy fallback — adapter did not emit "llm.request"
          const parentSpan = lineage?.stepSpan ?? lineage?.span
          if (!parentSpan) return
          const childCtx = trace.setSpan(context.active(), parentSpan)
          inferenceSpan = tracer.startSpan(`chat ${shaped.modelId}`, { kind: SpanKind.INTERNAL }, childCtx)
        }

        inferenceSpan.setAttribute('gen_ai.request.model',  shaped.modelId)
        inferenceSpan.setAttribute('gen_ai.provider.name',  shaped.providerName)
        if (typeof shaped?.tokens?.input === 'number' && typeof shaped?.tokens?.output === 'number') {
          inferenceSpan.setAttribute('gen_ai.usage.input_tokens',  shaped.tokens.input)
          inferenceSpan.setAttribute('gen_ai.usage.output_tokens', shaped.tokens.output)
        }
        if (typeof shaped?.stopReason === 'string') {
          inferenceSpan.setAttribute('gen_ai.response.finish_reasons', [shaped.stopReason])
        }

        if (options?.captureOutputs && shaped.output !== undefined) {
          try {
            inferenceSpan.addEvent('gen_ai.content.completion', { 'gen_ai.completion': truncate(JSON.stringify(shaped.output)) })
          } catch { /* non-serialisable payload — skip event */ }
        }

        inferenceSpan.end()
        return
      }

      // ── "tool.call" — open tool span ─────────────────────────────────────────
      if (type === 'tool.call') {
        const shaped = payload as ToolCallShape
        if (typeof shaped?.toolName !== 'string' || typeof shaped?.toolCallId !== 'string') return

        const parentSpan = lineage?.stepSpan ?? lineage?.span
        if (!parentSpan || !lineage) return

        const childCtx = trace.setSpan(context.active(), parentSpan)
        const toolSpan = tracer.startSpan('execute_tool ' + shaped.toolName, {
          kind: SpanKind.INTERNAL,
          attributes: { 'gen_ai.tool.name': shaped.toolName, 'gen_ai.operation.name': 'execute_tool' },
        }, childCtx)
        lineage.toolSpans.set(shaped.toolCallId, toolSpan)

        if (options?.captureToolIO && shaped.input !== undefined) {
          try {
            toolSpan.addEvent('gen_ai.tool.input', { 'gen_ai.tool.input': truncate(JSON.stringify(shaped.input)) })
          } catch { /* non-serialisable payload — skip event */ }
        }
        return
      }

      // ── "tool.result" — close tool span ──────────────────────────────────────
      if (type === 'tool.result') {
        const shaped = payload as ToolResultShape
        if (typeof shaped?.toolCallId !== 'string') return

        const toolSpan = lineage?.toolSpans.get(shaped.toolCallId)
        if (!toolSpan || !lineage) return
        lineage.toolSpans.delete(shaped.toolCallId)

        if (shaped.error !== undefined) {
          toolSpan.setStatus({ code: SpanStatusCode.ERROR, message: String(shaped.error) })
        }

        if (options?.captureToolIO && shaped.result !== undefined) {
          try {
            toolSpan.addEvent('gen_ai.tool.output', { 'gen_ai.tool.output': truncate(JSON.stringify(shaped.result)) })
          } catch { /* non-serialisable payload — skip event */ }
        }

        toolSpan.end()
        return
      }

      // ── non-reserved event fallthrough ────────────────────────────────────────
      const activeSpan = lineage?.stepSpan ?? lineage?.span
      activeSpan?.addEvent(type)
    },
  }
}
