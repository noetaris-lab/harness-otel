import { vi } from 'vitest'
import type { Context, Span, Tracer } from '@opentelemetry/api'

/** A mock span: every method is a spy. */
export function makeMockSpan(): Span {
  return {
    end: vi.fn(),
    setStatus: vi.fn(),
    addEvent: vi.fn(),
    setAttribute: vi.fn(),
    setAttributes: vi.fn(),
    recordException: vi.fn(),
    updateName: vi.fn(),
    isRecording: vi.fn().mockReturnValue(true),
    spanContext: vi.fn().mockReturnValue({}),
  } as unknown as Span // as: partial stub — only the methods under test are implemented
}

/**
 * A tracer whose startSpan returns a fresh mock span per call, and a lookup of the span started
 * under a given name (nth occurrence).
 */
export function makeRecordingTracer() {
  const startSpan = vi.fn((_name: string, _options?: unknown, _ctx?: Context) => makeMockSpan())
  const tracer = { startSpan } as unknown as Tracer // as: partial stub — only startSpan is needed
  const spanNamed = (name: string, nth = 0): Span => {
    const hits = startSpan.mock.calls
      .map((c, i) => ({ name: c[0], span: startSpan.mock.results[i]!.value as Span }))
      .filter(c => c.name === name)
    return hits[nth]!.span
  }
  return { tracer, startSpan, spanNamed }
}
