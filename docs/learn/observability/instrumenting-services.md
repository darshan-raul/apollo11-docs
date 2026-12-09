---
title: "How signals leave a service"
description: "Read Apollo's Go Prometheus counter/histogram middleware and W3C traceparent propagation, contrast pull vs push vs stdout, and inspect live booking signals."
---

# How signals leave a service

*Stage 6 · Mission Operations*

:::info[What you will build and learn]
- Contrast the three telemetry delivery paths: **pull** (`/metrics`), **push** (OTLP gRPC `:4317`), and **stdout** (single-line JSON logs).
- Read real instrumentation code from `stages/stage6/code/booking/main.go` (`CounterVec`, `HistogramVec`, `otelgin.Middleware`, and W3C `traceparent`).
- Know why routes use `c.FullPath()` (`/api/bookings/:id`, never `/api/bookings/42`) so metric cardinality stays bounded.
- Inspect live `/metrics` buckets and JSON logs carrying separated `request_id` and `trace_id` fields.
:::

Stage 6 instruments all five Apollo backends (`booking`, `flight`, `search`, `notification` in Go; `identity` in Python) without changing any REST API contract. Instead of wiring apps directly to Grafana, each signal leaves the container in its own decoupled way:

| Signal | Direction | Endpoint / Output | Destination |
|---|---|---|---|
| **Metrics** | **Pulled** by Prometheus | `GET /metrics` (`:8080`–`:8084`) | Prometheus scrapes every `30s` |
| **Traces** | **Pushed** asynchronously by OTel SDK | OTLP gRPC (`otel-collector.apollo-observability.svc.cluster.local:4317`) | OTel Collector → Tempo |
| *(OTLP metrics)* | *Pushed every `15s` by the Go SDKs' `PeriodicReader`* | *Same Collector endpoint* | *Collector `metrics` pipeline → `debug` exporter only: printed, not stored. Prometheus scraping stays the source of record* |
| **Logs** | **Written** to `stdout` | Single-line JSON (`timestamp`, `level`, `service`, `request_id`, `trace_id`, `span_id`, `message`) | `kubelet` log API → Alloy DaemonSet → Loki |

## Pull vs. Push: why Prometheus scrapes `/metrics` (and when Pushgateway fits)

Prometheus uses **centralized pull scraping** rather than asking services to push metrics:

- **Decoupled service configuration:** Services only expose an HTTP `/metrics` endpoint (`:8082` in `booking`); they never need collector addresses, credentials, or retry queues for metric pushes.
- **Automatic instance health (`up == 1` vs `up == 0`):** Because Prometheus initiates every scrape, a successful scrape synthesizes `up == 1` and a failed or timed-out scrape synthesizes `up == 0`. You get per-Pod liveness detection automatically without running separate heartbeat agents.
- **Centralized cadence and filtering:** Ops can tune scrape intervals or drop noisy metrics in Prometheus without rebuilding or redeploying application containers.

**When Pushgateway is used (and when it is an anti-pattern):**
- **Use Pushgateway only for short-lived batch jobs or `CronJob`s:** A job that runs for 5 seconds and exits before Prometheus's 30-second scrape interval can push its final counters to a **Pushgateway** intermediary, which holds the metrics until Prometheus scrapes it.
- **Never push long-lived services through Pushgateway:** Doing so hides instance failures (`up` only reflects Pushgateway's health, not your app's), leaves stale metrics cached indefinitely after a Pod dies unless manually deleted, and turns Pushgateway into a single bottleneck.

## Reading the instrumentation in `stages/stage6/code/booking/main.go`

In Stage 5, `/metrics` already returned **Prometheus text format** (`text/plain; version=0.0.4`), but with hardcoded zeroed stubs (`http_requests_total{service="booking"} 0` and `http_request_duration_ms{service="booking"} 0`) instead of live request counters or histogram buckets. In Stage 6, `booking/main.go` registers real Prometheus metric types and wraps every request in middleware:

```go
// stages/stage6/code/booking/main.go (trimmed)
httpRequestsTotal = prometheus.NewCounterVec(
    prometheus.CounterOpts{Name: "http_requests_total"},
    []string{"service", "method", "path", "status"},   // fixed, low-cardinality label sets
)
httpRequestDurationMs = prometheus.NewHistogramVec(
    prometheus.HistogramOpts{
        Name:    "http_request_duration_ms",
        Buckets: []float64{1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000},
    },
    []string{"service", "method", "path"},
)

// Middleware executed after every HTTP request:
path := c.FullPath() // e.g. /api/bookings/:id (route pattern, NOT /api/bookings/42)
httpRequestsTotal.WithLabelValues(service, c.Request.Method, path, status).Inc()
httpRequestDurationMs.WithLabelValues(service, c.Request.Method, path).Observe(ms)
```

The Go services label routes that do not match as `path="unknown"`. The Python `identity` service falls back to the **raw URL** for routes that do not match (`getattr(route, "path", request.url.path)` in `identity/main.py`). Every distinct 404 URL there becomes a new series: a real cardinality leak, which you reproduce and contain in [Operate Prometheus, Task 5](../../operate/prometheus.md#task-5-find-and-contain-a-cardinality-leak).

Notice two crucial engineering choices in those 15 lines:
1. **`c.FullPath()`, never raw request URLs:** Every distinct combination of Prometheus label values creates a brand-new time series in RAM. Putting booking IDs or user emails into metric labels explodes Prometheus memory (**cardinality explosion**). High-cardinality IDs belong in **logs and traces**, never metric labels.
2. **Pre-defined histogram buckets (`_bucket`, `_sum`, `_count`):** Recording exact durations into buckets lets Prometheus compute arbitrary percentiles like `p95` across all `booking` Pods cleanly (covered in Chapter 4).

## Correlating requests across services (`traceparent` vs `X-Request-ID`)

Stage 6 separates two IDs that Stage 5 used to overload:
- **`request_id` (`X-Request-ID`):** Edge/application correlation string logged on every hop.
- **`trace_id` & `span_id` (OpenTelemetry):** Generated/read by `otelgin.Middleware("booking")` via the W3C **`traceparent`** header (`00-<trace_id>-<span_id>-01`). Whenever `booking` calls `identity`, `flight`, or `notification`, `addTraceparent(req)` injects the active `SpanContext` into outbound HTTP headers so downstream services join the same trace instead of starting disconnected root traces.

## Anatomy of the OpenTelemetry SDK setup

`otelgin.Middleware` only works because `initOTEL` in [`booking/main.go`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/code/booking/main.go) registered a global tracer provider first. Each line decides something you will later debug:

```go
// stages/stage6/code/booking/main.go (trimmed)
endpoint := getEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "otel-collector:4317")
res, _ := resource.New(ctx, resource.WithAttributes(semconv.ServiceName(serviceName)))  // -> resource.service.name in TraceQL
traceExporter, _ := otlptracegrpc.New(ctx, otlptracegrpc.WithEndpoint(endpoint), otlptracegrpc.WithInsecure())
tp = sdktrace.NewTracerProvider(
    sdktrace.WithBatcher(traceExporter),        // buffer spans, export in the background
    sdktrace.WithResource(res),
    sdktrace.WithSampler(sdktrace.AlwaysSample()), // keep 100% (lab traffic)
)
otel.SetTracerProvider(tp)
otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(
    propagation.TraceContext{}, propagation.Baggage{}))                                    // reads/writes traceparent + baggage
// ...and main() defers tp.Shutdown(ctx) with a 5 s timeout to flush buffered spans on SIGTERM
```

| Piece | What it decides | Failure you'd see |
|---|---|---|
| **Resource** (`service.name`) | The name every span carries. Here the code passes `"booking"`. The chart also sets `OTEL_SERVICE_NAME`, but Go's `resource.New` reads env vars only with `resource.WithFromEnv()`, so the code value wins | `unknown_service:<binary>` in Tempo when no name is set |
| **Exporter** (OTLP gRPC, insecure) | Where spans go: `OTEL_EXPORTER_OTLP_ENDPOINT`, set by `templates/apps/*.yaml` to the Collector Service | No spans at all. The app keeps serving and logs an export error |
| **Batcher** (`BatchSpanProcessor`) | Spans queue in memory and leave in batches, off the request path | Spans dropped when the queue fills during a long Collector outage |
| **Sampler** | Which traces are recorded. `AlwaysSample` = all | With a ratio sampler, "missing" traces are expected |
| **Propagator** | The header format used between hops | A disconnected trace: a downstream service starts its own root |
| **Shutdown** | Flushes the batch on exit | The last spans before a Pod stops are lost |

- **Go vs Python:** the Go services instrument by hand: `otelgin` for incoming requests, plus a manual client span in `callService`. `identity` (Python) uses **auto-instrumentation**. In `identity/main.py`, `FastAPIInstrumentor`, `RequestsInstrumentor` and `Psycopg2Instrumentor` patch the libraries, which is why only identity's traces contain database spans.
- **Adding your own span** follows the same shape as `callService`: `ctx, span := otel.Tracer("booking-service").Start(ctx, "reserve-seat")`, `defer span.End()`, then `span.SetAttributes(attribute.String("flight.id", id))` or `span.AddEvent("seat.reserved")`. A flight ID is fine as a span attribute (one trace) but never as a metric label (one series per value). [Operate the Collector, Loki and Tempo](../../operate/otel-loki-tempo.md#break-and-fix) walks through rebuilding and finding it.

## Inspect live metrics and JSON logs from `booking`

```bash
kubectl exec -n apollo-airlines-apps deploy/booking -- \
  wget -qO- http://127.0.0.1:8082/metrics | grep -E '^http_request(s_total|_duration_ms_bucket)' | head -n 10

kubectl logs -n apollo-airlines-apps deploy/booking --tail=5
```

Confirm you see Prometheus text format (`_bucket{...,le="50"}`) and single-line JSON logs containing `"timestamp"`, `"level"`, `"service"`, `"request_id"`, `"trace_id"`, `"span_id"`, and `"message"`.

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: how signals leave a service"
  questions={[
    {
      question: "Why does booking/main.go pass c.FullPath() (/api/bookings/:id) to http_requests_total instead of the raw URL path (/api/bookings/42)?",
      options: [
        "Prometheus rejects numbers inside HTTP paths.",
        "Each unique label value creates a separate time series in memory; booking IDs would cause a cardinality explosion.",
        "c.FullPath() encrypts the path."
      ],
      answer: 1,
      explanation: "Keep metric labels bounded (route templates, status codes); put high-cardinality booking or trace IDs inside logs and spans."
    },
    {
      question: "How do metrics, traces, and logs leave an Apollo Pod differently?",
      options: [
        "Prometheus pulls GET /metrics, the OTel SDK pushes OTLP spans asynchronously to OTel Collector :4317, and JSON logs write to stdout for Alloy.",
        "All three are pushed directly into Grafana.",
        "Prometheus scrapes stdout logs."
      ],
      answer: 0,
      explanation: "Pull metrics, asynchronous OTLP trace batching, and stdout logging prevent telemetry backends from blocking API handlers."
    },
    {
      question: "If booking omits addTraceparent(req) when calling flight, what breaks in Tempo?",
      options: [
        "flight creates an orphaned root trace instead of a child span inside booking's trace.",
        "flight rejects the HTTP request with 400.",
        "Prometheus stops scraping /metrics."
      ],
      answer: 0,
      explanation: "Distributed traces stitch hops together strictly via propagated W3C traceparent headers."
    }
  ]}
/>

Next: [Discovery and collection](./discovery-and-collection) shows how Prometheus finds Targets via `ServiceMonitor`s and how Alloy and OTel Collector ship telemetry inside `apollo-observability`.
