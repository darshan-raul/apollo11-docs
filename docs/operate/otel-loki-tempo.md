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

The Collector exports metrics about itself on port `8888` inside the Pod. No Service exposes that port, so port-forward a Pod:

```bash
POD=$(kubectl get pod -n apollo-observability -l app.kubernetes.io/name=otel-collector -o name | head -1)
kubectl port-forward -n apollo-observability "$POD" 18888:8888 >/dev/null 2>&1 &
curl -s localhost:18888/metrics | grep -E '^otelcol_(receiver_accepted|receiver_refused|exporter_sent|exporter_send_failed)_spans' 
```

Expected (numbers differ; one line per receiver or exporter):

```text
otelcol_receiver_accepted_spans{receiver="otlp",transport="grpc",...} 42
otelcol_receiver_refused_spans{receiver="otlp",transport="grpc",...} 0
otelcol_exporter_sent_spans{exporter="otlp/tempo",...} 42
otelcol_exporter_send_failed_spans{exporter="otlp/tempo",...} 0
```

- **Only one Pod's numbers:** the Collector is a DaemonSet behind a normal ClusterIP Service, so the apps' spans are spread over every node's Collector Pod. Repeat the command for each Pod, or add up the values.
- **Read the pair:** `accepted` rising while `sent` stays flat means the exporter is failing. `accepted` flat means the apps are not sending, for example because their exporters are still reconnecting after the Collector arrived.

Now repeat the exporter break from [SIGNALS.md](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/SIGNALS.md#exact-signal-failure-commands): point `otlp/tempo` at port `1` and restart the DaemonSet. Run `trace-test.sh` (it fails) and read the metrics again:

```text
otelcol_exporter_send_failed_spans{exporter="otlp/tempo",...} 18      # rising
otelcol_exporter_sent_spans{exporter="otlp/tempo",...} 0
```

The Collector logs show `Exporting failed` lines with `connection refused`. Restore it with the SIGNALS.md recovery commands.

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

Apply, restart and test. The Collector reads its config only at startup:

```bash
kubectl create cm otel-collector-config -n apollo-observability --from-file=relay.yaml=/tmp/relay.yaml \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl rollout restart ds/otel-collector -n apollo-observability
kubectl rollout status ds/otel-collector -n apollo-observability --timeout=120s
bash stages/stage6/scripts/trace-test.sh
curl -sG localhost:13200/api/search --data-urlencode 'q={ resource.deployment.environment = "dev" }' \
  | jq -r '.traces[:3][] | "\(.traceID) \(.rootServiceName) \(.rootTraceName)"'
```

Expected: at least one booking trace, for example `4bf9... booking POST /api/bookings`.

- **If the Collector Pods crash-loop,** the config is invalid. `kubectl logs ds/otel-collector -n apollo-observability --previous` names the bad key.
- **Undo:** run `signals-lab.sh apply <current> helm` (or `helm upgrade`), then restart the DaemonSet again.
- **Other processors worth knowing:** `attributes` (delete or hash a span attribute, for example to redact personal data), `filter` (drop `/healthz` spans), and `tail_sampling` (keep only error or slow traces). Tail sampling needs every span of a trace on the **same** Collector. A DaemonSet behind a ClusterIP Service does not give you that.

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

**Storage check:** `kubectl exec -n apollo-observability deploy/loki -- df -h /var/loki`. The chart sets `retention_period: 168h`, but it does not turn on the compactor's retention (`compactor.retention_enabled`). Loki 2.9 therefore **never deletes old chunks**, and the `1Gi` claim slowly fills. Watch this on any long-lived lab cluster.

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

- **During the Flight outage,** booking's server span returns 502 and has error status. The client span to flight has **no** error status. It carries an `exception` event and no `http.response.status_code`, because the connection failed before any response arrived ([`booking/main.go` `callService`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/code/booking/main.go)). Query 5 shows no flight spans for those traces at all, because flight never received the request.
- **Retention:** Tempo keeps blocks for `48h` (`compactor.compaction.block_retention`). Older trace IDs return 404.
- **Service graph:** the Tempo datasource sets `serviceMap`, but Tempo in Stage 6 has no metrics generator, so the **Service Graph** tab stays empty.

## Task 5: Metric → trace → log for one failed booking

1. **Metric (when):** in Grafana Explore with the Prometheus datasource, graph `sum by (status) (rate(http_requests_total{service="booking",path="/api/bookings"}[1m]))`. Note the window in which `502` appears.
2. **Trace (where):** click **Split**, pick Tempo, use **Search** with service `booking` and status `error`. Keep the time range of step 1. Open one trace: the root span is `POST /api/bookings` with status 502, and the client span to flight carries an exception event.
3. **Log (what was said):** on the root span click **Logs for this span**. Expect **no** booking log line for the 502. The handler returns `Flight service unavailable` without logging, so the trace is the evidence. For a successful booking the same click shows `Booking created` from booking and `Seats updated` from flight.
4. **Reverse direction:** in Loki, run `{service="booking"} |= "Booking created" | json`, expand a line, and click **View trace**.

Without exemplars, the step from metric to trace relies on the shared time window. Stage 6 does not enable exemplars.

## If it fails

| You see | Likely cause | First command |
|---|---|---|
| `accepted_spans` flat, bookings work | Apps' OTLP exporters still reconnecting, or the endpoint env is wrong | Run `trace-test.sh` again; `kubectl get deploy booking -n apollo-airlines-apps -o yaml \| grep -A1 OTEL_EXPORTER` |
| `send_failed_spans` rising | Collector cannot reach `tempo:4317` | `kubectl logs ds/otel-collector -n apollo-observability --tail=20` |
| Collector crash-loops after an edit | Invalid config | `kubectl logs ds/otel-collector -n apollo-observability --previous` |
| Trace found but missing a service | That hop did not pass `traceparent` on | Check its outbound request uses the incoming context |
| Tempo `/api/traces/<id>` returns 404 | Not flushed yet (allow about 10s) or older than 48h | `curl -s localhost:13200/ready` |
| Loki query returns nothing | Wrong stream label (`app` instead of `service`), the namespace is excluded by Alloy's regex, or the time range | `curl -s localhost:13100/loki/api/v1/label/service/values` |
| Old logs present, new ones missing | Alloy not running on that node, or `pods/log` RBAC | `kubectl get ds alloy -n apollo-observability`; Alloy UI on port `12345` |
| `\| json` drops lines | Lines that are not JSON (NGINX) | Add `\| __error__=""` or remove `\| json` |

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
