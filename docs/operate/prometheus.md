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
curl -s localhost:19090/api/v1/targets | jq -r '.data.activeTargets[] | "\(.labels.job) \(.health) \(.lastError)"' | sort
curl -s localhost:19090/api/v1/status/config | jq -r .data.yaml | grep 'job_name:'
curl -s localhost:19090/metrics | grep -E '^prometheus_config_last_reload_(successful|success_timestamp_seconds)'
curl -s localhost:19090/api/v1/status/tsdb | jq '{series: .data.headStats.numSeries, top: [.data.seriesCountByMetricName[:3][] | "\(.name)=\(.value)"]}'
```

Expected:

```text
Prometheus Server is Ready.
booking up
flight up
identity up
notification up
probe/apollo-observability/blackbox-internal up
search up
- job_name: serviceMonitor/apollo-observability/booking/0
- job_name: serviceMonitor/apollo-observability/flight/0
...
- job_name: probe/apollo-observability/blackbox-internal
prometheus_config_last_reload_successful 1
prometheus_config_last_reload_success_timestamp_seconds 1.7e+09
{"series":1500,"top":["http_request_duration_ms_bucket=...","go_gc_duration_seconds=...", "..."]}
```

- **Why `job` is `booking`, not the Service name:** every app ServiceMonitor sets `jobLabel: app`, so the job is taken from the Service's `app` label. They also set `honorLabels: true`, so the app's own `service` label is kept rather than renamed to `exported_service` ([`identity-sm.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/helm/apollo11/templates/observability/servicemonitors/identity-sm.yaml)).
- **Why `prometheus_config_*` comes from `/metrics`, not a query:** this Prometheus does not scrape itself. Its own metrics are not in the TSDB until you add that target in Task 3.
- **The same views in the UI** at `http://localhost:19090`. Prometheus 3 renamed the 2.x menu items.

  | Prometheus 3 menu | Prometheus 2.x name | What to read |
  |---|---|---|
  | Query (Table / Graph / Explain) | Graph | PromQL results |
  | Status → Target health | Status → Targets | State, last scrape, scrape duration, error per target |
  | Status → Service discovery | Status → Service Discovery | Discovered labels before relabeling; **dropped** targets |
  | Alerts | Alerts | Inactive / Pending / Firing per rule |
  | Status → Rule health | Rules | Evaluation time and errors per rule |
  | Status → Configuration | Status → Configuration | The `prometheus.yml` the Operator generated |
  | Status → TSDB status | Status → TSDB Status | Head series and top label-value pairs |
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
