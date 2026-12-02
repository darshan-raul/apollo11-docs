---
title: "Distributed traces"
description: "Traces and spans, W3C traceparent propagation, and the Collector → Tempo path."
---

# Distributed traces

*Stage 6 · Mission Operations*

:::info[What you will learn]
- Read a distributed **trace** as a parent-child tree of **spans** across Apollo Airlines' real `POST /api/bookings` call graph (`booking → identity → flight → booking-db → notification`).
- Decode the W3C **`traceparent`** HTTP header byte by byte and explain what breaks when any service fails to inject or extract it.
- Trace the Stage 6 **OpenTelemetry SDK → OTel Collector DaemonSet → Grafana Tempo** pipeline, including `memory_limiter`, `batch`, and `context.WithoutCancel` for asynchronous calls.
- Prove end-to-end trace propagation with `trace-test.sh` and diagnose broken trace pipelines safely.
:::

## Where did 4.2 seconds go inside POST /api/bookings?

A `POST /api/bookings` request takes 4.2 seconds to return HTTP `201`. That single passenger action executes a chain of synchronous and asynchronous operations across four microservices and three databases:

1. `booking` validates the passenger account via `GET http://identity:8080/api/users/<userID>` (which queries `identity-db`).
2. `booking` checks flight status via `GET http://flight:8081/api/flights/<flightID>` (which queries `flight-db`).
3. `booking` reserves a seat via `PATCH http://flight:8081/api/flights/<flightID>/seats` (`{"delta": -1}` with a short-lived `SERVICE` JWT).
4. `booking` writes the reservation row (`INSERT INTO bookings ...`) into `booking-db`.
5. `booking` spawns an asynchronous goroutine to call `POST http://notification:8084/api/notify` (`BOOKING_CONFIRMED`).

Prometheus tells you `booking`'s p99 latency jumped, and Loki holds logs from all four services — but without a shared causal graph, you cannot tell *which hop* inside that 4.2-second request held the critical path, whether two hops ran sequentially or in parallel, or whether the async `notification` call ever completed.

## Spans, W3C traceparent propagation, and the Collector-to-Tempo path

### 1. Trace and span data model

A **trace** is a tree (DAG) of **spans** representing one end-to-end transaction. Every span records:

- **`trace_id`** (128-bit / 32 hex chars): identical across every span in the transaction.
- **`span_id`** (64-bit / 16 hex chars): unique identifier for this single operation.
- **`parent_span_id`** (64-bit): links a child span to the caller span that invoked it (empty on the root span).
- **`service.name`** (resource attribute): e.g. `booking`, `identity`, `flight`, `notification`.
- **`kind`**: `SERVER` (incoming HTTP handler), `CLIENT` (outbound HTTP or DB call), or `INTERNAL`.
- **`startTimeUnixNano`, `endTimeUnixNano`, `status`, and `attributes`** (such as `http.response.status_code`, `url.full`, or SQL statement attributes from `Psycopg2Instrumentor`).

Here is the real span sequence for a `POST /api/bookings` request in Apollo11 Stage 6:

<FlowStepper
  title="End-to-End traceparent Propagation Across Sync & Async Hops"
  subtitle="One trace_id (4bf92f3577b34da6a3ce929d0e0e4736) stitches identity, flight, Postgres, and the async notification goroutine via context.WithoutCancel."
  viewBox="0 0 780 245"
  nodes={[
    {id: "client", label: "Client / frontend", sublabel: "POST /api/bookings", x: 90, y: 120, width: 145, height: 64, tone: "edge"},
    {id: "booking", label: "booking (:8082)", sublabel: "Propagates traceparent", x: 300, y: 120, width: 155, height: 68, tone: "control"},
    {id: "id", label: "identity (:8080)", sublabel: "GET /api/users/:id", x: 525, y: 42, width: 150, height: 50, tone: "workload"},
    {id: "fl", label: "flight (:8081)", sublabel: "GET flight + PATCH seats", x: 525, y: 105, width: 165, height: 50, tone: "workload"},
    {id: "db", label: "booking-db (:5432)", sublabel: "INSERT RETURNING", x: 525, y: 168, width: 165, height: 50, tone: "data"},
    {id: "notif", label: "notification (:8084)", sublabel: "async POST /api/notify", x: 700, y: 205, width: 150, height: 54, tone: "warn"},
  ]}
  edges={[
    {id: "e-in", from: "client", to: "booking", label: "traceparent", tone: "edge"},
    {id: "e-id", from: "booking", to: "id", label: "1. verify user", tone: "workload"},
    {id: "e-fl", from: "booking", to: "fl", label: "2-3. check & decrement seat", tone: "workload"},
    {id: "e-db", from: "booking", to: "db", label: "4. commit booking", tone: "data"},
    {id: "e-notif", from: "booking", to: "notif", label: "5. context.WithoutCancel", dashed: true, tone: "warn"},
  ]}
  steps={[
    {
      title: "1. Client sends POST /api/bookings -> booking verifies user in identity",
      badge: "Step 1 · Auth check",
      description: "Client starts trace 4bf92f3577b34da6a3ce929d0e0e4736. booking injects W3C traceparent into GET /api/users/:id (FastAPI + psycopg2 child spans).",
      activeNodes: ["client", "booking", "id"],
      activeEdges: ["e-in", "e-id"],
    },
    {
      title: "2. booking checks & decrements seat inventory in flight (:8081)",
      badge: "Steps 2–3 · Reserve",
      description: "booking calls GET /api/flights/:id then PATCH /api/flights/:id/seats {delta:-1}, propagating the same traceparent header on each HTTP call.",
      activeNodes: ["booking", "fl"],
      activeEdges: ["e-fl"],
    },
    {
      title: "3. booking commits row in booking-db (:5432)",
      badge: "Step 4 · Postgres",
      description: "Executes INSERT INTO bookings ... RETURNING ... inside an instrumented DB span and commits the transaction.",
      activeNodes: ["booking", "db"],
      activeEdges: ["e-db"],
    },
    {
      title: "4. booking returns 201 Created to Client",
      badge: "201 AA-...",
      description: "Passenger receives BookingReference immediately without blocking on notification delivery.",
      activeNodes: ["booking", "client"],
      activeEdges: ["e-in"],
    },
    {
      title: "5. Async goroutine posts POST /api/notify via context.WithoutCancel",
      badge: "Async child span",
      description: "context.WithoutCancel detaches request deadline cancellation while preserving span/traceparent values so notification joins the exact same Tempo trace.",
      activeNodes: ["booking", "notif"],
      activeEdges: ["e-notif"],
    },
  ]}
/>

Notice step 10 in `stages/stage6/code/booking/main.go`: `booking` calls `notification` inside `go callService(context.WithoutCancel(c.Request.Context()), ...)`. Using `context.WithoutCancel` detaches the goroutine from the HTTP request's cancellation signal (so returning `201 Created` does not abort the notification call) while **preserving the OpenTelemetry `SpanContext`** so `notification`'s span still joins the exact same trace in Tempo!

### 2. W3C `traceparent` context propagation

Spans emitted by `booking`, `identity`, `flight`, and `notification` arrive at Tempo independently and out of order. Tempo reassembles the tree solely because every hop propagates the W3C **`traceparent`** HTTP header:

```text
traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
             │  │                                │                │
             │  │                                │                └─ trace-flags (01 = sampled)
             │  │                                └─ parent-id / span_id (16 hex = 64 bits)
             │  └─ trace-id (32 hex = 128 bits, shared across all services)
             └─ version (always 00)
```

At each service boundary, two symmetric operations occur:
1. **Extract (incoming):** `otelgin.Middleware("booking")` (Go) or `FastAPIInstrumentor` (Python) parses `traceparent` from incoming HTTP headers and attaches the remote `SpanContext` as the parent of the new `SERVER` span.
2. **Inject (outgoing):** `callService()` (Go) starts a `CLIENT` span and calls `otel.GetTextMapPropagator().Inject(req.Context(), propagation.HeaderCarrier(req.Header))` to write a new `traceparent` header containing the **same `trace_id`** and the **new `CLIENT` span's `span_id`**.

If *any* service forgets to call `Inject` on an outbound request, the downstream service sees no `traceparent` header, generates a brand-new random `trace_id`, and creates an **orphaned root trace**. The OpenTelemetry Collector cannot repair missing context after the fact.

### 3. The Collector → Tempo transport pipeline

<FlowStepper
  title="OTel Trace Pipeline: Services -> OTel Collector -> Tempo -> Grafana"
  subtitle="Services export spans asynchronously in memory; the OTel Collector DaemonSet protects node RAM and flushes batches to Tempo's WAL and block store."
  viewBox="0 0 760 215"
  nodes={[
    {id: "apps", label: "Apollo Services", sublabel: "BatchSpanProcessor", x: 95, y: 108, width: 155, height: 64, tone: "workload"},
    {id: "col", label: "OTel Collector v0.99.0", sublabel: "memory_limiter + batch :4317", x: 300, y: 108, width: 175, height: 64, tone: "control"},
    {id: "tempo", label: "Grafana Tempo v2.3.1", sublabel: "distributor -> ingester (10s) -> WAL", x: 525, y: 108, width: 185, height: 64, tone: "data"},
    {id: "graf", label: "Grafana Explore", sublabel: "HTTP :3100 /api/traces/:id", x: 750, y: 108, width: 155, height: 64, tone: "edge"},
  ]}
  edges={[
    {id: "e1", from: "apps", to: "col", label: "OTLP gRPC :4317", tone: "workload"},
    {id: "e2", from: "col", to: "tempo", label: "otlp/tempo exporter", tone: "control"},
    {id: "e3", from: "tempo", to: "graf", label: ":3100 query", tone: "data"},
  ]}
  steps={[
    {
      title: "1. Instrumented Pods batch spans in-process and push over OTLP gRPC",
      badge: "BatchSpanProcessor",
      description: "booking, identity, flight, search, and notification emit spans asynchronously to OTel Collector :4317 without blocking user HTTP handlers.",
      activeNodes: ["apps", "col"],
      activeEdges: ["e1"],
    },
    {
      title: "2. OTel Collector enforces memory limits and re-batches spans",
      badge: "v0.99.0 DaemonSet",
      description: "OTel Collector runs receivers: otlp, drops excess spikes at memory_limiter if downstream slows down, and batches spans efficiently.",
      activeNodes: ["col"],
      activeEdges: [],
    },
    {
      title: "3. Tempo flushes complete traces to local WAL & 48h block store",
      badge: "10s idle -> block",
      description: "Tempo distributor routes by trace_id to the ingester (flushes after 10s idle) and persists blocks + local WAL for 48h retention.",
      activeNodes: ["col", "tempo"],
      activeEdges: ["e2"],
    },
    {
      title: "4. Grafana Explore queries /api/traces/:id over HTTP :3100",
      badge: "Waterfall UI",
      description: "Engineers click a trace_id from Prometheus exemplars or Loki logs and view the full microservice waterfall in Grafana.",
      activeNodes: ["tempo", "graf"],
      activeEdges: ["e3"],
    },
  ]}
/>

- **OTel Collector (`otel-collector` DaemonSet + Service):** Receives OTLP gRPC (`:4317`) and HTTP (`:4318`), enforces `memory_limiter` (`limit_percentage: 75`) so a traffic burst cannot OOMKill the collector, batches spans (`timeout: 2s`), and exports to `tempo.apollo-observability.svc.cluster.local:4317`.
- **Tempo (`2.3.1`):** Buffers incoming spans in its ingester (`trace_idle_period: 10s`), writes them to its local WAL and block storage (`/var/tempo/blocks` on a `1Gi` `tempo-data` PVC via a `Recreate`-strategy Deployment with a `checksum/config` annotation, `48h` retention), and serves trace lookups on HTTP `:3100`.

### What OTel Collector and Tempo do NOT do

Separating the **control/configuration path** (`otel-collector` `DaemonSet` + `otel-collector-config` ConfigMap, `tempo` `Recreate` Deployment + `1Gi` `tempo-data` PVC) from the **data path** (app `BatchSpanProcessor` → OTLP gRPC `:4317` → Collector → Tempo → Grafana `:3100`) prevents misdiagnosing trace gaps:

| Component / mechanism | What it DOES | What it does NOT do |
|---|---|---|
| **OTel Collector (`DaemonSet`)** | Receives OTLP spans/metrics, sheds excess load via `memory_limiter`, batches spans, and exports to `tempo:4317` | Does **not** repair missing `traceparent` headers after the fact and does **not** instrument uninstrumented app binaries |
| **Grafana Tempo (`2.3.1`)** | Ingests OTLP spans into `/var/tempo` (`1Gi` PVC, `48h` retention) and serves `/api/traces/:id` | Does **not** store traces permanently (`48h` TTL) and does **not** cause `POST /api/bookings` to fail when unreachable |
| **W3C `traceparent` header** | Carries `trace_id`, parent `span_id`, and `trace-flags` across HTTP hops | Does **not** force sampling if a downstream service uses `ParentBased` with `trace-flags: 00` (Stage 6 overrides this with `AlwaysSample()`) |

## Outbound span injection and OTel Collector DaemonSet pipeline

### 0. Schema discovery for Collector DaemonSet and Tempo storage

Inspect the Kubernetes resource schemas backing the Collector `DaemonSet`, Tempo's `Recreate` deployment strategy (required because `tempo-data` is a `ReadWriteOnce` PVC), and its `PersistentVolumeClaim`:

```bash
kubectl explain daemonset.spec
kubectl explain deployment.spec.strategy
kubectl explain persistentvolumeclaim.spec
```

In `stages/stage6/helm/apollo11/templates/observability/otel-collector/daemonset.yaml`, `otel-collector` runs as a `DaemonSet` paired with a `ClusterIP` `Service` exposing `:4317` (gRPC) and `:4318` (HTTP). In `tempo/deployment.yaml`, `tempo` sets `strategy.type: Recreate`, mounts `tempo-data` (`1Gi` RWO PVC), and hashes `tempo/config.yaml` into a `checksum/config` Pod template annotation so Helm upgrades restart Tempo automatically when its ConfigMap changes.

### 1. Outbound span creation and `traceparent` injection (`booking`)

```go
// stages/stage6/code/booking/main.go (trimmed)
func callService(parent context.Context, url, method, body, requestID string, authorization ...string) (int, []byte) {
    // Creates a CLIENT span whose parent is the incoming SERVER span in `parent`
    ctx, span := otel.Tracer("booking-service").Start(parent,
        fmt.Sprintf("HTTP %s %s", method, url),
        trace.WithSpanKind(trace.SpanKindClient),
    )
    defer span.End()

    req, err := http.NewRequestWithContext(ctx, method, url, bytes.NewBuffer([]byte(body)))
    // ...
    req.Header.Set("X-Request-ID", requestID) // Backwards-compat header
    // Injects W3C `traceparent` with this CLIENT span's trace_id + span_id
    otel.GetTextMapPropagator().Inject(req.Context(), propagation.HeaderCarrier(req.Header))

    resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
    // ...
    span.SetAttributes(
        semconv.HTTPResponseStatusCode(resp.StatusCode),
        semconv.URLFull(url),
    )
    return resp.StatusCode, respBody
}
```

### 2. OpenTelemetry Collector pipeline (`otel-collector-config`)

```yaml
# stages/stage6/helm/apollo11/templates/observability/otel-collector/config.yaml (trimmed)
receivers:
  otlp:
    protocols:
      grpc: { endpoint: 0.0.0.0:4317 }
      http: { endpoint: 0.0.0.0:4318 }
processors:
  memory_limiter:
    check_interval: 1s
    limit_percentage: 75         # Starts refusing/dropping spans at 75% of memory limit
    spike_limit_percentage: 20
  batch:
    timeout: 2s                  # Flushes span batches at least every 2s
exporters:
  otlp/tempo:
    endpoint: tempo.apollo-observability.svc.cluster.local:4317
    tls: { insecure: true }
extensions:
  health_check: { endpoint: 0.0.0.0:13133 }
service:
  extensions: [health_check]
  pipelines:
    traces:
      receivers: [otlp]
      processors: [memory_limiter, batch]
      exporters: [otlp/tempo]
```

## Lab: Trace a booking across four services with trace-test.sh

Port-forward Tempo in a dedicated terminal:

```bash
kubectl port-forward -n apollo-observability svc/tempo 13200:3100
```

### 1. Inspect: prove a single booking spans four services in Tempo

Run Stage 6's end-to-end trace verifier, which generates a fresh `trace_id`, sends `POST /api/bookings` with an explicit `traceparent` header, verifies seat decrement, polls Tempo until all four services (`booking`, `identity`, `flight`, `notification`) appear in the same trace, and cleanly cancels the booking:

```bash
cd /home/darshan/projects/Apollo11/stages/stage6
bash scripts/trace-test.sh
```

Expected output (`TRACE_ID` and millisecond span durations `42ms`, `8ms`, etc. vary per run; notice `identity` emits both a `FastAPIInstrumentor` `GET /api/users/{user_id}` span and a `Psycopg2Instrumentor` `SELECT` span when `booking` verifies the passenger):

```text
▶ Starting an in-cluster HTTP client
▶ Authenticating and selecting a seeded flight
▶ Creating a booking with trace_id=7b2e91c408f34a129e6d5c1a8b04f219
▶ Waiting for Tempo to contain the cross-service span graph
trace_id=7b2e91c408f34a129e6d5c1a8b04f219 services=booking,flight,identity,notification
▶ Cancelling the passenger booking and restoring its seat
✓ passenger booking and cancellation succeeded; one trace contains booking → identity → flight → notification
```

Inspect the actual spans and durations of that trace directly from Tempo's HTTP API:

```bash
TRACE_ID="7b2e91c408f34a129e6d5c1a8b04f219"   # Replace with the trace_id printed above
curl -s "http://localhost:13200/api/traces/$TRACE_ID" | jq -r '
  .batches[] |
  (.resource.attributes[] | select(.key=="service.name") | .value.stringValue) as $svc |
  .scopeSpans[].spans[] |
  "\($svc)\t\(.name)\t\((((.endTimeUnixNano|tonumber) - (.startTimeUnixNano|tonumber))/1000000) | floor)ms"
'
```

Expected output (`TRACE_ID` and millisecond span durations `42ms`, `8ms`, etc. vary per run; notice `identity` emits both a `FastAPIInstrumentor` `GET /api/users/{user_id}` span and a `Psycopg2Instrumentor` `SELECT` span when `booking` verifies the passenger):

```text
booking       POST /api/bookings                                    42ms
booking       HTTP GET http://identity:8080/api/users/...           8ms
identity      GET /api/users/{user_id}                              6ms
identity      SELECT                                                2ms
booking       HTTP GET http://flight:8081/api/flights/...           5ms
flight        GET /api/flights/:id                                  3ms
booking       HTTP PATCH http://flight:8081/api/flights/.../seats   9ms
flight        PATCH /api/flights/:id/seats                          6ms
booking       HTTP POST http://notification:8084/api/notify         4ms
notification  POST /api/notify                                      2ms
```

### 2. Break: misconfigure the Collector's Tempo exporter

Redirect `otel-collector-config` from `:4317` to closed port `:1` and restart the DaemonSet:

```bash
kubectl -n apollo-observability get configmap otel-collector-config -o json \
  | jq '.data |= with_entries(.value |= sub("svc.cluster.local:4317"; "svc.cluster.local:1"))' \
  | kubectl replace -f -
kubectl -n apollo-observability rollout restart daemonset/otel-collector
kubectl -n apollo-observability rollout status daemonset/otel-collector --timeout=120s
```

Run `bash scripts/trace-test.sh`: the booking creation itself **still succeeds** (HTTP `201`, seat decrements and restores on cleanup), proving out-of-band isolation, while Tempo never receives the trace and Collector logs show `Exporting failed ... connection refused`.

### 3. Recover: restore declared Collector config and verify fresh trace

Read your active substage from `apollo-signal-progress` first (defaulting to `6` when the full Stage 6 stack is active) so `signals-lab.sh` does not reject a backward substage transition:

```bash
CURRENT_SUBSTAGE=$(kubectl get cm apollo-signal-progress -n apollo-observability -o jsonpath='{.data.substage}' --ignore-not-found)
bash scripts/signals-lab.sh apply "${CURRENT_SUBSTAGE:-6}" helm
kubectl -n apollo-observability rollout restart daemonset/otel-collector
kubectl -n apollo-observability rollout status daemonset/otel-collector --timeout=120s
bash scripts/trace-test.sh
```

Expected output: `✓ passenger booking and cancellation succeeded; one trace contains booking → identity → flight → notification`.

To practice diagnosing this exact failure blind (without knowing which pipeline was broken ahead of time), run the Stage 6 fault drill for the OTel Collector endpoint, investigate with the 5-rung ladder, verify recovery, and restore cleanly:

```bash
bash stages/stage6/scripts/fault-drill.sh --inject-id otel-collector-endpoint
# After diagnosing and fixing (or to verify/reset):
bash stages/stage6/scripts/fault-drill.sh --verify
bash stages/stage6/scripts/fault-drill.sh --restore
```

## Diagnosing orphaned spans and broken Collector exports

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| `flight` or `identity` appears as a separate root trace in Tempo | Caller forgot to inject W3C `traceparent`, or downstream middleware did not extract it | Inspect outgoing headers in `callService()` / `otel.SetTextMapPropagator(...)` | Ensure `propagation.TraceContext{}` is registered globally and injected on every outbound request |
| `notification` span missing from `POST /api/bookings` trace | Goroutine used `c.Request.Context()` directly (cancelled when HTTP 201 returned) or `context.Background()` (lost span context) | Check `booking/main.go` goroutine context | Pass `context.WithoutCancel(c.Request.Context())` to async goroutines |
| Tempo returns `404 trace not found` for every new request | Collector exporter unreachable, Tempo down, or services started before Collector and exporter still backing off | `kubectl logs -n apollo-observability ds/otel-collector --tail=30` | Fix `otel-collector-config` endpoint, check Tempo Pod, retry request |
| Only a fraction of requests have traces in production | Head-based probabilistic sampling (`TraceIDRatioBased`) drops unsampled traces | Check `sdktrace.WithSampler(...)` or Collector tail-sampling config | Expected when sampling < 100%; never assume "no trace" means "no request" |

## Distributed tracing misconceptions

- **"Distributed tracing is automatic once you install Tempo and a Collector."** Every service must initialize the OpenTelemetry SDK, instrument incoming/outgoing boundaries, and propagate `traceparent`. The Collector only batches and forwards spans it receives.
- **"A trace tells you *why* a span was slow."** A trace tells you **where** time went (e.g. `PATCH /api/flights/:id/seats` took 3.4s). The **why** (row lock contention, GC pause, CPU throttling) comes from Loki logs and Prometheus resource metrics.
- **"Every HTTP request always produces a trace in production."** Stage 6 uses `AlwaysSample()` (100%) for learning. High-traffic production systems use head or tail sampling (e.g., 1–10% of normal traffic + 100% of errors/slow traces) to control storage cost.
- **"If traces disappear, passenger bookings must be failing."** Tracing is asynchronous and out of band; bookings continue succeeding while the Collector drops spans.

## Self-check questions

<details>
<summary>1. In Tempo, you see a trace for <code>POST /api/bookings</code> containing spans from <code>booking</code>, <code>identity</code>, and <code>notification</code>, while <code>flight</code>'s spans for the same timestamp appear in a completely separate trace with a different <code>trace_id</code>. What is the most likely bug?</summary>

`booking` failed to inject the W3C `traceparent` header on its outbound HTTP calls to `flight` (or `flight` failed to register `otelgin.Middleware` / `propagation.TraceContext{}` to extract it). Without `traceparent`, `flight` generates a new random `trace_id` and starts an independent root trace.
</details>

<details>
<summary>2. Why does <code>booking</code> use <code>context.WithoutCancel(c.Request.Context())</code> instead of <code>context.Background()</code> when spawning the goroutine that calls <code>notification</code>?</summary>

`context.Background()` has no OpenTelemetry `SpanContext`, so `notification`'s span would start an unrelated trace. Passing `c.Request.Context()` directly would cancel the outbound HTTP call as soon as `booking` finishes sending HTTP `201 Created` to the passenger. `context.WithoutCancel(c.Request.Context())` strips cancellation while preserving the active `SpanContext` (`trace_id` + `span_id`), keeping `notification` linked inside the booking trace.
</details>

<details>
<summary>3. Decode this header: <code>traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00</code>. Will Tempo store this trace if downstream services use <code>ParentBased</code> sampling?</summary>

No. The last field (`00`) is the `trace-flags` byte with the sampled bit (`0x01`) cleared. With `ParentBased` sampling, downstream services honor the caller's sampling decision (`00` = not sampled) and do not export spans for this request. (Apollo's Stage 6 lab uses `AlwaysSample()`, which ignores the flag and samples unconditionally.)
</details>

<details>
<summary>4. Why does <code>otel-collector-config</code> place <code>memory_limiter</code> <em>before</em> <code>batch</code> in the <code>traces</code> pipeline?</summary>

`memory_limiter` monitors process RSS every `1s` and applies backpressure/refusal at `75%` of the container memory limit (`256Mi`). Placing it first ensures incoming OTLP bursts are shed *before* the `batch` processor buffers them in RAM, preventing the Collector Pod from being OOMKilled and losing all in-flight spans.
</details>

## Where this leads

You now understand all three observability pipelines individually — Prometheus metrics, Loki logs, and Tempo traces. The final chapter puts them together into a disciplined four-step incident investigation on one real Apollo Airlines booking. Next: [Correlating a booking](./correlating-a-booking).

## References

- [W3C Trace Context Specification (`traceparent`)](https://www.w3.org/TR/trace-context/)
- [OpenTelemetry Concepts: Traces & Spans](https://opentelemetry.io/docs/concepts/signals/traces/)
- [Grafana Tempo Architecture](https://grafana.com/docs/tempo/latest/operations/architecture/)
- [OpenTelemetry Collector Memory Limiter Processor](https://github.com/open-telemetry/opentelemetry-collector/tree/main/processor/memorylimiterprocessor)
