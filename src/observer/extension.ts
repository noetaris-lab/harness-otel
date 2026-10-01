import type { Attributes, Context, MeterProvider, Span, Tracer } from '@opentelemetry/api'
import type { RunContext, StepContext, WrapScope } from '@noetaris/harness'

/** Identity of one lineage: a run, or a fork branch inside it. */
export interface LineageInfo {
  readonly agentId: string
  readonly sessionId: string
  readonly runId: string
  /** Absent for the top-level run. */
  readonly branchPath?: readonly string[]
}

/**
 * Adds domain spans, attributes and metrics to the lifecycle spans of {@link createOtelObserver}.
 *
 * A factory: the observer calls it once per `createOtelObserver()` call, so one extension value
 * can be passed to several observers without sharing instruments or state.
 */
export type OtelExtension = (env: {
  /** The caller's tracer, the same one the observer uses. */
  tracer: Tracer
  meterProvider: MeterProvider | undefined
}) => OtelExtensionHooks<any> // any: each extension picks its own state type; the observer only stores it

/**
 * The hooks an {@link OtelExtension} returns. The observer calls them in the order the extensions
 * were passed. A hook that throws never stops the observer's own work for that hook: the observer
 * finishes it (e.g. still ends the root span), then rethrows the first error.
 */
export interface OtelExtensionHooks<S = unknown> {
  readonly name: string
  /** Event types this extension handles. The observer does not `addEvent()` them. */
  readonly claims: readonly string[]
  /** Top-level run only: rename the root span and add attributes, before it starts. */
  decorateRun?(ctx: RunContext): { name?: string; attributes?: Attributes }
  /**
   * One state per lineage, created when the observer creates the lineage. If it throws, the
   * extension is skipped for that lineage.
   */
  createState(lineage: LineageInfo): S
  /**
   * Every event whose type is in `claims`. Parent new spans on `parent`: the active context when
   * it holds a span, else the lineage's step span (or run span).
   */
  onEvent?(e: { ctx: StepContext; type: string; payload: unknown; state: S; parent: Context }): void
  /** The span to make active for an event wrap scope (`ctx.within` / `TelemetryContext.within`). */
  scopeSpan?(scope: WrapScope, state: S): Span | undefined
  /**
   * Lineage end, for every signal — including `'$abandoned'`, for a lineage the observer ends
   * because its run started again without ending. Runs before the observer ends the lineage's own
   * spans; end here every span this extension opened for the lineage. `error` is present exactly
   * when the run ended with an error.
   */
  onRunEnd?(e: {
    lineage: LineageInfo
    signal: string
    durationMs: number
    error?: unknown
    /** The lineage's own span (root or branch); undefined for a lineage that has none. */
    span: Span | undefined
    state: S
    /** The containing lineage's state for this extension, for a branch; for roll-ups. */
    parent: S | undefined
  }): void
}
