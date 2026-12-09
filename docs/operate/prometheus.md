---
title: "Operate Prometheus in Apollo's Stage 6 stack"
description: "Task runbook for the Operator-managed Prometheus in apollo-observability: check health and config, write PromQL against Apollo's real metrics, add a scrape target, debug no-data and target-down failures, fix a cardinality leak, find deployed versions, change config through the Operator, and compare with kube-prometheus-stack."
---

# Operate Prometheus

*Runbook · Stage 6 metrics (`Prometheus/apollo`, `sts/prometheus-apollo`, five app ServiceMonitors)*

The [Stage 6 walkthrough](../stage-6.md) installs Prometheus and shows that it scrapes the five backends. This page covers the work an operator does after that: adding a target, writing and debugging queries, and changing the server's configuration. Every task uses the real Stage 6 object names. The concepts are in [Discovery and collection](../learn/observability/discovery-and-collection.md) and [Queries, alerts and objectives](../learn/observability/queries-alerts-and-objectives.md).

**You will be able to:**

- Check Prometheus health, its generated config and its last reload, from the UI and the HTTP API.
- Write PromQL against Apollo's real metrics and predict the shape of each answer.
- Scrape a service that is not monitored yet by writing your own ServiceMonitor.
- Find out why a target is missing, down, or returns no data.
- Find and contain a real label-cardinality leak in the `identity` service.
- Report the deployed versions and change retention through the Operator.
- Explain what kube-prometheus-stack would add to this setup.

:::caution[Unverified]
The commands on this page were written against the Stage 6 chart, code and scripts at the pinned commit. They have not yet been run on a live cluster. Expected output is abbreviated. Metric names for Loki, Tempo, Alertmanager and Grafana come from those projects' documentation for the pinned versions. Confirm each one with the `grep` step before you write a query.
:::

## Before you start

- **Cluster:** `kind-apollo11` with Stage 6 installed, either through the ordered path (`signals-lab.sh apply 1` or later, see [Stage 6, Step 2](../stage-6.md#step-2-metrics-let-prometheus-find-and-scrape-the-apps)) or through `apply.sh --mode helm --env dev`. Task 3 needs substage 4 or later, so that Loki exists.
- **Run commands from:** the `Apollo11` repo root, with `export KUBE_CONTEXT=kind-apollo11`.
- **Work folder:** put your own manifests in `learner-work/stage6/work/live/`. The `work/` folder is git-ignored.

Start a port-forward and define a query helper that you will use throughout:

```bash
mkdir -p learner-work/stage6/work/live
kubectl port-forward -n apollo-observability svc/prometheus 19090:9090 >/dev/null 2>&1 &
Q() { curl -sG localhost:19090/api/v1/query --data-urlencode "query=$1" | jq -c '.data.result[] | {m: .metric, v: .value[1]}'; }
```

Start a traffic Pod in the apps namespace. Later tasks reuse it:

```bash
kubectl run load -n apollo-airlines-apps --image=curlimages/curl:8.10.1 --restart=Never --command -- sleep 3600
kubectl wait -n apollo-airlines-apps --for=condition=Ready pod/load --timeout=60s
kubectl exec -n apollo-airlines-apps load -- sh -c 'for i in $(seq 1 30); do curl -s -o /dev/null http://flight:8081/api/flights; curl -s -o /dev/null "http://search:8083/api/search?origin=JFK"; done'
```

## Task 1: Check health, config and the last reload

```bash
curl -s localhost:19090/-/ready
curl -s localhost:19090/api/v1/targets | jq -r '.data.activeTargets[] | "\(.scrapePool)\t\(.labels.job)\t\(.health)\t\(.lastError)"' | sort
curl -s localhost:19090/api/v1/targets | jq '.data.activeTargets[] | select(.labels.job=="search") | .labels'
curl -s localhost:19090/api/v1/status/config | jq -r .data.yaml | grep 'job_name:'
curl -s localhost:19090/metrics | grep -E '^prometheus_config_last_reload_(successful|success_timestamp_seconds)'
curl -s localhost:19090/api/v1/status/tsdb | jq '{series: .data.headStats.numSeries, top: [.data.seriesCountByMetricName[:3][] | "\(.name)=\(.value)"]}'
kubectl -n apollo-observability logs deploy/prometheus-operator --tail=20 | grep -iE 'error|invalid|reject' || echo "no operator errors"
Q 'sort_desc(scrape_samples_scraped)'
Q 'max by (job) (scrape_duration_seconds)'
```

Expected:

```text
Prometheus Server is Ready.
probe/apollo-observability/blackbox-internal	probe/apollo-observability/blackbox-internal	up
serviceMonitor/apollo-observability/booking/0	booking	up
serviceMonitor/apollo-observability/flight/0	flight	up
...
- job_name: serviceMonitor/apollo-observability/booking/0
- job_name: serviceMonitor/apollo-observability/flight/0
...
- job_name: probe/apollo-observability/blackbox-internal
prometheus_config_last_reload_successful 1
prometheus_config_last_reload_success_timestamp_seconds 1.7e+09
{"series":1500,"top":["http_request_duration_ms_bucket=...","go_gc_duration_seconds=...", "..."]}
```

- **Scrape pool and target labels:** each monitor endpoint creates a scrape pool named `serviceMonitor/<namespace>/<name>/<endpoint-index>`. Every app ServiceMonitor sets `jobLabel: app`, so `job` is taken from the Service's `app` label (`booking`) rather than the Service name. They also set `honorLabels: true`, so on a clash the app's own `service` label wins over the target label rather than being renamed to `exported_service` ([`identity-sm.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/helm/apollo11/templates/observability/servicemonitors/identity-sm.yaml)). On a shared platform `honorLabels` is normally off because it lets a tenant's exporter overwrite your `namespace` or `job`.

  | Target label | Set by | Example |
  |---|---|---|
  | `job` | `jobLabel: app` | `search` |
  | `namespace`, `service`, `pod`, `container`, `endpoint` | Operator relabeling of `__meta_kubernetes_*` | `apollo-airlines-apps`, `search`, `search-7c…`, `search`, `http` |
  | `instance` | `__address__` (Pod IP:port) | `10.244.1.12:8083` |

- **Scrape cost:** `scrape_samples_scraped` per target is the first place a cardinality explosion shows up.
- **Why `prometheus_config_*` comes from `/metrics`, not a query:** this Prometheus does not scrape itself. Its own metrics are not in the TSDB until you add that target in Task 3.
- **The same views in the UI** at `http://localhost:19090`. Prometheus 3 renamed the 2.x menu items.

  | Prometheus 3 menu | Prometheus 2.x name | What to read |
  |---|---|---|
  | Query (Table / Graph / Explain) | Graph | PromQL results (`/api/v1/query`, `/api/v1/query_range`) |
  | Status → Target health | Status → Targets | State, last scrape, scrape duration, error per target (`/api/v1/targets`) |
  | Status → Service discovery | Status → Service Discovery | Discovered labels before relabeling; **dropped** targets (`/api/v1/targets?state=dropped`) |
  | Alerts | Alerts | Inactive / Pending / Firing per rule (`/api/v1/alerts`) |
  | Status → Rule health | Rules | Evaluation time and errors per rule (`/api/v1/rules`) |
  | Status → Configuration | Status → Configuration | The `prometheus.yml` the Operator generated (`/api/v1/status/config`) |
  | Status → TSDB status | Status → TSDB Status | Head series and top label-value pairs (`/api/v1/status/tsdb`) |
  | Status → Alertmanager discovery | Status → Alertmanager Discovery | Which Alertmanager Prometheus sends to (`/api/v1/alertmanagers`) |
  | Status → Runtime & build information | Status → Runtime & Build Information | Version, retention, storage |

## Task 2: PromQL workout on Apollo's metrics

Write each query yourself first, then compare it with the answer. Every backend exports `http_requests_total{service,method,path,status}` and the histogram `http_request_duration_ms_bucket{service,method,path,le}`, with buckets from 1 to 5000 ms. Kubelet probes call `/healthz/live` and `/healthz/ready` every few seconds, so every service always has *some* traffic.

| # | Question | Shape of the answer |
|---|---|---|
| 1 | Requests per second per service | 5 series, one per `service`; each value greater than 0 because of probes |
| 2 | The same, excluding health checks | `flight` and `search` well above 0 after the load loop; others close to 0 |
| 3 | Top 3 routes by rate | 3 series labelled `service` and `path`, for example `flight /api/flights` |
| 4 | 5xx ratio per service | 0 everywhere, or no result if nothing has failed yet. Booking is near 1 during `slo-lab.sh` |
| 5 | p95 latency per service, in ms | 5 series; small numbers for health-check-dominated services |
| 6 | Bookings created in the last hour | One label-less value; fractional (for example `2.0000x`) because `increase()` extrapolates |
| 7 | Number of targets up | `5` |
| 8 | Open DB connections in booking | One gauge series, `db_connections_active`, usually 1–5 |

<details>
<summary>Answers</summary>

```bash
Q 'sum by (service) (rate(http_requests_total[2m]))'                                                   # 1
Q 'sum by (service) (rate(http_requests_total{path!~"/healthz.*|/readyz"}[2m]))'                         # 2
Q 'topk(3, sum by (service, path) (rate(http_requests_total{path!~"/healthz.*|/readyz"}[5m])))'          # 3
Q 'sum by (service) (rate(http_requests_total{status=~"5.."}[5m])) / sum by (service) (rate(http_requests_total[5m]))'   # 4
Q 'histogram_quantile(0.95, sum by (le, service) (rate(http_request_duration_ms_bucket[5m])))'           # 5
Q 'sum(increase(http_requests_total{service="booking",method="POST",path="/api/bookings",status="201"}[1h]))'   # 6
Q 'count(up{namespace=~"apollo-airlines-(.*-)?apps"} == 1)'                                              # 7
Q 'db_connections_active'                                                                                # 8
```

- **(4)** `rate()` of a status that never happened has no series, so the division has nothing to divide. "No result" means no 5xx, not a broken query.
- **(5)** Remove `le` from `sum by (le, service)` and the result becomes empty, because `histogram_quantile` needs the bucket boundaries.
- **(6)** If no booking was made in the hour, the result is empty, not 0. Add `or vector(0)` when a dashboard needs a zero.

</details>

Then run each of these and explain the result before you read the note:

```bash
Q 'rate(http_requests_total{service="search"}[30s])'        # often empty: 30s holds at most one 30s-interval sample
Q 'http_requests_total{service="identity-service"}'         # empty: the metric label is "identity"; "identity-service" is only in the JSON logs
Q 'histogram_quantile(0.95, sum by (le) (rate(http_request_duration_ms_bucket{service="booking",path="/api/bookings",method="POST"}[5m])))'   # NaN when no booking was created in 5m
```

### Nine-question PromQL workout

Quick reference (full explanation in [Queries, alerts and objectives](../learn/observability/queries-alerts-and-objectives.md)):

| Need | Shape |
|---|---|
| Per-second rate of a counter | `rate(x_total[2m])` (window ≥ 2× scrape interval: scrapes are every 30s) |
| Count over a window | `increase(x_total[1h])` (extrapolated, may be fractional) |
| Aggregate, keep some labels | `sum by (service) (...)` / `sum without (pod, instance) (...)` |
| Percentile from a histogram | `histogram_quantile(0.95, sum by (le, ...) (rate(x_bucket[5m])))` |
| Ratio that is empty at zero traffic | `(bad or vector(0)) / total and total > 0` |
| Missing series | `absent(x)`, `absent_over_time(x[10m])` |
| Compare with the past | `... offset 10m` |

Generate real booking and search traffic first so answers are non-empty:

```bash
kubectl -n apollo-airlines-apps exec deploy/booking -- sh -c \
  'for i in $(seq 1 60); do wget -qO- "http://search:8083/api/search?origin=BOM&destination=SIN&date=2026-12-24" >/dev/null 2>&1; done'
bash stages/stage6/scripts/trace-test.sh     # one real booking + cancel
```

Write each query, run it in `/query` (or with `Q '...'`), then open the answer.

1. Requests per second for each route of `search`, top three only.
2. How many bookings were **created** (2xx on `POST /api/bookings`) in the last hour?
3. p99 latency per service; then p99 for booking per route.
4. Fraction of booking requests that finished within 250 ms (a latency SLI).
5. 5xx error ratio per service that returns *nothing* for a service with no traffic.
6. Which three metric names hold the most series?
7. One expression that is `1` when search's target is missing.
8. Search's request rate now versus 10 minutes ago, as a ratio.
9. Why does `rate(http_requests_total[15s])` return nothing here?

<details>
<summary>Answers (9-question PromQL workout)</summary>

1. `topk(3, sum by (path) (rate(http_requests_total{service="search"}[2m])))`. Expect `/api/search` plus the kubelet probe paths (`/healthz...`): every route except `/metrics` is counted, including probes.
2. `sum(increase(http_requests_total{service="booking",method="POST",path="/api/bookings",status=~"2.."}[1h]))`. A fractional result (for example `1.03`) is `increase()` extrapolating to the window edges, not a half booking.
3. `histogram_quantile(0.99, sum by (le, service) (rate(http_request_duration_ms_bucket[5m])))`, then `histogram_quantile(0.99, sum by (le, path) (rate(http_request_duration_ms_bucket{service="booking"}[5m])))`. Dropping `le` from `by` breaks it; the result can only be as precise as the bucket bounds (…, 250, 500, …).
4. `sum(rate(http_request_duration_ms_bucket{service="booking",le="250"}[5m])) / sum(rate(http_request_duration_ms_count{service="booking"}[5m]))`. Uses a bucket boundary directly: exact, no interpolation.
5. `(sum by (service) (rate(http_requests_total{status=~"5.."}[5m])) or sum by (service) (rate(http_requests_total[5m])) * 0) / sum by (service) (rate(http_requests_total[5m])) and sum by (service) (rate(http_requests_total[5m])) > 0`. The `* 0` term gives a `0` for services that have traffic but no 5xx; `and ... > 0` removes services with no traffic. A plain `/` would silently drop services with zero errors.
6. `topk(3, count by (__name__) ({__name__=~".+"}))`, or `jq '.data.seriesCountByMetricName[:3]'` on `/api/v1/status/tsdb`. Expect `_bucket` series at the top.
7. `absent(up{job="search"})`. Verify it with Break B in Task 4 below.
8. `sum(rate(http_requests_total{service="search"}[5m])) / sum(rate(http_requests_total{service="search"}[5m] offset 10m))`.
9. With 30s scrapes, a 15s window usually holds zero or one sample; `rate()` needs two. Use `[2m]`, or `$__rate_interval` in Grafana.

</details>

## Task 3: Scrape a service that is not monitored yet

Today only the five apps and one Probe are scraped. Prometheus, Alertmanager, Grafana, Loki and Tempo all expose `/metrics`, but nobody collects them. Each of their Services already carries `app.kubernetes.io/name: <component>` and a port named `http`:

```bash
kubectl get svc -n apollo-observability -L app.kubernetes.io/name
kubectl get svc loki -n apollo-observability -o jsonpath='{.spec.ports[*].name}{"\n"}'     # http grpc
```

**Your task:** write `learner-work/stage6/work/live/observability-sm.yaml`. It should be a single ServiceMonitor that scrapes `prometheus`, `alertmanager`, `grafana`, `loki` and `tempo`, with `job` set to the component name. Check your work against the contract in [Discovery and collection](../learn/observability/discovery-and-collection.md#mandatory-prometheusapollo-discovery-contract) before you look at the answer.

<details>
<summary>Reference answer</summary>

```yaml
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: observability-stack
  namespace: apollo-observability                     # the only namespace Prometheus/apollo reads monitors from
  labels:
    app.kubernetes.io/part-of: apollo-airlines        # matched by serviceMonitorSelector
spec:
  jobLabel: app.kubernetes.io/name                    # job = loki, tempo, ...
  selector:
    matchExpressions:
      - key: app.kubernetes.io/name
        operator: In
        values: [prometheus, alertmanager, grafana, loki, tempo]
  namespaceSelector:
    matchNames: [apollo-observability]
  endpoints:
    - port: http                                      # the Service port NAME, as a string
      path: /metrics
      interval: 30s
```

</details>

Apply it and follow the change through each stage:

```bash
kubectl apply -f learner-work/stage6/work/live/observability-sm.yaml
kubectl logs -n apollo-observability sts/prometheus-apollo -c config-reloader --tail=5      # a reload line after the apply
sleep 60
curl -s localhost:19090/api/v1/targets | jq -r '.data.activeTargets[] | select(.scrapePool | test("observability-stack")) | "\(.labels.job) \(.health)"'
Q 'up{job=~"loki|tempo|grafana|alertmanager|prometheus"}'
```

Expected:

```text
alertmanager up
grafana up
loki up
prometheus up
tempo up
```

Before you query a component's own metrics, look up their real names:

```bash
kubectl port-forward -n apollo-observability svc/loki 13100:3100 >/dev/null 2>&1 &
curl -s localhost:13100/metrics | grep -E '^loki_distributor_lines_received_total' | head -3
Q 'sum(rate(loki_distributor_lines_received_total[2m]))'                 # log lines/s arriving from Alloy
Q 'sum(rate(tempo_distributor_spans_received_total[5m]))'                # spans/s (0 until trace-test.sh runs)
Q 'sum by (integration) (increase(alertmanager_notifications_total[1h]))'
Q 'prometheus_config_last_reload_successful'                             # now in the TSDB, because Prometheus scrapes itself
```

- **What happened:** the Operator added a scrape job to the `prometheus-apollo` Secret. The `config-reloader` sidecar saw the change and called `/-/reload`. Prometheus discovered the endpoints of the matching Services and began scraping.
- **Keep it:** this monitor makes the debugging tasks in [the OTel, Loki and Tempo runbook](./otel-loki-tempo.md) easier. Delete it with `kubectl delete -f` when you are done. Re-running `signals-lab.sh` does not remove it.

### Relabeling before and after the scrape

Relabeling rewrites labels with rules of the form *source labels → regex → action → target label*:

| Field in a ServiceMonitor endpoint | Runs | Sees | Use for |
|---|---|---|---|
| `relabelings` | Before the scrape, once per target | `__meta_kubernetes_*`, `__address__`, target labels | Add/rename target labels, drop targets |
| `metricRelabelings` | After the scrape, per sample, before storage | Metric name (`__name__`) and exported labels | Drop expensive metrics or labels |

Test both on a single-target monitor (for example an `alertmanager-self` ServiceMonitor selecting `app.kubernetes.io/name: alertmanager`):

```yaml
  endpoints:
    - port: http
      path: /metrics
      interval: 30s
      relabelings:
        - sourceLabels: [__meta_kubernetes_pod_node_name]
          targetLabel: node                      # new target label on every series
      metricRelabelings:
        - sourceLabels: [__name__]
          regex: 'go_gc_.*'
          action: drop                           # never stored
```

```bash
Q 'count by (node) (up{job="alertmanager"})'                 # one entry, labelled with the kind node name
Q 'count({job="alertmanager", __name__=~"go_gc_.*"})'        # [] once old samples go stale
```

- `/service-discovery` shows the discovered `__meta_kubernetes_pod_node_name` on the left and the resulting `node` label on the right.
- A `relabelings` rule with `action: keep` / `drop` on a `__meta_*` label is how you *exclude* targets; they appear as dropped in service discovery.

## Task 4: Debug a missing target, a down target and a label mismatch

Break your **own** monitor from Task 3, one fault at a time. Restore it with `kubectl apply -f learner-work/stage6/work/live/observability-sm.yaml` after each fault.

| Fault you introduce | What you see | Where the evidence is |
|---|---|---|
| Delete the `app.kubernetes.io/part-of` label | The job disappears from the config and from the targets. `kubectl apply` reports no error | `curl -s localhost:19090/api/v1/status/config \| jq -r .data.yaml \| grep observability-stack` is empty |
| `port: metrics` (a name the Services do not have) | The scrape pool exists but has 0 active targets | Service discovery page: the targets are listed under **dropped** |
| `port: 3100` (unquoted number) | `kubectl apply` **fails**: `spec.endpoints[0].port ... must be of type string` | Your terminal. The CRD schema rejects it |
| `port: "3100"` (quoted) | Silently matches no port name: 0 targets | Same as `port: metrics` |
| `targetPort: 3100` instead of `port` | Only `loki` and `tempo` targets appear; the others use different container ports | `targetPort` is a Pod port number or name |
| `path: /metricz` | Targets appear but are **down** | `lastError`: `server returned HTTP status 404 Not Found` |

```bash
curl -s localhost:19090/api/v1/targets | jq -r '.data.activeTargets[] | select(.health!="up") | "\(.labels.job) \(.lastError)"'
curl -s localhost:19090/api/v1/targets | jq '.data.droppedTargetCounts'
kubectl logs -n apollo-observability deploy/prometheus-operator --tail=20 | grep -i -E 'error|invalid'
```

### Break and fix: tell "down" from "missing"

Two different failures look similar on a dashboard and need different alerts. Run both against `search` in order, and restore after each.

**Break A: target present but DOWN**

```bash
kubectl -n apollo-observability patch servicemonitor search --type=json \
  -p '[{"op":"replace","path":"/spec/endpoints/0/path","value":"/nope"}]'
# wait ~1 min for reload + one 30s scrape
curl -s localhost:19090/api/v1/targets | jq -r '.data.activeTargets[] | select(.labels.job=="search") | "\(.health) \(.lastError)"'
Q 'up{job="search"}'
```

Expected: `down server returned HTTP status 404 Not Found`, and `up{job="search"}` = `0`. After 2 minutes `ApolloServiceDown` goes Pending → Firing in `/alerts`.

Restore:

```bash
kubectl -n apollo-observability patch servicemonitor search --type=json \
  -p '[{"op":"replace","path":"/spec/endpoints/0/path","value":"/metrics"}]'
```

**Break B: target gone**

```bash
R=$(kubectl -n apollo-airlines-apps get deploy search -o jsonpath='{.spec.replicas}')
kubectl -n apollo-airlines-apps scale deploy/search --replicas=0
# wait ~1 min
Q 'up{job="search"}'              # empty: no series at all
Q 'absent(up{job="search"})'      # 1
```

- With zero Pods the Service has no endpoints, so service discovery produces no target and there is no `up` series. `up == 0` matches nothing, and **`ApolloServiceDown` never fires**.
- `absent(up{job="search"})` returns `1` exactly when the series is missing.

Restore:

```bash
kubectl -n apollo-airlines-apps scale deploy/search --replicas="$R"
kubectl -n apollo-airlines-apps rollout status deploy/search
```

| `/targets` shows | Meaning | First check |
|---|---|---|
| Target `DOWN`, error `connection refused` | Pod IP reachable, nothing listening on that port | Container port vs Service `targetPort` |
| `DOWN`, `HTTP status 404` | Wrong `path` | `kubectl get servicemonitor <n> -o yaml` → `endpoints[].path` |
| `DOWN`, `context deadline exceeded` | `/metrics` slower than `scrapeTimeout` (10s) or NetworkPolicy drop | `scrape_duration_seconds`, `kubectl exec ... wget /metrics` timing |
| `DOWN`, `sample limit exceeded` | `sampleLimit` hit | `scrape_samples_scraped`; see Task 5 |
| Target absent, monitor present | Selector chain broken (label, namespace, port name) or zero endpoints | `/service-discovery`, `kubectl get endpointslices -l kubernetes.io/service-name=<svc>` |
| Monitor absent from `/config` | Prometheus doesn't select the monitor | Monitor labels/namespace vs `Prometheus/apollo` selectors; Operator log |

### If it fails

| You see | Likely cause | First command |
|---|---|---|
| Panel or query returns nothing, target is up | Wrong label value (`identity-service` vs `identity`), or a range shorter than two scrapes | `Q 'count by (service) (http_requests_total)'` to list the real values |
| `up == 0` never fires although the service is gone | The target was removed, so `up` has no series at all | Use `absent(up{job="search"})`; see [Operate alerting](./alerting.md#task-2-write-an-alert-and-test-it-offline) |
| Target missing, apply succeeded | Selector label, namespace, or port name does not match | Service discovery page, then `kubectl get svc -n <ns> --show-labels` |
| Config did not change after apply | Operator could not reconcile | `kubectl logs deploy/prometheus-operator -n apollo-observability --tail=30` |
| Reload failed | Invalid generated config (rare with CRDs) | `curl -s localhost:19090/metrics \| grep last_reload_successful` returns 0; read the `prometheus` container log |

## Task 5: Find and contain a cardinality leak

Every distinct label value creates a new series. The Go services map routes that do not match to `path="unknown"`. The Python `identity` service falls back to the **raw URL** for routes that do not match ([`identity/main.py`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/code/identity/main.py), `path = getattr(route, "path", request.url.path)`). That means every 404 URL becomes a new series.

```bash
Q 'count(http_requests_total{service="identity"})'
kubectl exec -n apollo-airlines-apps load -- sh -c 'for i in $(seq 1 200); do curl -s -o /dev/null http://identity:8080/scan-$i; done'
sleep 45
Q 'count(http_requests_total{service="identity"})'                       # about 200 more than before
Q 'topk(3, count by (path) (http_requests_total{service="identity"}))'
curl -s localhost:19090/api/v1/status/tsdb | jq '.data.labelValueCountByLabelName[:3]'
```

Contain it at scrape time without changing code: rewrite `path` to `unmatched` for every 404 from `identity`.

```bash
kubectl patch servicemonitor identity -n apollo-observability --type=json -p '[
 {"op":"add","path":"/spec/endpoints/0/metricRelabelings","value":[
   {"sourceLabels":["status"],"regex":"404","targetLabel":"path","replacement":"unmatched","action":"replace"}]}]'
kubectl exec -n apollo-airlines-apps load -- sh -c 'for i in $(seq 201 300); do curl -s -o /dev/null http://identity:8080/scan-$i; done'
sleep 60
Q 'count by (path) (http_requests_total{service="identity",status="404"})'   # one new series: path="unmatched"
```

- **Why the old series still count in TSDB status:** they turn stale at the next scrape and drop out of queries. They stay in the head block until the next compaction, which happens up to two hours later.
- **The real fix is in code:** use a fixed value for routes that do not match, as the Go services do. See the code follow-ups tracked for this stage.
- **A guardrail:** `sampleLimit: 2000` on the monitor fails the whole scrape when a target exports more samples than that. The failure shows up in `lastError` instead of filling memory ([Discovery and collection](../learn/observability/discovery-and-collection.md#cardinality-guardrails-samplelimit-and-enforcedsamplelimit)).
- **Undo:** `kubectl patch servicemonitor identity -n apollo-observability --type=json -p '[{"op":"remove","path":"/spec/endpoints/0/metricRelabelings"}]'`. Re-applying the chart does not remove a field that you added with `patch`.

### Investigate cardinality and trip `sampleLimit`

Inspect the biggest contributors across all targets:

```bash
Q 'sort_desc(scrape_samples_scraped)'
Q 'max by (job) (scrape_duration_seconds)'
curl -s localhost:19090/api/v1/status/tsdb | jq '{head: .data.headStats.numSeries, top: .data.seriesCountByMetricName[:5]}'
Q 'topk(5, count by (__name__) ({job=~".+"}))'
Q 'count by (job) ({job=~".+"})'
Q 'count(count by (path) (http_requests_total))'   # distinct route templates across all services
```

- Expected: a few thousand head series. The top metric names are histogram `_bucket` series: 12 buckets (11 bounds + `+Inf`) × routes × methods × services.
- `scrape_samples_scraped` per target is the first place a cardinality explosion shows up. A label whose distinct-value count keeps growing (`count(count by (<label>) (<metric>))` rising every hour) is the leak. In Apollo, `path` stays small in Go because the code records `c.FullPath()`, not the raw URL.

Now trip `sampleLimit` intentionally on `search` to see the guardrail fail closed:

```bash
kubectl -n apollo-observability patch servicemonitor search --type=json \
  -p '[{"op":"add","path":"/spec/endpoints/0/sampleLimit","value":50}]'
# wait ~1 min for reload + scrape
curl -s localhost:19090/api/v1/targets | jq -r '.data.activeTargets[] | select(.labels.job=="search") | "\(.health) \(.lastError)"'
Q 'up{job="search"}'
```

Expected: `up{job="search"}` = `0`, and `/targets` shows `down` with an error mentioning `sample limit exceeded`. Because the whole scrape fails, `ApolloServiceDown` fires after 2 minutes instead of Prometheus ingesting the burst.

Restore:

```bash
kubectl -n apollo-observability patch servicemonitor search --type=json \
  -p '[{"op":"remove","path":"/spec/endpoints/0/sampleLimit"}]'
```

## Task 6: Find what is deployed

```bash
kubectl get deploy,ds,sts -n apollo-observability \
  -o custom-columns='KIND:.kind,NAME:.metadata.name,IMAGE:.spec.template.spec.containers[*].image'
kubectl get prometheus apollo -n apollo-observability -o jsonpath='{.spec.image}{" retention="}{.spec.retention}{"\n"}'
curl -s localhost:19090/api/v1/status/buildinfo | jq -r .data.version
curl -s localhost:19090/api/v1/status/runtimeinfo | jq -r '.data.storageRetention'
kubectl get deploy prometheus-operator -n apollo-observability -o jsonpath='{.spec.template.spec.containers[0].image}{"\n"}'
```

Expected:

```text
quay.io/prometheus/prometheus:v3.13.1 retention=30d
3.13.1
30d
quay.io/prometheus-operator/prometheus-operator:v0.93.0
```

Which values produced this depends on how you installed:

| Install path | Who owns the observability objects | How to read the values |
|---|---|---|
| `signals-lab.sh apply N` | `kubectl apply` of a rendered chart; there is no Helm release for them | `kubectl get cm apollo-signal-progress -n apollo-observability -o jsonpath='{.data.substage}'`, and `values.yaml` + `values-dev.yaml` in the repo |
| `apply.sh --mode helm` | Helm release `apollo11` in `apollo-airlines-apps` | `helm get values apollo11 -n apollo-airlines-apps --all \| yq '.observability'` and `helm history apollo11 -n apollo-airlines-apps` |
| `apply.sh --mode kustomize` | `kubectl apply -k` of `overlays/dev` | `kubectl kustomize stages/stage6/overlays/dev \| grep -A3 'kind: Prometheus$'` |

## Task 7: Change Prometheus through the Operator

You never edit `sts/prometheus-apollo` directly. The Operator owns it and would revert your change. Change the `Prometheus` resource instead, and watch the Operator re-render the StatefulSet.

```bash
kubectl get sts prometheus-apollo -n apollo-observability -o jsonpath='{.spec.template.spec.containers[?(@.name=="prometheus")].args}' | tr ',' '\n' | grep retention
kubectl patch prometheus apollo -n apollo-observability --type=merge -p '{"spec":{"retention":"7d","retentionSize":"800MB"}}'
kubectl rollout status sts/prometheus-apollo -n apollo-observability --timeout=180s
kubectl get sts prometheus-apollo -n apollo-observability -o jsonpath='{.spec.template.spec.containers[?(@.name=="prometheus")].args}' | tr ',' '\n' | grep retention
```

Expected:

```text
"--storage.tsdb.retention.time=30d"
...
"--storage.tsdb.retention.time=7d"
"--storage.tsdb.retention.size=800MB"
```

- **Why `retentionSize` matters here:** the chart sets 30 days on a `1Gi` claim and no size limit. Busy services or a cardinality leak can fill the volume before 30 days pass. Check usage with `kubectl exec -n apollo-observability prometheus-apollo-0 -c prometheus -- df -h /prometheus`.
- **Upgrade the image** the same way: set `spec.image` on the `Prometheus` resource (through `observability.prometheus.image` in the chart). Then watch `rollout status` and confirm with `/api/v1/status/buildinfo`. To roll back, set the old value.
- **In Helm mode:** `helm upgrade apollo11 stages/stage6/helm/apollo11 -n apollo-airlines-apps --reuse-values --set observability.prometheus.retention=7d`. If it goes wrong, use `helm rollback apollo11 <revision> -n apollo-airlines-apps`.
- **Undo the patch** (signals-lab mode): `kubectl patch prometheus apollo -n apollo-observability --type=merge -p '{"spec":{"retention":"30d","retentionSize":null}}'`.
- **Operator upgrade:** apply a newer bundle with `kubectl apply --server-side --force-conflicts -f <bundle>`, as `signals-lab.sh` does. Then check `kubectl get crd prometheuses.monitoring.coreos.com -o jsonpath='{.metadata.annotations}'` and the operator image.

### Verify chart rule edits before applying

A lasting rule or monitor change goes through the Helm templates (the Kustomize path uses the pre-rendered `overlays/base/generated.yaml`, so template edits do not reach it until regenerated):

```bash
helm template apollo11 stages/stage6/helm/apollo11 -f stages/stage6/helm/apollo11/values-dev.yaml \
  -s templates/observability/prometheus/rules.yaml > /tmp/rule-cr.yaml
python3 -c 'import sys,yaml; d=yaml.safe_load(open("/tmp/rule-cr.yaml")); print(yaml.safe_dump({"groups": d["spec"]["groups"]}, sort_keys=False))' > /tmp/rules.yaml
promtool check rules /tmp/rules.yaml
cp test/stage6_slo_rules_test.yaml /tmp/ && promtool test rules /tmp/stage6_slo_rules_test.yaml
kubectl diff -f /tmp/rule-cr.yaml
```

For standalone `PrometheusRule` files (such as `learner-work/stage6/work/prometheusrule.yaml` after `bash learner-work/stage6/check.sh`), run `kubectl apply --dry-run=server -f <file>` to exercise CRD schema validation before applying, then confirm the group reports `health: ok` in `/api/v1/rules` (a Ready Pod is not proof). Roll back chart edits with `git checkout -- stages/stage6/helm/apollo11/templates/observability/` and re-apply. Under Argo CD, `kubectl` changes are reverted by self-heal.

## This stack compared with kube-prometheus-stack and cluster metrics

Stage 6 builds the Operator setup by hand, so every selector is visible. Most clusters install the community **kube-prometheus-stack** Helm chart instead, which bundles the same Operator with much more.

| Concern | Apollo Stage 6 | kube-prometheus-stack |
|---|---|---|
| Operator + CRDs | `bundles/prometheus-operator-v0.93.0.yaml`, applied outside the chart | Chart dependency (CRDs in a sub-chart) |
| Which monitors Prometheus selects | `app.kubernetes.io/part-of: apollo-airlines`, only in `apollo-observability` | By default `release: <release-name>`, in all namespaces. Apollo's monitors already carry `release: apollo11` |
| Cluster metrics | **None.** No kube-state-metrics, node-exporter, kubelet or cAdvisor targets | kube-state-metrics, node-exporter, kubelet, cAdvisor, API server, CoreDNS |
| Default rules and dashboards | 9 Apollo rules, 5 Apollo dashboards | Hundreds of community rules (`KubePodCrashLooping` and others) and dozens of dashboards |
| Alertmanager | Plain Deployment with a ConfigMap; no reloader | `Alertmanager` resource managed by the Operator, with a config reloader |
| Grafana | Plain Deployment with provisioned ConfigMaps | Grafana sub-chart with a sidecar that loads labelled dashboard ConfigMaps |

Without cluster metrics, this Prometheus cannot answer "how often did booking restart?" or "is identity being CPU-throttled?". Those questions need `kube_pod_container_status_restarts_total` (kube-state-metrics) and `container_cpu_cfs_throttled_periods_total` (cAdvisor). [Stage 7](../stage-7.md) adds metrics-server for `kubectl top`, which is not the same thing as Prometheus metrics.

**A plain scrape config, for comparison.** Without the Operator, the booking ServiceMonitor corresponds roughly to this hand-written job:

```yaml
scrape_configs:
  - job_name: booking
    kubernetes_sd_configs: [{role: endpoints, namespaces: {names: [apollo-airlines-apps]}}]
    honor_labels: true
    relabel_configs:
      - {source_labels: [__meta_kubernetes_service_label_app], regex: booking, action: keep}
      - {source_labels: [__meta_kubernetes_endpoint_port_name], regex: http, action: keep}
      - {source_labels: [__meta_kubernetes_namespace], target_label: namespace}
      - {source_labels: [__meta_kubernetes_pod_name], target_label: pod}
```

Optional: add cluster state metrics to this stack.

```bash
helm repo add prometheus-community https://prometheus-community.github.io/helm-charts
helm install ksm prometheus-community/kube-state-metrics -n apollo-observability \
  --set prometheus.monitor.enabled=true \
  --set prometheus.monitor.honorLabels=true \
  --set-string 'prometheus.monitor.additionalLabels.app\.kubernetes\.io/part-of=apollo-airlines'
sleep 60
Q 'sum by (namespace) (kube_pod_container_status_restarts_total{namespace=~"apollo-.*"})'
```

- `honorLabels=true` keeps kube-state-metrics' own `namespace` and `pod` labels. Without it, Prometheus renames them to `exported_namespace` and `exported_pod`, and `namespace` becomes the namespace of the ksm Pod itself.
- Remove it with `helm uninstall ksm -n apollo-observability` before `teardown.sh`.

## Break and fix

:::caution[Unverified]
These break/restore drills were written from the Stage 6 chart and Prometheus Operator v0.93.0 CRDs and have not yet been captured from a live run.
:::

1. **Missing-target alert and `promtool` diff.** Ship a `PrometheusRule` (`namespace: apollo-observability`, label `app.kubernetes.io/part-of: apollo-airlines`) that fires `ApolloTargetMissing` within 2 minutes when any of the five backend jobs has no `up` series, prove it with Break B in Task 4, and unit-test it with only `up{job="booking"}` in `input_series`.
2. **Wrong port.** Change `ServiceMonitor/flight` `endpoints[0].port` so it cannot find its port while `kubectl apply` / `patch` still accepts it. Predict what `/targets` shows, check, and restore.
3. **Watch the watcher.** Make Prometheus scrape itself (covered by Task 3's `observability-stack` monitor) and add an always-firing `Watchdog` alert; confirm the payload arrives at `alert-receiver` (see [Operate alerting](./alerting.md)).

<details>
<summary>How to check / solution</summary>

1. Rule:

   ```yaml
   - alert: ApolloTargetMissing
     expr: |
       absent(up{job="booking"}) or absent(up{job="flight"}) or absent(up{job="identity"})
       or absent(up{job="notification"}) or absent(up{job="search"})
     for: 2m
     labels: {severity: critical}
   ```

   During Break B, `/alerts` shows `ApolloTargetMissing` Pending then Firing with `job="search"`. In a `promtool test rules` case with only `up{job="booking"}` in `input_series`, all **four** other `absent()` terms fire (`job` = `flight`, `identity`, `notification`, `search`), so listing only `search` in `exp_alerts` fails until all four are listed. Restore: scale `search` back up and delete the `PrometheusRule`.
2. Set `endpoints[0].port` to `"metrics"` (a quoted string that is not a port name on `Service/flight`). The API server accepts it (unlike an unquoted `8082`); the target disappears from `/targets` while the monitor stays in `/config`. Restore: `kubectl -n apollo-observability patch servicemonitor flight --type=json -p '[{"op":"replace","path":"/spec/endpoints/0/port","value":"http"}]'`.
3. Add a `PrometheusRule` with `alert: Watchdog`, `expr: vector(1)`, `labels: {severity: none}`. Check `Q 'up{job="prometheus"}'` = `1` and `curl -s localhost:18090/ | jq '[.[].alerts[].labels.alertname] | unique'` includes `"Watchdog"`. In production, `Watchdog` routes to a dead-man's-switch receiver that pages when payloads *stop*. Delete the rule when finished.

</details>

## Clean up

```bash
kubectl delete pod load -n apollo-airlines-apps
kubectl delete -f learner-work/stage6/work/live/observability-sm.yaml --ignore-not-found
pkill -f 'port-forward' || true
```

## Check yourself

<details>
<summary>You delete the search ServiceMonitor. Why does <code>ApolloServiceDown</code> (<code>up == 0</code>) not fire?</summary>

The target is removed from the config, so `up{job="search"}` has no series at all, rather than a series with value 0. Only `absent(up{job="search"})` detects a target that is missing.
</details>

<details>
<summary>Your ServiceMonitor applied cleanly but no target appears. Name three places to look, in order.</summary>

1. Generated config (`/api/v1/status/config`): is there a job for the monitor? If not, the label or namespace does not match the `Prometheus` selectors.
2. Service discovery page: are the endpoints **dropped**? If so, the Service selector or the port name does not match.
3. Targets: is the target listed but down? If so, read `lastError` (path, port, TLS).
</details>

<details>
<summary>Why is <code>rate(http_requests_total[30s])</code> often empty when the scrape interval is 30s?</summary>

`rate()` needs at least two samples inside the window. Use a window of at least twice the scrape interval, such as `[1m]`, and preferably four times (`[2m]`).
</details>

<details>
<summary>Where does the <code>job="booking"</code> label come from?</summary>

The ServiceMonitor's `jobLabel: app` copies the Service's `app` label into `job`. Without `jobLabel`, the job would be the Service name.
</details>

<details>
<summary>A ServiceMonitor is in <code>apollo-airlines-apps</code> with the right labels. Why is it ignored?</summary>

`Prometheus/apollo` has `serviceMonitorNamespaceSelector` matching only `kubernetes.io/metadata.name: apollo-observability`. The monitor must live in `apollo-observability`; its `spec.namespaceSelector` then reaches the Service in the apps namespace.
</details>

<details>
<summary>Where would you drop a noisy metric, and where would you add a label taken from the Pod's node?</summary>

Drop: `metricRelabelings` (after the scrape, sees `__name__`). Node label: `relabelings` (before the scrape, sees `__meta_kubernetes_pod_node_name`).
</details>
