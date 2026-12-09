---
title: "Stage 6 — Mission Operations: Observability & Tracing"
description: "Add metrics, dashboards, a booking SLO, logs and traces one signal at a time, and understand what each one answers that the others cannot."
sidebar_label: "Stage 6: Mission Ops (Observability)"
---

# Stage 6: Mission Operations

:::info[Page type · stage walkthrough]
- Repo folder: [`stages/stage6`](https://github.com/darshan-raul/Apollo11/tree/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6) at the [pinned commit](./labs/setup#prepare-the-verified-workspace). Run commands from the repo root.
- Builds on: the Stage 5 Helm chart and the `kind-apollo11` cluster. Tear down Stage 5 first. Namespaces: `apollo-airlines-apps`, `apollo-airlines-ui`, and new `apollo-observability`. Allow about 8 GB of free RAM.
- Concepts behind this stage: [Signals and metrics](./learn/observability/signals-and-metrics) · [How signals leave a service](./learn/observability/instrumenting-services) · [Discovery and collection](./learn/observability/discovery-and-collection) · [Queries, alerts and objectives](./learn/observability/queries-alerts-and-objectives) · [Logs](./learn/observability/logs) · [Distributed traces](./learn/observability/traces) · [Correlating a booking](./learn/observability/correlating-a-booking)
:::

:::info[Verification status]
`stages/stage6/SIGNALS.md`'s ordered path ran live on 2026-10-24 (`34/35` passed: the single failure was a first-trace warm-up race in substage 5, after which subsequent traces succeeded) and full `verify.sh` passed `212/212` (Helm/dev) and `201/201` (Kustomize/dev). Allow ~8 GB free RAM on a quiet host; Argo CD live convergence on 6c/16GB remains open.
:::

## Where we left off

- **Stage 4** made every Pod say whether it is alive and ready, and gave it CPU and memory requests.
- **Stage 5** packaged all of it as a Helm chart (with a Kustomize alternative), with one values file per environment, and let Argo CD keep the cluster equal to Git.
- So we can now deploy Apollo the same way every time. But we still cannot answer the question operations actually gets asked:

  > *"Is booking healthy for passengers right now, and if not, why?"*

- Today the only tools are:
  - **`kubectl get pods`**: tells you a Pod is Running and Ready. It says nothing about how many bookings fail.
  - **`kubectl logs`**: one Pod at a time, and only while that Pod exists. A replaced Pod takes its history with it.
  - **`/metrics`**: in Stage 5 it returns Prometheus text format with hardcoded zeroed stubs (`http_requests_total{service="booking"} 0` and `http_request_duration_ms{service="booking"} 0`). Nothing updates per request.
- A booking crosses four services: booking → identity → flight → notification. When it is slow, there is no way to see which hop took the time.

Stage 6 adds the three signals that answer these questions:

- **Metric:** a number over time ("what fraction of bookings failed in the last 5 minutes?").
- **Log:** a line of text from one service at one moment ("what did booking say?").
- **Trace:** the path of *one* request through every service, with timings ("where did this booking spend its time?").

## What changes in this stage

| Concern | Stage 5 | Stage 6 | Why it's better |
|---|---|---|---|
| What the code emits | `/metrics` hardcoded zeroed Prometheus text stubs; `trace_id` holds `X-Request-ID` | Real Prometheus counters and histograms; OpenTelemetry spans; **both `request_id` (`X-Request-ID`) and `trace_id` / `span_id`** in JSON log lines | The apps now produce metrics, spans, and separated correlation IDs |
| Collecting metrics | Nothing | **Prometheus**, run by the **Prometheus Operator**, finds apps through **ServiceMonitors** | Scrapes every backend every 30 s and keeps 30 days of history |
| Looking at metrics | `curl` one Pod | **Grafana** with five provisioned dashboards | Shared views across all services, over time |
| "Is booking OK?" | A judgement call | **Booking SLO** as recording rules plus a burn-rate alert | Health becomes a number: error ratio and remaining error budget |
| Logs | `kubectl logs`, one Pod, lost with the Pod | **Alloy** (`loki.source.kubernetes` via Kubernetes API) ships logs to **Loki** | Search all services at once, after Pods are gone |
| Following one request | Not possible | **OpenTelemetry Collector** forwards spans to **Tempo** | One booking shows as one trace across four services |
| Joining signals | — | Shared `trace_id` in spans and log lines (plus `request_id` in logs) | Go from "error rate rose" to "this request" to "what the service said" |
| Delivery | Three Argo CD Applications | Four: dev/staging/prod plus one shared `apollo11-observability` | The shared observability namespace is owned once, not three times |

## What's in the folder

| Path | What it is | New or replaces |
|---|---|---|
| `code/{booking,flight,search,notification}/main.go`, `code/identity/main.py` | Same services, now instrumented: Prometheus metrics, OpenTelemetry tracing, `traceparent` on outbound calls, `request_id` + `trace_id` logging | Replaces Stage 5's code (which had placeholder `/metrics`) |
| `bundles/prometheus-operator-v0.93.0.yaml` | Operator CRDs and controller | New. Kept outside the chart so Helm's release Secret stays under Kubernetes' 1 MiB object limit |
| `helm/apollo11/templates/observability/` | Prometheus, ServiceMonitors, rules, Grafana + dashboards, Loki + Alloy, Tempo, OTel Collector, Grafana HTTPRoute | New |
| `helm/apollo11/templates/apps/*.yaml` | App templates: Service gains an `app` label and a named `http` port; Pods get `OTEL_*` env vars | Changed from Stage 5 |
| `helm/apollo11/values.yaml` | New `observability:` block (images, retention, `1Gi` PVCs for Prometheus, Grafana, Tempo, and Loki, resources) | Extends Stage 5's values |
| `overlays/` | Plain-manifest Kustomize path, now including observability | Same role as Stage 5 |
| `argocd/applications/observability.yaml` | Fourth Argo CD Application for the shared stack | New |
| `scripts/apply.sh` | Installer. `--without-observability` installs only the Stage 5-compatible baseline | Extends Stage 5's |
| `scripts/signals-lab.sh`, `select-signals.py` | Add the signals one at a time (substages 1–6) | New |
| `scripts/slo-lab.sh` | A bounded, self-restoring booking outage | New |
| `scripts/trace-test.sh` | Makes/cancels a booking, checks its four-service Tempo trace and polls Loki for matching logs | New |
| `scripts/edge-probe.sh`, `observability-lab.sh` | Trusted HTTPS edge Probe; reversible route failure/recovery and firing/resolved delivery | New |
| `scripts/fault-drill.sh` | Blind troubleshooting capstone across 4 observability fault drills (`--list`, `--inject`, `--verify`, `--restore`) | New |
| `../../learner-work/stage6/` | Author-Before-Bootstrap `flight` `ServiceMonitor`, `PrometheusRule`, and `promtool test rules` lab | Offline authoring practice before bootstrapping |
| `OBSERVABILITY.md` | Alert delivery, silences, edge routing and Grafana correlation walkthrough | New |
| `SIGNALS.md` | The ordered signal path this page follows | New |

:::caution[Argo CD route unverified in Stage 6]
`stages/stage6/argocd/` adds a fourth Application, `apollo11-observability`, for the shared `apollo-observability` stack. Its live convergence has not been verified (see the verification status at the top of this page). Use the Helm route for Stage 6. If you try Argo CD anyway, the operating steps are the same as Stage 5's ([Operate Argo CD](./operate/argocd.md)) with `stages/stage6/argocd/scripts/bootstrap.sh`.
:::

## Walkthrough

Set the context once. Every Stage 6 script refuses to run against any other context.

```bash
export KUBE_CONTEXT=kind-apollo11
```

### Step 1: Install the baseline, and see what the code now emits

```bash
bash stages/stage6/scripts/apply.sh --without-observability
kubectl get ns | grep apollo                          # no apollo-observability yet
kubectl exec -n apollo-airlines-apps deploy/search -- \
  wget -qO- http://127.0.0.1:8083/metrics | grep '^http_requests_total' | head -3
```

The apps are instrumented already. Only the collectors are missing. The key part of [`booking/main.go`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/code/booking/main.go):

```go
// booking/main.go (trimmed)
httpRequestsTotal = prometheus.NewCounterVec(
    prometheus.CounterOpts{Name: "http_requests_total"},
    []string{"service", "method", "path", "status"},   // labels: small, fixed sets of values
)
httpRequestDurationMs = prometheus.NewHistogramVec(
    prometheus.HistogramOpts{Name: "http_request_duration_ms",
        Buckets: []float64{1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000}},
    []string{"service", "method", "path"},
)
// metricsMiddleware runs after every request:
path := c.FullPath()            // the route pattern, e.g. /api/bookings/:id, not the real ID
httpRequestsTotal.WithLabelValues(service, c.Request.Method, path, status).Inc()
```

- **What happens:** every request adds 1 to a counter and drops its duration into a histogram bucket. `/metrics` shows the current totals in Prometheus text format.
- **Why labels are route patterns:** each distinct label value creates a separate time series. A booking ID as a label would create one series per booking. IDs belong in logs and traces, not metrics.
- **Why the Service changed too:** Stage 6 gives each app Service an `app: <name>` label and names its port `http`. The ServiceMonitor in Step 2 selects on exactly those two things.
- **Compared with Stage 5:** `/metrics` already returned Prometheus text format (`text/plain; version=0.0.4`), but with hardcoded zeroed stubs (`http_requests_total{service="booking"} 0`) instead of live per-request counters and histogram buckets. The deployment layer didn't change, the code did.
- **How each signal gets out:** metrics are pulled, traces pushed, logs written to stdout. See [How signals leave a service](./learn/observability/instrumenting-services).
- **Still missing:** right now you can still only `kubectl logs` one Pod and `curl` one `/metrics`. Each step below adds one signal.

### Step 2: Metrics: let Prometheus find and scrape the apps

```bash
bash stages/stage6/scripts/signals-lab.sh render 1 helm | grep -E '^kind:' | sort | uniq -c   # look first, changes nothing
bash stages/stage6/scripts/signals-lab.sh apply 1 helm
kubectl explain servicemonitor.spec
kubectl explain prometheusrule.spec
kubectl port-forward -n apollo-observability svc/prometheus 19090:9090 >/dev/null 2>&1 &
sleep 2
curl -s localhost:19090/api/v1/targets | jq -r '.data.activeTargets[] | "\(.labels.job) \(.health)"' | sort
```

[`signals-lab.sh`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/scripts/signals-lab.sh) installs the Operator bundle, then applies the observability objects for the chosen substage. Two objects do the work:

```yaml
# servicemonitors/booking-sm.yaml
kind: ServiceMonitor
metadata:
  name: booking
  namespace: apollo-observability              # MUST be apollo-observability (see namespaceSelectors below)
  labels: {app.kubernetes.io/part-of: apollo-airlines}   # Prometheus selects monitors by this label
spec:
  selector: {matchLabels: {app: booking}}   # which Service(s)
  namespaceSelector: {any: true}            # the Service lives in apollo-airlines-apps
  endpoints:
    - port: http                            # the named port added in Step 1
      path: /metrics
      interval: 30s
---
# prometheus/deployment.yaml
kind: Prometheus                            # a custom resource; the Operator turns it into StatefulSet/prometheus-apollo
metadata:
  name: apollo
  namespace: apollo-observability
spec:
  serviceMonitorNamespaceSelector:
    matchLabels: {kubernetes.io/metadata.name: apollo-observability}
  serviceMonitorSelector:
    matchLabels: {app.kubernetes.io/part-of: apollo-airlines}
  ruleNamespaceSelector:
    matchLabels: {kubernetes.io/metadata.name: apollo-observability}
  ruleSelector:
    matchLabels: {app.kubernetes.io/part-of: apollo-airlines}
  probeNamespaceSelector:
    matchLabels: {kubernetes.io/metadata.name: apollo-observability}
  probeSelector:
    matchLabels: {app.kubernetes.io/part-of: apollo-airlines}
  retention: "30d"
  storage: {volumeClaimTemplate: ...}       # 1Gi PVC: metrics survive a Prometheus restart (Stage 3's PVCs again)
```

- **What happens:** the Operator watches ServiceMonitors, writes Prometheus's scrape config from them, and Prometheus scrapes each matching Service's endpoints every 30 s. You should see five targets `up`: booking, flight, identity, notification, search.
- **Negative boundary:** a `ServiceMonitor` is ignored silently unless its metadata labels match `Prometheus.spec.serviceMonitorSelector` (`app.kubernetes.io/part-of: apollo-airlines`), its namespace matches `serviceMonitorNamespaceSelector`, and the target Service defines a matching named port (`http`, not a raw numeric port).
- **Why a ServiceMonitor, not a list of URLs:** Pods come and go. A ServiceMonitor selects by label, exactly like a Service selects Pods in Stage 1. New Pods are scraped without anyone editing config.
- **Annotations too:** the chart also adds `prometheus.io/scrape` annotations to Pods. This Operator-managed Prometheus does not read them. ServiceMonitors are what it uses.
- **Watch out:** a ServiceMonitor object is a *request* to scrape. It proves nothing on its own. Only a target `up` with samples advancing proves collection:

```bash
curl -sG localhost:19090/api/v1/query \
  --data-urlencode 'query=sum by (service) (rate(http_requests_total[2m]))' | jq -r '.data.result[] | "\(.metric.service) \(.value[1])"'
```

- Every service appears, even with no user traffic, because the kubelet's probes call `/healthz/live` and `/healthz/ready` every few seconds and those requests are counted too. Exclude them with `path!~"/healthz.*|/readyz"` to see real traffic. The [discovery chapter](./learn/observability/discovery-and-collection) covers the full selector chain.
- **Prometheus Web UI walkthrough (`http://localhost:19090`, Prometheus 3 labels):**
  - **Query** (`/query`): Run PromQL expressions (such as `sum by (service) (rate(http_requests_total[2m]))`) and switch between instant **Table** values and **Graph** time series.
  - **Status → Target health** (`/targets`, called *Targets* before Prometheus 3): verify that all scrape pools (`serviceMonitor/apollo-observability/*`, `probe/apollo-observability/*`) show state **UP**, and inspect the last scrape and error.
  - **Status → Service discovery** (`/service-discovery`): inspect pre-relabel `__meta_kubernetes_*` labels and see which targets were **dropped** and which were kept.
  - **Status → Rule health** (`/rules`) and **Alerts** (`/alerts`): inspect rule evaluation times, and follow alerts as they move **Inactive → Pending → Firing**.
  - **Status → Configuration** (`/config`) and **Status → TSDB status** (`/tsdb-status`): read the live `prometheus.yml` that `prometheus-operator` generated, and check head series and label-value cardinality.
  - Adding your own scrape target, debugging a missing one, and changing retention are tasks in [Operate Prometheus](./operate/prometheus.md).
- **Guided observation: a request to scrape is not a scrape** (from `SIGNALS.md`, substage 1). Delete the search monitor, watch its target leave `/targets` after the next reload, then restore it from the chart:

  ```bash
  kubectl -n apollo-observability delete servicemonitor search
  sleep 60; curl -s localhost:19090/api/v1/targets | jq -r '.data.activeTargets[].labels.job' | sort -u   # no "search"
  bash stages/stage6/scripts/signals-lab.sh apply 1 helm                                                  # use your current substage
  ```

  Restore by re-running the substage, not by re-applying a saved `kubectl get -o yaml` dump (server fields such as `resourceVersion` break the next apply). With the target gone there is no `up{job="search"}` series at all, so an `up == 0` alert cannot fire; [Operate Prometheus](./operate/prometheus.md#break-and-fix-tell-down-from-missing) contrasts this with a target that is present but `DOWN`.
- **Compared with Stage 5:** the first time Apollo has history. "What was booking's request rate ten minutes ago?" now has an answer.

### Step 3: Dashboards: a view, not a store

```bash
bash stages/stage6/scripts/signals-lab.sh apply 2 helm
kubectl port-forward -n apollo-observability svc/grafana 13000:3000 >/dev/null 2>&1 &
sleep 2
curl -s localhost:13000/api/health
```

Open `http://localhost:13000` (`admin` / `apollo-admin`, from `observability.grafana` in [`values.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/helm/apollo11/values.yaml)). Grafana is also routed through the Stage 2 Envoy Gateway at `grafana.apollo.local`.

In [k9s](./flight-deck/k9s), `:pods apollo-observability` lists the whole stack: `l` on the Prometheus or Alloy Pod shows its logs, and `Shift-F` on the Grafana Pod port-forwards it without a separate `kubectl` terminal.

| Dashboard (folder `Apollo11`) | Shows |
|---|---|
| Apollo Overview | Targets up, requests/s and p95 latency per service |
| Booking Service | Booking p50/p95/p99, error rate, requests by status code |
| Service Errors | 5xx and 4xx rates and error % per service |
| Service Runtime | Process CPU and resident memory per target |
| Trace Viewer | A Traces panel with the TraceQL search `{ service.name = "booking" }`. Grafana's Traces visualization is built to show one trace; if the panel is empty, use Explore → Tempo → Search for the list |

- **Grafana operator workflow:**
  - **Dashboards & provisioning:** Browse **Dashboards → Apollo11** to open all five provisioned dashboards. Inspect the backing manifests with `kubectl get cm -n apollo-observability grafana-datasources grafana-dashboard-provider -o yaml` (`dashboards.yaml` mounts `/var/lib/grafana/dashboards`; provisioned dashboards set `editable: true` with no template variables—three of the five (`Booking Service`, `Service Errors`, `Trace Viewer`) explicitly include `"templating":{"list":[]}`, while `Apollo Overview` and `Service Runtime` omit `templating`).
  - **Explore (metrics, logs, traces):** Open **Explore** (compass icon) and switch the top datasource selector between **Prometheus**, **Loki**, and **Tempo**. From a **Loki** log row (`{namespace="apollo-airlines-apps", service="booking"} | json`), expand the line and click **View trace**; from a **Tempo** span, click **Logs for this span**.
  - **Datasource health & logs:** Under **Connections → Data sources**, click **Save & test** on Prometheus, Loki, or Tempo to verify Grafana can reach each backend, or check `kubectl logs -n apollo-observability deploy/grafana --tail=30`.
- **What happens:** Grafana sends PromQL to Prometheus and draws the answer. Dashboards and datasources are ConfigMaps in the chart, so every install gets the same views.
- **Why it matters that Grafana stores nothing:** if Grafana is down, no data is lost. Prometheus keeps scraping. The reverse also holds: a healthy dashboard can show an empty panel when no samples exist.
- **Watch out:** the Loki and Tempo datasources are already configured, but Loki and Tempo are not installed until Steps 5 and 6. A configured datasource proves nothing about whether that signal works.
- **Guided observation: Grafana is only a view** (from `SIGNALS.md`, substage 2). Scale it away and Prometheus keeps answering:

  ```bash
  kubectl -n apollo-observability scale deployment/grafana --replicas=0
  curl -s localhost:13000/api/health || echo "Grafana down"; curl -s localhost:19090/-/ready   # Prometheus still ready
  kubectl -n apollo-observability scale deployment/grafana --replicas=1
  kubectl -n apollo-observability rollout status deployment/grafana --timeout=120s              # then restart the 13000 port-forward
  ```

- **Dashboards are files, not clicks:** the five dashboards are provisioned from ConfigMaps, so Grafana refuses to save UI edits over them. Building a panel, adding a variable, and shipping a dashboard through the chart are in [Operate Grafana](./operate/grafana.md).

### Step 4: Turn "is booking OK?" into a number

```bash
bash stages/stage6/scripts/signals-lab.sh apply 3 helm
curl -s localhost:19090/api/v1/rules | jq -r '.data.groups[].rules[] | "\(.type) \(.name)"' | sort -u
```

First, two terms:

- **SLO (service level objective):** a target for how often something should work. Here: **99.5% of eligible booking-creation requests succeed**.
- **Error budget:** the 0.5% that may fail. Spending it faster than planned is the warning sign.

The rules are in [`prometheus/rules.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/helm/apollo11/templates/observability/prometheus/rules.yaml):

```yaml
# group apollo.booking-slo (trimmed)
- record: apollo:booking_error_ratio:5m      # also :1h and :28d
  expr: |
    (sum(rate(http_requests_total{service="booking",method="POST",path="/api/bookings",status=~"5.."}[5m])) or vector(0))
    / sum(rate(http_requests_total{service="booking",method="POST",path="/api/bookings",status=~"2..|5.."}[5m]))
    and sum(rate(...same eligible requests...[5m])) > 0   # no traffic -> no value, not "100% fine"
- record: apollo:booking_error_budget_remaining:28d
  expr: 1 - apollo:booking_error_ratio:28d / 0.005      # negative = overspent; not clamped
- alert: ApolloBookingErrorBudgetBurn
  expr: apollo:booking_error_ratio:5m > (14.4 * 0.005) and apollo:booking_error_ratio:1h > (14.4 * 0.005)
  for: 2m
```

- **What a recording rule is:** a query Prometheus evaluates every 30 s and stores as a new series. The burn alert reads `apollo:booking_error_ratio:5m` instead of repeating the long expression. None of the five provisioned dashboards uses these series yet. [Operate Grafana](./operate/grafana.md) builds a Booking SLO dashboard from them.
- **Why 4xx are excluded:** "eligible" means 2xx or 5xx. A wrong password or a sold-out flight (`409 No seats available`) is the service working correctly. Only server failures spend budget.
- **Why "no traffic" is empty, not zero:** with no bookings the ratio is undefined. Reporting it as 100% would hide an outage that also stops traffic.
- **Why two windows in the alert:** the 5-minute window reacts quickly. The 1-hour window confirms it isn't a blip. 14.4× is the burn speed that would use the whole budget far too early. The [objectives chapter](./learn/observability/queries-alerts-and-objectives) explains burn rates.
- **The other rules:** `ApolloServiceDown` (`up == 0` for 2 m), `ApolloServiceFlapping` (`up` changed more than 6 times in 10 m), `ApolloErrorRateHigh` (5xx above 5% per service), and `ApolloBookingLatencyP95High` (p95 above 500 ms).
- **A gap to know:** `ApolloServiceDown` cannot fire when a target disappears entirely, for example when its ServiceMonitor is deleted, because `up` then has no series. [Operate alerting](./operate/alerting.md) has you write the `absent()` alert that covers it.

Now see the number move. Read [`slo-lab.sh`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/scripts/slo-lab.sh) first: it saves flight's replica count, scales flight to 0, sends real booking attempts for 150 s (each gets a 502), restores flight, then makes and cancels one recovery booking. It restores flight on exit even if interrupted.

```bash
Q() { curl -sG localhost:19090/api/v1/query --data-urlencode "query=$1" | jq -c '.data.result'; }
Q 'apollo:booking_error_ratio:5m'                 # before: [] (no bookings yet)
bash stages/stage6/scripts/slo-lab.sh
Q 'apollo:booking_error_ratio:5m'                 # near 1 during and just after the outage
Q 'apollo:booking_error_budget_remaining:28d'     # negative
curl -s localhost:19090/api/v1/alerts | jq -r '.data.alerts[] | "\(.labels.alertname) \(.state)"'
```

- **What you see:** the 5-minute ratio jumps toward 1, the budget goes negative, and `ApolloBookingErrorBudgetBurn` goes `pending` then `firing`. Minutes later the 5-minute ratio falls; the 1-hour and 28-day ratios fall slowly.
- **Why a drill can't prove the SLO:** a fresh cluster has minutes of history. The 28-day window only *looks* like a monthly number.
- **Where alerts go:** Prometheus sends firing alerts to Alertmanager, which groups/routes them to the in-cluster `alert-receiver`. Inspect firing and resolved payloads; no external messaging account is needed. See the delivery walkthrough below.
- **Compared with Stage 4:** readiness told the kubelet whether *one Pod* should get traffic. The SLO tells *people* whether *passengers* are being served.

### Step 5: Logs: one place, all services, after Pods are gone

```bash
bash stages/stage6/scripts/signals-lab.sh apply 4 helm
kubectl get ds alloy -n apollo-observability          # one Alloy Pod per node
kubectl port-forward -n apollo-observability svc/loki 13100:3100 >/dev/null 2>&1 &
sleep 2
curl -sG localhost:13100/loki/api/v1/query_range \
  --data-urlencode 'query={namespace="apollo-airlines-apps", service="booking"}' \
  --data-urlencode 'limit=5' | jq -r '.data.result[].values[][1]'
```

*(When omitting `start`/`end`, `/loki/api/v1/query_range` defaults to `[now-1h, now]`; if you pass `start` or `end` explicitly, Loki accepts RFC3339 or **nanosecond** Unix epochs like `$(date -u +%s)000000000`, unlike Prometheus seconds.)*

Alloy is the per-node collector. Its config in [`loki/alloy.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/helm/apollo11/templates/observability/loki/alloy.yaml):

```alloy
discovery.kubernetes "pods" {
  role = "pod"
  selectors { role = "pod"  field = "spec.nodeName=" + sys.env("NODE_NAME") }   # only Pods on my node
}
discovery.relabel "pod_logs" {
  targets = discovery.kubernetes.pods.targets
  rule { source_labels = ["__meta_kubernetes_namespace"]          regex = "apollo-airlines-(.*-)?(apps|ui)"; action = "keep" }
  rule { source_labels = ["__meta_kubernetes_namespace"]          target_label = "namespace" }
  rule { source_labels = ["__meta_kubernetes_pod_label_app"]      target_label = "service" }   # the app label again
  rule { source_labels = ["__meta_kubernetes_pod_name"]           target_label = "pod" }
  rule { source_labels = ["__meta_kubernetes_pod_container_name"] target_label = "container" }
}
loki.source.kubernetes "pods" {
  targets    = discovery.relabel.pod_logs.output
  forward_to = [loki.write.local.receiver]
}
loki.write "local" { endpoint { url = "http://loki.apollo-observability.svc.cluster.local:3100/loki/api/v1/push" } }
```

- **What happens:** each Alloy (`grafana/alloy:v1.18.0`) Pod streams container logs via the **Kubernetes `pods/log` API** (`loki.source.kubernetes`, replacing end-of-life Promtail without needing host `/var/log/pods` mounts), filters to `apollo-airlines-(.*-)?(apps|ui)` namespaces on its own node, attaches `namespace`, `service`, `pod`, and `container` labels, and pushes them to Loki. Loki keeps them on a `1Gi` PVC. `values.yaml` sets `retention: 168h`, which renders into `limits_config.retention_period`, but [`loki/config.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/helm/apollo11/templates/observability/loki/config.yaml) has no `compactor` block with `retention_enabled: true`, so Loki 2.9 does not delete old chunks. In practice the PVC size is the limit (see [Operate the Collector, Loki and Tempo](./operate/otel-loki-tempo.md#task-3-logql-workout)).
- **Why a DaemonSet:** scoping each collector Pod via `spec.nodeName` balances log streaming per node across every Pod, including ones scheduled later.
- **Why Loki indexes only labels:** labels pick the streams; `|= "text"` or `| json | request_id="..."` then searches inside them. That keeps the index small. As with metrics, don't make IDs into labels.
- **What's in a line:** all five backend services emit JSON with `timestamp`, `level`, `service`, `request_id` (`X-Request-ID`), `trace_id`, `span_id`, `message`. In Stage 6, you can correlate in Loki by either `trace_id` or `request_id` (Step 7).
- **Compared with Stage 5:** `kubectl logs` read one Pod's current container. Here you query every service at once, and lines from deleted Pods are still there.
- **Watch out:** finding *old* lines proves nothing about *current* collection. To test the pipeline, look for a request you just made.

**Watch log shipping stop and recover.** This is the drill from [`SIGNALS.md`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/SIGNALS.md#exact-signal-failure-commands). Send a fresh marker before, during and after the break. Use the in-cluster `curl` form from SIGNALS.md row 4, and query each marker with `{namespace="apollo-airlines-apps"} |= "<marker>"`:

```bash
kube() { kubectl --context "$KUBE_CONTEXT" "$@"; }
# Break: no node carries this label, so the DaemonSet schedules zero Pods
kube -n apollo-observability patch daemonset alloy --type=merge \
  -p '{"spec":{"template":{"spec":{"nodeSelector":{"apollo11.io/log-break":"true"}}}}}'
kube -n apollo-observability get ds alloy            # DESIRED 0, CURRENT 0
# Recover
kube -n apollo-observability patch daemonset alloy --type=merge \
  -p '{"spec":{"template":{"spec":{"nodeSelector":{"apollo11.io/log-break":null}}}}}'
kube -n apollo-observability rollout status daemonset/alloy --timeout=120s
```

- **What you see:**
  - While Alloy is gone, `kubectl logs deploy/flight` shows the marker but Loki does not.
  - Pods, Loki and Grafana all stay `Running`.
  - After recovery, a *new* marker arrives.
  - Whether the marker sent during the outage appears later depends on where Alloy resumes tailing, so it is not the proof. The new marker is.
- **Why this matters:** a log pipeline fails silently. The only reliable health check is "a line I just wrote is queryable now".
- Operator detail (Alloy's component UI, LogQL, changing the pipeline): [Operate the Collector, Loki and Tempo](./operate/otel-loki-tempo.md#task-3-logql-workout).

### Step 6: Traces: follow one booking through four services

```bash
bash stages/stage6/scripts/signals-lab.sh apply 5 helm
bash stages/stage6/scripts/trace-test.sh             # prints trace_id=... services=...
```

A **span** is one timed operation (an incoming request, or one outgoing call). A **trace** is all spans that share one `trace_id`. The code that keeps one booking in one trace, from [`booking/main.go`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/code/booking/main.go):

```go
r.Use(otelgin.Middleware("booking"))      // reads an incoming traceparent header, starts a server span

func callService(parent context.Context, url, method, body, requestID string, ...) (int, []byte) {
    ctx, span := otel.Tracer("booking-service").Start(parent, ...)   // child span for the outbound call
    req, _ := http.NewRequestWithContext(ctx, method, url, ...)
    req.Header.Set("X-Request-ID", requestID)
    addTraceparent(req)                   // writes the W3C traceparent header for the next service
    ...
}
```

The Pods send spans to the Collector (`OTEL_EXPORTER_OTLP_ENDPOINT=otel-collector.apollo-observability.svc.cluster.local:4317`, set by the app templates). The Collector config, [`otel-collector/config.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/helm/apollo11/templates/observability/otel-collector/config.yaml):

```yaml
receivers:  {otlp: {protocols: {grpc: {endpoint: 0.0.0.0:4317}, http: {endpoint: 0.0.0.0:4318}}}}
processors: {memory_limiter: {check_interval: 1s, limit_percentage: 75, spike_limit_percentage: 20}, batch: {timeout: 2s}}
exporters:
  otlp/tempo: {endpoint: tempo.apollo-observability.svc.cluster.local:4317, tls: {insecure: true}}
  debug: {verbosity: basic}
extensions: {health_check: {endpoint: 0.0.0.0:13133}}
service:
  extensions: [health_check]
  pipelines:
    traces:  {receivers: [otlp], processors: [memory_limiter, batch], exporters: [otlp/tempo]}
    metrics: {receivers: [otlp], processors: [memory_limiter, batch], exporters: [debug]}
```

```bash
kubectl port-forward -n apollo-observability svc/tempo 13200:3100 >/dev/null 2>&1 &
sleep 2
TRACE_ID="PASTE_TRACE_ID_HERE"            # paste the trace_id from trace-test.sh
curl -s "localhost:13200/api/traces/$TRACE_ID" \
  | jq -r '[.batches[].resource.attributes[] | select(.key=="service.name").value.stringValue] | unique'
```

- **What happens:** [`trace-test.sh`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/scripts/trace-test.sh) logs in as the seeded passenger, books with a generated `traceparent`, waits until Tempo holds one trace containing booking, identity, flight and notification, then cancels the booking and checks the seat comes back.
- **Why every service must forward `traceparent`:** each hop only knows the trace it was handed. If one service builds its outbound request from a fresh context, the next service starts a new trace and the chain breaks. The README lists this as a lesson from building the stage.
- **Why a Collector in between:** apps send to one stable endpoint (`Service/otel-collector`, which load-balances across the DaemonSet's Pods) and don't need to know about Tempo. Batching, memory limits and the backend choice live in one config.
- **Two pipelines, one used:** the `traces` pipeline exports to Tempo. The Go SDKs also push OTLP *metrics*, but the `metrics` pipeline sends them only to `debug` (a log line). Prometheus scraping `/metrics` stays the metrics source of record.
- **Tracing is out of band:** if the Collector can't reach Tempo, bookings keep working and traces are silently lost. That is good for passengers, and a reason to check traces as their own pipeline.

**Watch trace export fail and recover.** This is the drill from `SIGNALS.md`. It points the Tempo exporter at an unused port in place:

```bash
kube() { kubectl --context "$KUBE_CONTEXT" "$@"; }
kube -n apollo-observability get configmap otel-collector-config -o json \
  | jq '.data |= with_entries(.value |= sub("svc.cluster.local:4317"; "svc.cluster.local:1"))' \
  | kube replace -f -
kube -n apollo-observability rollout restart daemonset/otel-collector
kube -n apollo-observability rollout status daemonset/otel-collector --timeout=120s
bash stages/stage6/scripts/trace-test.sh          # booking still 201; the trace never completes, so the script fails
kube -n apollo-observability logs ds/otel-collector --tail=50 | grep -iE 'export|retry|refused|unavailable'
# Recover from the chart (never from a saved live object), then prove a NEW trace
bash stages/stage6/scripts/signals-lab.sh apply 5 helm   # or your current substage (6); a full install: apply.sh --mode helm --env dev --skip-build
kube -n apollo-observability rollout restart daemonset/otel-collector
kube -n apollo-observability rollout status daemonset/otel-collector --timeout=120s
bash stages/stage6/scripts/trace-test.sh
```

:::caution[Unverified]
The exact Collector log wording was not captured from a live run. Expect `Exporting failed` / `Will retry the request after interval` messages naming `rpc error: code = Unavailable`, but check what your run prints.
:::

- **What you see:** the booking API and Pods are healthy, the Collector Pods are `Ready` (the health check only says the process is up), and the Collector logs show export retries.
- **Why this matters:** "Ready" is not "delivering". The Collector's own counters (`otelcol_exporter_send_failed_spans`) and a fresh trace are the evidence.
- Operator detail (self-metrics, safe config changes, SDK setup, and querying traces with TraceQL): [Operate the Collector, Loki and Tempo](./operate/otel-loki-tempo.md).
- **Compared with Steps 2 and 5:** a p95 says "some bookings were slow". A trace says "*this* booking spent its time in the flight seat update".

### Step 7: Correlate one booking across all three signals

Substage 6 installs nothing new. It joins what you already have.

```bash
bash stages/stage6/scripts/signals-lab.sh apply 6 helm
# Uses the Prometheus (19090), Loki (13100), and Tempo (13200) port-forwards and TRACE_ID from Steps 2, 5, and 6
# 1. Metric: when, and how much?
curl -sG localhost:19090/api/v1/query \
  --data-urlencode 'query=sum by (status) (rate(http_requests_total{service="booking"}[5m]))' \
  | jq -c '.data.result'
# 2. Trace: where? (Step 6 command, same TRACE_ID)
curl -s "localhost:13200/api/traces/$TRACE_ID" | jq '.batches | length'
# 3. Log: what did the service say?
curl -sG localhost:13100/loki/api/v1/query_range \
  --data-urlencode "query={namespace=\"apollo-airlines-apps\"} |= \"$TRACE_ID\"" \
  | jq -r '.data.result[] | "\(.stream.service): \(.values[0][1])"'
```

| Signal | Answers | Can't answer |
|---|---|---|
| Metric | *That* booking errors rose, and since when | Which request |
| Trace | *Where* in the call chain one request failed or waited | What the code was thinking |
| Log | *Why*, in the service's own words (`Booking created`, `User check failed`) | Rates and trends |

- **What joins them:** the `trace_id` and `request_id`. `trace_id` is in every span and log line, and `request_id` (`X-Request-ID`) travels alongside it across all five backend services. Time is the join between metrics and the other two.
- **The usual order:** a metric or alert tells you something is wrong → a trace from that window shows which hop → logs for that `trace_id` or `request_id` (`{namespace="apollo-airlines-apps"} | json | request_id="<id>"`) give the detail.
- **Compared with Stage 5:** Stage 5 wrote `X-Request-ID` into the `trace_id` log field because OpenTelemetry wasn't wired yet. Stage 6 separates them cleanly: `trace_id` holds the OpenTelemetry trace ID and `request_id` holds `X-Request-ID` across all five backends, so you can correlate in Loki by either field.
- **Watch out:** not every failure logs. In the Step 4 drill, booking returns `502 Flight service unavailable` without writing a log line. The trace is the evidence: booking's server span has status error and code 502, and its client span to flight carries an `exception` event (connection refused). It has no error status of its own.
- The [correlation chapter](./learn/observability/correlating-a-booking) walks through more cases, including a notification failure under a successful booking.

## Alert delivery and trusted edge probes

A healthy frontend Pod does not prove that the public route works. The chart
now adds Alertmanager, an in-cluster webhook receiver and Blackbox Exporter.
An internal Probe checks the frontend Service. A separate HTTPS edge Probe
checks the Gateway IP with the frontend hostname for TLS SNI and routing.

If you followed the incremental substages (`signals-lab.sh` Steps 2–7), Substages 1 and 3 **already** installed Blackbox Exporter, Alertmanager, and `alert-receiver` via `kubectl apply`. You can run `edge-probe.sh` and `observability-lab.sh` directly against that cluster. If you want to switch from `signals-lab.sh` to full Helm-managed mode (`apply.sh`), run `teardown.sh --purge` first so `kubectl apply`'d resources do not collide with Helm (`invalid ownership metadata`):

```bash
# Only needed if switching from signals-lab.sh to full Helm-managed mode:
bash stages/stage6/scripts/teardown.sh --purge
bash stages/stage6/scripts/apply.sh --env dev --mode helm
```

Then verify the alert and probe deployments from the Apollo11 root:

```bash
export KUBE_CONTEXT=kind-apollo11
kubectl --context "$KUBE_CONTEXT" -n apollo-observability get deploy alertmanager alert-receiver blackbox
bash stages/stage6/scripts/edge-probe.sh
bash stages/stage6/scripts/observability-lab.sh
```

`edge-probe.sh` copies only the public certificate into observability; the
private key stays in the application namespace. Rerun after certificate rotation
or a Gateway IP change. This IP-targeted probe does not test workstation DNS.
In Prometheus query `probe_success`: require both internal and edge series to
equal 1. Missing series means discovery needs inspection. Query
`probe_ssl_earliest_cert_expiry` to inspect certificate expiry.

`observability-lab.sh` saves and deletes the frontend HTTPRoute, requires the
edge probe to fail, restores the route and requires success. Its exit trap
restores the route if interrupted. A temporary synthetic alert then proves
actual firing and resolved webhook delivery. This separates delivery evidence
from the booking SLO's longer evaluation windows; run `slo-lab.sh` separately.

To inspect notifications, silences, and Blackbox probes directly, open separate terminals:

```bash
kubectl --context "$KUBE_CONTEXT" -n apollo-observability port-forward svc/alertmanager 19093:9093
kubectl --context "$KUBE_CONTEXT" -n apollo-observability port-forward svc/alert-receiver 18090:8080
kubectl --context "$KUBE_CONTEXT" -n apollo-observability port-forward svc/blackbox 19115:9115
```

1. **Probe Blackbox directly (with `&debug=true`):**
   ```bash
   curl -s "localhost:19115/probe?target=http://frontend.apollo-airlines-ui.svc:3000/healthz&module=http_2xx&debug=true" | head -n 30
   ```
2. **Inspect active alerts and webhook JSON payloads:**
   ```bash
   curl -s localhost:19093/api/v2/alerts | jq .
   curl -fsS http://localhost:18090/ | jq .
   ```
3. **Create and expire a silence (UI at `http://localhost:19093` or via API):**
   - In the Alertmanager UI, open **Alerts**, click **Silence** on a firing alert (for example `alertname="ApolloBookingErrorBudgetBurn"`), set a short duration, and click **Create**. A silence suppresses notifications only; Prometheus still shows the alert as firing. If the alert was already delivered before the silence, expiring the silence does not resend it at once: Alertmanager waits for `repeat_interval` (1h) because the group has not changed.
   - Or via HTTP API:
     ```bash
     START=$(date -u +%Y-%m-%dT%H:%M:%SZ)
     END=$(date -u -d '+5 minutes' +%Y-%m-%dT%H:%M:%SZ)
     SILENCE_ID=$(curl -sX POST localhost:19093/api/v2/silences \
       -H 'Content-Type: application/json' \
       -d "{\"matchers\":[{\"name\":\"alertname\",\"value\":\"ApolloBookingErrorBudgetBurn\",\"isRegex\":false}],\"startsAt\":\"$START\",\"endsAt\":\"$END\",\"createdBy\":\"operator\",\"comment\":\"lab test\"}" | jq -r '.silenceID')
     # Expire early when done:
     curl -sX DELETE "localhost:19093/api/v2/silence/$SILENCE_ID"
     ```

After recovery, require a `resolved` payload at `http://localhost:18090/` as well as a successful create/cancel booking. Alertmanager silence state is ephemeral (`emptyDir`); the receiver keeps only its last 100 payloads in memory.

Stage 7 carries these components and scripts forward; substitute `stage7` in
the paths when that snapshot is installed. Teardown removes Probes and the
trust ConfigMap with the observability namespace.

Explain why internal success can coexist with edge failure, how a rule differs
from notification routing, and what a silence suppresses.

## Offline practice and blind troubleshooting

### Practice before bootstrapping (`learner-work/stage6/` and `promtool`)

Before deploying the full observability stack, practice authoring `flight`'s `ServiceMonitor`, `PrometheusRule` (recording + alert rules), and a `promtool test rules` unit test offline in [`learner-work/stage6/`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/learner-work/stage6/README.md). The chart already ships a `flight` ServiceMonitor, so this exercise is not applied to the cluster. For live authoring, see [Operate Prometheus, Task 3](./operate/prometheus.md#task-3-scrape-a-service-that-is-not-monitored-yet) and [Operate alerting](./operate/alerting.md):

```bash
mkdir -p learner-work/stage6/work
cp learner-work/stage6/starter/*.yaml learner-work/stage6/work/
# Complete servicemonitor.yaml, prometheusrule.yaml, and rules_test.yaml
bash learner-work/stage6/check.sh
bash learner-work/stage6/check.sh --solution   # verify against the reference solution
```

You can also run `promtool check rules` and `promtool test rules` directly against the Stage 6 booking SLO rules (`test/stage6_slo_rules_test.yaml`) after extracting `spec.groups` from the `PrometheusRule` CRD:

```bash
# Render or fetch PrometheusRule apollo-services and extract .spec for promtool
helm template apollo11 stages/stage6/helm/apollo11 -s templates/observability/prometheus/rules.yaml \
  | python3 -c 'import sys, yaml; d = yaml.safe_load(sys.stdin); print(yaml.safe_dump({"groups": d["spec"]["groups"]}, sort_keys=False))' \
  > /tmp/rules.yaml

promtool check rules /tmp/rules.yaml
cp test/stage6_slo_rules_test.yaml /tmp/stage6_slo_rules_test.yaml
promtool test rules /tmp/stage6_slo_rules_test.yaml
```

### Blind troubleshooting (`fault-drill.sh`)

Once the full Stage 6 stack is running, diagnose live telemetry and discovery failures without knowing the cause upfront using [`fault-drill.sh`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/scripts/fault-drill.sh):

```bash
bash stages/stage6/scripts/fault-drill.sh --list
bash stages/stage6/scripts/fault-drill.sh --inject --context kind-apollo11
# Follow Status -> Events -> Detail -> Logs -> Behavior (record in learner-work/EVIDENCE_TEMPLATE.md)
bash stages/stage6/scripts/fault-drill.sh --verify --context kind-apollo11
# Or reset cleanly:
bash stages/stage6/scripts/fault-drill.sh --restore --context kind-apollo11
```

Available drill IDs (`--inject-id <name>`): `servicemonitor-namespace-selector`, `notification-bad-redis-url`, `prometheusrule-label`, and `otel-collector-endpoint`.

## Operate it yourself

The steps above install and check the stack with scripts. These runbooks have you change it yourself, using the same object names:

| Runbook | You do |
|---|---|
| [Operate Prometheus](./operate/prometheus.md) | Write PromQL against Apollo's metrics, add a ServiceMonitor for Loki/Tempo/Alertmanager/Grafana/Prometheus, debug missing and down targets, contain identity's path-label leak, find versions, change retention through the Operator, compare with kube-prometheus-stack |
| [Operate alerting](./operate/alerting.md) | Write and `promtool`-test an `absent(up{job="search"})` alert, watch it go pending → firing → delivered → silenced → resolved, change Alertmanager routing and inhibition and reload it |
| [Operate Grafana](./operate/grafana.md) | Check datasources, use Explore, build a Booking SLO dashboard with a `service` variable, debug **No data**, load it as a provisioned ConfigMap |
| [Operate the Collector, Loki and Tempo](./operate/otel-loki-tempo.md) | Read the Collector's own metrics, add a processor, LogQL and TraceQL workouts, metric → trace → log for one failed booking |

## When something looks wrong

| You see | Likely cause | First command |
|---|---|---|
| ServiceMonitor exists, target missing | Selector or port name doesn't match the Service, or monitor lacks `app.kubernetes.io/part-of` | `kubectl get svc -n apollo-airlines-apps --show-labels`; `curl localhost:19090/api/v1/targets` |
| Target listed but `down` | Pods gone or `/metrics` failing | `curl -s localhost:19090/api/v1/targets \| jq '.data.activeTargets[] \| {job: .labels.job, lastError}'` |
| `apollo:booking_error_ratio:5m` returns `[]` | No eligible bookings in the window (by design) | Make a booking, wait 30–60 s |
| Grafana panel empty, Prometheus has data | Wrong time range or datasource, or Grafana not ready | `curl localhost:13000/api/health` |
| Target vanished, `ApolloServiceDown` silent | Deployment scaled to 0 or no endpoints: no target means no `up` series | `kubectl get endpointslices -n apollo-airlines-apps -l kubernetes.io/service-name=<svc>`; query `absent(up{job="<svc>"})` |
| Rule group missing from `/api/v1/rules` | `PrometheusRule` label or namespace not selected by `Prometheus/apollo` | `kubectl get prometheusrule -n apollo-observability --show-labels`; `kubectl logs deploy/prometheus-operator -n apollo-observability` |
| Alert firing in Prometheus, no payload at `alert-receiver` | Silence, inhibition, `group_wait`, or an edited Alertmanager config never reloaded | `curl -s localhost:19093/api/v2/alerts`; `curl -s localhost:19093/api/v2/status \| jq -r .config.original` |
| "Cannot save provisioned dashboard" in Grafana | Dashboards are provisioned from ConfigMaps | Export the JSON and ship it through the chart ([Operate Grafana](./operate/grafana.md#task-6-load-your-dashboard-the-way-the-chart-does)) |
| Old logs in Loki, no new ones | Alloy not running on that node | `kubectl get ds alloy -n apollo-observability` |
| Bookings work, no new traces | Collector can't export to Tempo | `kubectl logs -n apollo-observability ds/otel-collector --tail=20` |
| Trace missing one service | That hop didn't forward `traceparent` | Check the service's outbound call uses the request context |
| `\| json \| service="booking-service"` returns nothing | The JSON field `service` collides with the stream label `service`, so Loki renames it `service_extracted` | Filter with `service_extracted="booking-service"` or the stream label `service="booking"` |
| Tempo **Service Graph** tab is empty | Tempo's metrics-generator is not enabled in Stage 6, so no service-graph metrics exist | Expected; use the trace waterfall instead |
| TraceQL `{ service.name = "booking" }` errors or is empty | Attributes need a scope: `resource.` / `span.` or a leading `.` | Use `{ resource.service.name = "booking" }` |
| `signals-lab.sh` refuses a substage | You went backwards | `bash stages/stage6/scripts/teardown.sh --purge`, then start again |

The [troubleshooting page](./troubleshooting) has more.

## What this stage does not solve yet

| Limitation you can see now | Why it hurts | Fixed in |
|---|---|---|
| Every search goes search → flight → flight-db, even for identical queries | Repeated work; the database sees the full read rate | [Stage 7](./stage-7): Redis cache-aside |
| Replica counts are fixed per environment (dev 1, staging 2, prod 3) | Too many Pods at night, too few in a spike | [Stage 7](./stage-7): HPA |
| Stage 4's CPU/memory requests were educated guesses | Wasted capacity or throttling, and nothing suggests better values | [Stage 7](./stage-7): VPA recommendations |
| `kubectl top` returns nothing | No metrics-server on kind | [Stage 7](./stage-7) |
| No cluster metrics: no kube-state-metrics, node-exporter or cAdvisor targets | PromQL cannot answer "how often did booking restart?" or "is identity CPU-throttled?" | Optional add-on in [Operate Prometheus](./operate/prometheus.md#this-stack-compared-with-kube-prometheus-stack-and-cluster-metrics); production stacks use kube-prometheus-stack |
| Alerts fire but notify nobody | Routing, silence or receiver problem | Inspect Alertmanager alerts/silences and `svc/alert-receiver` payloads |
| Grafana allows anonymous access; its admin password is in `values.yaml` | Anyone who reaches Grafana can read operations data | [Stage 8](./stage-8) (planned): Command Module (security) |
| One Prometheus, one Loki, one Tempo, on local PVCs | Telemetry is lost if the node or volume is | [Stage 9](./stage-9) (planned): Lunar Orbit, on real cloud storage |
| A rollout is gated only by readiness; nothing checks the error ratio before it continues | A bad release spends the error budget before anyone reacts | [Stage 10](./stage-10) (planned): Argo Rollouts mission |

## The journey so far

| Concern | Launchpad | Ignition | Stage 1 | Stage 2 | Stage 3 | Stage 4 | Stage 5 | **Stage 6** |
|---|---|---|---|---|---|---|---|---|
| Runs on | One Docker host | 3-node kind | Same | Same | Same | Same | Same | Same |
| Unit of deployment | Compose service | Bare Pod | Deployment | Deployment | + StatefulSet | Same | Helm release | Same, + observability |
| Recovery | `restart:` | None | ReplicaSet | Same | Same | + probes restart / drain | + Argo CD self-heal | Same |
| Service discovery | Docker DNS | Pod IP | Service + DNS | + cross-namespace DNS | + headless Services | Same | Same | + ServiceMonitors |
| Entry point | `ports:` | `port-forward` | `ClusterIP` + `port-forward` | DNS → NodePort → Traefik + TLS → MetalLB → Envoy Gateway API | Envoy Gateway | Same | Same | + `grafana.apollo.local` |
| Config / secrets | `environment:` | Inline | ConfigMap / Secret | Same | Same | Same | Rendered from values | + `observability:` values |
| Data | Named volume | — | `emptyDir` | `emptyDir` | PVCs | Same | Same | + `1Gi` PVCs for Prometheus, Grafana, Loki, Tempo |
| Health checks | Compose healthcheck | None | Liveness + readiness | Same | Same | Startup / liveness / readiness | Same | + SLO and alerts |
| Resources | None | None | None | None | None | Requests = limits, PDBs | Per-env values | Same |
| How it's deployed | `docker compose up` | `kubectl apply` | `apply.sh` | Same | Same | Same | Helm / Kustomize / Argo CD | Same, + `signals-lab.sh` |
| Observability | `docker logs` | `kubectl logs` | `kubectl logs` | Same | Same | Same | Same | **Metrics, dashboards, SLO, logs, traces** |
| Scaling | Fixed | — | Fixed (2) | Fixed | Fixed | Fixed | Fixed per env | Fixed per env |

## Clean up

```bash
pkill -f 'port-forward' || true
bash stages/stage6/scripts/verify.sh --mode helm --env dev   # 212/212 Helm/dev checks (201/201 Kustomize/dev)
bash stages/stage6/scripts/teardown.sh --purge               # add --mode kustomize if you used it
kubectl get ns | grep apollo                                 # nothing
```

`--purge` removes the app, UI and observability namespaces, their PVCs, the controllers and the Operator CRDs. The kind cluster stays for Stage 7.

## You should now be able to explain

- Why Stage 5's zeroed `/metrics` stubs were not collected or updated per request, and what Stage 6's instrumentation and ServiceMonitors added.
- Why a ServiceMonitor existing does not mean Prometheus is collecting.
- Why a booking ID must never be a metric label.
- What `apollo:booking_error_ratio:5m` measures, why 4xx are excluded, and why "no data" is not "100%".
- Why a two-minute drill cannot prove a 28-day SLO.
- Why finding old log lines doesn't prove log shipping works now.
- How `traceparent` keeps one booking in one trace, and what happens when one hop drops it.
- Which signal answers "since when", which "where", and which "why".

**Next:** [Stage 7: Orbital Maneuvering briefing](./missions/orbital-maneuvering) uses these measurements to add a cache and autoscaling, and to prove whether they help.
