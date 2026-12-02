---
title: "Correlating a booking"
description: "Triage from a metric symptom to a trace to a log line to a root cause."
---

# Correlating a booking

*Stage 6 · Mission Operations*

:::info[What you will learn]
- Execute a disciplined **four-step incident triage** across Prometheus, Tempo, Loki, and Kubernetes state — moving from fleet-wide symptom to single-request root cause.
- Explain how Grafana's provisioned **bidirectional datasource links** (`derivedFields` in Loki and `tracesToLogsV2` in Tempo) join logs and traces using JSON `trace_id` without high-cardinality labels.
- Recognize the **hard limits of correlation**: why an aggregate percentile cannot directly name a trace ID, why HTTP `201` can still hide an asynchronous `notification` failure, and why correlation generates a hypothesis that must be confirmed.
- Prove bidirectional correlation live using `trace-test.sh`, break one leg of the correlation graph safely, and verify full recovery on a fresh booking.
:::

## Why three healthy dashboards still leave MTTR high

You now have Prometheus scraping all five Apollo services, Alloy shipping structured JSON logs to Loki, and the OpenTelemetry Collector exporting four-service spans to Tempo. Yet during an actual incident — say `ApolloBookingErrorBudgetBurn` fires at 14:30 UTC — having three separate tools does not automatically shorten Time to Resolution (MTTR).

Operators who jump straight into `kubectl logs` across 10 Pods or scroll blindly through Tempo traces waste minutes looking at unrelated healthy traffic. Effective triage requires **ordering**: each signal narrows the search space for the next signal using a specific shared join key.

## The four-step triage funnel and bidirectional Grafana links

<FlowStepper
  title="Four-Step Observability Triage Funnel (Metrics → Traces → Logs → State)"
  subtitle="Use each telemetry signal to narrow the search space for the next using shared join keys—never grep blind."
  viewBox="0 0 900 300"
  nodes={[
    {id: "s1", label: "1. Prometheus", sublabel: "p95 > 500ms / 5xx spike", x: 24, y: 112, width: 186, height: 64, tone: "warn"},
    {id: "s2", label: "2. Grafana Tempo", sublabel: "Slow span: PATCH flight", x: 248, y: 112, width: 186, height: 64, tone: "control"},
    {id: "s3", label: "3. Grafana Loki", sublabel: "JSON logs by trace_id", x: 472, y: 112, width: 186, height: 64, tone: "edge"},
    {id: "s4", label: "4. Cluster State", sublabel: "up, db_conns, describe", x: 696, y: 112, width: 182, height: 64, tone: "data"}
  ]}
  edges={[
    {id: "e1", from: "s1", to: "s2", label: "UTC window + service"},
    {id: "e2", from: "s2", to: "s3", label: "trace_id (32-hex)"},
    {id: "e3", from: "s3", to: "s4", label: "pod / error"},
    {id: "e4", from: "s3", to: "s2", label: "derivedFields", dashed: true}
  ]}
  steps={[
    {
      badge: "Step 1 · Scope (Metrics)",
      title: "Quantify blast radius and exact UTC window in Prometheus",
      description: "Alertmanager or PromQL (apollo:booking_error_ratio:5m / p95 histogram) tells you when the regression started and which service/route is affected.",
      activeNodes: ["s1"],
      activeEdges: []
    },
    {
      badge: "Step 2 · Critical Path (Traces)",
      title: "Pivot by UTC window + service into Grafana Tempo",
      description: "Filter Tempo traces in [start, end] for service=booking. Inspect the span waterfall to isolate which downstream hop (identity, flight, notification) stalled.",
      activeNodes: ["s1", "s2"],
      activeEdges: ["e1"]
    },
    {
      badge: "Step 3 · Process Detail (Logs)",
      title: "Click Logs for this span (tracesToLogsV2) using trace_id",
      description: "Grafana queries Loki for {service=~\".+\"} | json | trace_id=\"...\" across ±2m, revealing the exact SQL error or upstream HTTP failure.",
      activeNodes: ["s2", "s3"],
      activeEdges: ["e2"]
    },
    {
      badge: "Step 4 · Confirm (Metrics + kubectl)",
      title: "Verify underlying cause on the failing Pod or dependency",
      description: "Check up{job=\"flight\"}, db_connections_active, Blackbox probe_success, or kubectl describe pod before applying a targeted fix and re-measuring.",
      activeNodes: ["s3", "s4"],
      activeEdges: ["e3"]
    },
    {
      badge: "Bidirectional Pivot",
      title: "Loki logs also link straight back to Tempo via derivedFields",
      description: "If you start from a failing log line in Loki, Grafana's regex extracts the 32-hex trace_id and opens the full Tempo waterfall in one click.",
      activeNodes: ["s3", "s2"],
      activeEdges: ["e4"]
    }
  ]}
/>

| Step | Question answered | Primary tool | Join key into next step |
|---|---|---|---|
| **1. Scope** | Is this affecting 1 passenger or 40% of bookings? Since when? | Prometheus (`PromQL` / Alerts) | **UTC time window** (`[start, end]`) + `service="booking"` |
| **2. Path** | Inside one affected booking, which downstream hop stalled or returned non-2xx? | Grafana Tempo | **`trace_id`** (32-hex W3C Trace ID) |
| **3. Detail** | What exact exception, SQL error, or upstream status code did that service log? | Grafana Loki (`LogQL`) | **`pod` / `service` / error signature** |
| **4. Confirm** | What underlying resource or dependency state caused that error? | Prometheus (`up`, `db_connections_active`, `probe_success`) + `kubectl describe` | Controlled fix + post-fix measurement |

### How Grafana wires bidirectional correlation in Stage 6

In `stages/stage6/helm/apollo11/templates/observability/grafana/datasources.yaml`, Apollo provisions **both directions** of the Loki ↔ Tempo bridge automatically:

1. **Loki → Tempo (`derivedFields`):** Grafana scans each JSON log line returned by Loki with the regex `"trace_id"\s*:\s*"([0-9a-f]{32})"`. Whenever a valid 32-hex `trace_id` is present, Grafana renders a clickable **View trace** button that opens that exact `trace_id` in the `tempo` datasource.
2. **Tempo → Loki (`tracesToLogsV2`):** When viewing any span in Tempo, clicking **Logs for this span** executes the custom LogQL query `{service=~".+"} | json | trace_id="${__span.traceId}"` with a `±2m` time margin (`spanStartTimeShift: '-2m'`, `spanEndTimeShift: '2m'`) to account for minor clock skew and async goroutine completion (such as `notification`).
3. **Tempo → Prometheus (`serviceMap`):** Tempo's datasource links to `prometheus` (`uid: prometheus`) to render the interactive service dependency node graph.

Notice that **`trace_id` and `request_id` are never Loki stream labels**: they remain JSON fields parsed at query time, preserving low index cardinality in Loki while still giving one-click correlation in Grafana Explore.

### What correlation links (`derivedFields` / `tracesToLogsV2`) do NOT do

Separating the **control/provisioning path** (`grafana-datasources` ConfigMap + `grafana` cross-namespace `HTTPRoute` → Grafana startup provisioning) from the **query/pivot data path** (browser → Grafana Explore → Loki/Tempo HTTP APIs) clarifies what correlation wiring guarantees—and what it does not:

| Mechanism / link | What it DOES | What it does NOT do |
|---|---|---|
| **Loki `derivedFields` (`View trace`)** | Extracts 32-hex `trace_id` from JSON logs and builds a link to the `tempo` datasource | Does **not** verify that Tempo actually received or retained that trace (clicking can still return `404` if OTLP export failed or `48h` retention expired) |
| **Tempo `tracesToLogsV2` (`Logs for this span`)** | Runs `{service=~".+"} \| json \| trace_id="${__span.traceId}"` against Loki over `[spanStart - 2m, spanEnd + 2m]` | Does **not** require `trace_id` to be indexed as a Loki stream label, and does **not** prove Alloy is currently shipping logs |
| **Prometheus `histogram_quantile()`** | Quantifies *when* and *where* aggregate latency or 5xx ratios spiked | Does **not** carry `trace_id` or `request_id` (you bridge to Tempo via UTC time window and `service`) |
| **Bidirectional correlation** | Links events sharing `trace_id` across services | Does **not** prove causality or downstream completeness (e.g., `POST /api/bookings` returns `HTTP 201` even if async `notification` fails) |

## Anatomy of Grafana's derivedFields and tracesToLogsV2 wiring

### 0. Schema discovery for Grafana datasource provisioning and edge route

Inspect the `ConfigMap` and cross-namespace Gateway API `HTTPRoute` schemas, and view the rendered `grafana-datasources` ConfigMap in your cluster (`grafana.apollo.local` is routed via `templates/observability/ingress/grafana-route.yaml`):

```bash
kubectl explain configmap
kubectl explain httproute.spec
kubectl get cm grafana-datasources -n apollo-observability -o yaml
```

```yaml
# stages/stage6/helm/apollo11/templates/observability/grafana/datasources.yaml (trimmed)
datasources:
  - name: Loki
    uid: loki
    type: loki
    url: http://loki:3100
    jsonData:
      maxLines: 1000
      derivedFields:
        - name: TraceID
          # Extracts 32-hex trace_id from Apollo's JSON log body (no Loki label needed)
          matcherRegex: '"trace_id"\s*:\s*"([0-9a-f]{32})"'
          datasourceUid: tempo
          url: '$${__value.raw}'
          urlDisplayLabel: View trace

  - name: Tempo
    uid: tempo
    type: tempo
    url: http://tempo:3100
    jsonData:
      tracesToLogsV2:
        datasourceUid: loki
        spanStartTimeShift: '-2m'   # Margin for clock skew & earlier hops
        spanEndTimeShift: '2m'      # Margin for async notification goroutine
        customQuery: true
        query: '{service=~".+"} | json | trace_id="$${__span.traceId}"'
      serviceMap:
        datasourceUid: prometheus
      nodeGraph:
        enabled: true
```

## Lab: Follow one booking from Tempo to Loki and break one correlation leg

Port-forward Grafana, Tempo, and Loki in separate terminals:

```bash
kubectl port-forward -n apollo-observability svc/grafana 13000:3000
kubectl port-forward -n apollo-observability svc/tempo 13200:3100
kubectl port-forward -n apollo-observability svc/loki 13100:3100
```

### 1. Inspect: follow one fresh booking across Tempo, Loki, and Grafana

Run `trace-test.sh`, which creates a real booking, verifies seat decrement, polls **Tempo** for all four services (`booking`, `identity`, `flight`, `notification`), cancels the booking cleanly, and verifies the same `trace_id` and `request_id` exist in **Loki**:

```bash
cd /home/darshan/projects/Apollo11/stages/stage6
bash scripts/trace-test.sh
```

Expected output:

```text
▶ Starting an in-cluster HTTP client
▶ Authenticating and selecting a seeded flight
▶ Creating a booking with trace_id=3e8a10f4c29b4d71a5e60f12b8c3d904
▶ Waiting for Tempo to contain the cross-service span graph
trace_id=3e8a10f4c29b4d71a5e60f12b8c3d904 services=booking,flight,identity,notification
▶ Cancelling the passenger booking and restoring its seat
✓ passenger booking and cancellation succeeded; one trace contains booking → identity → flight → notification
✓ Loki contains correlated structured logs for trace_id=3e8a10f4c29b4d71a5e60f12b8c3d904
```

Verify both halves of the join from the CLI using the `trace_id` printed above:

```bash
TRACE_ID="3e8a10f4c29b4d71a5e60f12b8c3d904"   # Replace with your printed trace_id

# 1. Tempo: list every service and span duration in this trace
curl -s "http://localhost:13200/api/traces/$TRACE_ID" | jq -r '
  .batches[] |
  (.resource.attributes[] | select(.key=="service.name") | .value.stringValue) as $svc |
  .scopeSpans[].spans[] |
  "\($svc)\t\(.name)\t\((((.endTimeUnixNano|tonumber) - (.startTimeUnixNano|tonumber))/1000000) | floor)ms"
'

# 2. Loki: fetch all correlated JSON log lines across every Apollo service
curl -sG http://localhost:13100/loki/api/v1/query_range \
  --data-urlencode "query={namespace=\"apollo-airlines-apps\",service=~\".+\"} |= \"$TRACE_ID\" | json | trace_id=\"$TRACE_ID\"" \
  --data-urlencode "limit=20" \
  | jq -r '.data.result[] | .stream.service as $svc | .values[][1] | fromjson | "\($svc)\t\(.level)\t\(.message)\tref=\(.ref // "-")"'
```

Expected Loki output (`ref` varies per run; notice which three services emit `INFO` log lines during `POST /api/bookings`):

```text
booking       INFO  Booking created                  ref=AA-2026-9D4E2B
flight        INFO  Seats updated                    ref=-
notification  INFO  Event queued: BOOKING_CONFIRMED  ref=-
```

Notice why **`identity` appears in the Tempo trace waterfall** (`GET /api/users/{user_id}` via `FastAPIInstrumentor` plus `SELECT` via `Psycopg2Instrumentor`) even though no `identity` `INFO` line appears in Loki for that step: in `stages/stage6/code/identity/main.py`, `GET /api/users/{user_id}` intentionally emits no `INFO` log on success (`identity` emits request-scoped `request_id` and `trace_id` logs on `/register`, `/login`, `PUT /api/users/me`, `/api/admin/users`, and error paths). Absence of a `200 OK` `INFO` log from `identity` is normal behavior, not a broken Alloy pipeline.

In **Grafana Explore** (`http://localhost:13000`, credentials `admin` / `apollo-admin` from `values.yaml`):
1. Select **Loki**, run `{namespace="apollo-airlines-apps", service=~".+"} |= "<TRACE_ID>" | json | trace_id="<TRACE_ID>"`, expand a log line, and click **View trace**.
2. Inside the resulting **Tempo** waterfall, click any span and select **Logs for this span** to pivot back to Loki.

### 2. Break: sever one correlation direction while keeping bookings and logs healthy

Break the OTel Collector's Tempo exporter endpoint (`:4317` → `:1`) and restart the Collector DaemonSet:

```bash
kubectl -n apollo-observability get configmap otel-collector-config -o json \
  | jq '.data |= with_entries(.value |= sub("svc.cluster.local:4317"; "svc.cluster.local:1"))' \
  | kubectl replace -f -
kubectl -n apollo-observability rollout restart daemonset/otel-collector
kubectl -n apollo-observability rollout status daemonset/otel-collector --timeout=120s
```

Now trigger a fresh request with a known `TRACE_BROKEN` ID:

```bash
TRACE_BROKEN=$(openssl rand -hex 16)
SPAN_BROKEN=$(openssl rand -hex 8)
kubectl exec -n apollo-airlines-apps deploy/flight -- \
  wget -qO- --header="traceparent: 00-$TRACE_BROKEN-$SPAN_BROKEN-01" "http://127.0.0.1:8081/api/flights" >/dev/null
sleep 5

# Loki HAS the log line with trace_id=$TRACE_BROKEN:
curl -sG http://localhost:13100/loki/api/v1/query_range \
  --data-urlencode "query={namespace=\"apollo-airlines-apps\",service=\"flight\"} |= \"$TRACE_BROKEN\"" \
  | jq '.data.result | length'

# Tempo returns 404 (empty) — clicking "View trace" in Grafana fails for this fresh request:
curl -s -o /dev/null -w "Tempo HTTP status: %{http_code}\n" "http://localhost:13200/api/traces/$TRACE_BROKEN"
```

Expected output: Loki returns `1`, while Tempo returns `Tempo HTTP status: 404`. Old traces from Step 1 remain visible in Tempo, proving why **historical data never proves live correlation**.

### 3. Recover: restore Collector exporter and prove bidirectional correlation on a fresh booking

Read your active substage from `apollo-signal-progress` first (defaulting to `6` when the full Stage 6 stack is active) so `signals-lab.sh` does not reject a backward substage transition:

```bash
CURRENT_SUBSTAGE=$(kubectl get cm apollo-signal-progress -n apollo-observability -o jsonpath='{.data.substage}' --ignore-not-found)
bash scripts/signals-lab.sh apply "${CURRENT_SUBSTAGE:-6}" helm
kubectl -n apollo-observability rollout restart daemonset/otel-collector
kubectl -n apollo-observability rollout status daemonset/otel-collector --timeout=120s
bash scripts/trace-test.sh
```

Verify the new `trace_id` from `trace-test.sh` works in **both** directions (Loki → Tempo and Tempo → Loki) in Grafana Explore.

### 4. Blind Troubleshooting Capstone Drill (`fault-drill.sh`)

Test your end-to-end diagnostic workflow on an unknown Stage 6 failure without looking at the injected fault beforehand. `fault-drill.sh` randomly injects one of four reversible faults (`servicemonitor-namespace-selector`, `notification-bad-redis-url`, `prometheusrule-label`, or `otel-collector-endpoint`) and prints only the observable symptom:

```bash
cd /home/darshan/projects/Apollo11
# 1. Inject a random Stage 6 fault and record your findings using the evidence template
mkdir -p learner-work/stage6/work
cp learner-work/EVIDENCE_TEMPLATE.md learner-work/stage6/work/fault-drill.md
bash stages/stage6/scripts/fault-drill.sh --inject

# 2. Walk the 5-rung ladder (status -> events -> describe -> logs -> live API/behavior),
#    fix the root cause manually, and prove behavioral recovery:
bash stages/stage6/scripts/fault-drill.sh --verify

# 3. Cleanly restore backed-up resources and clear drill state when finished:
bash stages/stage6/scripts/fault-drill.sh --restore
```

## Hard limits of telemetry correlation

- **An aggregate percentile cannot hand you a trace ID:** `histogram_quantile(0.99, ...)` summarizes thousands of requests into one number. You bridge from metrics to traces via the **time window** and **service/route filter** (or OpenTelemetry exemplars when enabled), not by putting `trace_id` into Prometheus.
- **HTTP `201 Created` does not guarantee async side effects succeeded:** `booking` sends `POST /api/notify` in a detached goroutine (`context.WithoutCancel`) *after* writing to `booking-db`. A booking can succeed and satisfy the availability SLO while `notification` fails silently — only inspecting the trace waterfall or `notification` metrics/logs reveals it.
- **Correlation generates a hypothesis, not proof:** Seeing a `booking` error at the same timestamp as a CPU spike on another node might be coincidence. Confirm the root cause with targeted inspection (`db_connections_active`, `kubectl describe`, `probe_success`) and verify the fix measurably clears the symptom.

## Diagnosing broken Loki ↔ Tempo pivots

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| **View trace** button missing in Grafana Loki Explore | Log line is not valid JSON or lacks a 32-hex `"trace_id"` field (e.g., startup log outside a request) | Inspect raw log line in `kubectl logs` | Verify `otelgin.Middleware` runs before handler and `logContext(c.Request.Context(), ...)` is used |
| **View trace** button appears, but opens `Trace not found` in Tempo | OTel Collector dropped/failed to export spans, or trace was unsampled (in sampled environments) | `kubectl logs -n apollo-observability ds/otel-collector --tail=30` | Repair Collector → Tempo pipeline and test with a *fresh* request |
| **Logs for this span** in Tempo returns 0 lines | Alloy stopped shipping logs, or `spanStartTimeShift`/`spanEndTimeShift` too narrow for clock skew | Query Loki directly for `{namespace="apollo-airlines-apps"} \|= "<trace_id>"` | Check Alloy DaemonSet health and Loki datasource `tracesToLogsV2` query |
| Internal `probe_success == 1` while passengers get TLS/502 errors at edge | Envoy Gateway HTTPRoute or TLS Secret broken while internal Pods are healthy | Query `probe_success` (both internal and edge probes) in Prometheus | Inspect `kubectl get httproute -A` and `kubectl get gateway -n apollo-airlines-apps` |

## Correlation misconceptions

- **"One comprehensive dashboard replaces logs and traces."** Dashboards aggregate fleet behavior; they cannot show which downstream hop inside one 4-second booking stalled or what SQL constraint failed.
- **"Because Loki shows a `trace_id`, Tempo must have the trace."** `trace_id` is generated inside the app process and written to `stdout` locally. Tempo only has the trace if the asynchronous OTLP push path (`app → OTel Collector → Tempo`) succeeded.
- **"If an old booking links cleanly between Loki and Tempo, correlation is healthy."** Retention windows (`168h` in Loki, `48h` in Tempo) keep old data clickable long after Alloy or the OTel Collector has stopped exporting. Always validate with a fresh booking.
- **"The first anomaly at the same timestamp is the root cause."** Temporal correlation is a starting lead, not proof. Confirm causality through the trace parent-child graph and process error logs.

## Self-check questions

<details>
<summary>1. During an incident, <code>ApolloBookingErrorBudgetBurn</code> fires at 14:30 UTC. A teammate immediately runs <code>kubectl logs deploy/booking --tail=200</code>. Why is the four-step funnel (Prometheus → Tempo → Loki → infra) faster and more reliable?</summary>

`booking` runs multiple replicas (`replicas: 2`), handles health probes and other routes alongside `POST /api/bookings`, and calls `identity`, `flight`, and `booking-db`. Reading one Pod's tail logs mixes unrelated requests and misses errors logged inside `flight` or `identity`. Starting with Prometheus scopes the exact time window and affected route; Tempo pinpoints which downstream hop failed and gives a `trace_id`; Loki then returns *every* log line from *every* service for that exact request.
</details>

<details>
<summary>2. You see a <code>booking</code> log line in Loki with <code>"trace_id": "3e8a10f4c29b4d71a5e60f12b8c3d904"</code> and click <strong>View trace</strong> in Grafana, which returns <code>404 trace not found</code> in Tempo. Name two distinct reasons this can happen even when the booking succeeded.</summary>

1. **Out-of-band export failure:** The OTel Collector could not reach Tempo (or dropped spans under `memory_limiter`) while `stdout` log shipping via Alloy remained healthy.
2. **Sampling or retention mismatch:** In a sampled production environment, the trace may have been dropped by a head/tail sampler while logs were still emitted; or in Stage 6, Tempo's `48h` retention may have already expired a trace whose log is still within Loki's `168h` retention.
</details>

<details>
<summary>3. Why did Stage 6 configure <code>tracesToLogsV2</code> in Grafana with <code>spanStartTimeShift: '-2m'</code> and <code>spanEndTimeShift: '2m'</code>?</summary>

Small clock drift between Kubernetes nodes, buffering delays before a log line is flushed to `stdout`, and asynchronous child work like `booking`'s `notification` goroutine (which executes *after* the parent HTTP span finishes) can place correlated log timestamps slightly before or after a span's exact start/end boundaries. The ±2-minute margin ensures those logs are not clipped out of the Loki query range.
</details>

<details>
<summary>4. Can Prometheus's <code>histogram_quantile(0.99, ...)</code> directly output the <code>trace_id</code> of the slowest booking? Why or why not?</summary>

No. A Prometheus histogram only stores cumulative integer counts per `le` latency bucket; individual request metadata (`trace_id`) is discarded at observation time to obey the cardinality rule. To find a slow request's trace, use the metric spike's time window and service name to query Tempo for traces with `duration > 500ms` (or attach OpenTelemetry exemplars to histogram buckets).
</details>

## Where this leads

Now that you can measure latency, error ratios, logs, and cross-service traces accurately, you have the baseline evidence required for performance engineering. Stage 7 asks the next question: when passenger load grows, how do you prove whether caching, Horizontal Pod Autoscaling (HPA), or Vertical Pod Autoscaling (VPA) actually improves latency and capacity? Next: [Measuring a baseline](../scaling/measurement-baseline).

## References

- [Grafana Tempo: Configure Trace to Logs (`tracesToLogsV2`)](https://grafana.com/docs/grafana/latest/datasources/tempo/configure-tempo-data-source/configure-trace-to-logs/)
- [Grafana Loki: Derived Fields (Logs to Traces)](https://grafana.com/docs/grafana/latest/datasources/loki/configure-loki-data-source/#derived-fields)
- [OpenTelemetry Exemplars Specification](https://opentelemetry.io/docs/specs/otel/metrics/data-model/#exemplars)
- [Google SRE Book: Effective Troubleshooting](https://sre.google/sre-book/effective-troubleshooting/)
