---
title: "Operate the OpenTelemetry Collector, Loki and Tempo in Stage 6"
description: "Task runbook: read and change the Collector's trace pipeline, watch its own metrics during an export failure, query logs with LogQL and traces with TraceQL against Apollo's real fields, and move from a metric to a trace to a log line."
---

# Operate the Collector, Loki and Tempo

*Runbook · Stage 6 traces and logs (`ds/otel-collector`, `deploy/tempo`, `ds/alloy`, `deploy/loki`)*

The [Stage 6 walkthrough](../stage-6.md) proves that one booking trace and its logs arrive, but a script does the checking. On this page you query both stores yourself, change the Collector's pipeline, and read the pipeline's own health metrics. The concepts are in [Logs](../learn/observability/logs.md), [Traces](../learn/observability/traces.md) and [Correlating a booking](../learn/observability/correlating-a-booking.md).

**You will be able to:**

- Read the Collector's metrics to tell "no spans received" from "spans received but not exported".
- Add a processor to the Collector's trace pipeline and prove it worked in Tempo.
- Write LogQL and TraceQL against Apollo's real labels and attributes.
- Start from an error-rate graph and end at the trace and log lines of one failed booking.

:::caution[Unverified]
The commands on this page were written against the Stage 6 chart and code at the pinned commit: Collector contrib 0.99.0, Tempo 2.3.1, Loki 2.9.8, Alloy v1.18.0. They have not yet been run on a live cluster. Internal metric names differ between Collector versions (some add `_total`), so the `grep` patterns accept both forms.
:::

## Before you start

- **Cluster:** Stage 6 at substage 5 or later (`signals-lab.sh apply 5`), or a full `apply.sh` install.
- **Run from:** the `Apollo11` repo root, with `export KUBE_CONTEXT=kind-apollo11`.

```bash
kubectl port-forward -n apollo-observability svc/loki 13100:3100 >/dev/null 2>&1 &
kubectl port-forward -n apollo-observability svc/tempo 13200:3100 >/dev/null 2>&1 &
kubectl port-forward -n apollo-observability svc/prometheus 19090:9090 >/dev/null 2>&1 &
L() { curl -sG localhost:13100/loki/api/v1/query_range --data-urlencode "query=$1" --data-urlencode 'limit=20'; }
bash stages/stage6/scripts/trace-test.sh          # prints trace_id=... ; creates and cancels one booking
```

## Task 1: Read the Collector's own health

`health_check` on port `13133` answers "is the process up", while Collector self-metrics on port `8888` answer "are spans actually moving". Neither port is on a Service, so inspect the DaemonSet Pods directly:

```bash
kubectl -n apollo-observability get ds,pods -l app.kubernetes.io/name=otel-collector -o wide
kubectl -n apollo-observability logs -l app.kubernetes.io/name=otel-collector --tail=20 --prefix   # every Pod (ds/... reads only one)
kubectl -n apollo-observability port-forward ds/otel-collector 13133:13133 >/dev/null 2>&1 &
curl -s localhost:13133/
POD=$(kubectl get pod -n apollo-observability -l app.kubernetes.io/name=otel-collector -o name | head -1)
kubectl port-forward -n apollo-observability "$POD" 18888:8888 >/dev/null 2>&1 &
curl -s localhost:18888/metrics | grep -E '^otelcol_(receiver_accepted|receiver_refused|exporter_sent|exporter_send_failed)_spans|^otelcol_exporter_queue_size'
```

Expected (numbers differ; one line per receiver or exporter):

```text
{"status":"Server available","upSince":"...","uptime":"..."}
otelcol_receiver_accepted_spans{receiver="otlp",transport="grpc",...} 42
otelcol_receiver_refused_spans{receiver="otlp",transport="grpc",...} 0
otelcol_exporter_sent_spans{exporter="otlp/tempo",...} 42
otelcol_exporter_send_failed_spans{exporter="otlp/tempo",...} 0
otelcol_exporter_queue_size{exporter="otlp/tempo",...} 0
```

| Counter pattern | Meaning |
|---|---|
| `receiver_accepted` rises, `exporter_sent` rises at the same rate | Healthy |
| `receiver_accepted` rises, `exporter_send_failed` rises | Backend (`tempo:4317`) unreachable or rejecting |
| `exporter_queue_size` climbs toward capacity | Retries are piling up; spans are dropped once the queue fills (~5 min retry window) |
| `receiver_refused` rises | `memory_limiter` is refusing data (limit: 75% of the `256Mi` container limit) |
| `receiver_accepted` flat while bookings happen | Nothing reaches this Pod; check the other Pods, then the app's `OTEL_EXPORTER_OTLP_ENDPOINT` |

- **Only one Pod's numbers:** the Collector is a DaemonSet behind a normal ClusterIP Service, so the apps' spans are spread over every node's Collector Pod. Repeat the `:8888` check on each Pod, or sum across Pods.
- **Startup and drop behaviour:** at startup, look for `Everything is ready. Begin running and processing data.` A bad config fails with `Error: invalid configuration` or `failed to get config`. The `otlp` exporter retries failed batches for up to about 5 minutes before dropping them.

Now repeat the exporter break from [SIGNALS.md](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/SIGNALS.md#exact-signal-failure-commands): point `otlp/tempo` at port `1` and restart the DaemonSet. Run `trace-test.sh` (it fails) and read the metrics again:

```text
otelcol_exporter_send_failed_spans{exporter="otlp/tempo",...} 18      # rising
otelcol_exporter_sent_spans{exporter="otlp/tempo",...} 0
```

The Collector logs show `Exporting failed` lines with `connection refused`. Restore it with the SIGNALS.md recovery commands.

### Read Alloy and Tempo health

Alloy (`grafana/alloy:v1.18.0` DaemonSet, `ConfigMap/alloy-config`) wires `discovery.kubernetes` (Pods on that node) → `discovery.relabel` (keeps `apollo-airlines-(.*-)?(apps|ui)`, sets `namespace`, `service`, `pod`, `container`) → `loki.source.kubernetes` (`pods/log` API) → `loki.write`.

```bash
kubectl -n apollo-observability get ds alloy
kubectl -n apollo-observability port-forward ds/alloy 12345:12345 >/dev/null 2>&1 &
curl -s localhost:12345/metrics | grep -E 'loki_write_(sent|dropped)_entries_total'
curl -s localhost:13100/ready && curl -s localhost:13100/metrics | grep loki_distributor_lines_received_total
curl -s localhost:13200/ready && curl -s localhost:13200/metrics | grep tempo_distributor_spans_received_total
```

Open `http://localhost:12345` for the Alloy UI: every component should be *Healthy*, and the graph view shows the pipeline stages wired in order.

:::caution[Unverified]
The Alloy, Loki, and Tempo self-metric names above follow upstream defaults for these versions and were not captured from the pinned images; use `grep loki_` or `grep tempo_` if a name differs.
:::

## Task 2: Change the trace pipeline

Add a `resource` processor that stamps `deployment.environment=dev` on every span, then find the new attribute in Tempo.

```bash
kubectl get cm otel-collector-config -n apollo-observability -o jsonpath='{.data.relay\.yaml}' > /tmp/relay.yaml
```

Edit `/tmp/relay.yaml`. Add the processor and put it in the `traces` pipeline:

```yaml
processors:
  memory_limiter: {check_interval: 1s, limit_percentage: 75, spike_limit_percentage: 20}
  batch: {timeout: 2s}
  resource/env:
    attributes:
      - {key: deployment.environment, value: dev, action: upsert}
service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [memory_limiter, resource/env, batch]   # memory_limiter first, batch last
      exporters: [otlp/tempo]
```

Apply, validate offline, diff, replace only the `data` key (keeping Helm ownership metadata), restart, and test. The Collector reads its config only at startup:

```bash
docker run --rm -v /tmp/relay.yaml:/cfg/relay.yaml:ro \
  otel/opentelemetry-collector-contrib:0.99.0 validate --config=/cfg/relay.yaml && echo VALID
kubectl get cm otel-collector-config -n apollo-observability -o json \
  | jq --rawfile cfg /tmp/relay.yaml '.data["relay.yaml"] = $cfg' | kubectl diff -f -
kubectl get cm otel-collector-config -n apollo-observability -o json \
  | jq --rawfile cfg /tmp/relay.yaml '.data["relay.yaml"] = $cfg' | kubectl replace -f -
kubectl rollout restart ds/otel-collector -n apollo-observability
kubectl rollout status ds/otel-collector -n apollo-observability --timeout=120s
bash stages/stage6/scripts/trace-test.sh
curl -sG localhost:13200/api/search --data-urlencode 'q={ resource.deployment.environment = "dev" }' \
  | jq -r '.traces[:3][] | "\(.traceID) \(.rootServiceName) \(.rootTraceName)"'
```

Expected: at least one booking trace, for example `4bf9... booking POST /api/bookings`. Older traces from before the change do not match.

:::caution[Unverified]
The `validate` subcommand has existed in contrib releases, but this exact `docker run` was not executed against `0.99.0`. If missing, a bad config still surfaces as a crash-looping Pod with the reason on the last log line.
:::

- **Why `get -o json | jq ... | kubectl replace`:** it swaps only `data["relay.yaml"]` without stripping Helm ownership labels (unlike `create --dry-run`) and without carrying stale `resourceVersion` edits from `get -o yaml`.
- **If the Collector Pods crash-loop,** the config is invalid. `kubectl logs ds/otel-collector -n apollo-observability --previous` names the bad key.
- **Undo:** run `signals-lab.sh apply <current> helm` (or `apply.sh --mode helm --env dev --skip-build`), then restart the DaemonSet again.
- **Other processors worth knowing:** `attributes` (delete or hash a span attribute, for example to redact personal data), `filter` (drop `/healthz` spans), and `tail_sampling` (keep only error or slow traces). Tail sampling needs every span of a trace on the **same** Collector. A DaemonSet behind a ClusterIP Service does not give you that; it would need a `loadbalancing` exporter tier in front.

### Drop probe traces at the Collector

`otelgin.Middleware` is registered before the health routes in Go, and FastAPI instruments all routes in `identity`, so `/healthz/*` and `/metrics` traces flood Tempo. Add a `filter` processor to drop probe spans before batching, then restore:

```yaml
processors:
  filter/probes:
    error_mode: ignore
    traces:
      span:
        - 'IsMatch(attributes["http.route"], "^/(healthz|readyz|metrics)")'
# traces: processors: [memory_limiter, filter/probes, batch]
```

After restarting `ds/otel-collector`, `{ name =~ "/healthz.*" }` over the last 5 minutes returns no new traces while `trace-test.sh` still passes. Dropping root server spans for probes is safe because nothing hangs below them; dropping a span in the *middle* of a trace would orphan its children.

:::caution[Unverified]
The OTTL condition and `http.route` attribute key were not run against Collector `0.99.0` with these services. If nothing is dropped, fetch one probe trace via `/api/traces/<id>` and verify the attribute key.
:::

## Task 3: LogQL workout

Alloy attaches four stream labels: `namespace`, `service` (from the Pod's `app` label), `pod`, and `container`. Everything else is inside the JSON line. Apollo's Go and Python services log `timestamp`, `level` (`INFO`, `WARN`, `ERROR`), `service`, `request_id`, `trace_id`, `span_id`, and `message`.

```bash
curl -s localhost:13100/loki/api/v1/label/service/values | jq -c .data
```

Expected: `["booking","booking-db","flight","flight-db","frontend","identity","identity-db","notification","redis","search",...]`. Database, Redis and seed-Job Pods carry an `app` label too, so they appear as well.

| # | Question | Query |
|---|---|---|
| 1 | Booking's last log lines | `{namespace="apollo-airlines-apps", service="booking"}` |
| 2 | Only ERROR lines from every backend | `{namespace="apollo-airlines-apps"} \| json \| level="ERROR"` |
| 3 | Error lines per service per 5m | `sum by (service) (count_over_time({namespace="apollo-airlines-apps"} \| json \| level="ERROR" [5m]))` |
| 4 | Lines of one trace | `{namespace="apollo-airlines-apps"} \|= "<trace_id>" \| json` |
| 5 | Flight searches with their result count | `{service="flight"} \| json \| message="Flight search" \| line_format "{{.request_id}} count={{.count}}"` |
| 6 | Frontend NGINX lines, which are not JSON | `{namespace="apollo-airlines-ui"} \| json \| __error__!=""` |

```bash
L '{namespace="apollo-airlines-apps"} | json | level="ERROR"' | jq -r '.data.result[] | "\(.stream.service) \(.values[0][1])"' | head
L '{service="booking"} | json' | jq -r '.data.result[0].stream | keys | join(" ")'
```

- **`service_extracted` in the second command's output:** the JSON body has its own `service` field (`"booking-service"`), which collides with the `service` stream label (`booking`). Loki keeps the label and renames the parsed field to `service_extracted`. Filter on `service_extracted="booking-service"` if you need the body's value.
- **Access lines vs JSON lines:** the four Go services run `gin.Default()`, which writes a plain `[GIN]` access line for every probe and `/metrics` scrape (`__error__="JSONParserErr"` when passed to `| json`). `identity` uses `access_log=False`, and NGINX turns off its access log for `/healthz*`.
- **Pipeline order matters for speed:** stream selector `{...}` → line filters (`|=`, `!=`, `|~`) → parser (`| json`) → label filters (`level="ERROR"`) → formatting (`| line_format`). Filter cheaply before parsing.
- **Query 6:** with `__error__=""`, NGINX lines would be dropped because they fail JSON parsing. With `!=""` you see only the lines that failed. Remove `| json` to see everything.
- **Prove that collection is live now,** not just that old lines exist: send a marker and look for it.

```bash
M=marker-$(date +%s)
kubectl run mk -n apollo-airlines-apps --rm -i --restart=Never --image=curlimages/curl:8.10.1 -- \
  curl -s -H "X-Request-ID: $M" -o /dev/null http://flight:8081/api/flights
sleep 10
L "{service=\"flight\"} |= \"$M\"" | jq -r '.data.result[].values[][1]'
```

Expected: one `Flight search` line containing your marker as `request_id`.

**Storage check:** `kubectl exec -n apollo-observability deploy/loki -- df -h /var/loki`. The chart sets `retention_period: 168h`, but it does not turn on the compactor's retention (`compactor.retention_enabled`). Loki 2.9 therefore **never deletes old chunks** (see [Logs](../learn/observability/logs.md#two-stage-6-gotchas)), and the `1Gi` claim slowly fills. Watch this on any long-lived lab cluster.

### Drop probe noise in Alloy (and edit `alloy-config` safely)

Treat `ConfigMap/alloy-config` like `otel-collector-config`: swap only `data["config.alloy"]`, restart `daemonset/alloy`, prove with *new* data, and restore from the chart.

```bash
kubectl -n apollo-observability get cm alloy-config -o jsonpath='{.data.config\.alloy}' > /tmp/config.alloy
```

Insert a `loki.process` stage between `loki.source.kubernetes` and `loki.write` so `[GIN]` access lines for `/healthz*`, `/readyz`, and `/metrics` are dropped before shipping:

```alloy
loki.source.kubernetes "pods" {
  targets    = discovery.relabel.pod_logs.output
  forward_to = [loki.process.drop_probes.receiver]
}

loki.process "drop_probes" {
  stage.drop {
    expression = ".*\"/(healthz|readyz|metrics)[^\"]*\".*"
  }
  forward_to = [loki.write.local.receiver]
}
```

Format-check, apply safely, and restart Alloy:

```bash
docker run --rm -v /tmp/config.alloy:/c/config.alloy:ro grafana/alloy:v1.18.0 fmt /c/config.alloy >/dev/null && echo SYNTAX-OK
kubectl -n apollo-observability get cm alloy-config -o json \
  | jq --rawfile cfg /tmp/config.alloy '.data["config.alloy"] = $cfg' | kubectl replace -f -
kubectl -n apollo-observability rollout restart daemonset/alloy
kubectl -n apollo-observability rollout status daemonset/alloy --timeout=120s
```

:::caution[Unverified]
`alloy fmt` checks syntax only; it does not prove components are wired correctly. Open the Alloy UI on `:12345` to verify `loki.process.drop_probes` is *Healthy*.
:::

Wait ~5 minutes, then verify: `sum by (service) (count_over_time({namespace="apollo-airlines-apps"} |= "[GIN]" |~ "\"/(healthz|readyz|metrics)" [1m]))` returns `0` (empty), while a new `/api/flights` marker still arrives. Dropping at Alloy saves ingest, storage, and index work; filtering with `!=` at query time saves nothing. Restore with `bash stages/stage6/scripts/signals-lab.sh apply 4 helm` (or your current substage / `apply.sh --mode helm --env dev --skip-build`) and `kubectl -n apollo-observability rollout restart daemonset/alloy`.

### LogQL challenges

Run `bash stages/stage6/scripts/trace-test.sh` and `bash stages/stage6/scripts/slo-lab.sh` once beforehand, then compare line counts with:

```bash
lcount() { curl -sG localhost:13100/loki/api/v1/query_range --data-urlencode "query=$1" \
  --data-urlencode "start=$(date -u -d '15 min ago' +%s)000000000" --data-urlencode 'limit=5000' \
  | jq '[.data.result[].values[]] | length'; }
```

1. **Every warning or error, JSON only:** list all `WARN` and `ERROR` application lines from both Apollo namespaces in the last 15 minutes, skipping `[GIN]` access lines before parsing.
2. **How noisy are the probes?** As a fraction per service over 5 minutes, how much of each Go service's log volume is health-check and `/metrics` access lines? Explain `identity`'s result.
3. **One booking, readable:** for the `request_id` (`stage6-<trace_id>`) from `trace-test.sh`, format every JSON line across services as `<service_extracted> <level>: <message>`.
4. **Top 5 messages:** find the 5 most frequent `message` values in `apollo-airlines-apps` over 15 minutes, and state the cardinality risk on a production cluster.
5. **Prove shipping is live after a break:** after the Stage 6 log outage drill ([Stage 6, Step 5](../stage-6.md#step-5-logs-one-place-all-services-after-pods-are-gone)), explain why a marker sent *during* the outage might or might not appear after recovery.

<details>
<summary>How to check / solution</summary>

1. `{namespace=~"apollo-airlines-(apps|ui)"} != "[GIN]" | json | __error__="" | level=~"WARN|ERROR"`. Without `!= "[GIN]"`, Loki parses every access line before discarding it; without `__error__=""`, malformed JSON lines appear with an error label.
2. Instant query (`/loki/api/v1/query`):
   ```logql
   sum by (service) (count_over_time({namespace="apollo-airlines-apps"} |= "[GIN]" |~ "\"/(healthz|readyz|metrics)" [5m]))
   /
   sum by (service) (count_over_time({namespace="apollo-airlines-apps"} [5m]))
   ```
   `identity` is absent from the numerator because uvicorn runs with `access_log=False`.
3. `{namespace="apollo-airlines-apps"} |= "stage6-<trace_id>" | json | line_format "{{.service_extracted}} {{.level}}: {{.message}}"` (order *Oldest first* in Grafana; `{{.service}}` would print the stream label `booking`, not the JSON field).
4. `topk(5, sum by (message) (count_over_time({namespace="apollo-airlines-apps"} != "[GIN]" | json | __error__="" [15m])))`. Risk: `message` sometimes embeds IDs or error text, creating thousands of series; fine ad hoc, never use it in a recording rule or stream label.
5. Either outcome is possible: `loki.source.kubernetes` stores its tailing position on non-persistent storage, so after restart it may re-read recent logs or start from "now". Evidence of recovery must be a marker sent **after** recovery.

</details>

## Task 4: TraceQL workout

Tempo indexes span and resource attributes. The Go services use the OpenTelemetry semantic conventions in their pinned `otelgin` version. Server spans carry `http.route`, `http.request.method` and `http.response.status_code`. Booking's outbound calls are client spans named `HTTP GET http://flight:8081/...`.

Run `bash stages/stage6/scripts/slo-lab.sh` first, so that there are failed bookings to find.

| # | Question | TraceQL |
|---|---|---|
| 1 | Recent booking traces | `{ resource.service.name = "booking" }` |
| 2 | Bookings that returned 5xx | `{ resource.service.name = "booking" && span.http.response.status_code >= 500 }` |
| 3 | Spans with error status | `{ status = error }` |
| 4 | Slow spans | `{ duration > 200ms }` |
| 5 | Booking traces that reached flight | `{ resource.service.name = "booking" } >> { resource.service.name = "flight" }` |

```bash
curl -sG localhost:13200/api/search --data-urlencode 'q={ resource.service.name = "booking" && span.http.response.status_code >= 500 }' \
  | jq -r '.traces[:3][] | "\(.traceID) \(.rootTraceName) \(.durationMs)ms"'
```

Expected after `slo-lab.sh`: `POST /api/bookings` traces lasting a few milliseconds each.

- **Discover attributes and fetch a full trace from the API:**
  ```bash
  curl -s localhost:13200/api/search/tags | jq -c '.tagNames'
  curl -s localhost:13200/api/search/tag/service.name/values | jq -c '.tagValues'
  curl -s "localhost:13200/api/traces/$TRACE_ID" | jq '[.batches[].resource.attributes[] | select(.key=="service.name").value.stringValue] | unique'
  ```
- **During the Flight outage,** booking's server span returns 502 and has error status. The client span to flight has **no** error status. It carries an `exception` event and no `http.response.status_code`, because the connection failed before any response arrived ([`booking/main.go` `callService`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/code/booking/main.go)). Query 5 shows no flight spans for those traces at all, because flight never received the request.
- **Retention:** Tempo keeps blocks for `48h` (`compactor.compaction.block_retention`). Older trace IDs return 404 from `/api/traces/<id>`, and traces older than your Explore range do not appear in `/api/search`.
- **Service graph:** the Tempo datasource sets `serviceMap`, but Tempo in Stage 6 has no metrics generator, so the **Service Graph** tab stays empty.

### TraceQL challenges

```bash
tq() { curl -sG localhost:13200/api/search --data-urlencode "q=$1" --data-urlencode 'limit=50' \
  | jq -r '.traces[] | "\(.traceID) \(.rootTraceName) \(.durationMs)ms"' | sort; }
```

:::caution[Unverified]
Span names (`rootTraceName`) and HTTP attribute keys depend on the `otelgin`/`opentelemetry-instrumentation` versions in each service. Confirm them with `/api/search/tags` and one fetched trace before trusting an empty filter.
:::

1. **Only real bookings:** return booking-creation traces (`POST /api/bookings`) with no probes, `/metrics`, or `GET /api/bookings/my`.
2. **Where did the time go?** Find booking traces whose **flight** server span took longer than 20 ms (lower the threshold if needed on an idle cluster), then identify the dominating span in the waterfall.
3. **The 502 and its cause:** after `slo-lab.sh`, isolate failed booking traces with TraceQL and find the underlying error message.
4. **Async work after the response:** find a booking trace where `notification` ends *after* the root span (run `trace-test.sh` a few times if needed) and explain the Go construct that keeps it in the same trace.

<details>
<summary>How to check / solution</summary>

1. `{ resource.service.name = "booking" && kind = server && span.http.request.method = "POST" && span.http.route = "/api/bookings" }` (older instrumentation uses `http.method` / `http.target`).
2. `{ resource.service.name = "booking" && kind = server } >> { resource.service.name = "flight" && kind = server && duration > 20ms }` (`>>` means "has a descendant that matches"). Compare the `HTTP PATCH http://flight:8081/...` client span with its child flight server span to separate network/queueing from flight's own work.
3. `{ resource.service.name = "booking" && kind = server && status = error }`. The root span has `http.response.status_code = 502`; its client span to `flight` is not `status = error` because `callService` calls `RecordError` without `SetStatus`. Check that client span's **Events** tab for the connection/endpoint error.
4. Booking calls `/api/notify` in a goroutine (`go callService(context.WithoutCancel(c.Request.Context()), ...)` in `booking/main.go`). `WithoutCancel` drops HTTP cancellation while preserving the span context so `notification` stays attached to the booking trace even when it finishes after the `201` response.

</details>

## Task 5: Metric → trace → log for one failed booking

1. **Metric (when):** in Grafana Explore with the Prometheus datasource, graph `sum by (status) (rate(http_requests_total{service="booking",path="/api/bookings"}[1m]))`. Note the window in which `502` appears.
2. **Trace (where):** click **Split**, pick Tempo, use **Search** with service `booking` and status `error`. Keep the time range of step 1. Open one trace: the root span is `POST /api/bookings` with status 502, and the client span to flight carries an exception event.
3. **Log (what was said):** on the root span click **Logs for this span**. Expect **no** booking log line for the 502. The handler returns `Flight service unavailable` without logging, so the trace is the evidence. For a successful booking the same click shows `Booking created` from booking and `Seats updated` from flight.
4. **Reverse direction:** in Loki, run `{service="booking"} |= "Booking created" | json`, expand a line, and click **View trace**.

Without exemplars, the step from metric to trace relies on the shared time window. Stage 6 does not enable exemplars.

## Break and fix

:::caution[Unverified]
These Collector instrumentation and blind-incident drills were written from the Stage 6 chart, `booking/main.go`, and `fault-drill.sh` and have not yet been captured from a live run.
:::

All drills are reversible and end with restoring the chart config or running `fault-drill.sh --restore`.

1. **Prove delivery across every Collector Pod.** Port-forward `:8888` on **each** Collector Pod in turn, record `otelcol_receiver_accepted_spans` and `otelcol_exporter_sent_spans`, run `trace-test.sh`, and re-read. Explain why one Pod's counters may stay flat.
2. **See spans in the Collector's own logs.** In `/tmp/relay.yaml`, set `debug: verbosity: detailed` and add `debug` to `traces.exporters`. Restart `ds/otel-collector`, run `trace-test.sh`, find the `flight` seat-reservation client span in the logs (`grep -A3 'HTTP PATCH http://flight'`), then restore.
3. **Add your own span.** Wrap `booking`'s seat-reservation `callService` in `stages/stage6/code/booking/main.go` with a `reserve-seat` span carrying `flight.id` and a `seat.reserved` event, rebuild/load with `stages/stage6/scripts/build-images.sh`, restart `deploy/booking`, verify `{ name = "reserve-seat" }` in Tempo, then revert `booking/main.go` and rebuild.
4. **Collector endpoint blind fault.** Run `bash stages/stage6/scripts/fault-drill.sh --inject-id otel-collector-endpoint --context "$KUBE_CONTEXT"` without reading the script. Identify the broken object and field using only status, logs, and self-metrics, then verify and restore with `fault-drill.sh`.
5. **Stage 6 capstone blind incident.** On a Stage 6 install (Stage 7 has no `fault-drill.sh`), ask a partner to break one thing, or run `bash stages/stage6/scripts/fault-drill.sh --inject --context "$KUBE_CONTEXT"` without reading the ID. Using **only** Grafana (metrics, traces, logs), record in `learner-work/EVIDENCE_TEMPLATE.md` when it started, which hop is affected, the evidence line or span (or absence of traces/logs), and the object and field to fix. Fix it, verify with `bash stages/stage6/scripts/fault-drill.sh --verify --context "$KUBE_CONTEXT"`, and finish with `--restore`.

<details>
<summary>How to check / solution</summary>

1. Summed across all Collector Pods, `receiver_accepted_spans` and `exporter_sent_spans` rise by roughly the same non-zero amount while `send_failed` stays flat. One Pod can stay flat because `Service/otel-collector` balances connections, and long-lived gRPC connections stick to one Pod.
2. `kubectl -n apollo-observability logs -l app.kubernetes.io/name=otel-collector --tail=-1 | grep -A3 'HTTP PATCH http://flight'` prints `Name`, `Trace ID`, `Kind: Client`, and attributes (`http.response.status_code`). Never leave `verbosity: detailed` enabled in production.
3. In `booking/main.go`, import `go.opentelemetry.io/otel/attribute`, start `ctx, span := otel.Tracer("booking-service").Start(c.Request.Context(), "reserve-seat")`, call `span.SetAttributes(attribute.String("flight.id", req.FlightID))`, pass `ctx` into `callService`, call `span.AddEvent("seat.reserved")`, and `span.End()`. `flight.id` is safe on a span (cost per trace) whereas as a Prometheus label it would explode series cardinality.
4. Bookings still succeed and Collector Pods stay `Ready`, while Collector logs show export retries to an unexpected address and `otelcol_exporter_send_failed_spans` climbs: `otlp/tempo` endpoint in `ConfigMap/otel-collector-config`. Confirm with `fault-drill.sh --verify`, restore with `fault-drill.sh --restore`, and check `trace-test.sh`.
5. `bash stages/stage6/scripts/fault-drill.sh --verify --context "$KUBE_CONTEXT"` passes only after the underlying fault is fixed; `--restore` resets any remaining state. A strong diagnosis cites a timestamped metric shift, a trace ID (or absence of new traces), and either a log line or why no log line exists.

</details>

## If it fails

| You see | Likely cause | First command |
|---|---|---|
| `accepted_spans` flat, bookings work | Apps' OTLP exporters still reconnecting, or the endpoint env is wrong | Run `trace-test.sh` again; `kubectl get deploy booking -n apollo-airlines-apps -o yaml \| grep -A1 OTEL_EXPORTER` |
| `send_failed_spans` rising | Collector cannot reach `tempo:4317` | `kubectl logs ds/otel-collector -n apollo-observability --tail=20` |
| Collector crash-loops after an edit | Invalid YAML or component referenced in pipeline but undefined | `kubectl logs ds/otel-collector -n apollo-observability --previous \| tail -5` |
| `OOMKilled` Collector | `memory_limiter` too loose for the `256Mi` limit, or traffic spike | `kubectl describe pod -n apollo-observability -l app.kubernetes.io/name=otel-collector`; check `receiver_refused_spans` |
| Trace found but missing a service | That hop did not pass `traceparent` on | Check its outbound request uses the incoming context |
| Tempo `/api/traces/<id>` returns 404 | Not flushed yet (`trace_idle_period: 10s`) or older than `48h` | `curl -s localhost:13200/ready` |
| Tempo `CrashLoopBackOff` after an edit | Field invalid for Tempo `2.3.1` | `kubectl logs deploy/tempo -n apollo-observability --previous` |
| Service Graph empty in Grafana | `metrics_generator` not enabled in Stage 6 | Expected in Stage 6 |
| Loki query returns nothing | Wrong stream label (`app` instead of `service`), namespace excluded by Alloy's keep regex, or time range | `curl -s localhost:13100/loki/api/v1/label/service/values` |
| `query_range` errors on time | Passed seconds instead of nanoseconds or RFC3339 | `start=$(date -u -d '15 min ago' +%s)000000000` |
| Old logs present, new ones missing | Alloy not running on that node, or `loki.write` failing | `kubectl get ds alloy -n apollo-observability`; Alloy UI on `:12345`; `kubectl logs ds/alloy -n apollo-observability --tail=30` |
| Alloy logs show `403 Forbidden` on `pods/log` | RBAC: `ClusterRole/apollo-observability` lost `pods/log` permission | `kubectl auth can-i get pods/log -n apollo-airlines-apps --as=system:serviceaccount:apollo-observability:observability-stack` |
| Loki Pod restarting, disk full | Retention not enforced; `1Gi` PVC full | `kubectl exec -n apollo-observability deploy/loki -- df -h /var/loki` |
| `\| json` drops lines | Lines that are not JSON (NGINX or `[GIN]`) | Add `\| __error__=""`, filter `!= "[GIN]"`, or remove `\| json` |

## Check yourself

<details>
<summary>Bookings succeed, no new traces appear, and <code>otelcol_receiver_accepted_spans</code> keeps rising. Where is the fault?</summary>

Between the Collector and Tempo: the export. Check `otelcol_exporter_send_failed_spans` and the Collector logs.
</details>

<details>
<summary>Why is <code>trace_id</code> searched with <code>|=</code> or <code>| json</code> and never used as a stream label?</summary>

Every distinct label value creates a new stream and a new index entry. A trace ID is unique per request, so as a label it would bloat the index. A line filter scans compressed chunks cheaply instead.
</details>

<details>
<summary>Why does tail sampling not work with Stage 6's Collector layout?</summary>

The decision needs all spans of one trace in one Collector. Here spans reach any Pod of the DaemonSet through a ClusterIP Service. You would need a routing layer, such as the `loadbalancing` exporter keyed on trace ID, in front of the sampling Collectors.
</details>

<details>
<summary>A failed booking (502) has a trace but no log line. Is the log pipeline broken?</summary>

Not necessarily. That code path returns without logging. Send a marker request and confirm that it arrives, before you blame Alloy or Loki.
</details>
