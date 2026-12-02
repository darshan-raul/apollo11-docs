---
title: "How signals leave a service"
description: "Instrumentation in Apollo's code, and the three ways a signal leaves a Pod: Prometheus pulls metrics, the app pushes traces to a Collector, and a node agent ships stdout logs."
---

# How signals leave a service

*Stage 6 · Mission Operations*

:::info[What you will learn]
- Trace the three independent transport pipelines out of an Apollo Airlines Pod: **HTTP pull** (metrics), **OTLP gRPC push** (traces), and **stdout → Kubernetes API tailing** (logs).
- Identify the exact Go (`prometheus/client_golang`, `otelgin`, `otlptracegrpc`, `logContext`) and Python (`prometheus_client`, `FastAPIInstrumentor`, `Psycopg2Instrumentor`) instrumentation libraries used in Stage 6.
- Explain why telemetry runs **out of band** from request handling and why intermediary agents (OpenTelemetry Collector and Grafana Alloy) decouple application code from storage backends.
- Verify each signal path independently and pinpoint which pipeline failed when one signal disappears.
:::

## Why installing Prometheus, Loki, and Tempo collects nothing on its own

Installing Prometheus, Loki, Tempo, and Grafana in `apollo-observability` does not make Apollo Airlines observable. In Stage 5, `booking` served bookings reliably, yet:

- No service exported Prometheus-format histograms with bounded route templates.
- Container logs lived only on the worker node until the Pod was evicted or recreated.
- Nothing injected or propagated a distributed trace ID across `booking → identity → flight → notification`.

Observability begins inside application code, and once emitted, the three signals leave the Pod through **three completely separate transport mechanisms** with separate failure domains. Treating them as one monolithic "monitoring pipe" causes operators to debug the wrong component during an outage.

## Three egress paths out of an Apollo Pod

<ArchitectureCanvas
  title="Three Telemetry Signals Leaving Every Instrumented Apollo Pod"
  subtitle="One Go/Gin process emits Prometheus metrics (pulled), OpenTelemetry spans (pushed OTLP), and structured stdout JSON logs (tailed by Alloy)."
  flow={["Go/Gin App (Metrics · Traces · Logs)", "Prometheus / OTel / containerd", "TSDB · Tempo · Loki"]}
  zones={[
    {
      id: "inst-pod",
      title: "booking Pod (apollo-airlines-apps)",
      subtitle: "Single instrumented runtime",
      tone: "worker",
      items: [
        {
          id: "inst-app",
          name: "Go/Gin Process",
          badge: "prometheus/client_golang + OTel + logContext()",
          sublabel: ":8082/metrics · OTLP gRPC · stdout JSON",
          tone: "workload",
          detail: "Instrument once in code: expose /metrics HTTP handler, emit OTel spans with traceparent, and log JSON with trace_id to stdout.",
          connectsTo: ["inst-prom", "inst-otel", "inst-cri"],
        },
      ],
    },
    {
      id: "inst-pipes",
      title: "Three Collection Pipelines",
      subtitle: "Independent pull, push, and daemon-tail collectors",
      tone: "control",
      items: [
        {
          id: "inst-prom",
          name: "1. Prometheus (apollo-observability)",
          badge: "Pull every 30s",
          sublabel: "HTTP GET :8082/metrics",
          tone: "control",
          detail: "Pull-based metrics scraping stores time-series counters and latency histograms.",
        },
        {
          id: "inst-otel",
          name: "2. OTel Collector -> Tempo",
          badge: "OTLP gRPC :4317",
          sublabel: "Async BatchSpanProcessor -> memory_limiter",
          tone: "data",
          detail: "DaemonSet collector buffers spans safely with memory_limiter and forwards batches to Tempo.",
        },
        {
          id: "inst-cri",
          name: "3. containerd -> Alloy -> Loki",
          badge: "stdout JSON stream",
          sublabel: "/var/log/pods/... -> pods/log -> Loki push",
          tone: "edge",
          detail: "App only writes JSON to stdout; containerd rotates node files and Grafana Alloy DaemonSet ships logs to Loki.",
        },
      ],
    },
  ]}
/>

| Signal | In-process library (Go / Python) | Egress direction | Intermediary | Storage backend | Primary health check |
|---|---|---|---|---|---|
| **Metrics** | `prometheus/client_golang` / `prometheus_client` | **Pull** — Prometheus scrapes `GET /metrics` every 30s | `ServiceMonitor` (discovery config only) | Prometheus TSDB | `curl /metrics` + Prometheus `/api/v1/targets` (`up == 1`) |
| **Traces** | `go.opentelemetry.io/otel` + `otelgin` / `opentelemetry-instrumentation-{fastapi,psycopg2,requests}` | **Push** — OTLP gRPC to `OTEL_EXPORTER_OTLP_ENDPOINT` (`:4317`) | OpenTelemetry Collector (`DaemonSet`) | Tempo | Collector logs + `trace-test.sh` querying Tempo `/api/traces/<id>` |
| **Logs** | `logContext()` / `log_json()` writing single-line JSON to `stdout` | **Stdout** — container runtime writes node log file; Alloy tails via `loki.source.kubernetes` | Grafana Alloy (`DaemonSet`, scoped by `NODE_NAME`) | Loki | Send fresh `X-Request-ID`, verify it appears in Loki |

### Why each signal uses a different transport model

1. **Metrics use pull (HTTP scrape):** Counters and gauges live in process memory as compact numeric state. Letting Prometheus control the scrape interval (`30s`) prevents thundering herds, requires zero client-side retry queues, and gives Prometheus a built-in liveness signal: if a scrape fails, Prometheus records `up == 0`.
2. **Traces use push (OTLP gRPC):** Spans are discrete, one-time events created per request. Holding millions of completed spans in application RAM waiting for a scrape would exhaust Pod memory (especially in Guaranteed QoS containers like `booking` at `256Mi`). Instead, the SDK's `BatchSpanProcessor` buffers finished spans briefly in memory and pushes batches asynchronously over gRPC to the Collector.
3. **Logs use stdout + node-level collection:** Twelve-factor containers never open network sockets to a log server or manage log rotation on disk. The process writes JSON lines to `stdout`, `containerd` persists and rotates the log file on the node, and the **Grafana Alloy** DaemonSet tails logs for Pods scheduled on its node (`field = "spec.nodeName=" + sys.env("NODE_NAME")`), attaches Kubernetes metadata (`namespace`, `service`, `pod`, `container`), and pushes batches to Loki.

### Why intermediaries (Collector and Alloy) sit in the middle

Application code never addresses Tempo or Loki directly:

- Each Deployment receives `OTEL_EXPORTER_OTLP_ENDPOINT=otel-collector.apollo-observability.svc.cluster.local:4317` and `OTEL_SERVICE_NAME=<app>`.
- The **OTel Collector** applies `memory_limiter` (`limit_percentage: 75`) and `batch` (`timeout: 2s`) before forwarding to `tempo.apollo-observability.svc.cluster.local:4317`. Swapping Tempo for another OTLP backend, adding tail sampling, or adjusting batch sizes changes one ConfigMap (`otel-collector-config`) instead of rebuilding and redeploying six microservices.
- **Grafana Alloy** decouples log enrichment and routing from the app. Application code emits JSON; Alloy adds cluster topology labels (`namespace`, `pod`, `container`) that the app does not need to know.

### Out-of-band telemetry and failure isolation

In `stages/stage6/code/booking/main.go`, `initOTEL` is explicitly non-fatal: if OTel initialization fails, `booking` logs a warning and starts serving HTTP traffic anyway. Similarly, if Tempo crashes or the Collector drops spans, `BatchSpanProcessor` drops queued spans after its buffer fills — it **never blocks** `POST /api/bookings`.

:::warning[Out-of-band means silent telemetry failure]
Because observability failures are deliberately isolated from passenger traffic, a broken trace exporter or stopped Alloy DaemonSet will **not** cause readiness probes to fail or bookings to return 500s. Each telemetry pipeline requires its own explicit verification (target `up`, fresh log marker, fresh trace ID).
:::

### Shared join keys across the three paths

Because the three signals travel separately, they must carry consistent correlation fields so an operator can pivot between them:

- **Time:** UTC timestamps align Prometheus rate/latency spikes with Tempo trace searches and Loki query ranges.
- **`trace_id` and `span_id`:** `logContext()` reads the active OpenTelemetry `SpanContext` from `c.Request.Context()` and writes `trace_id` (32 hex chars) and `span_id` (16 hex chars) into every request-scoped JSON log line. Startup/shutdown logs outside a request have empty `trace_id` and `span_id`.
- **Topology labels (`service`, `namespace`):** Consistent across Prometheus (`ServiceMonitor`) and Loki (`discovery.relabel` in Alloy).
- **Never put `trace_id` or `request_id` in Prometheus labels** — that violates [the cardinality rule](./signals-and-metrics#the-cardinality-rule).

### What in-process instrumentation and intermediaries do NOT do

Separating the **control/configuration plane** (`ServiceMonitor`, `OTEL_EXPORTER_OTLP_ENDPOINT` env vars, `otel-collector-config` ConfigMap) from the **data/telemetry egress path** clarifies where failures stop:

| Component / layer | What it DOES | What it does NOT do |
|---|---|---|
| **`otelgin.Middleware` / `FastAPIInstrumentor`** | Extracts incoming W3C `traceparent` and creates a `SERVER` span | Does **not** inject `traceparent` onto outbound HTTP requests (outbound clients like `callService()` or `RequestsInstrumentor` must inject it explicitly) |
| **`BatchSpanProcessor`** | Buffers completed spans asynchronously in Pod RAM and exports over OTLP gRPC `:4317` | Does **not** block `POST /api/bookings` or fail `/healthz/ready` when Tempo or the Collector is unreachable |
| **OTel Collector (`DaemonSet`)** | Receives OTLP spans/metrics, applies `memory_limiter` and `batch`, forwards traces to Tempo | Does **not** durably store traces on disk or generate spans for uninstrumented binaries |
| **Grafana Alloy (`DaemonSet`)** | Streams `stdout` logs via `pods/log` on its node and attaches `namespace`/`service`/`pod`/`container` labels | Does **not** parse business payloads, invent missing JSON keys, or read host `/var/log/pods` directly in Stage 6 |

## Inside Go and Python SDK wiring (booking and identity)

### 1. Go OpenTelemetry + middleware wiring (`booking`)

Notice in `stages/stage6/code/booking/main.go` that `initOTEL` sets up both a `TracerProvider` and a periodic `MeterProvider` (`otlpmetricgrpc` pushing every `15s` to `otel-collector:4317`, where `otel-collector/config.yaml` routes OTLP metrics to its `debug` exporter), while Prometheus scrapes `GET /metrics` via `prometheusHandler()` (`client_golang`):

```go
// stages/stage6/code/booking/main.go (trimmed)
func initOTEL(ctx context.Context, serviceName string) (func(context.Context) error, error) {
    endpoint := getEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "otel-collector:4317")
    res, _ := resource.New(ctx, resource.WithAttributes(semconv.ServiceName(serviceName)))

    traceExporter, _ := otlptracegrpc.New(ctx,
        otlptracegrpc.WithEndpoint(endpoint),
        otlptracegrpc.WithInsecure(), // In-cluster plain gRPC on :4317
    )
    tp = sdktrace.NewTracerProvider(
        sdktrace.WithBatcher(traceExporter),       // Async batching keeps request path fast
        sdktrace.WithResource(res),                // Stamps service.name="booking" on every span
        sdktrace.WithSampler(sdktrace.AlwaysSample()), // 100% sampling for Stage 6 lab
    )
    otel.SetTracerProvider(tp)
    // W3C TraceContext propagator extracts/injects the `traceparent` header
    otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(
        propagation.TraceContext{},
        propagation.Baggage{},
    ))
    // ... returns shutdown() which flushes pending spans during graceful SIGTERM
}
```

In `main()`, middleware order is critical:

```go
// stages/stage6/code/booking/main.go (trimmed)
r.Use(otelgin.Middleware("booking")) // 1. MUST run first: extracts traceparent & starts server span
r.Use(requestIDMiddleware)           // 2. Ensures X-Request-ID is present on context & response
r.Use(metricsMiddleware("booking"))  // 3. Measures full handler latency and increments http_requests_total
```

### 2. Python OpenTelemetry auto-instrumentation (`identity`)

`identity` (FastAPI + `psycopg2`) achieves the exact same three-signal contract in Python:

```python
# stages/stage6/code/identity/main.py (trimmed)
otel_resource = Resource.create({"service.name": "identity"})
otel_provider = TracerProvider(resource=otel_resource)
otel_exporter = OTLPSpanExporter(endpoint=OTEL_ENDPOINT, insecure=True)
otel_provider.add_span_processor(BatchSpanProcessor(otel_exporter))
trace.set_tracer_provider(otel_provider)

Psycopg2Instrumentor().instrument()   # Every SQL query to identity-db becomes a child span
RequestsInstrumentor().instrument()   # Outbound HTTP calls inject traceparent automatically
app = FastAPI(title="identity-service", version="1.0.0", lifespan=lifespan)
FastAPIInstrumentor.instrument_app(app)
```

### 3. Deployment environment wiring and schema discovery

```yaml
# stages/stage6/helm/apollo11/templates/apps/booking.yaml (trimmed)
env:
  - name: OTEL_EXPORTER_OTLP_ENDPOINT
    # Cross-namespace DNS name of the Collector Service in apollo-observability
    value: "otel-collector.{{ .Values.observability.namespace }}.svc.cluster.local:4317"
  - name: OTEL_SERVICE_NAME
    value: "booking"
```

Inspect the container `env` schema on the `Deployment` resource and compare against the live `booking` Deployment:

```bash
kubectl explain deployment.spec.template.spec.containers.env
kubectl get deploy booking -n apollo-airlines-apps -o yaml | grep -A 8 'OTEL_'
```

## Lab: Prove out-of-band isolation across pull, push, and stdout

### 1. Inspect all three signal outputs directly at the Pod boundary

```bash
# Path 1 (Pull): inspect Prometheus exposition text directly on booking:8082
kubectl exec -n apollo-airlines-apps deploy/booking -- \
  wget -qO- http://127.0.0.1:8082/metrics | grep '^http_requests_total' | head -4

# Path 2 (Push): verify OTel endpoint env var and Collector health
kubectl get deploy booking -n apollo-airlines-apps \
  -o jsonpath='{range .spec.template.spec.containers[0].env[?(@.name=="OTEL_EXPORTER_OTLP_ENDPOINT")]}{.name}={.value}{"\n"}{end}'
kubectl get pods -n apollo-observability -l app.kubernetes.io/name=otel-collector

# Path 3 (Stdout): inspect raw JSON log lines emitted by booking
kubectl logs -n apollo-airlines-apps deploy/booking --tail=3
```

Expected output (Pod hash suffix `7k9x2`, `AGE`, counter totals `18`/`36`, `ref`, `request_id`, `trace_id`, `span_id`, and `timestamp` vary per run):

```text
http_requests_total{method="GET",path="/healthz/live",service="booking",status="200"} 18
http_requests_total{method="GET",path="/healthz/ready",service="booking",status="200"} 36
OTEL_EXPORTER_OTLP_ENDPOINT=otel-collector.apollo-observability.svc.cluster.local:4317
NAME                   READY   STATUS    RESTARTS   AGE
otel-collector-7k9x2   1/1     Running   0          12m
{"level":"INFO","message":"Booking created","ref":"AA-2026-4F9C1A","request_id":"stage6-9a1b...","service":"booking-service","span_id":"3c8e71a904b2110f","timestamp":"2026-10-24T10:14:22Z","trace_id":"9a1b2c3d4e5f60718293a4b5c6d7e8f9"}
```

### 2. Break: prove out-of-band isolation by breaking the trace push path

Point `otel-collector-config` at a closed port (`:1`) and restart the Collector DaemonSet, then verify that bookings and metrics still work while traces fail to export:

```bash
kubectl -n apollo-observability get configmap otel-collector-config -o json \
  | jq '.data |= with_entries(.value |= sub("svc.cluster.local:4317"; "svc.cluster.local:1"))' \
  | kubectl replace -f -
kubectl -n apollo-observability rollout restart daemonset/otel-collector
kubectl -n apollo-observability rollout status daemonset/otel-collector --timeout=120s

# Check Collector logs for connection refused errors while booking /healthz/ready stays 200
kubectl logs -n apollo-observability daemonset/otel-collector --tail=10
kubectl exec -n apollo-airlines-apps deploy/booking -- wget -qO- http://127.0.0.1:8082/healthz/ready
```

Expected output: Collector logs show `connection refused` on `tempo.apollo-observability.svc.cluster.local:1`, yet `booking` still returns `{"status":"ready"}` and Prometheus continues scraping `/metrics` normally.

### 3. Recover: restore Collector config and prove fresh traces arrive

From `stages/stage6/` (note: `signals-lab.sh` refuses backward substage transitions when `apollo-signal-progress` is already higher than the target argument, so read your current substage first or use `6` when the full Stage 6 stack is active):

```bash
CURRENT_SUBSTAGE=$(kubectl get cm apollo-signal-progress -n apollo-observability -o jsonpath='{.data.substage}' --ignore-not-found)
bash scripts/signals-lab.sh apply "${CURRENT_SUBSTAGE:-6}" helm
kubectl -n apollo-observability rollout restart daemonset/otel-collector
kubectl -n apollo-observability rollout status daemonset/otel-collector --timeout=120s
bash scripts/trace-test.sh
```

Expected output ends with:

```text
✓ passenger booking and cancellation succeeded; one trace contains booking → identity → flight → notification
✓ Log/trace correlation proved for <trace_id>; use Grafana's View trace and Logs links
```

## Diagnosing a silent telemetry pipeline failure

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| `/metrics` returns 404 or JSON instead of Prometheus text | Running Stage 5 image instead of Stage 6 instrumented image | `kubectl exec -n apollo-airlines-apps deploy/booking -- wget -qO- http://127.0.0.1:8082/metrics \| head -5` | Rebuild and load Stage 6 images (`stages/stage6/scripts/build-images.sh`) |
| `trace_id` is `""` in request JSON logs | `otelgin.Middleware` registered *after* logging middleware, or handler used `context.Background()` instead of `c.Request.Context()` | `kubectl logs -n apollo-airlines-apps deploy/booking --tail=20 \| jq '{msg:.message,trace:.trace_id}'` | Register `otelgin.Middleware` first and pass `c.Request.Context()` to `logContext()` |
| Spans missing after Collector restarts | App gRPC exporter reconnecting or Collector pointing at wrong Tempo endpoint | `kubectl logs -n apollo-observability daemonset/otel-collector --tail=30` | Verify `otel-collector-config` exporter endpoint is `tempo.apollo-observability.svc.cluster.local:4317` and retry request |
| Spans lost on Pod shutdown | `tp.Shutdown(ctx)` not called on `SIGTERM`, or `terminationGracePeriodSeconds` too short | Inspect `booking` shutdown logs during `kubectl rollout restart` | Ensure `defer otelShutdown(shutdownCtx)` runs on graceful exit |

## Instrumentation boundaries and misconceptions

- **"Installing Prometheus and Tempo automatically instruments my services."** Collectors only receive or scrape what application code emits. Without `client_golang`/`prometheus_client` and the OpenTelemetry SDK in the service code, dashboards remain empty.
- **"All three signals share one pipeline."** Metrics are pulled over HTTP, traces are pushed over OTLP gRPC, and logs are written to `stdout` and tailed by Alloy. One pipeline can break completely while the other two stay healthy.
- **"Adding `otelgin.Middleware` is enough for distributed tracing."** Server middleware only extracts incoming `traceparent` headers. Every outbound HTTP client (`callService` in Go, `RequestsInstrumentor` in Python) must inject `traceparent` into outgoing headers, or downstream services start disconnected root traces.
- **"If Tempo stops receiving traces, `booking` must be down."** Telemetry is out of band. Bookings can succeed with HTTP 201 while 100% of spans are being dropped at the Collector.

## Self-check questions

<details>
<summary>1. Bookings are succeeding (HTTP 201) and Prometheus shows rising <code>http_requests_total</code>, but Tempo has zero new traces for the last 10 minutes. Which pipeline broke and what should you inspect first?</summary>

The **trace push pipeline** (`app → OTel Collector → Tempo`) broke; the metric pull path is completely independent and healthy. Inspect `kubectl logs -n apollo-observability daemonset/otel-collector` for OTLP export errors, verify `OTEL_EXPORTER_OTLP_ENDPOINT` on the app Deployments, and check Tempo Pod health.
</details>

<details>
<summary>2. Why does <code>booking</code> flush spans via <code>tp.Shutdown(shutdownCtx)</code> during graceful SIGTERM handling?</summary>

`sdktrace.WithBatcher` buffers completed spans in memory and exports them periodically rather than synchronously on every request. If the process exited immediately on `SIGTERM` without calling `tp.Shutdown()`, the final batch of in-memory spans — often including the exact spans from a crashing or draining request — would be discarded.
</details>

<details>
<summary>3. Why does <code>identity</code> log <code>"trace_id": ""</code> on its startup message (<code>"Service starting"</code>) even though OpenTelemetry is initialized?</summary>

OpenTelemetry spans are scoped to active request contexts. Startup and shutdown lifespan hooks execute outside any HTTP request, so `trace.get_current_span().get_span_context().is_valid` is `False`, and `log_json()` emits an empty `trace_id`.
</details>

<details>
<summary>4. Why run the OpenTelemetry Collector and Grafana Alloy as intermediaries instead of having all six Apollo services write directly to Tempo and Loki?</summary>

Intermediaries decouple application binaries from backend topology and operational tuning. Batching, memory limiting (`memory_limiter`), label relabeling (`namespace`, `pod`, `container`), retries, and backend URLs are managed centrally in Kubernetes ConfigMaps rather than duplicated across Go and Python codebases.
</details>

## Where this leads

Now that you know how signals leave a Pod, the next three chapters trace each pipeline end-to-end: [Discovery and collection](./discovery-and-collection) for Prometheus scraping, [Queries, alerts, and objectives](./queries-alerts-and-objectives) for PromQL and SLOs, then [Logs](./logs) and [Traces](./traces).

## References

- [OpenTelemetry Go SDK Documentation](https://opentelemetry.io/docs/languages/go/)
- [OpenTelemetry Python FastAPI Instrumentation](https://opentelemetry-python-contrib.readthedocs.io/en/latest/instrumentation/fastapi/fastapi.html)
- [OpenTelemetry Collector Architecture](https://opentelemetry.io/docs/collector/architecture/)
- [Prometheus Go Client (`client_golang`)](https://github.com/prometheus/client_golang)
