---
title: "Signals and metrics"
description: "Deploy Stage 6, choose between metrics, logs, and traces, use counters/gauges/histograms, and avoid Prometheus label cardinality explosions."
---

# Signals and metrics

*Stage 6 · Mission Operations*

:::info[What you will build and learn]
- Deploy Stage 6 (`apollo-airlines-apps` + `apollo-observability`) onto `kind-apollo11`.
- Know what **metrics**, **logs**, and **traces** each answer that the others cannot.
- Understand **Counters**, **Gauges**, and **Histograms** (RED metrics).
- Avoid the #1 Prometheus mistake: unbounded label cardinality (putting `booking_id` or `user_id` into metric labels).
:::

## Step 1: Tear down Stage 5 and deploy Stage 6

From the `Apollo11` repo root (allow ~8 GB of free RAM for the full observability stack):

```bash
export KUBE_CONTEXT=kind-apollo11
bash stages/stage5/scripts/teardown.sh
bash stages/stage6/scripts/apply.sh --env dev --mode helm
kubectl get pods -n apollo-observability
```

## Three signals, three different questions

| Signal | What it captures | Question it answers | Storage in Stage 6 |
|---|---|---|---|
| **Metrics** | Numeric counts & timings over time | *"What percentage of bookings failed or slowed down in the last 5m?"* | Prometheus (`30d`, `1Gi` PVC) |
| **Logs** | Discrete structured JSON events | *"What exact error message did `booking` print for that failure?"* | Loki (via Alloy) |
| **Traces** | End-to-end waterfall of **one** request | *"Did that slow booking stall in `identity`, `flight`, or `booking-db`?"* | Tempo (via OTel Collector) |

## Counters, Gauges, and Histograms (and why `c.FullPath()` matters)

In `stages/stage6/code/booking/main.go`, Apollo instruments every HTTP handler using two Prometheus metric types:
- **Counter (`http_requests_total`):** Monotonically increasing total (query rate of change with `rate()`).
- **Histogram (`http_request_duration_ms`):** Buckets request latencies so PromQL can compute `p50`/`p95`/`p99` percentiles across replicas.
- *(**Gauge:** Point-in-time value that goes up and down, like `up` or active connections.)*

Look at the critical guard in `booking/main.go`:

```go
path := c.FullPath()    // "/api/bookings/:id" — NEVER c.Request.URL.Path ("/api/bookings/aa12...")
httpRequestsTotal.WithLabelValues(service, c.Request.Method, path, status).Inc()
```

Every unique combination of metric labels creates a separate time series in Prometheus. Using a raw booking ID or user ID as a metric label blows up into millions of series (**cardinality explosion**), crashing Prometheus out of memory. Put high-cardinality IDs (`request_id`, `trace_id`) in **logs and traces**, never in Prometheus labels.

## Under the hood (optional)

<details>
<summary>Under the hood (optional): Prometheus TSDB memory and Cartesian label math</summary>

Each active time series costs roughly 2–4 KB of head-block RAM in Prometheus's TSDB before compaction. A metric with `4 services × 4 methods × 10 route patterns × 5 status codes = 800` series is tiny; adding `user_id` across 100,000 users multiplies that to 80 million series and OOMKills Prometheus (`Exit 137`). You can inspect live series counts via `/api/v1/status/tsdb`.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: signals and metrics"
  questions={[
    {
      question: "Why does booking/main.go record c.FullPath() (/api/bookings/:id) instead of the raw URL (/api/bookings/<uuid>) in http_requests_total?",
      options: [
        "Prometheus rejects UUID characters.",
        "Each unique label value creates a separate time series; unbounded UUIDs cause a cardinality explosion and OOMKill Prometheus.",
        "c.FullPath() is faster to parse."
      ],
      answer: 1,
      explanation: "Keep metric labels bounded (route templates, status codes); put high-cardinality request and booking IDs in logs and traces."
    },
    {
      question: "A passenger asks: 'Did my slow booking stall inside identity or flight?' Which signal answers that directly?",
      options: [
        "Prometheus counter http_requests_total.",
        "Distributed trace (Tempo), which breaks down the single request into child spans per service hop.",
        "Loki log volume."
      ],
      answer: 1,
      explanation: "Metrics show aggregate trends; traces show the per-hop timing waterfall for one individual request."
    },
    {
      question: "Why shouldn't you read a raw Prometheus Counter value directly without rate()?",
      options: [
        "Counters reset to 0 whenever a Pod restarts and only tell you cumulative totals since boot; rate() computes requests/sec cleanly across restarts.",
        "Counters are always negative.",
        "Prometheus deletes counters every minute."
      ],
      answer: 0,
      explanation: "rate() handles Pod counter resets automatically and turns cumulative counts into per-second rates."
    }
  ]}
/>

Next: [How signals leave a service](./instrumenting-services) inspects `/metrics`, OTLP traces, and structured JSON logs coming straight out of Apollo's Pods.
