import { createTraceState, isSpanContextValid, type SpanContext } from '@opentelemetry/api'
import type { RunCarrier } from '@noetaris/harness'

/**
 * The carrier this observer saves for a run: its root span context as W3C Trace Context
 * `traceparent` (version `00`) and `tracestate`. Written and read only here, so it is a storage
 * format, not a propagation wire format — it never depends on the globally configured propagator.
 */

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/

/** `{ traceparent, tracestate? }` for a valid span context; `tracestate` is omitted when empty. */
export function formatCarrier(sc: SpanContext): Record<string, string> {
  const flags = (sc.traceFlags & 0xff).toString(16).padStart(2, '0')
  const tracestate = sc.traceState?.serialize()
  return {
    traceparent: `00-${sc.traceId}-${sc.spanId}-${flags}`,
    ...(tracestate !== undefined && tracestate !== '' ? { tracestate } : {}),
  }
}

/** The remote span context a carrier describes, or `undefined` when it is absent or not valid. Never throws. */
export function parseCarrier(carrier: RunCarrier | undefined): SpanContext | undefined {
  try {
    const traceparent = carrier?.['traceparent']
    if (typeof traceparent !== 'string') return undefined
    const match = TRACEPARENT.exec(traceparent)
    if (match === null) return undefined
    const tracestate = carrier?.['tracestate']
    const sc: SpanContext = {
      traceId: match[1]!,
      spanId: match[2]!,
      traceFlags: parseInt(match[3]!, 16),
      isRemote: true,
      ...(typeof tracestate === 'string' && tracestate !== '' ? { traceState: createTraceState(tracestate) } : {}),
    }
    return isSpanContextValid(sc) ? sc : undefined
  } catch {
    return undefined
  }
}
