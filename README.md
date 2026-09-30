# @noetaris/harness-otel

OpenTelemetry observer bridge for [@noetaris/harness](../core).

## Overview

`@noetaris/harness-otel` bridges the harness `Observer` telemetry API to OpenTelemetry, following the [OpenTelemetry GenAI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/). It translates harness lifecycle events into OTel spans and metrics, giving you distributed tracing and token usage metrics with zero changes to your agent code.

Takes `@opentelemetry/api` as a peer dependency — works with any OTel SDK implementation (Node SDK, collector exporters, etc.).

## Installation

```sh
pnpm add @noetaris/harness-otel
```

Peer dependencies:

```sh
pnpm add @noetaris/harness @opentelemetry/api
```

Requires `@noetaris/harness` 0.6.0 or later — the first release with the
`onStepSettled` hook, which this bridge uses to end step spans.

Requires Node.js ≥ 22.

## Usage

`createOtelObserver` returns a plain `Observer`. Pass it to a run through the
reserved `observer` resource key — the second argument to `agent.run()`. There
is no separate registration step.

```ts
import { createOtelObserver } from '@noetaris/harness-otel'
import { trace, metrics } from '@opentelemetry/api'

const observer = createOtelObserver(
  trace.getTracer('my-agent'),
  { meterProvider: metrics.getMeterProvider() }, // omit to record spans only
)

// `observer` is a reserved resource key, alongside your LLM adapter and any
// other run resources.
await agent.run(
  { input: 'Hello' },
  { llm, observer },
)
```

`resume()` accepts the same `observer` key, so a resumed run is traced too.

To send events to more than one `Observer` (e.g. OTel plus a custom logger),
merge them with `composeObservers([...])` from `@noetaris/harness` and pass the
result as the single `observer` resource. `composeObservers` takes an array of
observers plus an optional `onObserverError` sink, and isolates each observer so
one that throws never starves the others or crashes the run.

## API

### `createOtelObserver(tracer, options?)`

Returns an `Observer` that maps harness events to OTel spans and metrics, named
after the GenAI semantic conventions.

**Spans produced:**

| Span | Kind | Opened on / closed on |
|------|------|-----------------------|
| `invoke_agent {agentId}` | root | one per top-level `agent.run()`; carries `gen_ai.agent.id`, `gen_ai.conversation.id`, `gen_ai.operation.name` |
| `branch {branchName}` | child | one per fork branch; child of the fork's step span; carries `gen_ai.branch.name` and `gen_ai.branch.path` |
| `harness.step {stepName}` | child | per step, including fork nodes; ended on `onStepSettled`, so it covers both `run` and `route`; carries `gen_ai.step.name` and `gen_ai.step.outcome` (`ok` \| `error` \| `interrupt` \| `stopped`); ERROR status when the outcome is `error` |
| `chat {modelId}` | INTERNAL | opened on `"llm.request"`, closed on `"llm.response"`; carries model/provider/token attributes |
| `execute_tool {toolName}` | INTERNAL | opened on `"tool.call"`, closed on `"tool.result"`; carries `gen_ai.tool.name` |

Each fork branch is its own nested run, so it emits its own `onRunStart` /
`onRunEnd` carrying a `branchPath`. The observer keeps per-branch span state keyed
by that path, so concurrent sibling branches never share span/counter state and
each branch's spans nest under the fork's step span rather than the root.

Every step span ends on `onStepSettled`, which core fires once per step on every
path — including a fork node that pauses on an interrupt, is stopped, or fails. So
the fork's `harness.step` span is always exported, and its branch spans always have
an exported parent. As a safety net, `onRunEnd` also ends any step span still open
before ending the run's own span. The next `agent.run()` on the same observer
starts a fresh root span.

**Metrics** (requires `options.meterProvider`):

| Metric | Instrument | Unit | Recorded from | Attributes |
|--------|-----------|------|---------------|------------|
| `gen_ai.client.token.usage` | histogram | `{token}` | input/output tokens on each `"llm.response"`, in any lineage (top-level run or branch) | `gen_ai.token.type` = `input` \| `output` |
| `gen_ai.client.operation.duration` | histogram | `s` | run duration on `onRunEnd`, top-level run only (branch sub-runs are excluded so they don't inflate the invocation count) | `gen_ai.operation.name` = `invoke_agent` |

**Options:**

| Option | Type | Description |
|--------|------|-------------|
| `parentContext` | `Context` | OTel context for the root span. Defaults to `context.active()`. |
| `meterProvider` | `MeterProvider` | Enables metrics. Omit to skip metric recording. |
| `attributes` | `Attributes` | Extra attributes merged onto the root span (built-in attributes win on conflict). |
| `captureInputs` | `boolean` | Serialise request `messages` into a `gen_ai.content.prompt` span event. Default `false`. |
| `captureOutputs` | `boolean` | Serialise response `output` into a `gen_ai.content.completion` span event. Default `false`. |
| `captureToolIO` | `boolean` | Serialise tool `input`/`result` into `gen_ai.tool.input`/`gen_ai.tool.output` span events. Default `false`. |
| `maxContentLength` | `number` | Truncation limit for any captured content payload. Default `8192`. |

## Limitations

**Spans are not set as the active OTel context.** The observer establishes
parent/child relationships by threading the parent explicitly
(`tracer.startSpan(name, opts, parentContext)`) and tracking its own per-lineage
span map. It does **not** wrap step execution in `context.with(...)`, so the
harness spans never become the ambient active context.

Consequences:

- ✅ The span tree (`invoke_agent → harness.step → chat` / `execute_tool`,
  including fork branches) is correct.
- ❌ `trace.getActiveSpan()` from step code, a user logger, or a sibling
  observer returns nothing from the harness spans.
- ❌ Auto-instrumented libraries used inside a step/tool (e.g. an HTTP client)
  do not nest under the harness spans — they look up their parent via
  `context.active()` and end up orphaned.
- ❌ Trace–log correlation via the standard active-span mechanism does not work
  (no active span to read `trace_id`/`span_id` from).

An `Observer` hook is a notification, not a wrapper around step execution, so the
bridge cannot activate the context on its own — a fix requires a core-level
execution-wrapping hook. Tracked in
[noetaris-lab/harness#4](https://github.com/noetaris-lab/harness/issues/4);
update this section when that issue is resolved.

**A paused/resumed session produces one trace per run segment.** OTel context is
in-memory and does not survive an interrupt, a process boundary, or the pause gap,
so each `run()`/`resume()` starts a fresh root span (a new `trace_id`). This is the
correct design — one continuous trace across an arbitrary pause would be an
anti-pattern. The segments are already correlatable by the `gen_ai.conversation.id`
(= session id) attribute stamped on every root span. Adding an explicit, clickable
**span link** from each resume segment back to the previous one requires persisting
the trace context into `StoredRun`, which the harness does not do today. Tracked in
[noetaris-lab/harness#5](https://github.com/noetaris-lab/harness/issues/5).

> When running multiple agent runs concurrently, give each run its own observer
> instance (`createOtelObserver(...)` per run) — the observer's span-tracking state
> is per-run mutable state and sharing one instance across concurrent runs corrupts
> it. The `tracer` and `meterProvider` are safe to share.

## Related Packages

- [`@noetaris/harness`](https://github.com/noetaris-lab/harness) — core execution engine
- [`@noetaris/harness-anthropic`](https://github.com/noetaris-lab/harness-anthropic) — Anthropic Claude adapter (emits `"llm.response"` events)
- [`@noetaris/harness-openai`](https://github.com/noetaris-lab/harness-openai) — OpenAI adapter (emits `"llm.response"` events)
- [`@noetaris/harness-google`](https://github.com/noetaris-lab/harness-google) — Google Gemini adapter (emits `"llm.response"` events)

## License

MIT
