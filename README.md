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

Requires `@noetaris/harness` 0.7.0 or later. It adds `Observer.wrap`, which the
bridge uses to make spans the active context, and `runId` on every step context.
(0.6.0 added `onStepSettled`, which ends step spans.)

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

## Active context

While your code runs inside a harness span, that span is the active OpenTelemetry
context, so anything that reads `context.active()` sees it:

| Code running | Active span |
|---|---|
| a step's `run` function | `harness.step {stepName}` |
| inside `runTool(...)` or `ctx.within('tool.call', { toolCallId }, ...)` | `execute_tool {toolName}` |
| the request an LLM adapter sends to its provider | `chat {modelId}` |

So auto-instrumented libraries (an HTTP client, a database driver) nest under those
spans, `trace.getActiveSpan()` returns them, and a logger that stamps `trace_id` and
`span_id` from the active span correlates with the trace. The bridge only activates
spans that its hooks and events already opened; this path never starts or ends one.

### Sub agents

An agent started from a step or a tool nests under the span that is active there.
Pass it the same observer:

```ts
const observer = createOtelObserver(trace.getTracer('my-agent'))

// a step of the calling agent
run: async () => {
  await Promise.all([
    researcher.run({}, { observer }),
    reviewer.run({}, { observer }),
  ])
  return { done: true }
},
```

```
invoke_agent main
└─ harness.step work
   ├─ invoke_agent researcher
   │  └─ harness.step run
   └─ invoke_agent reviewer
      └─ harness.step run
```

- Pass the observer to the sub agent's `run()`, and do not set `parentContext` on
  it. `parentContext` fixes the parent of every top-level run the observer sees, sub
  agents included, so they would stop nesting under the caller.
- One observer instance serves the caller and its sub agents at once, including
  sub agents running in parallel: span state is kept per run, so each run keeps its
  own tree and starting a sub agent never ends the caller's spans.
- After a resume, a sub agent started from the replayed step nests under the resumed
  run's step span.

### Tools

Report a tool call with `runTool` from
[`@noetaris/harness-types`](https://github.com/noetaris-lab/harness-types). It emits
`"tool.call"`, runs the tool with the `execute_tool` span active, then emits
`"tool.result"`:

```ts
import { runTool } from '@noetaris/harness-types'

run: async (_state, ctx) => {
  const outputs = await Promise.all(
    toolCalls.map(call => runTool(ctx, call, () => toolImpls[call.name](call.input))),
  )
  return { outputs }
},
```

```
invoke_agent main
└─ harness.step act
   └─ execute_tool delegate
      └─ invoke_agent researcher      ← a sub agent called by the `delegate` tool
         └─ harness.step run
```

A tool that throws ends its span with ERROR status, and the error is rethrown to
your code. Emitting `"tool.call"` and `"tool.result"` by hand with `ctx.emit()` still
creates the span, but the span is not active while the tool runs.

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
before ending the run's own span. A run that ends with an error — a graph-definition
error or a callback that throws — still ends its spans: `onRunEnd` fires with
`'$error'` before the run rejects. The next `agent.run()` on the same observer
starts a fresh root span.

**Metrics** (requires `options.meterProvider`):

| Metric | Instrument | Unit | Recorded from | Attributes |
|--------|-----------|------|---------------|------------|
| `gen_ai.client.token.usage` | histogram | `{token}` | input/output tokens on each `"llm.response"`, in any lineage (top-level run or branch) | `gen_ai.token.type` = `input` \| `output` |
| `gen_ai.client.operation.duration` | histogram | `s` | run duration on `onRunEnd`, top-level run only (branch sub-runs are excluded so they don't inflate the invocation count) | `gen_ai.operation.name` = `invoke_agent` |

**Options:**

| Option | Type | Description |
|--------|------|-------------|
| `parentContext` | `Context` | OTel context for the root span. Defaults to `context.active()`. Applies to every top-level run this observer sees, including sub agents that share it. |
| `meterProvider` | `MeterProvider` | Enables metrics. Omit to skip metric recording. |
| `attributes` | `Attributes` | Extra attributes merged onto the root span (built-in attributes win on conflict). |
| `captureInputs` | `boolean` | Serialise request `messages` into a `gen_ai.content.prompt` span event. Default `false`. Also needs the adapter's `captureIO` — see [Capturing content](#capturing-content). |
| `captureOutputs` | `boolean` | Serialise response `output` into a `gen_ai.content.completion` span event. Default `false`. Also needs the adapter's `captureIO`. |
| `captureToolIO` | `boolean` | Serialise tool `input`/`result` into `gen_ai.tool.input`/`gen_ai.tool.output` span events. Default `false`. Also needs `runTool`'s `captureIO`. |
| `maxContentLength` | `number` | Truncation limit for any captured content payload. Default `8192`. |

### Capturing content

Prompts, completions and tool arguments can contain sensitive data, so content reaches
a span only when **both** sides allow it: the code that produces it and this observer.

| Content | Producer switch (default off) | Observer option (default off) | Span event |
|---|---|---|---|
| request `messages` | the adapter's `captureIO` option | `captureInputs` | `gen_ai.content.prompt` on `chat` |
| response `output` | the adapter's `captureIO` option | `captureOutputs` | `gen_ai.content.completion` on `chat` |
| tool `input` / `result` | `runTool`'s `captureIO` option | `captureToolIO` | `gen_ai.tool.input` / `gen_ai.tool.output` on `execute_tool` |

If either switch is off, nothing is recorded. A tool's error is not gated: a failed
tool always sets ERROR status.

## Limitations

**A paused/resumed session produces one trace per run segment.** OTel context is
in-memory and does not survive an interrupt, a process boundary, or the pause gap,
so each `run()`/`resume()` starts a fresh root span (a new `trace_id`). This is the
correct design — one continuous trace across an arbitrary pause would be an
anti-pattern. The segments are already correlatable by the `gen_ai.conversation.id`
(= session id) attribute stamped on every root span. Adding an explicit, clickable
**span link** from each resume segment back to the previous one requires persisting
the trace context into `StoredRun`, which the harness does not do today. Tracked in
[noetaris-lab/harness#5](https://github.com/noetaris-lab/harness/issues/5).

> One observer instance can serve concurrent runs and the sub agents they start: span
> state is kept per run. Use a separate observer for a run only when it needs its own
> options, such as a different `parentContext`. The `tracer` and `meterProvider` are
> safe to share.

## Related Packages

- [`@noetaris/harness`](https://github.com/noetaris-lab/harness) — core execution engine
- [`@noetaris/harness-anthropic`](https://github.com/noetaris-lab/harness-anthropic) — Anthropic Claude adapter (emits `"llm.response"` events)
- [`@noetaris/harness-openai`](https://github.com/noetaris-lab/harness-openai) — OpenAI adapter (emits `"llm.response"` events)
- [`@noetaris/harness-google`](https://github.com/noetaris-lab/harness-google) — Google Gemini adapter (emits `"llm.response"` events)

## License

MIT
