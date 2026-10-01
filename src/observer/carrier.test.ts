import { describe, it, expect } from 'vitest'
import { createTraceState, type SpanContext } from '@opentelemetry/api'
import { formatCarrier, parseCarrier } from './carrier.js'

const TRACE = '0af7651916cd43dd8448eb211c80319c'
const SPAN = 'b7ad6b7169203331'

function spanContext(o: Partial<SpanContext> = {}): SpanContext {
  return { traceId: TRACE, spanId: SPAN, traceFlags: 1, ...o }
}

describe('formatCarrier', () => {
  it.each([
    { flags: 1, expected: '01' },
    { flags: 0, expected: '00' },
    { flags: 0x81, expected: '81' },
  ])('writes flags $flags as two lower-case hex digits', ({ flags, expected }) => {
    expect(formatCarrier(spanContext({ traceFlags: flags }))).toEqual({ traceparent: `00-${TRACE}-${SPAN}-${expected}` })
  })

  it('writes tracestate when the context has a non-empty one', () => {
    const carrier = formatCarrier(spanContext({ traceState: createTraceState('vendor1=a,vendor2=b') }))

    expect(carrier).toEqual({ traceparent: `00-${TRACE}-${SPAN}-01`, tracestate: 'vendor1=a,vendor2=b' })
  })

  it('omits tracestate when the context has none or it is empty', () => {
    expect('tracestate' in formatCarrier(spanContext())).toBe(false)
    expect('tracestate' in formatCarrier(spanContext({ traceState: createTraceState('') }))).toBe(false)
  })
})

describe('parseCarrier', () => {
  it.each([0, 1])('round-trips a context with flags %i and a tracestate', (flags) => {
    const source = spanContext({ traceFlags: flags, traceState: createTraceState('vendor1=a,vendor2=b') })

    const parsed = parseCarrier(formatCarrier(source))

    expect(parsed).toMatchObject({ traceId: TRACE, spanId: SPAN, traceFlags: flags, isRemote: true })
    expect(parsed!.traceState!.serialize()).toBe('vendor1=a,vendor2=b')
  })

  it.each([
    { name: 'no carrier', carrier: undefined },
    { name: 'no traceparent', carrier: {} },
    { name: 'traceparent not a string', carrier: { traceparent: 42 } },
    { name: 'upper-case hex', carrier: { traceparent: `00-${TRACE.toUpperCase()}-${SPAN}-01` } },
    { name: 'version 01', carrier: { traceparent: `01-${TRACE}-${SPAN}-01` } },
    { name: 'trace id of 31 chars', carrier: { traceparent: `00-${TRACE.slice(1)}-${SPAN}-01` } },
    { name: 'span id of 17 chars', carrier: { traceparent: `00-${TRACE}-${SPAN}a-01` } },
    { name: 'an extra part', carrier: { traceparent: `00-${TRACE}-${SPAN}-01-xx` } },
    { name: 'non-hex flags', carrier: { traceparent: `00-${TRACE}-${SPAN}-zz` } },
    { name: 'all-zero trace id', carrier: { traceparent: `00-${'0'.repeat(32)}-${SPAN}-01` } },
    { name: 'all-zero span id', carrier: { traceparent: `00-${TRACE}-${'0'.repeat(16)}-01` } },
  ])('returns undefined without throwing for $name', ({ carrier }) => {
    expect(() => parseCarrier(carrier as never)).not.toThrow() // as: simulates records that break the carrier shape
    expect(parseCarrier(carrier as never)).toBeUndefined()
  })

  it.each([
    { name: 'no tracestate', carrier: { traceparent: `00-${TRACE}-${SPAN}-01` } },
    { name: 'an empty tracestate', carrier: { traceparent: `00-${TRACE}-${SPAN}-01`, tracestate: '' } },
  ])('gives a context without traceState for $name', ({ carrier }) => {
    const parsed = parseCarrier(carrier)

    expect(parsed).toBeDefined()
    expect('traceState' in parsed!).toBe(false)
  })

  it('keeps the context when the tracestate has an invalid member', () => {
    const carrier = { traceparent: `00-${TRACE}-${SPAN}-01`, tracestate: 'ok=1,bad member' }

    expect(() => parseCarrier(carrier)).not.toThrow()
    expect(parseCarrier(carrier)).toMatchObject({ traceId: TRACE, spanId: SPAN, isRemote: true })
  })
})
