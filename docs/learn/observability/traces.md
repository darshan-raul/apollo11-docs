---
title: "Traces"
description: "Understand span anatomy (attributes, events, links), async queue propagation, head vs tail sampling, Tempo's object-storage-native architecture, and TraceQL."
---

# Traces

*Stage 6 · Mission Operations*

:::info[What you will build and learn]
- Read a distributed **trace** as a timed parent-child tree of **spans** sharing one `trace_id`, including span **Attributes**, **Events**, and **Links**.
- Decode W3C **`traceparent`** propagation across HTTP headers, **async message/queue headers**, and Go **`context.WithoutCancel`**.
- Contrast **head-based** vs. **tail-based** sampling and understand **Tempo's no-full-text-index architecture** (bloom filters + Parquet/columnar blocks).
- Run `trace-test.sh`, search traces with **TraceQL** in **Grafana Explore**, query Tempo (`/api/search` and `/api/traces/$TRACE_ID`), and verify OTel Collector (`:13133`) and Tempo (`/ready`).
:::

When a booking takes `900 ms`, Prometheus histograms tell you *how many* requests were slow—not **which service** (`booking`, `identity`, `flight`, or `notification`) spent the time. That is the job of a **distributed trace**.

## Anatomy of one Apollo booking trace

<TraceWaterfallViz />

- **Trace:** The whole tree identified by one 32-hex-character `trace_id`.
- **Span:** One timed operation with its own `span_id`, `parent_span_id`, start time, duration, and status (`OK` or `ERROR`).
- **Span Attributes vs. Events vs. Links:**
  - **Attributes:** Indexed key-value metadata describing the operation (`service.name="booking"`, `http.method="POST"`, `http.status_code=201`).
  - **Events:** Timestamped structured logs attached inside a span's lifetime (e.g., `"cache.miss"` or an exception stacktrace).
  - **Links:** Causal pointers connecting spans across *separate* traces—such as a batch worker processing 50 queued bookings in one sweep where a strict single-parent tree does not fit.

### Propagating `traceparent` across HTTP, queues, and Go goroutines

- **Synchronous HTTP (`traceparent`):** Looks like `00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01` (`version - trace_id - parent_span_id - flags`). When `booking` calls `flight`, `addTraceparent(req)` writes that header so `flight`'s OTel middleware starts a **child span** under the exact same `trace_id`.
- **Async message / queue propagation:** Across message brokers (Kafka, RabbitMQ, NATS, SQS), the producer injects `traceparent` into message headers or attributes before publishing, and the consumer extracts that context to open a child span (or span **Link** for batch fan-in) so traces survive asynchronous queuing.
- **Async Go goroutines (`context.WithoutCancel`):** Look at the async notification branch in the diagram above: `booking` returns `201 Created` *before* sending confirmation to `notification`. That triggers a classic Go bug:
  - Pass `c.Request.Context()` directly → as soon as `booking` writes `201`, Gin/Go cancels the HTTP request context, aborting the notification call!
  - Replace it with `context.Background()` → notification runs, **but** the `SpanContext` (`trace_id`) is wiped, creating an orphaned trace!
  - Pass **`context.WithoutCancel(c.Request.Context())`** → detaches request cancellation while preserving the active `trace_id` so `[notification]` lands cleanly inside the booking waterfall.

## Sampling and Tempo's index-free architecture

### Head-based vs. tail-based sampling

At high request rates, storing 100% of traces is expensive. Two sampling models trade off cost against visibility:

| Strategy | Where the decision happens | Pros | Cons |
|---|---|---|---|
| **Head-based sampling** | At the **root service** when the request enters (`traceparent` `-01` sampled flag) | Tiny RAM/CPU overhead; stateless across services | Blindly drops rare `500` errors or slow tail outliers if not sampled at entry |
| **Tail-based sampling** | Inside the **OTel Collector**, after buffering all spans by `trace_id` | Keeps 100% of errors and slow traces (`> 500ms`) while dropping fast `200 OK` traces | Requires stateful Collector routing (all spans of one `trace_id` must hit the same Collector) and extra memory |

*(Stage 6 keeps 100% sampling for lab traffic so every booking trace appears deterministically in Tempo.)*

### How Tempo stores traces without a full-text index

Unlike Elasticsearch-backed trace stores that build heavy inverted indexes over every span attribute, **Grafana Tempo** is **object-storage-native and index-free** for full text:
1. **Ingest & assembly:** Tempo's distributor routes spans by `trace_id` to ingesters, which hold open traces until `trace_idle_period` (`10s`) expires.
2. **Columnar blocks & bloom filters:** Tempo flushes completed traces as immutable **Parquet / columnar blocks** paired with lightweight **bloom filters and trace-ID indexes** (`1Gi` PVC, `48h` retention in Stage 6).
3. **Why this matters:** Dropping full-text inverted indexes shrinks RAM and disk requirements dramatically while keeping `trace_id` lookups instant and TraceQL scans fast across columnar blocks.

## Step 1: Create a live 4-service trace and query Tempo

Run `trace-test.sh` from `Apollo11/` (it creates a booking with a generated `traceparent`, checks Tempo for all four service names, fetches matching Loki logs, then cancels the booking so seat counts stay clean):

```bash
bash stages/stage6/scripts/trace-test.sh
```

Then inspect that exact trace—or search across recent traces—directly via Tempo's HTTP API (`trace_id` printed by `trace-test.sh`):

```bash
kubectl port-forward -n apollo-observability svc/tempo 13200:3100 >/dev/null 2>&1 &
sleep 2
TRACE_ID="PASTE_TRACE_ID_HERE"            # paste the trace_id printed by trace-test.sh

# Search recent traces for booking via TraceQL (/api/search)
curl -sG localhost:13200/api/search \
  --data-urlencode 'q={ resource.service.name="booking" }' \
  | jq -r '.traces[:5][] | "\(.traceID) \(.rootTraceName) \(.durationMs)ms"'

# Inspect all service names in one specific trace (/api/traces/$TRACE_ID)
curl -s "localhost:13200/api/traces/$TRACE_ID" \
  | jq -r '[.batches[].resource.attributes[] | select(.key=="service.name").value.stringValue] | unique'
```

## Query traces with TraceQL in Grafana Explore

In **Grafana** (`http://localhost:13000` → **Explore** → select **Tempo** datasource, or open the **Trace Viewer** dashboard):
- Switch **Query type** to **TraceQL** to filter traces by resource attributes, span status, or duration:
  - Failing `booking` traces: `{ resource.service.name="booking" && status=error }`
  - Slow requests above 500 ms: `{ duration > 500ms }`
  - All `booking` traces (the **Trace Viewer** dashboard query): `{ resource.service.name = "booking" }`
- Booking's server spans follow the current HTTP semantic conventions: `span.http.route`, `span.http.request.method`, `span.http.response.status_code`. For example, `{ resource.service.name="booking" && span.http.response.status_code >= 500 }` finds the 502s from `slo-lab.sh`. More queries are in [Operate the Collector, Loki and Tempo](../../operate/otel-loki-tempo.md#task-4-traceql-workout).
- The Tempo datasource configures a service map, but Stage 6's Tempo runs no metrics generator, so the **Service Graph** tab stays empty.
- *(Note: Prometheus **exemplars** are not wired in Stage 6. Instead, trace correlation pivots via `trace_id` inside structured JSON logs using Grafana's Loki `derivedFields` and Tempo `tracesToLogsV2`.)*

### TraceQL grammar in one table

A TraceQL query selects **spans** with `{ ... }` and returns the traces that contain them. Every attribute needs a **scope**.

| Part | Meaning | Apollo example |
|---|---|---|
| `resource.<attr>` | Attribute of the process that emitted the span (set once by the SDK `Resource`) | `{ resource.service.name = "flight" }` |
| `span.<attr>` | Attribute set on one span | `{ span.http.response.status_code >= 500 }` |
| `.<attr>` | Either scope (slower; use when unsure) | `{ .service.name = "booking" }` |
| Intrinsics (no scope) | Built-in span fields: `name`, `status`, `kind`, `duration` | `{ kind = client && duration > 200ms }` |
| `&&`, `\|\|` inside `{}` | Conditions on the **same** span | `{ resource.service.name = "booking" && status = error }` |
| `>>` / `>` between `{}` | Descendant / direct child | `{ resource.service.name = "booking" } >> { resource.service.name = "flight" }` |
| `\| count()`, `\| avg(duration)` | Aggregate over the matched spans of each trace | `{ resource.service.name = "booking" } \| count() > 5` |
| `\| select(...)` | Show extra attributes in results | `{ status = error } \| select(span.http.response.status_code)` |

- **The common mistake:** `{ service.name = "booking" }` without a scope or leading dot is not valid TraceQL.
- **Discover what exists before writing a filter:** `curl -s localhost:13200/api/search/tags | jq` lists the attribute names Tempo has seen.

:::caution[Unverified]
The grammar above follows TraceQL as documented for Tempo 2.x. Each example was not run against the pinned `grafana/tempo:2.3.1`. If a structural operator or aggregate is rejected, check the Tempo 2.3 TraceQL docs.
:::

### Reading the booking waterfall

Open any trace from `trace-test.sh` in **Explore → Tempo** and read it top to bottom:

1. **The root span** is `booking`'s server span, created by `otelgin`. Its duration is what the passenger waited for.
2. **Client spans** named `HTTP <METHOD> <url>` come from `callService` in `booking/main.go`. Each one has a child **server** span in `identity` or `flight`. A gap between a client span and its child server span is network, queueing or DNS time.
3. **Database spans** appear only under `identity`, because its Python `Psycopg2Instrumentor` traces queries. The Go services' SQL calls are not instrumented, so their DB time shows as unexplained time inside the server span.
4. **The `notification` span can end after the root.** It runs in a goroutine with `context.WithoutCancel`, after `201` is written.
5. **Errors:** `otelgin` marks a server span `status = error` for 5xx responses. `callService` calls `span.RecordError(err)` on a failed connection, which adds an **exception event** but leaves the client span's status **unset**. During `slo-lab.sh`, `{ status = error }` therefore finds booking's 502 server span, not the client span. Read that client span's *Events* for the cause.
6. **Span details** (click a span) shows resource attributes (`service.name`), span attributes (`http.response.status_code`, `url.full`), events, and the **Logs for this span** link.

- **Service Graph and node graph are empty by design.** The Tempo datasource points `serviceMap` at Prometheus, but those metrics come from Tempo's *metrics-generator*, which Stage 6's `tempo.yaml` does not enable.

## Verify OTel Collector and Tempo health

When a trace is missing or empty, check the pipeline hop by hop:

```bash
# 1. OTel Collector health_check (:13133) and its own logs (export errors appear here;
#    the debug exporter is wired only into the metrics pipeline, so spans are NOT printed)
kubectl -n apollo-observability port-forward ds/otel-collector 13133:13133 >/dev/null 2>&1 &
sleep 2
curl -fsS http://localhost:13133/
kubectl logs -n apollo-observability ds/otel-collector --tail=30

# 2. Tempo readiness (/ready) and distributor/ingester logs (reuses svc/tempo port-forward on 13200)
curl -fsS http://localhost:13200/ready
kubectl logs -n apollo-observability deploy/tempo --tail=20
```

*(Tracing is **out-of-band**: if OTel Collector or Tempo goes down, bookings still succeed—only trace visibility degrades.)*

**Practise it:** [Operate the Collector, Loki and Tempo](../../operate/otel-loki-tempo.md#traceql-challenges) has TraceQL challenges with checkable answers, plus the Collector's self-metrics and a safe trace pipeline change in [Tasks 1–2](../../operate/otel-loki-tempo.md#task-1-read-the-collectors-own-health).

## Under the hood (optional)

<details>
<summary>Under the hood (optional): OTel Collector memory_limiter and Tempo WAL/ingester</summary>

1. **OTel Collector (`v0.99.0`):** Instrumented Pods batch spans asynchronously (`BatchSpanProcessor`) and push over OTLP gRPC (`otel-collector.apollo-observability:4317`). The Collector applies `memory_limiter` (preventing OOMKills during spikes) and `batch` (`timeout: 2s`) before exporting to Tempo.
2. **Grafana Tempo:** the distributor hashes each span's `trace_id` to an ingester; the **ingester** holds the open trace until `trace_idle_period` (`10s`) passes without new spans, cuts it into a block on its `1Gi` PVC, and the compactor later deletes blocks older than `block_retention` (`48h`).

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: traces"
  questions={[
    {
      question: "Why does booking/main.go wrap c.Request.Context() with context.WithoutCancel(...) before calling notification asynchronously?",
      options: [
        "So returning 201 Created doesn't cancel the background notification call, while keeping the OpenTelemetry trace_id intact.",
        "To disable TLS.",
        "Because Tempo refuses synchronous HTTP calls."
      ],
      answer: 0,
      explanation: "WithoutCancel prevents HTTP cancellation from aborting background work while keeping the SpanContext attached."
    },
    {
      question: "If flight builds its outbound HTTP client call with context.Background() instead of incoming request context, what happens in Tempo?",
      options: [
        "Tempo auto-joins traces by IP.",
        "Downstream services generate a new trace_id and appear as disconnected traces instead of child spans.",
        "OTel Collector repairs traceparent."
      ],
      answer: 1,
      explanation: "Every hop must extract incoming traceparent and propagate context forward into child calls."
    },
    {
      question: "If Tempo or OTel Collector goes down temporarily, what happens to passenger bookings?",
      options: [
        "Bookings continue succeeding because OTLP export runs asynchronously out-of-band.",
        "booking fails all requests with HTTP 500.",
        "kubelet restarts booking."
      ],
      answer: 0,
      explanation: "Observability pipelines must degrade silently so telemetry outages never become passenger outages."
    }
  ]}
/>

Next: [Correlating a booking](./correlating-a-booking) brings Metrics, Traces, and Logs together in a single 3-step outage triage workflow.
