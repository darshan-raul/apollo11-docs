---
title: "Traces"
description: "Read a distributed trace waterfall across booking, identity, flight, and notification, inspect W3C traceparent and Go context.WithoutCancel, and query Tempo live."
---

# Traces

*Stage 6 · Mission Operations*

:::info[What you will build and learn]
- Read a distributed **trace** as a timed parent-child tree of **spans** sharing one `trace_id`.
- Decode the W3C **`traceparent`** header (`00-<trace_id>-<span_id>-01`) and trace how `booking/main.go` propagates it.
- Understand why async goroutines require **`context.WithoutCancel(c.Request.Context())`** so `notification` spans survive `201 Created`.
- Run `trace-test.sh` and query **Grafana Tempo** directly for all four service spans.
:::

When a booking takes `900 ms`, Prometheus histograms tell you *how many* requests were slow—not **which service** (`booking`, `identity`, `flight`, or `notification`) spent the time. That is the job of a **distributed trace**.

## Anatomy of one Apollo booking trace

```text
Trace ID: 4bf92f3577b34da6a3ce929d0e0e4736   (carried across HTTP calls in W3C traceparent)
├── [booking] POST /api/bookings             |===========================| (total request span)
│   ├── [identity] GET /api/users/me         |====|                      (sync check)
│   ├── [flight]   POST /api/flights/...     |========|                  (sync seat decrement)
│   └── (returns HTTP 201 Created to passenger)
│       └── [notification] POST /api/notify        |======|              (async goroutine via WithoutCancel)
```

- **Trace:** The whole tree identified by one 32-hex-character `trace_id`.
- **Span:** One timed operation with its own `span_id`, `parent_span_id`, start time, duration, and status (`OK` or `ERROR`).
- **W3C `traceparent` header:** Looks like `00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01` (`version - trace_id - parent_span_id - flags`). When `booking` calls `flight`, `addTraceparent(req)` writes that header so `flight`'s OTel middleware starts a **child span** under the exact same `trace_id`.

### Why `booking/main.go` uses `context.WithoutCancel`

Look at the async notification branch in the diagram above: `booking` returns `201 Created` *before* sending confirmation to `notification`. That triggers a classic Go bug:
- Pass `c.Request.Context()` directly → as soon as `booking` writes `201`, Gin/Go cancels the HTTP request context, aborting the notification call!
- Replace it with `context.Background()` → notification runs, **but** the `SpanContext` (`trace_id`) is wiped, creating an orphaned trace!
- Pass **`context.WithoutCancel(c.Request.Context())`** → detaches request cancellation while preserving the active `trace_id` so `[notification]` lands cleanly inside the booking waterfall.

## Step 1: Create a live 4-service trace and query Tempo

Run `trace-test.sh` from `Apollo11/` (it creates a booking with a generated `traceparent`, checks Tempo for all four service names, fetches matching Loki logs, then cancels the booking so seat counts stay clean):

```bash
bash stages/stage6/scripts/trace-test.sh
```

Then inspect that exact trace directly via Tempo's HTTP API (`trace_id` printed by `trace-test.sh`):

```bash
kubectl port-forward -n apollo-observability svc/tempo 13200:3100 >/dev/null 2>&1 &
TRACE_ID=<paste trace_id from trace-test.sh>
curl -s localhost:13200/api/traces/$TRACE_ID \
  | jq -r '[.batches[].resource.attributes[] | select(.key=="service.name").value.stringValue] | unique'
```

*(Tracing is **out-of-band**: if OTel Collector or Tempo goes down, bookings still succeed—only trace visibility degrades.)*

## Under the hood (optional)

<details>
<summary>Under the hood (optional): OTel Collector memory_limiter and Tempo WAL/ingester</summary>

1. **OTel Collector (`v0.99.0`):** Instrumented Pods batch spans asynchronously (`BatchSpanProcessor`) and push over OTLP gRPC (`otel-collector.apollo-observability:4317`). The Collector applies `memory_limiter` (preventing OOMKills during spikes) and `batch` (`timeout: 2s`) before exporting to Tempo.
2. **Grafana Tempo:** Tempo's distributor collects incoming spans by `trace_id` until `trace_idle_period` (`10s`) completes, then compacts blocks onto its `1Gi` PVC (48h retention).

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
