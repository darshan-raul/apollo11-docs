---
title: "Discovery and collection"
description: "Understand Prometheus scrape lifecycle, relabeling, Operator config compilation, the ServiceMonitor -> Service chain, Alloy DAG, and OTel Collector pipeline."
---

# Discovery and collection

*Stage 6 · Mission Operations*

:::info[What you will build and learn]
- Understand the **Prometheus scrape lifecycle** (`scrape_interval` vs `scrape_timeout`, staleness markers, `up`/`scrape_duration_seconds`/`scrape_samples_scraped`), **relabeling** (`relabel_configs` vs `metric_relabel_configs`), and **Operator compilation** (CRDs → gzipped Secret → `config-reloader` `/-/reload`).
- Trace every hop of the `Prometheus` → `ServiceMonitor` → `Service` (named `http` port) discovery chain.
- Understand the **Grafana Alloy component DAG** and **OTel Collector pipeline** (`Receivers → Processors → Exporters` + `Extensions`) before debugging live collectors.
- Know why `ServiceMonitor` existing is not proof—only `up` targets in `/api/v1/targets` prove scraping works.
:::

Pods get recreated constantly with brand-new IPs, so hardcoding Pod IPs in a `prometheus.yml` breaks on the first rollout. Stage 6 solves discovery declaratively for **all three signals** inside the shared `apollo-observability` namespace.

## 1. Prometheus scrape lifecycle, relabeling, and Operator compilation

### Scrape lifecycle and auto-generated series

Every target in Prometheus runs on a strict polling loop:
- **`scrape_interval` vs. `scrape_timeout`:** `scrape_interval` (e.g., `30s`) sets how often Prometheus polls `/metrics`. `scrape_timeout` (e.g., `10s`) caps how long Prometheus waits for one response and must always satisfy `scrape_timeout <= scrape_interval` so slow scrapes cannot overlap.
- **Auto-generated per-scrape series:** On every scrape attempt, Prometheus writes your app's metrics plus synthetic health series under the target's `job` and `instance` labels:
  - `up` (`1` if the scrape succeeded, `0` if unreachable or timed out)
  - `scrape_duration_seconds` (time taken to fetch and parse `/metrics`)
  - `scrape_samples_scraped` (number of samples ingested—useful for spotting cardinality spikes early)
- **Staleness markers & 5m lookback:** When a Pod terminates and disappears from Kubernetes discovery, Prometheus writes an explicit **staleness marker** (`NaN`) for its active series. Without that marker, PromQL's **5m lookback** window would keep returning the dead Pod's last values for up to 5 minutes.

### Two-stage relabeling pipeline

Prometheus runs two separate relabeling phases around every scrape:

| Stage | When it runs | Input labels | Typical use |
|---|---|---|---|
| **`relabel_configs`** | **Pre-scrape** (before opening HTTP connection to `/metrics`) | Kubernetes discovery metadata (`__meta_kubernetes_pod_name`, `__address__`) | Filter targets (`keep`/`drop`) and rewrite `job`, `instance`, `__address__`, or `__metrics_path__` |
| **`metric_relabel_configs`** | **Post-scrape** (after parsing `/metrics`, before TSDB write) | Metric `__name__` and exported labels | Drop noisy high-volume metrics or strip high-cardinality labels to protect TSDB RAM |

In a `ServiceMonitor` the same two phases are the endpoint fields `relabelings` and `metricRelabelings`. Each rule reads `sourceLabels`, matches `regex`, and applies an `action` (`replace` by default, `keep`, `drop`, `labeldrop`, …):

```yaml
endpoints:
  - port: http
    relabelings:                       # pre-scrape: copy the Pod's node into a target label
      - sourceLabels: [__meta_kubernetes_pod_node_name]
        targetLabel: node
    metricRelabelings:                 # post-scrape: never store Go GC summaries
      - sourceLabels: [__name__]
        regex: 'go_gc_.*'
        action: drop
```

Apollo's monitors use none of these, but two related fields decide where their labels come from:

- **`jobLabel: app`** sets the `job` label from the Service's `app` label (`job="booking"`). Without it, `job` is the Service name.
- **`honorLabels: true`** keeps labels the application exports (each service exports its own `service="…"`) when they clash with target labels the Operator adds (`namespace`, `service`, `pod`, `container`, `endpoint`). On a shared platform this is usually off, because it lets an exporter overwrite `namespace` or `job`.

### Prometheus Operator compilation model

You never hand-edit `prometheus.yml` inside `sts/prometheus-apollo`:
1. You declare `monitoring.coreos.com/v1` CRDs (`Prometheus`, `ServiceMonitor`, `PodMonitor`, `Probe`, `PrometheusRule`).
2. **Prometheus Operator** reconciles matching CRDs and compiles them into a **gzipped Kubernetes Secret** (`prometheus-apollo`).
3. The **`config-reloader`** sidecar container inside `sts/prometheus-apollo` watches that Secret and triggers `POST /-/reload` against Prometheus with **zero Pod restarts**.

## 2. Metrics: The `Prometheus` → `ServiceMonitor` → `Service` chain

<ServiceMonitorViz />

The **Prometheus Operator** (installed in `bundles/prometheus-operator-v0.93.0.yaml` outside the chart so its massive CRDs don't bloat Helm release Secrets) watches `ServiceMonitor` and `PrometheusRule` custom resources and generates Prometheus's scrape config automatically.

Compare the two objects side by side (`stages/stage6/helm/apollo11/templates/observability/`):

```yaml
# prometheus/deployment.yaml (trimmed)
kind: Prometheus                         # Operator creates StatefulSet/prometheus-apollo
metadata:
  name: apollo
  namespace: apollo-observability
spec:
  serviceMonitorNamespaceSelector:
    matchLabels: {kubernetes.io/metadata.name: apollo-observability}
  serviceMonitorSelector:
    matchLabels: {app.kubernetes.io/part-of: apollo-airlines}   # Hop 1: which ServiceMonitors Prometheus watches
  ruleNamespaceSelector:
    matchLabels: {kubernetes.io/metadata.name: apollo-observability}
  ruleSelector:
    matchLabels: {app.kubernetes.io/part-of: apollo-airlines}
  probeNamespaceSelector:
    matchLabels: {kubernetes.io/metadata.name: apollo-observability}
  probeSelector:
    matchLabels: {app.kubernetes.io/part-of: apollo-airlines}
  retention: "30d"
  storage: {volumeClaimTemplate: ...}    # 1Gi PVC preserves history across restarts
---
# servicemonitors/booking-sm.yaml (trimmed)
kind: ServiceMonitor
metadata:
  name: booking
  namespace: apollo-observability        # MUST match *NamespaceSelector above
  labels:
    app.kubernetes.io/part-of: apollo-airlines     # Matches Hop 1 above
spec:
  selector:
    matchLabels: {app: booking}                    # Hop 2: matches Service/booking labels
  namespaceSelector:
    any: true                                      # Hop 3: searches across namespaces (apollo-airlines-apps)
  endpoints:
    - port: http                                   # Hop 4: MUST match Service.spec.ports[].name ("http", not 8082!)
      path: /metrics
      interval: 30s
      honorLabels: true                            # keep the app's own `service` label
  jobLabel: app                                    # job = the Service's `app` label ("booking")
```

Two fields in the real monitors decide the labels you query by:

- **`jobLabel: app`:** copies the Service's `app` label into `job`, so the target is `job="booking"`. Without it, `job` would be the Service name.
- **`honorLabels: true`:** the app already exports a `service` label, and the Operator adds a target label with the same name. When labels clash, the scraped value wins only if `honorLabels` is true. Otherwise Prometheus renames the app's label to `exported_service`.

### Mandatory `Prometheus/apollo` discovery contract

Every `ServiceMonitor`, `PrometheusRule`, and `Probe` in Stage 6 must satisfy **both** sides of `Prometheus/apollo`'s selectors or the Operator ignores it silently:
- **`metadata.namespace: apollo-observability`** — `serviceMonitorNamespaceSelector`, `ruleNamespaceSelector`, and `probeNamespaceSelector` all require `kubernetes.io/metadata.name: apollo-observability`. Placing a `ServiceMonitor` in `apollo-airlines-apps` drops it silently.
- **`metadata.labels["app.kubernetes.io/part-of"]: apollo-airlines`** — required by `serviceMonitorSelector`, `ruleSelector`, and `probeSelector`.

### What this Prometheus collects, and what it does not

Apollo installs the Operator from a raw bundle, not the `kube-prometheus-stack` Helm chart most clusters use. The differences matter when you look for a metric:

| | Apollo Stage 6 | Typical `kube-prometheus-stack` |
|---|---|---|
| Scraped | Five backends (`http_requests_*`, Go/process metrics), Blackbox `probe_*` | Same kinds of app targets, plus nodes, kubelet/cAdvisor, kube-state-metrics, the stack itself |
| Pod/node metrics (`container_cpu_usage_seconds_total`, `kube_pod_container_status_restarts_total`, `node_*`) | **Absent** | Present |
| Monitor selector label | `app.kubernetes.io/part-of: apollo-airlines` | `release: <release-name>` (Apollo's monitors also carry `release: apollo11`, unused) |
| Alertmanager | Plain Deployment + ConfigMap | `Alertmanager` CR + `AlertmanagerConfig` CRDs |
| Self-monitoring / Watchdog | None | Included |

Nothing scrapes Prometheus, Alertmanager or Grafana, so a dead Alertmanager raises no alert. [Operate Prometheus](../../operate/prometheus.md#break-and-fix) adds a self-scrape and an always-firing Watchdog.

### Cardinality guardrails: `sampleLimit` and `enforcedSampleLimit`

Even with bounded route patterns, an accidental label change in one service can flood Prometheus with high-cardinality series. Prometheus Operator gives you two scrape-time circuit breakers that **fail a noisy scrape cleanly** instead of OOMKilling Prometheus:
- **`ServiceMonitor.spec.sampleLimit`:** Caps how many samples a single scrape of that `ServiceMonitor` may return (for example, `sampleLimit: 5000`). If a Pod exports more samples than the limit, Prometheus aborts that scrape and marks the target error in `/targets` without ingesting the burst.
- **`Prometheus.spec.enforcedSampleLimit`:** Sets a cluster-wide ceiling enforced across every `ServiceMonitor`, `PodMonitor`, and `Probe` managed by that `Prometheus` CR—protecting shared TSDB memory even if an application team forgets `sampleLimit` (a `ServiceMonitor` can specify a lower limit, never higher).

```yaml
# Prometheus CRD (cluster-wide ceiling) + ServiceMonitor CRD (per-service cap)
kind: Prometheus
spec:
  enforcedSampleLimit: 10000
---
kind: ServiceMonitor
spec:
  sampleLimit: 5000
```

### Other `monitoring.coreos.com/v1` CRDs: `PodMonitor` and `Probe`

`ServiceMonitor` is only one of Prometheus Operator's scrape CRDs (`monitoring.coreos.com/v1`):

| CRD | Targets selected | Use when |
|---|---|---|
| **`ServiceMonitor`** | Kubernetes `Service` + `Endpoints` | Standard backend Services with a named port (`port: http`) |
| **`PodMonitor`** | Pods directly (no `Service` needed) | Sidecars, Jobs, or exporters without a `Service` (`podMetricsEndpoints`) |
| **`Probe`** | External/synthetic HTTP/HTTPS URLs via Blackbox Exporter | Edge TLS, Gateway routes, and frontend reachability (`blackbox-internal`, `blackbox-edge`) |

```yaml
# PodMonitor example (scrapes Pod port by name without a Service)
apiVersion: monitoring.coreos.com/v1
kind: PodMonitor
metadata:
  name: custom-worker
  namespace: apollo-observability
  labels: {app.kubernetes.io/part-of: apollo-airlines}
spec:
  selector: {matchLabels: {app: custom-worker}}
  namespaceSelector: {matchNames: [apollo-airlines-apps]}
  podMetricsEndpoints:
    - port: metrics
      path: /metrics
---
# Probe example (blackbox.yaml — probes frontend Service via Blackbox Exporter)
apiVersion: monitoring.coreos.com/v1
kind: Probe
metadata:
  name: blackbox-internal
  namespace: apollo-observability
  labels: {app.kubernetes.io/part-of: apollo-airlines}
spec:
  interval: 15s
  module: http_2xx
  prober:
    url: blackbox.apollo-observability.svc:9115
  targets:
    staticConfig:
      static:
        - http://frontend.apollo-airlines-ui.svc:3000/healthz
```

*(Note: `Prometheus/apollo` configures `serviceMonitorSelector`, `ruleSelector`, and `probeSelector`, so Stage 6 actively reconciles `ServiceMonitor`, `PrometheusRule`, and `Probe` CRDs.)*

### The #1 silent failure in Prometheus Operator

Notice why `kubectl apply` gives zero warnings if discovery breaks:
1. Missing `app.kubernetes.io/part-of: apollo-airlines` or wrong `metadata.namespace` (not `apollo-observability`) → **ignored silently**.
2. Pointing `endpoints[].port` at a string the Service doesn't define—such as `port: "metrics"` or a quoted number `port: "8082"` instead of **`port: http` (the Service's named port)** → **matches zero endpoints silently**. `port` is a string holding the Service port **name**; an *unquoted* `port: 8082` is rejected by the API server's CRD schema validation, and numeric container ports belong in `targetPort` (for example `targetPort: 8082`).
3. Using Pod annotations (`prometheus.io/scrape: "true"`) → **ignored completely** by Prometheus Operator unless a `ServiceMonitor` exists.

## 3. Logs & Traces: Alloy component DAG and OTel Collector pipeline

Before inspecting `:12345` or `ds/otel-collector`, trace how each collector structures its pipeline:

- **Grafana Alloy component DAG (`loki/alloy.yaml`):** `grafana/alloy` runs as a `DaemonSet` (one Pod per node scoped to `spec.nodeName`), reading Pod logs through the Kubernetes `pods/log` API with zero host `/var/log/pods` mounts. Its configuration wires four components in sequence:
  1. `discovery.kubernetes` — watches Pods scheduled on the local node.
  2. `discovery.relabel` — filters namespaces to `apollo-airlines-(.*-)?(apps|ui)` and maps Pod label `app` to `service`.
  3. `loki.source.kubernetes` — tails matching container `stdout` streams via the Kubernetes API.
  4. `loki.write` — batches log streams (`namespace`, `service`, `pod`, `container`) and pushes them to Loki.
- **OTel Collector pipeline (`otel-collector/config.yaml`):** Instrumented Pods push OTLP gRPC (`:4317`) to `Service/otel-collector`, which load-balances across the DaemonSet's Pods (not node-local), and the Collector separates ingestion from storage across four building blocks:
  - **Receivers (`otlp`):** Accept OTLP gRPC (`:4317`) and HTTP (`:4318`) from Apollo Pods.
  - **Processors (`memory_limiter` → `batch`):** Protect Collector RAM under traffic spikes (`memory_limiter`) and group spans (`batch`, `timeout: 2s`) before forwarding.
  - **Exporters (`otlp/tempo`):** Ship batched spans to `tempo:4317`. A `debug` exporter is wired only into the `metrics` pipeline, so spans do not appear in the Collector's own logs.
  - **Extensions (`health_check`):** Expose liveness/readiness on `:13133`.
  - **Why decouple apps behind a Collector:** Centralizing buffering, backpressure protection, batching, attribute/PII redaction, and backend routing inside the Collector lets you change storage backends or sampling policies without recompiling or restarting application binaries.

## Inspect live discovery targets and collectors

```bash
kubectl get servicemonitor,prometheusrule,probe -n apollo-observability
kubectl get pods -n apollo-observability

# Inspect active targets inside Prometheus itself
kubectl port-forward -n apollo-observability svc/prometheus 19090:9090 >/dev/null 2>&1 &
PF_PID=$!
sleep 2
curl -s localhost:19090/api/v1/targets | jq -r '.data.activeTargets[] | "\(.labels.job) \(.health)"' | sort
kill $PF_PID
```

### Debugging missing targets, Operator reloads, and Alloy pipelines

- **Prometheus Web UI (`http://localhost:19090`):** Open **Status → Target health** (`/targets`; called *Targets* before Prometheus 3) to check scrape errors (`lastError`), and **Status → Service Discovery** (`/service-discovery`) to inspect `__meta_kubernetes_*` labels before and after relabeling—if a target appears in Service Discovery as **Dropped**, a selector or relabel rule excluded it.
- **Operator & config-reloader logs:** When a new `ServiceMonitor` or `PrometheusRule` fails validation or doesn't trigger a reload, inspect both controllers:

```bash
kubectl logs -n apollo-observability deploy/prometheus-operator --tail=30
kubectl logs -n apollo-observability sts/prometheus-apollo -c config-reloader --tail=30
```

- **Grafana Alloy `:12345` UI & logs:** Port-forward Alloy's built-in HTTP UI (`12345`) to view live `discovery.kubernetes`, `discovery.relabel`, and `loki.source.kubernetes` component health, or tail its logs directly:

```bash
kubectl -n apollo-observability port-forward ds/alloy 12345:12345
# Open http://localhost:12345 in a browser (or target a single Pod: port-forward pod/<alloy-pod> 12345:12345)
kubectl logs -n apollo-observability ds/alloy --tail=30
```

*(Want to author a `ServiceMonitor` from scratch? Complete the offline `flight` `ServiceMonitor` authoring exercise in `Apollo11/learner-work/stage6/` before running the full Stage 6 walkthrough. Then write a live monitor for Loki, Tempo, Alertmanager, Grafana, and Prometheus, relabel a real target, and diagnose down vs. missing targets in [Operate Prometheus](../../operate/prometheus.md#task-3-scrape-a-service-that-is-not-monitored-yet).)*

### What a production stack adds

Stage 6 builds the Operator setup by hand. Most clusters install **kube-prometheus-stack**, a community Helm chart that bundles the same Operator with kube-state-metrics, node-exporter, kubelet and cAdvisor scraping, an Operator-managed Alertmanager, Grafana, and hundreds of default rules and dashboards. Its Prometheus selects monitors labelled `release: <release-name>` by default. Stage 6 has no cluster metrics, so PromQL cannot see Pod restarts or CPU throttling. [Operate Prometheus](../../operate/prometheus.md#this-stack-compared-with-kube-prometheus-stack-and-cluster-metrics) compares the two setups side by side and shows a plain `scrape_configs` job next to a ServiceMonitor.

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: discovery and collection"
  questions={[
    {
      question: "Between a ServiceMonitor and Prometheus, which one actually sends HTTP GET /metrics requests to Apollo Pods?",
      options: [
        "The ServiceMonitor CRD scrapes Pods directly.",
        "Prometheus sends the HTTP GET /metrics requests; Prometheus Operator translates matching ServiceMonitors into Prometheus scrape configs.",
        "Grafana Alloy scrapes /metrics."
      ],
      answer: 1,
      explanation: "ServiceMonitor is declarative discovery metadata; the Prometheus Pods execute the scrapes."
    },
    {
      question: "If a ServiceMonitor sets endpoints[0].port to the quoted string \"8082\" (or 'metrics') instead of 'http', what happens?",
      options: [
        "Prometheus gets zero targets from it, silently: endpoints[].port references Service.spec.ports[].name, and no port has that name.",
        "Prometheus automatically falls back to the first Service port.",
        "kube-apiserver rejects the YAML."
      ],
      answer: 0,
      explanation: "port is a Service port NAME, so any valid string is accepted by the API server and silently matches nothing if no port has that name. An unquoted 8082 is different: the CRD types port as a string, so the API server rejects it. Always verify the Service exposes a matching named port (name: http), or use targetPort to select a container port by number."
    },
    {
      question: "Why does Stage 6 deploy Alloy as a DaemonSet scoped to spec.nodeName instead of a 1-replica Deployment?",
      options: [
        "To distribute log streaming per node across every Pod without overwhelming one collector.",
        "Because Deployments cannot talk to Loki.",
        "To replace Prometheus."
      ],
      answer: 0,
      explanation: "One Alloy collector per node scales log ingestion naturally with node count."
    }
  ]}
/>

Next: [Queries, alerts and objectives](./queries-alerts-and-objectives) teaches PromQL step by step and builds Apollo's 99.5% booking SLO.
