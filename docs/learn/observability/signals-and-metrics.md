---
title: "Signals and metrics"
description: "Metrics, logs and traces answer different questions; counters, histograms and the cardinality rule."
---

# Signals and metrics

*Stage 6 · Mission Operations*

:::info[What you will learn]
- Distinguish **metrics**, **traces**, and **logs** by their data model, storage cost, and the operational question each answers.
- Read Prometheus **counters**, **gauges**, and **cumulative histograms**, and explain why `rate()` and `histogram_quantile()` are required at query time.
- Explain why averages conceal tail latency and how Prometheus computes percentiles from bucketed counts.
- Apply **the cardinality rule** to prevent TSDB memory exhaustion when designing metric labels, using Apollo Airlines' `metricsMiddleware` as a reference.
:::

## Why health probes miss an 8-second booking timeout

A passenger reports that booking flight `AA101` took eight seconds and timed out on retry. You run `kubectl get pods -n apollo-airlines-apps` and see `booking`, `identity`, `flight`, `search`, and `notification` all reporting `1/1 Running` with zero restarts. Readiness probes (`/healthz/ready`) are passing because each service can still ping its PostgreSQL StatefulSet.

Kubernetes health checks answer only one narrow binary question: *is this container process alive and able to accept traffic right now?* They tell you nothing about:

- **Scope and trend:** Did latency jump across all `POST /api/bookings` calls at 14:30, or was this one isolated passenger?
- **Location on the critical path:** Did the eight seconds disappear inside `booking`, `identity`, `flight`, `booking-db`, or the network hop between them?
- **Process-level cause:** What exact SQL error, lock timeout, or upstream status code did the process encounter?

To answer those three questions without guessing, services must emit three distinct telemetry signals — each engineered for a different trade-off between **aggregation speed**, **per-request fidelity**, and **storage cost**.

## Three telemetry signals and why averages hide tail latency

| Signal | Data model | Operational question | Cost profile | Stage 6 backend |
|---|---|---|---|---|
| **Metric** | Timestamped float64 sample attached to a metric name + bounded key/value label set | *How much, how fast, what error ratio, and since when?* | Extremely cheap per request (incremented in RAM, scraped periodically) | **Prometheus** (`v3.13.1`, `1Gi` PVC, `30d` retention) |
| **Trace** | Directed acyclic graph (DAG) of timed **spans** sharing a 128-bit `trace_id` | *Which hop in this specific request consumed time or failed?* | Moderate; scales with request volume and span count | **Grafana Tempo** (`2.3.1`, `1Gi` PVC, `48h` retention) |
| **Log** | Immutable timestamped event record (structured JSON in Apollo11) | *What exact condition, payload state, or error occurred inside one process?* | Highest raw byte volume; requires label indexing + chunk compression | **Grafana Loki** (`2.9.8`, `1Gi` PVC, `168h` retention) |

In an incident investigation these signals form a narrowing funnel rather than redundant copies of the same data:

```mermaid
flowchart LR
  Symptom["Passenger report or alert:<br/>POST /api/bookings degraded"] --> Metric["Metric (Prometheus)<br/>p99 latency spike at 14:30 UTC<br/>5xx ratio = 12%"]
  Metric --> Trace["Trace (Tempo)<br/>trace_id=4bf92f...<br/>flight PATCH /seats = 4820 ms"]
  Trace --> Log["Log (Loki)<br/>level=ERROR, service=flight<br/>pq: canceling statement due to lock timeout"]
```

### Why averages hide tail latency

Suppose `booking` processes 100 requests in a minute: 99 complete in `50 ms` and 1 stalls for `5000 ms` waiting on a contended row lock.

- **Arithmetic mean:** `(99 × 50 + 1 × 5000) / 100 = 99.5 ms` — looks healthy on a dashboard.
- **99th percentile (p99):** `5000 ms` — immediately surfaces that 1% of passengers wait five seconds.

In a microservice fan-out like `POST /api/bookings` — which calls `identity`, `flight` (twice), and `booking-db` synchronously — tail latencies compound. If each of four downstream calls has a 1% chance of being slow, the probability that a booking hits at least one slow downstream call is `1 - 0.99^4 ≈ 3.9%`. That is why Apollo Airlines tracks **p95 and p99 latency** via histograms rather than mean response time.

### Counters, gauges, and cumulative histograms

Prometheus stores every metric as an append-only stream of `(timestamp_ms, float64)` samples in its Time Series Database (TSDB). Three instrument types cover Apollo's workload telemetry:

| Type | Monotonicity | Apollo11 example | Required PromQL function |
|---|---|---|---|
| **Counter** | Monotonically increasing; resets to `0` on process restart | `http_requests_total{service="booking",method="POST",path="/api/bookings",status="201"}` | `rate(x[5m])` (per-second rate) or `increase(x[5m])` (total delta) |
| **Gauge** | Arbitrary value that moves up or down | `db_connections_active` (sampled from Go `db.Stats().OpenConnections` on scrape) | Direct value, `avg_over_time()`, `max_over_time()` |
| **Histogram** | Cumulative counters per upper-bound bucket (`le`) plus `_sum` and `_count` | `http_request_duration_ms_bucket{service="booking",le="50"}` | `histogram_quantile(0.99, sum by (le) (rate(..._bucket[5m])))` |

#### Why raw counters cannot be graphed directly

A counter's raw value only tells you how many requests a specific Pod handled since its last restart. When a `booking` Pod restarts during a rolling update, the counter drops to `0`. `rate()` and `increase()` detect counter resets automatically (whenever `sample[i] < sample[i-1]`, Prometheus treats the new sample as the delta since reset) and extrapolate cleanly across the range window `[5m]`.

#### How Prometheus histograms compute percentiles

A Prometheus histogram does **not** store individual request durations. Instead, each request increments every cumulative bucket whose upper bound `le` ("less than or equal") is `>=` the observed duration, plus `le="+Inf"`, `_sum`, and `_count`.

For a `booking` request taking `38 ms`, Apollo's histogram increments `le="50"`, `le="100"`, `le="250"`, `le="500"`, `le="1000"`, `le="2500"`, `le="5000"`, and `le="+Inf"` — while `le="1"`, `le="5"`, `le="10"`, and `le="25"` stay unchanged.

At query time, `histogram_quantile(0.99, ...)` locates the bucket containing the 99th percentile rank and **linearly interpolates** between that bucket's lower and upper bounds. Because histograms are cumulative counts, they are **aggregatable across Pods**: summing buckets by `le` across both `booking` replicas yields a valid fleet-wide percentile — something pre-calculated client-side averages or summaries cannot do.

:::warning[Bucket boundaries determine quantile accuracy]
If your highest finite bucket is `le="5000"` (`5000 ms`) and 2% of requests take `9000 ms`, those requests land in `le="+Inf"`. `histogram_quantile(0.99, ...)` cannot interpolate against infinity and will clamp at `5000`. Always define finite buckets that bracket your SLO threshold and realistic failure tail.
:::

## How Apollo11 instruments counters, gauges, and histograms

In [`stages/stage6/code/booking/main.go`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/code/booking/main.go), Apollo defines the three instruments and updates them inside a Gin middleware:

```go
// stages/stage6/code/booking/main.go (trimmed)
httpRequestsTotal = prometheus.NewCounterVec(
    prometheus.CounterOpts{
        Name: "http_requests_total",
        Help: "Total number of HTTP requests processed, labeled by service, method, path, status.",
    },
    []string{"service", "method", "path", "status"}, // Bounded label set
)
httpRequestDurationMs = prometheus.NewHistogramVec(
    prometheus.HistogramOpts{
        Name:    "http_request_duration_ms",
        Help:    "HTTP request latency in milliseconds.",
        // Explicit millisecond buckets covering fast DB reads (1-25ms)
        // through the 500ms p95 alert threshold up to 5s timeouts.
        Buckets: []float64{1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000},
    },
    []string{"service", "method", "path"},
)
dbConnectionsActive = prometheus.NewGauge(prometheus.GaugeOpts{
    Name: "db_connections_active",
    Help: "Number of active database connections.",
})
```

Notice how `metricsMiddleware` guards the `path` label:

```go
// stages/stage6/code/booking/main.go (trimmed)
func metricsMiddleware(service string) gin.HandlerFunc {
    return func(c *gin.Context) {
        start := time.Now()
        c.Next()
        path := c.FullPath()            // Route template ("/api/bookings/:id"), NOT raw URL!
        if path == "/metrics" {
            return                      // Exclude self-scrapes from app traffic counts
        }
        if path == "" {
            path = "unknown"            // Collapse 404 scanner paths into one single value
        }
        status := fmt.Sprintf("%d", c.Writer.Status())
        httpRequestsTotal.WithLabelValues(service, c.Request.Method, path, status).Inc()
        httpRequestDurationMs.WithLabelValues(service, c.Request.Method, path).
            Observe(float64(time.Since(start).Microseconds()) / 1000.0)
    }
}
```

## Why unbounded labels OOMKill Prometheus: the cardinality rule {/* #the-cardinality-rule */}

In Prometheus, **every unique combination of metric name and label key/value pairs is a distinct time series** stored in the TSDB head block in RAM (typically 2–4 KB per active series before compaction).

Total series for a metric equals the Cartesian product of its label domains multiplied by the number of scraped Pods:

```text
series(http_request_duration_ms_bucket) =
    pods × methods × paths × (len(buckets) + 1)
```

For `booking` with 2 Pods, 4 methods, 6 route templates, and 12 buckets (`11 finite + +Inf`), that is `2 × 4 × 6 × 12 = 576` series — trivial for Prometheus.

Now suppose someone replaced `c.FullPath()` with `c.Request.URL.Path` (which contains booking UUIDs like `/api/bookings/7f3c9a12-...`) or added a `booking_id` or `user_id` label:

| Label | Distinct values | Impact on Prometheus TSDB |
|---|---|---|
| `service` | 5 (`booking`, `flight`, `identity`, `search`, `notification`) | Safe — bounded by architecture |
| `method` | ≤ 6 (`GET`, `POST`, `PATCH`, `DELETE`, …) | Safe — bounded by HTTP spec |
| `path` via `c.FullPath()` | ~6 route templates per service | Safe — `404` scans collapse to `"unknown"` |
| `status` | ~10 HTTP status codes | Safe — bounded |
| `booking_id`, `user_id`, `trace_id`, raw URL | Unbounded (grows monotonically with traffic) | **Dangerous** — series count explodes linearly with requests until Prometheus OOMKills |

**The cardinality rule:** Never put unbounded identifiers (`user_id`, `booking_id`, `trace_id`, raw URLs, client IPs) in Prometheus labels. Keep metric labels low-cardinality for fast aggregation, and put per-request identifiers in **structured logs** (Loki) and **span attributes** (Tempo).

### What metrics and Prometheus TSDB do NOT do

Separating the **metric scrape/TSDB path** (Prometheus pulling numeric counters and buckets from `:8082/metrics` into its `1Gi` TSDB) from **request-level traces and logs** prevents misusing PromQL for debugging work it cannot perform:

| Component / mechanism | What it DOES | What it does NOT do |
|---|---|---|
| **Prometheus TSDB** | Stores `(timestamp_ms, float64)` samples per unique label set in a `1Gi` PVC (`30d` retention) | Does **not** store individual request IDs (`trace_id`, `request_id`), SQL strings, or raw per-request durations |
| **`http_request_duration_ms` histogram** | Increments cumulative `le` buckets in RAM on each HTTP response | Does **not** record exact durations or allow `histogram_quantile()` across Pods unless `_bucket` counters are summed by `le` first |
| **Kubernetes `/healthz/ready` probe** | Checks binary process and DB ping readiness on the control/kubelet path | Does **not** measure latency percentiles, 5xx ratios, or downstream `flight` outages |
| **Prometheus metrics** | Quantifies *when*, *how much*, and *which service/route* degraded | Does **not** explain *why* one specific `POST /api/bookings` stalled (use Tempo traces and Loki logs for causal and process detail) |

## Lab: Query /metrics, collapse 404 cardinality, and observe rate()

Prerequisites: Stage 6 deployed (`apollo-airlines-apps` and `apollo-observability` namespaces active).

### 0. Schema discovery: verify the `Service` port contract before scraping

Prometheus Operator discovers scrape endpoints through Kubernetes `Service` port names, not raw integers. Inspect the `Service` schema with `kubectl explain` and confirm `booking` declares `name: http` on port `8082`:

```bash
kubectl api-resources | grep -E '^(services|endpoints|endpointslices)'
kubectl explain service.spec.ports
kubectl get svc booking -n apollo-airlines-apps -o yaml | grep -A 6 'ports:'
```

Expected output (excerpt — `clusterIP` varies per cluster):

```yaml
  ports:
  - name: http
    port: 8082
    protocol: TCP
    targetPort: 8082
```

### 1. Inspect raw exposition format and PromQL evaluation

Port-forward Prometheus in a dedicated terminal:

```bash
kubectl port-forward -n apollo-observability svc/prometheus 19090:9090
```

Inspect the raw Prometheus text exposition format directly from a `booking` Pod, then query Prometheus via its HTTP API:

```bash
kubectl exec -n apollo-airlines-apps deploy/booking -- \
  wget -qO- http://127.0.0.1:8082/metrics | grep -E '^(# TYPE|http_requests_total|http_request_duration_ms_bucket|db_connections_active)' | head -20
```

Expected output (values vary per run with cluster uptime, Pod restarts, and probe traffic):

```text
# TYPE db_connections_active gauge
db_connections_active 1
# TYPE http_request_duration_ms histogram
http_request_duration_ms_bucket{method="GET",path="/healthz/ready",service="booking",le="1"} 42
http_request_duration_ms_bucket{method="GET",path="/healthz/ready",service="booking",le="5"} 48
http_request_duration_ms_bucket{method="GET",path="/healthz/ready",service="booking",le="+Inf"} 48
# TYPE http_requests_total counter
http_requests_total{method="GET",path="/healthz/ready",service="booking",status="200"} 48
```

Now query fleet-wide request rate and p99 latency from Prometheus:

```bash
# Request rate per service (requests/sec over 5m)
curl -sG http://localhost:19090/api/v1/query \
  --data-urlencode 'query=sum by (service) (rate(http_requests_total[5m]))' | jq '.data.result[] | {service: .metric.service, rps: .value[1]}'

# p99 latency in milliseconds for booking
curl -sG http://localhost:19090/api/v1/query \
  --data-urlencode 'query=histogram_quantile(0.99, sum by (le) (rate(http_request_duration_ms_bucket{service="booking"}[5m])))' | jq '.data.result'
```

Expected output (numeric `rps` strings vary per run with replica count and request rate):

```json
{"service": "booking", "rps": "0.4"}
{"service": "flight", "rps": "0.4"}
{"service": "identity", "rps": "0.4"}
{"service": "notification", "rps": "0.2"}
{"service": "search", "rps": "0.2"}
```

Check current TSDB head cardinality:

```bash
curl -s http://localhost:19090/api/v1/status/tsdb | jq '{numSeries: .data.headStats.numSeries, topMetrics: .data.seriesCountByMetricName[:5]}'
```

### 2. Break: observe what happens with zero traffic vs. high-cardinality paths

Send three requests to random nonexistent URLs on `booking` to verify how Apollo's `path == ""` guard protects Prometheus from 404 cardinality explosions:

```bash
for i in 1 2 3; do
  kubectl exec -n apollo-airlines-apps deploy/booking -- \
    wget -qO- --server-response "http://127.0.0.1:8082/does-not-exist-$RANDOM" 2>&1 | grep HTTP/ || true
done

kubectl exec -n apollo-airlines-apps deploy/booking -- \
  wget -qO- http://127.0.0.1:8082/metrics | grep 'status="404"'
```

Expected output — all three distinct URLs collapsed into **one** series with `path="unknown"`:

```text
http_requests_total{method="GET",path="unknown",service="booking",status="404"} 3
```

### 3. Recover / verify quantile behavior under fresh traffic

Generate a real `GET /api/flights` call against `flight` and confirm `rate()` advances on the next 30-second scrape:

```bash
kubectl exec -n apollo-airlines-apps deploy/flight -- \
  wget -qO- http://127.0.0.1:8081/api/flights >/dev/null
sleep 35
curl -sG http://localhost:19090/api/v1/query \
  --data-urlencode 'query=sum(increase(http_requests_total{service="flight",path="/api/flights"}[5m]))' | jq '.data.result'
```

## Diagnosing missing or clamped metrics

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| `rate(http_requests_total[5m])` returns empty `[]` | No matching series scraped in the last 5m (or wrong label value) | `curl -sG localhost:19090/api/v1/query --data-urlencode 'query=http_requests_total'` | Verify label names/values and confirm traffic hit the route |
| `histogram_quantile(...)` returns `NaN` | Zero requests in the `[5m]` window (`sum` of all buckets is `0`, `0/0 = NaN`) | Check `sum(rate(http_request_duration_ms_count{service="booking"}[5m]))` | Normal at zero traffic; generate requests or guard dashboards with `or vector(0)` only where appropriate |
| `histogram_quantile(0.99, ...)` flatlines at `5000` | More than 1% of requests exceed the highest finite bucket (`le="5000"`) | Inspect `rate(http_request_duration_ms_bucket{le="5000"}[5m])` vs `le="+Inf"` | Add higher buckets (e.g., `10000`) in instrumentation if tail latency exceeds 5s |
| Prometheus Pod OOMKilled (`ExitCode 137`) | Unbounded label (e.g., raw URL or `booking_id`) exploded TSDB head series | `curl -s localhost:19090/api/v1/status/tsdb \| jq '.data.seriesCountByMetricName[:10]'` | Replace raw values with bounded templates (`c.FullPath()`), drop offending label via `metricRelabelings` |

## Metric design pitfalls

- **"Average latency accurately reflects passenger experience."** Averages dilute 1% tail spikes by 99 fast requests. Use `histogram_quantile(0.95, ...)` and `histogram_quantile(0.99, ...)` on cumulative histogram buckets.
- **"An empty `rate()` result means Prometheus is broken."** A counter only exists after a code path executes at least once (or after a scrape captures it). Check `up == 1` on the target before blaming Prometheus.
- **"More labels make metrics more useful."** Every unbounded label multiplies active TSDB series and RAM consumption. Put per-request IDs (`booking_id`, `trace_id`, `request_id`) in logs and traces, never in metric labels.
- **"You can average pre-computed p99 values across Pods."** Percentiles are non-additive. Summing `_bucket` counters by `le` across Pods first and calling `histogram_quantile()` once is the only mathematically valid fleet aggregation.

## Self-check questions

<details>
<summary>1. Why does Apollo's <code>metricsMiddleware</code> use <code>c.FullPath()</code> and map empty paths to <code>"unknown"</code> instead of recording <code>c.Request.URL.Path</code>?</summary>

`c.Request.URL.Path` contains dynamic path parameters such as booking UUIDs (`/api/bookings/7f3c...`) and arbitrary 404 scanner paths (`/wp-admin`, `/etc/passwd`). Recording raw URLs creates a new Prometheus time series for every unique booking ID or scanner probe, causing unbounded cardinality growth and eventually OOMKilling Prometheus. `c.FullPath()` emits the bounded Gin route template (`/api/bookings/:id`), and mapping unmatched routes to `"unknown"` bounds all 404s to a single label value.
</details>

<details>
<summary>2. A <code>booking</code> Pod restarts at 14:10 and its <code>http_requests_total</code> counter resets from 12,400 to 0. What happens to <code>rate(http_requests_total[5m])</code> at 14:11?</summary>

`rate()` detects that the sample value decreased relative to the previous sample and automatically adjusts for the counter reset, continuing to report a positive per-second rate without dipping negative. Graphing the raw counter directly would show a misleading cliff drop.
</details>

<details>
<summary>3. Your p99 latency graph for <code>booking</code> shows a flat ceiling of exactly <code>5000</code> ms during a database lock storm, even though passengers report 12-second timeouts. Why?</summary>

Apollo's `http_request_duration_ms` histogram defines its highest finite bucket at `le="5000"`. Any request slower than 5000 ms lands in `le="+Inf"`. When more than 1% of requests exceed 5000 ms, `histogram_quantile(0.99, ...)` cannot interpolate against `+Inf` and returns the highest finite upper bound (`5000`).
</details>

<details>
<summary>4. A teammate proposes adding <code>trace_id</code> as a label on <code>http_requests_total</code> so Grafana can jump straight from a metric spike to Tempo. Why must you reject this PR?</summary>

Every request has a unique 128-bit `trace_id`. Adding it to a Prometheus counter creates a new time series for every single HTTP request, turning Prometheus into an unbounded per-request event store and exhausting its memory. Instead, keep metrics low-cardinality and use **exemplars** (or time-window narrowing to Tempo + `trace_id` in Loki logs) to bridge from aggregates to individual traces.
</details>

## Where this leads

Metrics, traces, and logs exist only if application code produces them and cluster pipelines transport them out of ephemeral Pods. Next: [How signals leave a service](./instrumenting-services).

## References

- [Prometheus Metric Types (Counter, Gauge, Histogram, Summary)](https://prometheus.io/docs/concepts/metric_types/)
- [Prometheus Histograms and Summaries Best Practices](https://prometheus.io/docs/practices/histograms/)
- [Prometheus Metric and Label Naming (Cardinality)](https://prometheus.io/docs/practices/naming/)
- [OpenTelemetry Observability Signals](https://opentelemetry.io/docs/concepts/signals/)
