---
title: "Traces"
description: "Follow one booking request across booking, identity, flight, and notification into Tempo using W3C traceparent and Go context.WithoutCancel."
---

# Traces

*Stage 6 · Mission Operations*

:::info[What you will build and learn]
- Read a distributed **trace** as a tree of timed **spans** sharing one `trace_id`.
- Understand how W3C **`traceparent`** stitches `booking` → `identity`, `flight`, and `notification` together across HTTP calls.
- See why `booking` uses **`context.WithoutCancel`** so async `notification` spans still join the same trace after `201 Created` returns.
- Trace a real booking end-to-end with `stages/stage6/scripts/trace-test.sh`.
:::

## One booking as a span waterfall

When a passenger submits `POST /api/bookings`, `booking` creates a root span (`trace_id`), calls `identity` and `flight`, writes `booking-db`, returns `201 Created`, and fires an async call to `notification`. Because each service propagates the W3C **`traceparent`** HTTP header (`00-<trace_id>-<span_id>-01`), **Grafana Tempo** reassembles all four services' spans into one parent-child timeline.

**Why `context.WithoutCancel` in `stages/stage6/code/booking/main.go`?** `booking` returns `201 Created` *before* waiting for `notification`. If the background goroutine kept the HTTP request's cancellation context, returning `201` would cancel the notification call; if it used `context.Background()`, it would lose the `trace_id`. Using `context.WithoutCancel(c.Request.Context())` detaches the cancellation while **preserving the `SpanContext`** so `notification` joins the exact same Tempo trace!

## Step 1: Run `trace-test.sh` to see a live 4-service trace

From the `Apollo11` repo root:

```bash
bash stages/stage6/scripts/trace-test.sh
```

`trace-test.sh` creates and cancels a real booking, queries Tempo for its `trace_id`, and checks Loki for correlated log lines across `booking`, `identity`, `flight`, and `notification`. *(If the Collector just started, the very first trace can take a few seconds to flush—re-run if needed.)*

## Under the hood (optional)

<details>
<summary>Under the hood (optional): OTel Collector memory_limiter and Tempo WAL/ingester</summary>

1. **OTel Collector (`v0.99.0`):** Instrumented Pods batch spans asynchronously (`BatchSpanProcessor`) and push over OTLP gRPC (`:4317`) to the OTel Collector, which enforces `memory_limiter` (protecting node RAM during spikes) before forwarding to Tempo.
2. **Grafana Tempo:** Tempo's distributor routes spans by `trace_id` to its ingester (`trace_idle_period: 10s`), flushing complete traces into local WAL and block storage (`1Gi` PVC, 48h retention).

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: traces"
  questions={[
    {
      question: "Why does booking/main.go pass context.WithoutCancel(c.Request.Context()) when launching the async notification goroutine?",
      options: [
        "So returning 201 Created doesn't cancel the async HTTP call, while still preserving the OpenTelemetry trace_id for notification's span.",
        "To disable TLS.",
        "Because Go doesn't support goroutines with contexts."
      ],
      answer: 0,
      explanation: "WithoutCancel keeps context values (like SpanContext) intact while detaching request cancellation."
    },
    {
      question: "What happens if an intermediate service strips the incoming W3C traceparent HTTP header?",
      options: [
        "Tempo automatically merges both traces by Pod IP.",
        "Downstream services generate a new trace_id and produce orphaned traces instead of child spans.",
        "OTel Collector repairs the header."
      ],
      answer: 1,
      explanation: "Without traceparent propagation, downstream spans cannot link back to the caller's trace."
    },
    {
      question: "Why do Apollo services push spans via an in-memory BatchSpanProcessor to OTel Collector rather than writing synchronously on every HTTP request?",
      options: [
        "Asynchronous batching prevents a slow or unreachable tracing backend from slowing down passenger bookings.",
        "BatchSpanProcessor encrypts SQL passwords.",
        "Tempo rejects single spans."
      ],
      answer: 0,
      explanation: "Decoupled async span export protects user request latency if Tempo or the Collector slows down."
    }
  ]}
/>

Next: [Correlating a booking](./correlating-a-booking) brings metrics, traces, and logs together inside Grafana to diagnose a live incident from end to end.
