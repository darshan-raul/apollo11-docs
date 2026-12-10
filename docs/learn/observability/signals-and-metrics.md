---
title: "Signals and metrics"
description: "Choose between metrics, logs, and traces, understand the Prometheus time-series model, all 4 metric types, cardinality math, TSDB internals, and deploy Stage 6."
---

# Signals and metrics

*Stage 6 · Mission Operations*

:::info[What you will build and learn]
- Know what **metrics**, **logs**, and **traces** each answer that the others cannot.
- Understand the **Prometheus time-series data model**, all **4 metric types** (Counter, Gauge, Histogram, Summary), and why Histogram buckets aggregate across Pods while Summary quantiles do not.
- Avoid **cardinality explosion** (`2–4 KB` head-block RAM per series) and understand Prometheus **TSDB internals** (head block, WAL, 2h compaction, `remote_write` boundary).
- Deploy Stage 6 (`apollo-airlines-apps` + `apollo-observability`) onto `kind-apollo11`.
:::

## Three signals, three different questions

| Signal | What it captures | Question it answers | Storage in Stage 6 |
|---|---|---|---|
| **Metrics** | Numeric counts & timings over time | *"What percentage of bookings failed or slowed down in the last 5m?"* | Prometheus (`30d`, `1Gi` PVC) |
| **Logs** | Discrete structured JSON events | *"What exact error message did `booking` print for that failure?"* | Loki (via Alloy) |
| **Traces** | End-to-end waterfall of **one** request | *"Did that slow booking stall in `identity`, `flight`, or `booking-db`?"* | Tempo (via OTel Collector) |

### What to measure: RED vs. USE vs. Four Golden Signals

| Method | Signals | Best applied to |
|---|---|---|
| **RED** | **R**ate, **E**rrors, **D**uration (request rate, 5xx %, latency histograms) | Request-driven HTTP microservices (`booking`, `flight`, `search`, `identity`) |
| **USE** | **U**tilization, **S**aturation (queues/throttling), **E**rrors | Infrastructure resources: worker nodes, CPU/memory, PVCs, PostgreSQL/Redis pools |
| **Four Golden Signals** | **L**atency, **T**raffic, **E**rrors, **S**aturation | SRE baseline combining user-facing behavior with capacity pressure |

## Before you deploy: how Prometheus stores and classifies metrics

### The Prometheus time-series data model

Every Prometheus metric is a stream of timestamped `(timestamp_ms, float64)` samples identified by a unique combination of metric name and sorted key-value labels:

```text
metric_name{label="val", ...}  ->  (1733420000000, 42.0), (1733420030000, 47.0), ...
```

Internally, Prometheus stores the metric name as the special `__name__` label. Changing any single label value—such as `status="200"` vs. `status="502"`—creates a distinct time series with its own `(timestamp_ms, float64)` stream.

### All four metric types (and Histogram vs. Summary)

Prometheus client libraries expose four metric types:

| Type | What it tracks | Behavior over time | How PromQL queries it |
|---|---|---|---|
| **Counter** | Cumulative totals (`http_requests_total`) | Monotonically increases; resets to `0` on Pod restart | `rate()` or `increase()` |
| **Gauge** | Point-in-time snapshots (`up`, active connections) | Goes up and down arbitrarily | Read directly or via `avg_over_time()` |
| **Histogram** | Request durations or sizes in pre-defined `le` buckets (`http_request_duration_ms`) | Exposes cumulative `_bucket`, `_sum`, and `_count` counters | `histogram_quantile(0.95, sum by (le, service) (rate(..._bucket[5m])))` |
| **Summary** | Client-side sliding quantiles (e.g., `0.5`, `0.95`, `0.99`) plus `_sum` and `_count` | Computes exact percentiles inside each Pod | Read quantiles per instance only |

**Why Stage 6 uses Histograms instead of Summaries:** A Summary calculates quantiles locally inside one Pod's memory. Because mathematical percentiles cannot be averaged or summed across instances (the average of three Pods' `p95` latencies is **not** the fleet `p95`), Summaries break as soon as a Deployment scales past one replica. Histograms emit raw cumulative bucket counts (`le="50"`, `le="100"`, …), which sum cleanly across every Pod before `histogram_quantile()` computes the fleet percentile on the Prometheus server.

- **Prometheus 3 Native Histograms:** Prometheus 3.x (used in Stage 6) also supports sparse exponential **Native Histograms**, which eliminate fixed `le` bucket tuning and cut the cardinality cost of classic multi-`_bucket` time series when client SDKs and scrape configs opt into `scrape_native_histograms`.

### Cardinality explosion mechanics (and `c.FullPath()`)

In `stages/stage6/code/booking/main.go`, Apollo instruments every HTTP handler using a Counter and a Histogram guarded by route templates:

```go
path := c.FullPath()    // "/api/bookings/:id" — NEVER c.Request.URL.Path ("/api/bookings/aa12...")
httpRequestsTotal.WithLabelValues(service, c.Request.Method, path, status).Inc()
```

Every unique label combination becomes a separate time series that occupies roughly **2–4 KB of head-block RAM** in Prometheus before compaction. Total series count is the Cartesian product of all label values:

- **Bounded labels:** `4 services × 4 methods × 10 route patterns × 5 status codes = 800` active series (~2–3 MB of RAM).
- **Unbounded labels:** Adding `user_id` or `booking_id` across 100,000 users multiplies `800 × 100,000 = 80,000,000` series, exhausting cluster memory and OOMKilling Prometheus (`Exit 137`).

Keep metric labels bounded (`service`, `method`, route templates, `status`) and put high-cardinality IDs (`request_id`, `trace_id`, `booking_id`) in **logs and traces**. You can inspect live series counts via Prometheus's `/api/v1/status/tsdb` endpoint.

Once Stage 6 is running (Step 1 below), measure it instead of trusting the arithmetic:

```bash
kubectl port-forward -n apollo-observability svc/prometheus 19090:9090 >/dev/null 2>&1 &
sleep 2
curl -s localhost:19090/api/v1/status/tsdb | jq '{head_series: .data.headStats.numSeries, top: .data.seriesCountByMetricName[:3]}'
curl -sG localhost:19090/api/v1/query --data-urlencode 'query=count(count by (path) (http_requests_total))' | jq -r '.data.result[0].value[1]'
```

- Expected: a few thousand head series, histogram `_bucket` series at the top, and a small, stable number of distinct `path` values. A count that keeps rising with traffic is a leaking label.
- `scrape_samples_scraped` per target shows *which* service is growing. [Operate Prometheus, Task 5](../../operate/prometheus.md#task-5-find-and-contain-a-cardinality-leak) walks the full investigation and the `sampleLimit` circuit breaker.

### Prometheus TSDB internals and single-node boundary

- **In-memory head block & WAL:** Newly scraped samples land in an in-memory **head block** (roughly 2 hours of active series) while simultaneously appending to an on-disk **Write-Ahead Log (WAL)** so uncommitted samples survive a Pod crash.
- **Compaction & retention:** Every 2 hours, Prometheus compacts the head block into **immutable 2-hour disk blocks** and enforces time and size limits. Stage 6 sets only a time limit (`retention: 30d`) on a `1Gi` PVC and no `retentionSize`; if the volume fills first, Prometheus stops ingesting. Production `Prometheus` resources set both.
- **Single-node boundary:** One Prometheus server scales vertically within a single node's RAM and disk. When you outgrow one node or need cross-cluster views and multi-year retention, Prometheus streams samples out via **`remote_write`** to distributed storage engines such as **Thanos** or **Grafana Mimir**.

## Step 1: Tear down Stage 5 and deploy Stage 6

From the `Apollo11` repo root (allow ~8 GB of free RAM for the full observability stack):

```bash
export KUBE_CONTEXT=kind-apollo11
bash stages/stage5/scripts/teardown.sh --purge   # add --mode kustomize if needed, or use stages/stage5/argocd/scripts/teardown.sh --purge
bash stages/stage6/scripts/apply.sh --env dev --mode helm
kubectl get pods -n apollo-observability
```

Always pass `--purge` when tearing down Stage 5 so cluster-scoped resources without Helm ownership metadata (such as `PriorityClass` objects) are deleted cleanly instead of colliding with Stage 6's Helm install.

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: signals and metrics"
  questions={[
    {
      question: "Why does booking/main.go record c.FullPath() (/api/bookings/:id) instead of the raw URL (/api/bookings/<uuid>) in http_requests_total?",
      options: [
        "Prometheus rejects UUID characters.",
        "Each unique label value creates a separate time series (2–4 KB head RAM each); unbounded UUIDs cause a cardinality explosion and OOMKill Prometheus.",
        "c.FullPath() is faster to parse."
      ],
      answer: 1,
      explanation: "Keep metric labels bounded (route templates, status codes); put high-cardinality request and booking IDs in logs and traces."
    },
    {
      question: "Why does Apollo measure request latency with a Prometheus Histogram instead of a Summary?",
      options: [
        "Client-side Summary quantiles cannot be mathematically aggregated across multiple Pods, whereas Histogram `le` buckets sum cleanly across replicas.",
        "Summaries only measure integer seconds.",
        "Prometheus drops Summary metrics during WAL compaction."
      ],
      answer: 0,
      explanation: "You cannot average per-Pod percentiles into a fleet percentile; Histogram cumulative buckets sum across Pods before histogram_quantile() interpolates."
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
