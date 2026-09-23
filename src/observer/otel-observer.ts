import type { Tracer, MeterProvider, Context, Attributes, Span, Histogram } from '@opentelemetry/api'
import { SpanStatusCode, SpanKind, context, trace } from '@opentelemetry/api'
import type { Observer, RunContext, StepContext } from '@noetaris/harness'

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
type LLMRequestShape  = { modelId?: unknown; providerName?: unknown; messages?: unknown }
type LLMResponseShape = { modelId?: unknown; providerName?: unknown; stopReason?: unknown; tokens?: { input?: unknown; output?: unknown } | null; output?: unknown }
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
 */
/**
 * Per-"lineage" span state. The top-level run is the lineage keyed `''`. A fork branch is
 * its own nested runLoop call (see @noetaris/harness Phase 7) and gets its own lineage keyed
 * by its branchPath, joined with `/` — so concurrent sibling branches never share mutable
 * span/counter state. `span` is the lineage's own "run" span (the root span for `''`, a
 * `branch {name}` span for any other lineage); `stepSpan` is whatever step is currently
 * running inside that lineage.
 */
interface Lineage {
  span: Span | undefined
  stepSpan: Span | undefined
  llmCallCounter: number
  inferenceSpans: Map<number, Span>
}

function newLineage(): Lineage {
  return { span: undefined, stepSpan: undefined, llmCallCounter: 0, inferenceSpans: new Map() }
}

function branchKey(branchPath: readonly string[] | undefined): string {
  return branchPath !== undefined && branchPath.length > 0 ? branchPath.join('/') : ''
}

/** The lineage a new branch attaches to: its own containing branch (or the top level). */
function parentKey(branchPath: readonly string[]): string {
  return branchKey(branchPath.slice(0, -1))
}

export function createOtelObserver(tracer: Tracer, options?: OtelObserverOptions): Observer {
  const lineages = new Map<string, Lineage>()
  const toolSpans = new Map<string, Span>()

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
      const key = branchKey(ctx.branchPath)

      if (key === '') {
        // Reentrancy guard: if a previous run's spans are still open (onRunStart
        // fired again without a matching onRunEnd), end them rather than leak
        // them and mis-parent the new run's children. Also defensively clears any
        // stray branch lineages — a fresh top-level run never legitimately has any.
        for (const lineage of lineages.values()) {
          lineage.stepSpan?.end()
          lineage.span?.end()
        }
        lineages.clear()

        const builtIn: Attributes = {
          'gen_ai.agent.id':        ctx.agentId,
          'gen_ai.conversation.id': ctx.sessionId,
          'gen_ai.operation.name':  'invoke_agent',
        }
        const merged    = { ...options?.attributes, ...builtIn }
        const parentCtx = options?.parentContext ?? context.active()
        const rootSpan  = tracer.startSpan(`invoke_agent ${ctx.agentId}`, { attributes: merged }, parentCtx)
        lineages.set('', { ...newLineage(), span: rootSpan })
        return
      }

      // A fork branch: its own nested run, attached under its containing lineage's
      // current step span (the fork node's own span) — never directly under the
      // top-level root, so nested fork-in-branch parents correctly too.
      const parent = lineages.get(parentKey(ctx.branchPath!))
      const parentSpan = parent?.stepSpan ?? parent?.span
      if (!parentSpan) {
        lineages.set(key, newLineage())
        return
      }
      const branchName = ctx.branchPath![ctx.branchPath!.length - 1]!
      const childCtx = trace.setSpan(context.active(), parentSpan)
      const branchSpan = tracer.startSpan(
        `branch ${branchName}`,
        { attributes: { 'gen_ai.branch.name': branchName, 'gen_ai.branch.path': [...ctx.branchPath!] } },
        childCtx,
      )
      lineages.set(key, { ...newLineage(), span: branchSpan })
    },

    onRunEnd(ctx: RunContext, event: { signal: string; durationMs: number }): void {
      const key = branchKey(ctx.branchPath)
      const lineage = lineages.get(key)
      if (!lineage?.span) return
      lineage.span.end()
      lineages.delete(key)
      // Only the real top-level run counts as an agent invocation for this metric — recording
      // it per-branch too would conflate branch sub-runs with real invocations in aggregate.
      if (key === '') {
        durationHistogram?.record(event.durationMs / 1000, { 'gen_ai.operation.name': 'invoke_agent' })
      }
    },

    onStepStart(ctx: StepContext): void {
      const key = branchKey(ctx.branchPath)
      let lineage = lineages.get(key)
      if (!lineage) {
        lineage = newLineage()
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

    onStepEnd(ctx: StepContext, _event: { durationMs: number }): void {
      const lineage = lineages.get(branchKey(ctx.branchPath))
      if (!lineage?.stepSpan) return
      const span = lineage.stepSpan
      lineage.stepSpan = undefined
      span.end()
    },

    onStepError(ctx: StepContext, event: { error: unknown; durationMs: number }): void {
      const lineage = lineages.get(branchKey(ctx.branchPath))
      if (!lineage?.stepSpan) return
      const span = lineage.stepSpan
      lineage.stepSpan = undefined
      span.setStatus({ code: SpanStatusCode.ERROR, message: String(event.error) })
      span.end()
    },

    onInterrupt(ctx: StepContext, _event: { prompt: unknown; interruptId: string }): void {
      // A run paused on an interrupt fires onRunEnd($interrupt) immediately after
      // this, ending this lineage's own span. The in-flight step span never receives
      // an onStepEnd, so end it here to avoid orphaning it (and leaking a child of
      // an already-ended span).
      const lineage = lineages.get(branchKey(ctx.branchPath))
      if (!lineage?.stepSpan) return
      const span = lineage.stepSpan
      lineage.stepSpan = undefined
      span.end()
    },

    onEvent(ctx: StepContext, type: string, payload: unknown): void {
      const lineage = lineages.get(branchKey(ctx.branchPath))

      // ── "llm.request" — open inference span ──────────────────────────────────
      if (type === 'llm.request') {
        const shaped = payload as LLMRequestShape
        if (typeof shaped?.modelId !== 'string' || typeof shaped?.providerName !== 'string') return

        const parentSpan = lineage?.stepSpan ?? lineage?.span
        if (!parentSpan || !lineage) return

        const childCtx       = trace.setSpan(context.active(), parentSpan)
        const inferenceSpan  = tracer.startSpan(`chat ${shaped.modelId}`, { kind: SpanKind.INTERNAL }, childCtx)
        lineage.llmCallCounter++
        lineage.inferenceSpans.set(lineage.llmCallCounter, inferenceSpan)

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

        // LIFO lookup within this lineage: retrieve the most-recently-opened inference span
        let inferenceSpan: Span | undefined = lineage?.inferenceSpans.get(lineage.llmCallCounter)
        if (inferenceSpan && lineage) {
          lineage.inferenceSpans.delete(lineage.llmCallCounter)
          lineage.llmCallCounter--
        } else {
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
        if (!parentSpan) return

        const childCtx = trace.setSpan(context.active(), parentSpan)
        const toolSpan = tracer.startSpan('execute_tool ' + shaped.toolName, {
          kind: SpanKind.INTERNAL,
          attributes: { 'gen_ai.tool.name': shaped.toolName, 'gen_ai.operation.name': 'execute_tool' },
        }, childCtx)
        toolSpans.set(shaped.toolCallId, toolSpan)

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

        const toolSpan = toolSpans.get(shaped.toolCallId)
        if (!toolSpan) return
        toolSpans.delete(shaped.toolCallId)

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
