import type { Tracer, MeterProvider, Context, Attributes, Span, Link } from '@opentelemetry/api'
import { SpanStatusCode, SpanKind, context, isSpanContextValid, trace } from '@opentelemetry/api'
import type { Observer, RunContext, RunRef, StepContext, StepSettledEvent, WrapScope } from '@noetaris/harness'
import type { LineageInfo, OtelExtension, OtelExtensionHooks } from './extension.js'
import { PACKAGE_VERSION } from './version.js'
import { formatCarrier, parseCarrier } from './carrier.js'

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
  /** Extensions that add domain spans and metrics, driven in this order. */
  extensions?: readonly OtelExtension[]
}

/**
 * Per-"lineage" state: one per run, and one per fork branch inside a run (a branch is its own
 * nested runLoop call), so concurrent runs and sibling branches never share mutable state.
 * `span` is the lineage's own span (the root span for a top-level run, a `harness.branch {name}`
 * span for a branch); `stepSpan` is whatever step is currently running inside that lineage.
 * `states` holds one slot per extension; an empty slot means its `createState` threw.
 */
interface Lineage {
  info: LineageInfo
  startedAt: number
  span: Span | undefined
  stepSpan: Span | undefined
  states: Array<{ state: unknown } | undefined>
}

function lineageInfo(ctx: RunContext | StepContext): LineageInfo {
  return {
    agentId: ctx.agentId,
    sessionId: ctx.sessionId,
    runId: ctx.runId,
    ...(ctx.branchPath !== undefined ? { branchPath: ctx.branchPath } : {}),
  }
}

/** Identity of one lineage: the run plus the branch path inside it. JSON keeps it injective. */
function lineageKey(runId: string, branchPath: readonly string[] | undefined): string {
  return JSON.stringify([runId, ...(branchPath ?? [])])
}

const keyOf = (info: LineageInfo): string => lineageKey(info.runId, info.branchPath)
const depthOf = (info: LineageInfo): number => info.branchPath?.length ?? 0

/** `inner` is `outer` itself or a branch nested (at any depth) inside it. */
function isWithin(inner: LineageInfo, outer: LineageInfo): boolean {
  const innerPath = inner.branchPath ?? []
  const outerPath = outer.branchPath ?? []
  return inner.runId === outer.runId
    && innerPath.length >= outerPath.length
    && outerPath.every((name, i) => innerPath[i] === name)
}

/** The general `error.type` value: the class name of an `Error`, else `_OTHER`. */
function errorType(error: unknown): string {
  return error instanceof Error && error.constructor.name !== '' ? error.constructor.name : '_OTHER'
}

function markError(span: Span, error: unknown): void {
  span.setStatus({ code: SpanStatusCode.ERROR, message: String(error) })
  span.setAttribute('error.type', errorType(error))
}

/** The earlier run a run's root span refers to: its link type and the attributes that name it. */
interface RunReference {
  readonly carrier: RunRef['carrier']
  readonly linkType: 'resumed_from' | 'branched_from' | 'continued_from'
  readonly attributes: Attributes
}

/** The run's reference to an earlier run, if any. Core sends at most one; the first one wins. */
function referenceOf(ctx: RunContext): RunReference | undefined {
  if (ctx.resumedFrom !== undefined) {
    return { carrier: ctx.resumedFrom.carrier, linkType: 'resumed_from', attributes: { 'harness.resumed_from.run_id': ctx.resumedFrom.runId } }
  }
  if (ctx.branchedFrom !== undefined) {
    return {
      carrier: ctx.branchedFrom.carrier,
      linkType: 'branched_from',
      attributes: { 'harness.branched_from.session_id': ctx.branchedFrom.sessionId, 'harness.branched_from.run_id': ctx.branchedFrom.runId },
    }
  }
  if (ctx.continuedFrom !== undefined) {
    return { carrier: ctx.continuedFrom.carrier, linkType: 'continued_from', attributes: { 'harness.continued_from.run_id': ctx.continuedFrom.runId } }
  }
  return undefined
}

/** The link from a run's root span to the run it refers to, when that run left a valid carrier. */
function linkTo(ref: RunReference | undefined): Link | undefined {
  if (ref === undefined) return undefined
  const sc = parseCarrier(ref.carrier)
  if (sc === undefined) return undefined
  return { context: sc, attributes: { 'harness.link.type': ref.linkType } }
}

/**
 * Runs extension calls for one observer hook, keeping the first error so the hook can finish its
 * own work and rethrow it at the end.
 */
function faults() {
  let first: { error: unknown } | undefined
  return {
    attempt<T>(fn: () => T): T | undefined {
      try {
        return fn()
      } catch (error) {
        first ??= { error }
        return undefined
      }
    },
    rethrow(): void {
      if (first !== undefined) throw first.error
    },
  }
}

type Faults = ReturnType<typeof faults>

/**
 * Create an {@link Observer} that records the harness lifecycle via OpenTelemetry. It knows only
 * runs, fork branches, steps and plain events; domain spans (e.g. LLM calls and tools) come from
 * `options.extensions`.
 *
 * **Spans produced** (all INTERNAL):
 * - `harness.run {agentId}` — root span, one per run segment (a resume is a new run). An
 *   extension can rename it and add attributes.
 * - `harness.branch {name}` — one per fork branch, under the fork step's span.
 * - `harness.step {stepName}` — one per step, under its run or branch span. When the step settles it
 *   gets `harness.step.outcome`, `harness.step.next.kind` (`step` | `end` | `pause` | `throw`),
 *   `harness.step.next.name` when the next kind is `step`, and `harness.step.signal` when `route()`
 *   ran. The step's update is never recorded.
 *
 * A step that settles with an error, and a run or branch that ends with one, get ERROR status and
 * `error.type`. An event that no extension claims is added to the step span (or run span) by name.
 *
 * **Links between segments:** each run segment is its own trace. `carry` hands core the root span
 * context (as W3C `traceparent`/`tracestate`), which core stores on the run's record. The root span
 * of the run that resumes it gets a link back to it (`harness.link.type = resumed_from`) and
 * `harness.resumed_from.run_id`; a branched session's first run links to the run it was branched
 * from (`branched_from`) and gets `harness.branched_from.session_id` / `.run_id`; a new turn on a
 * session whose last run completed links to that run (`continued_from`) and gets
 * `harness.continued_from.run_id`. The attributes are set even when the earlier run left no
 * carrier; the link needs one. Every root span of a turn also gets `harness.request.id` when the
 * turn has a `requestId`.
 *
 * **Metric** (requires `options.meterProvider`): `harness.run.duration` (histogram, `s`) per
 * top-level run, with `harness.agent.id` and `harness.run.signal`.
 *
 * **Active context:** `wrap` makes the step span active while a step runs, and the span an
 * extension names for `ctx.within(type, …)`, so auto-instrumented calls and sub agents started
 * there nest under them. That needs a registered context manager; without one, extension spans
 * still nest under the step span.
 *
 * One instance may be shared by several runs (e.g. a caller and its sub agents): each run keeps
 * its own spans, keyed by `runId`. Runs driven without a runId (`''`, direct `runLoop` use) share
 * one key and are not isolated from each other.
 */
export function createOtelObserver(tracer: Tracer, options?: OtelObserverOptions): Observer {
  const meterProvider = options?.meterProvider
  const hooks: OtelExtensionHooks[] = (options?.extensions ?? []).map(extension => extension({ tracer, meterProvider }))
  const claimants = new Map<string, number[]>()
  hooks.forEach((h, i) => {
    for (const type of new Set(h.claims)) claimants.set(type, [...(claimants.get(type) ?? []), i])
  })
  const runDuration = meterProvider
    ?.getMeter('@noetaris/harness-otel', PACKAGE_VERSION)
    .createHistogram('harness.run.duration', { unit: 's' })

  const lineages = new Map<string, Lineage>()

  function addLineage(info: LineageInfo, span: Span | undefined, f: Faults): Lineage {
    const lineage: Lineage = {
      info,
      startedAt: Date.now(),
      span,
      stepSpan: undefined,
      states: hooks.map(h => f.attempt(() => ({ state: h.createState(info) }))),
    }
    lineages.set(keyOf(info), lineage)
    return lineage
  }

  /** The containing lineage's state for extension `i`, for a branch. */
  function containerState(lineage: Lineage, i: number): unknown {
    const path = lineage.info.branchPath
    if (path === undefined) return undefined
    return lineages.get(lineageKey(lineage.info.runId, path.slice(0, -1)))?.states[i]?.state
  }

  /** Extensions first, then the lineage's own spans; the lineage is gone afterwards. */
  function endLineage(lineage: Lineage, signal: string, durationMs: number, failure: { error: unknown } | undefined, f: Faults): void {
    hooks.forEach((h, i) => {
      const slot = lineage.states[i]
      if (slot === undefined || h.onRunEnd === undefined) return
      f.attempt(() => h.onRunEnd!({
        lineage: lineage.info,
        signal,
        durationMs,
        ...(failure !== undefined ? { error: failure.error } : {}),
        span: lineage.span,
        state: slot.state,
        parent: containerState(lineage, i),
      }))
    })
    lineage.span?.setAttribute('harness.run.signal', signal)
    if (failure !== undefined && lineage.span !== undefined) markError(lineage.span, failure.error)
    // Safety net: a step that never settled is ended with its lineage rather than left open.
    lineage.stepSpan?.end()
    lineage.span?.end()
    lineages.delete(keyOf(lineage.info))
  }

  /** The active context if it holds a span, else one with the lineage's own innermost span. */
  function parentFor(lineage: Lineage): Context {
    const active = context.active()
    if (trace.getSpan(active) !== undefined) return active
    const own = lineage.stepSpan ?? lineage.span
    return own === undefined ? active : trace.setSpan(active, own)
  }

  /** The span the first extension names for an event scope. A throwing scopeSpan propagates. */
  function extensionScopeSpan(lineage: Lineage, scope: WrapScope): Span | undefined {
    for (const [i, h] of hooks.entries()) {
      const slot = lineage.states[i]
      if (slot === undefined || h.scopeSpan === undefined) continue
      const span = h.scopeSpan(scope, slot.state)
      if (span !== undefined) return span
    }
    return undefined
  }

  return {
    onRunStart(ctx: RunContext): void {
      const f = faults()
      const info = lineageInfo(ctx)
      const stale = lineages.get(keyOf(info))
      if (stale) {
        // Reentrancy guard: this run (or branch) started again without onRunEnd. End it and every
        // branch nested in it, deepest first, rather than leak them; other runs are never touched.
        const now = Date.now()
        const abandoned = [...lineages.values()]
          .filter(l => isWithin(l.info, stale.info))
          .sort((a, b) => depthOf(b.info) - depthOf(a.info))
        for (const lineage of abandoned) endLineage(lineage, '$abandoned', now - lineage.startedAt, undefined, f)
      }

      if (ctx.branchPath === undefined) {
        const reference = referenceOf(ctx)
        let name = `harness.run ${ctx.agentId}`
        let attributes: Attributes = {
          ...options?.attributes,
          'harness.agent.id':   ctx.agentId,
          'harness.session.id': ctx.sessionId,
          'harness.run.id':     ctx.runId,
          ...(ctx.parentRunId !== undefined ? { 'harness.parent_run.id': ctx.parentRunId } : {}),
          ...(ctx.instanceId !== undefined ? { 'harness.instance.id': ctx.instanceId } : {}),
          ...(ctx.requestId !== undefined ? { 'harness.request.id': ctx.requestId } : {}),
          ...reference?.attributes,
        }
        for (const h of hooks) {
          const decoration = h.decorateRun === undefined ? undefined : f.attempt(() => h.decorateRun!(ctx))
          if (decoration?.name !== undefined) name = decoration.name
          if (decoration?.attributes !== undefined) attributes = { ...attributes, ...decoration.attributes }
        }
        const parentCtx = options?.parentContext ?? context.active()
        const link = linkTo(reference)
        addLineage(info, tracer.startSpan(name, { kind: SpanKind.INTERNAL, attributes, ...(link !== undefined ? { links: [link] } : {}) }, parentCtx), f)
        f.rethrow()
        return
      }

      // A fork branch: its own nested run, attached under its containing lineage's current step
      // span (the fork node's own span), or that lineage's span when no step is open there.
      const container = lineages.get(lineageKey(ctx.runId, ctx.branchPath.slice(0, -1)))
      const parentSpan = container?.stepSpan ?? container?.span
      const branchName = ctx.branchPath[ctx.branchPath.length - 1]!
      const span = parentSpan === undefined ? undefined : tracer.startSpan(
        `harness.branch ${branchName}`,
        { kind: SpanKind.INTERNAL, attributes: { 'harness.branch.name': branchName, 'harness.branch.path': [...ctx.branchPath] } },
        trace.setSpan(context.active(), parentSpan),
      )
      addLineage(info, span, f)
      f.rethrow()
    },

    carry(ctx: RunContext): Record<string, string> | undefined {
      // Only a top-level run is continued by later runs; its root span context is what they link to.
      if (ctx.branchPath !== undefined) return undefined
      const sc = lineages.get(lineageKey(ctx.runId, undefined))?.span?.spanContext()
      return sc !== undefined && isSpanContextValid(sc) ? formatCarrier(sc) : undefined
    },

    onRunEnd(ctx: RunContext, event: { signal: string; durationMs: number; error?: unknown }): void {
      const lineage = lineages.get(lineageKey(ctx.runId, ctx.branchPath))
      if (lineage === undefined) return
      const f = faults()
      endLineage(lineage, event.signal, event.durationMs, 'error' in event ? { error: event.error } : undefined, f)
      // Only the real top-level run counts — recording branches too would conflate branch
      // sub-runs with real runs in aggregate.
      if (ctx.branchPath === undefined) {
        runDuration?.record(event.durationMs / 1000, { 'harness.agent.id': ctx.agentId, 'harness.run.signal': event.signal })
      }
      f.rethrow()
    },

    onStepStart(ctx: StepContext): void {
      const f = faults()
      // A step without its run start (an orphan) still gets a lineage, so extensions see it.
      const lineage = lineages.get(lineageKey(ctx.runId, ctx.branchPath)) ?? addLineage(lineageInfo(ctx), undefined, f)
      if (lineage.span !== undefined) {
        lineage.stepSpan = tracer.startSpan(
          `harness.step ${ctx.stepName}`,
          { kind: SpanKind.INTERNAL, attributes: { 'harness.step.name': ctx.stepName } },
          trace.setSpan(context.active(), lineage.span),
        )
      }
      f.rethrow()
    },

    onStepSettled(ctx: StepContext, event: StepSettledEvent): void {
      // The single place a step span ends — every path (ok, error, interrupt, a paused or
      // failed fork, a route-only step) settles exactly once, and the span covers route().
      const lineage = lineages.get(lineageKey(ctx.runId, ctx.branchPath))
      if (!lineage?.stepSpan) return
      const span = lineage.stepSpan
      lineage.stepSpan = undefined
      span.setAttribute('harness.step.outcome', event.outcome)
      if (event.signal !== undefined) span.setAttribute('harness.step.signal', event.signal)
      span.setAttribute('harness.step.next.kind', event.next.kind)
      if (event.next.kind === 'step') span.setAttribute('harness.step.next.name', event.next.name)
      if (event.outcome === 'error') markError(span, event.error)
      span.end()
    },

    wrap<T>(ctx: StepContext, scope: WrapScope, fn: () => Promise<T>): Promise<T> {
      // Only activates a span that is already open; never starts or ends one. A miss (no such
      // lineage or span) is a normal state — fn runs in the unchanged context.
      const lineage = lineages.get(lineageKey(ctx.runId, ctx.branchPath))
      const span = lineage === undefined ? undefined
        : scope.kind === 'step' ? lineage.stepSpan
        : extensionScopeSpan(lineage, scope)
      if (span === undefined) return fn()
      return context.with(trace.setSpan(context.active(), span), fn)
    },

    onEvent(ctx: StepContext, type: string, payload: unknown): void {
      const lineage = lineages.get(lineageKey(ctx.runId, ctx.branchPath))
      if (lineage === undefined) return
      const claimers = claimants.get(type)
      if (claimers === undefined) {
        (lineage.stepSpan ?? lineage.span)?.addEvent(type)
        return
      }
      const parent = parentFor(lineage)
      const f = faults()
      for (const i of claimers) {
        const h = hooks[i]!
        const slot = lineage.states[i]
        if (slot === undefined || h.onEvent === undefined) continue
        f.attempt(() => h.onEvent!({ ctx, type, payload, state: slot.state, parent }))
      }
      f.rethrow()
    },
  }
}
