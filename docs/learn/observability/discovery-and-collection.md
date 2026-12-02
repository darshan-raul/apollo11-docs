---
title: "Discovery and collection"
description: "The four links from /metrics to a dashboard, ServiceMonitor anatomy, and diagnosing a missing metric."
---

# Discovery and collection

*Stage 6 · Mission Operations*

:::info[What you will learn]
- Trace the four-link Prometheus collection chain: **app `/metrics` exposition → Operator discovery (`ServiceMonitor`) → Prometheus HTTP scrape → PromQL/Grafana query**.
- Distinguish clearly between **what `ServiceMonitor` does** (declares discovery config) and **what Prometheus does** (watches Endpoints and performs the actual HTTP scrape).
- Read the selector chain connecting `Prometheus` CR → `ServiceMonitor` → `Service` → Pod endpoints in Apollo11 Stage 6.
- Diagnose whether a missing dashboard panel is a **discovery failure** (target absent) or a **scrape failure** (`health: down`, `up == 0`) using an inside-out checklist.
:::

## Why a blank Grafana panel has four distinct failure points

You open Grafana's *Apollo11 Overview* dashboard and the `search` request-rate panel is blank. Four completely different layers sit between `search`'s Go binary and that Grafana chart:

1. Does `search` actually expose Prometheus-formatted samples on `:8083/metrics`?
2. Did the Prometheus Operator discover `search`'s ServiceMonitor and compile it into Prometheus's scrape config?
3. Can Prometheus reach the `search` Pod IPs over the cluster network and parse the response within `scrapeTimeout`?
4. Is the Grafana panel's PromQL query matching the exact metric and label names stored in the TSDB?

Treating a blank panel as "Prometheus is broken" wastes incident time. Crucially, **creating a `ServiceMonitor` object is not the same as metrics arriving**: a `ServiceMonitor` is merely a declarative configuration input to the Prometheus Operator.

## Control plane vs. data plane: Operator reconciliation vs. HTTP scraping

In Stage 6, Prometheus runs via the **Prometheus Operator** (`v0.93.0`) in the `apollo-observability` namespace. Understanding the separation between control plane (configuration reconciliation) and data plane (HTTP scraping) makes every discovery bug obvious:

<ArchitectureCanvas
  title="Prometheus Operator Control Plane vs. Target Scrape Data Plane"
  subtitle="CRDs (Prometheus + ServiceMonitor) compile into prometheus.yaml.gz; Prometheus then discovers EndpointSlices live from kube-apiserver and scrapes Pods."
  flow={["ServiceMonitor CR", "Prometheus Operator", "Secret prometheus-apollo", "kube-apiserver SD", "GET /metrics"]}
  zones={[
    {
      id: "obs-cp",
      title: "Control Plane (Configuration Reconciliation)",
      subtitle: "Renders scrape config Secret",
      tone: "control",
      items: [
        {
          id: "obs-prom-cr",
          name: "Prometheus CR: apollo",
          badge: "apollo-observability",
          sublabel: "serviceMonitorSelector: part-of=apollo-airlines",
          tone: "control",
          detail: "Declares which ServiceMonitors belong to the Prometheus instance and sets TSDB retention/storage.",
          connectsTo: ["obs-op"],
        },
        {
          id: "obs-sm",
          name: "ServiceMonitor CR: booking",
          badge: "selector: app=booking",
          sublabel: "port: http · path: /metrics",
          tone: "control",
          detail: "Selects Service booking without hardcoding Pod IPs.",
          connectsTo: ["obs-op"],
        },
        {
          id: "obs-op",
          name: "Prometheus Operator",
          badge: "Reconciler",
          sublabel: "Generates & reloads config",
          tone: "control",
          detail: "Translates Prometheus + ServiceMonitor CRs into prometheus.yaml.gz.",
          connectsTo: ["obs-sec"],
        },
        {
          id: "obs-sec",
          name: "Secret: prometheus-apollo",
          badge: "prometheus.yaml.gz",
          sublabel: "Mounted into Prometheus Pod",
          tone: "data",
          detail: "Mounted read-only so config reloads take effect cleanly without editing YAML inside the Pod.",
          connectsTo: ["obs-prom-pod"],
        },
      ],
    },
    {
      id: "obs-dp",
      title: "Data Plane (Discovery & HTTP Scrape)",
      subtitle: "Watches EndpointSlices -> pulls /metrics every 30s",
      tone: "worker",
      items: [
        {
          id: "obs-k8s",
          name: "kube-apiserver",
          badge: "EndpointSlices",
          sublabel: "kubernetes_sd_configs watch",
          tone: "control",
          detail: "Streams live Ready Pod IP changes immediately as Deployments scale or roll.",
          connectsTo: ["obs-prom-pod"],
        },
        {
          id: "obs-prom-pod",
          name: "Prometheus Pod (v3.13.1)",
          badge: "Scrape 30s -> TSDB",
          sublabel: "Local TSDB 1Gi PVC (30d)",
          tone: "workload",
          detail: "Scrapes HTTP GET 10.244.x.y:8082/metrics on every Ready booking Pod and writes samples to local TSDB.",
          connectsTo: ["obs-app", "obs-graf"],
        },
        {
          id: "obs-app",
          name: "booking Pods",
          badge: "10.244.x.y:8082",
          sublabel: "/metrics HTTP endpoint",
          tone: "edge",
          detail: "Exposes Prometheus counters & histograms directly on Pod IP.",
        },
        {
          id: "obs-graf",
          name: "Grafana",
          badge: "PromQL queries",
          sublabel: "Dashboards & alerts",
          tone: "data",
          detail: "Queries TSDB over PromQL for RED dashboards and alerting.",
        },
      ],
    },
  ]}
/>

### The two-hop selector chain

For Prometheus to scrape `booking`, **two independent label selectors** must match, plus **RBAC** must permit Prometheus to list Services and Endpoints across namespaces:

1. **Prometheus CR → ServiceMonitor:** The `Prometheus` CR (`apollo`) specifies:
   - `serviceMonitorNamespaceSelector`: only watches `ServiceMonitor` objects in `apollo-observability`.
   - `serviceMonitorSelector`: only selects `ServiceMonitor` objects carrying label `app.kubernetes.io/part-of: apollo-airlines`.
2. **ServiceMonitor → Service → Pod Endpoints:** The `booking` `ServiceMonitor` specifies:
   - `namespaceSelector: { any: true }` (so it finds `booking` in `apollo-airlines-apps`, or dev/staging/prod namespaces).
   - `selector.matchLabels: { app: booking }` (matches the `Service` labels, **not** Pod labels directly).
   - `endpoints[0].port: http` (matches the **named port** `name: http` on the `Service`, **never** the numeric port `8082`).
3. **Prometheus Pod → Target Pods:** Using its `observability-stack` ServiceAccount (`ClusterRole` granting `get/list/watch` on `services`, `endpoints`, `pods`), Prometheus resolves the matching `Service` to its current Pod IPs via Kubernetes service discovery (`kubernetes_sd_configs`) and executes `HTTP GET http://<pod-ip>:8082/metrics` every `30s`.

:::note[Synthetic blackbox probing uses the same pattern]
In Stage 6, the `Prometheus` CR also defines `probeSelector` (`app.kubernetes.io/part-of: apollo-airlines`). A `Probe` CR instructs Prometheus to scrape **Blackbox Exporter** (`blackbox:9115`), which probes the internal frontend Service and the HTTPS Envoy Gateway IP, producing `probe_success` and `probe_ssl_earliest_cert_expiry`.
:::

### The four links and their failure signatures

| Link | Component | Failure signature | Where to verify |
|---|---|---|---|
| **1. Exposition** | App container (`:8082/metrics`) | `wget`/`curl` inside Pod fails, returns 404, or returns non-Prometheus JSON | `kubectl exec ... -- wget -qO- http://127.0.0.1:8082/metrics` |
| **2. Discovery** | `Prometheus` CR + `ServiceMonitor` + Operator + RBAC | Target is **completely absent** from Prometheus `/api/v1/targets` | `kubectl get servicemonitor`, check `serviceMonitorSelector` and Service `ports[].name` |
| **3. Scrape** | Prometheus Pod → Pod IP network & `/metrics` timeout | Target **is listed** in `/api/v1/targets`, but `health: "down"` and `up == 0` | Inspect `lastError` in `/api/v1/targets` (connection refused, timeout, 500, parse error) |
| **4. Query** | PromQL expression in Grafana or `curl` | Target is `health: "up"` and samples exist, but panel is empty | Run raw metric name (`http_requests_total`) in Prometheus to check exact label names |

### What `ServiceMonitor` and Prometheus Operator do NOT do

Separating the **control plane** (`Prometheus` and `ServiceMonitor` CRs → Prometheus Operator → `Secret/prometheus-apollo`) from the **data plane** (`kube-apiserver` `EndpointSlice` watch → Prometheus Pod `HTTP GET /metrics` → TSDB) clarifies what each resource actually owns:

| Component / CRD | What it DOES | What it does NOT do |
|---|---|---|
| **`ServiceMonitor` CR** | Declares which `Service` labels, namespaces, and named ports Prometheus should discover | Does **not** scrape Pods itself, validate that matching `Service` objects exist, or read `prometheus.io/scrape` Pod annotations (note `templates/apps/booking.yaml` still carries `prometheus.io/scrape`, `port`, and `path` annotations, which Prometheus Operator ignores) |
| **Prometheus Operator (`v0.93.0`)** | Watches `Prometheus`, `ServiceMonitor`, `PodMonitor`, `Probe`, and `PrometheusRule` CRDs and renders `prometheus.yaml.gz` into `Secret/prometheus-apollo` | Does **not** execute HTTP scrapes against `/metrics` or store TSDB samples |
| **`PodMonitor` CR** | Selects Pods directly via Pod labels when no `Service` exists (CRD is installed by `bundles/prometheus-operator-v0.93.0.yaml` and permitted in `observability-stack`'s `ClusterRole`) | Does **not** require a `Service`, and is **not** used for Apollo's five backend apps (Apollo uses `ServiceMonitor` for Services plus `Probe` for Blackbox Exporter) |
| **Prometheus Pod (`v3.13.1`)** | Watches Kubernetes `Endpoints`/`EndpointSlices` via `kubernetes_sd_configs` and performs `HTTP GET /metrics` every `30s` | Does **not** create `ServiceMonitor` objects or repair mislabeled `Service` ports |

## Anatomy of Prometheus, ServiceMonitor, and PodMonitor CRDs

### 0. Schema discovery (`monitoring.coreos.com/v1`) and Author-Before-Bootstrap

Inspect the installed Prometheus Operator CRDs and verify the `ServiceMonitor` vs. `PodMonitor` field contract directly against the API server before applying manifests:

```bash
kubectl api-resources --api-group=monitoring.coreos.com
kubectl explain servicemonitor.spec.endpoints
kubectl explain podmonitor.spec.podMetricsEndpoints
```

To practice authoring a valid `ServiceMonitor` for `flight` before deploying Stage 6, complete `learner-work/stage6/starter/servicemonitor.yaml` in `learner-work/stage6/work/` and validate offline (alongside the rule and test manifests) with `bash learner-work/stage6/check.sh`. When applying custom manifests to a live cluster, pre-flight check RBAC and CRD schema with `kubectl apply --dry-run=server -f <manifest.yaml>`.

### 1. The `Prometheus` custom resource

```yaml
# stages/stage6/helm/apollo11/templates/observability/prometheus/deployment.yaml (trimmed)
apiVersion: monitoring.coreos.com/v1
kind: Prometheus
metadata:
  name: apollo
  namespace: apollo-observability
spec:
  image: "quay.io/prometheus/prometheus:v3.13.1"
  replicas: 1
  serviceAccountName: observability-stack         # Needs ClusterRole to list Services/Endpoints
  serviceMonitorNamespaceSelector:
    matchLabels:
      kubernetes.io/metadata.name: apollo-observability  # Only reads ServiceMonitors in this ns
  serviceMonitorSelector:
    matchLabels:
      app.kubernetes.io/part-of: apollo-airlines  # Link 2A: must match ServiceMonitor metadata.labels
  ruleNamespaceSelector:
    matchLabels:
      kubernetes.io/metadata.name: apollo-observability
  ruleSelector:
    matchLabels:
      app.kubernetes.io/part-of: apollo-airlines
  retention: "30d"
```

### 2. The `booking` `ServiceMonitor`

```yaml
# stages/stage6/helm/apollo11/templates/observability/servicemonitors/booking-sm.yaml (trimmed)
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: booking
  namespace: apollo-observability                 # Matches serviceMonitorNamespaceSelector
  labels:
    app.kubernetes.io/name: booking
    app.kubernetes.io/part-of: apollo-airlines    # Matches serviceMonitorSelector!
    release: apollo11
spec:
  selector:
    matchLabels:
      app: booking                                # Link 2B: matches Service/booking metadata.labels
  namespaceSelector:
    any: true                                     # Discovers Service/booking in apollo-airlines-apps
  endpoints:
    - port: http                                  # MUST be Service port NAME ("http"), not 8082
      path: /metrics
      scheme: http
      interval: 30s                               # Scrape cadence
      scrapeTimeout: 10s                          # Must be <= interval
      honorLabels: true                           # Preserves app's own "service" label on collision
  jobLabel: app                                   # Sets Prometheus job="booking" from Service label
```

:::warning[Why `port: 8082` silently breaks discovery]
The Prometheus Operator matches `endpoints[].port` against `Service.spec.ports[].name` (a string), **not** `Service.spec.ports[].port` (an integer). Writing `port: "8082"` when the Service declares `name: http` causes the Operator to emit a scrape config that matches zero endpoints — the target vanishes with no error event on the ServiceMonitor.
:::

## Lab: Trace discovery from /metrics to /api/v1/targets

Keep Prometheus port-forwarded in one terminal (`kubectl port-forward -n apollo-observability svc/prometheus 19090:9090`).

### 1. Inspect: verify all four links from the inside out

```bash
# Link 1: app exposes Prometheus exposition text directly
kubectl exec -n apollo-airlines-apps deploy/search -- \
  wget -qO- http://127.0.0.1:8083/metrics | grep -m 3 '^http_requests_total'

# Link 2: ServiceMonitors exist in apollo-observability with matching selector labels
kubectl get servicemonitor -n apollo-observability --show-labels

# Link 3: Prometheus has active UP targets for all 5 Apollo backend services
curl -s http://localhost:19090/api/v1/targets \
  | jq -r '.data.activeTargets[] | "\(.scrapePool)\t\(.health)\t\(.scrapeUrl)"' | sort

# Link 3b: confirm zero targets have up == 0
curl -sG http://localhost:19090/api/v1/query --data-urlencode 'query=up == 0' | jq '.data.result'
```

Expected output (Pod IPs `10.244.x.y` vary per run, and target count per service matches the active environment's replica count—`1` in `values-dev.yaml`, `2` in default `values.yaml` / `values-staging.yaml`):

```text
serviceMonitor/apollo-observability/booking/0       up  http://10.244.1.14:8082/metrics
serviceMonitor/apollo-observability/booking/0       up  http://10.244.2.19:8082/metrics
serviceMonitor/apollo-observability/flight/0        up  http://10.244.1.15:8081/metrics
serviceMonitor/apollo-observability/flight/0        up  http://10.244.2.20:8081/metrics
serviceMonitor/apollo-observability/identity/0      up  http://10.244.1.12:8080/metrics
serviceMonitor/apollo-observability/identity/0      up  http://10.244.2.17:8080/metrics
serviceMonitor/apollo-observability/notification/0  up  http://10.244.1.16:8084/metrics
serviceMonitor/apollo-observability/notification/0  up  http://10.244.2.21:8084/metrics
serviceMonitor/apollo-observability/search/0        up  http://10.244.1.13:8083/metrics
serviceMonitor/apollo-observability/search/0        up  http://10.244.2.18:8083/metrics
```

### 2. Break: delete the `search` ServiceMonitor and observe discovery drop

Delete the `search` ServiceMonitor (do **not** delete the `search` Deployment — the app keeps serving normally):

```bash
kubectl delete servicemonitor search -n apollo-observability
```

Wait ~15–30 seconds for the Prometheus Operator to regenerate `prometheus-apollo` Secret and trigger a config reload, then re-query active targets:

```bash
curl -s http://localhost:19090/api/v1/targets \
  | jq -r '.data.activeTargets[] | select(.scrapePool | contains("search")) | "\(.scrapePool)\t\(.health)"'
```

Expected output: **empty** (zero lines). Notice that `up{job="search"}` does **not** become `0` — the target disappears completely from `activeTargets`, because this is a **discovery** break (Link 2), not a **scrape** break (Link 3).

### 3. Recover: restore from the declared chart and prove fresh samples arrive

Restore the `search` ServiceMonitor idempotently from `stages/stage6/` (avoid reapplying a saved `kubectl get -o yaml` dump, which embeds stale `resourceVersion` and `uid` fields). Because `signals-lab.sh` rejects backward substage transitions when `apollo-signal-progress` is already higher than the target argument, read your active substage first (defaulting to `6` when the full Stage 6 stack is deployed):

```bash
cd /home/darshan/projects/Apollo11/stages/stage6
CURRENT_SUBSTAGE=$(kubectl get cm apollo-signal-progress -n apollo-observability -o jsonpath='{.data.substage}' --ignore-not-found)
bash scripts/signals-lab.sh apply "${CURRENT_SUBSTAGE:-6}" helm
```

If you want to practice diagnosing a discovery failure blind without deleting the `ServiceMonitor` yourself, run the deterministic fault drill (which narrows `ServiceMonitor/search`'s `namespaceSelector` to `apollo-observability`), run `trace`/target checks, and restore cleanly afterward:

```bash
bash scripts/fault-drill.sh --inject-id servicemonitor-namespace-selector
# After diagnosing and fixing (or to verify/reset):
bash scripts/fault-drill.sh --verify
bash scripts/fault-drill.sh --restore
```

Wait ~30 seconds, verify `search` is back in `activeTargets` with `health: up`, send a fresh search request, and confirm `increase()` advances:

```bash
curl -s http://localhost:19090/api/v1/targets \
  | jq -r '.data.activeTargets[] | select(.scrapePool | contains("search")) | "\(.scrapePool)\t\(.health)\t\(.lastScrape)"'

kubectl exec -n apollo-airlines-apps deploy/search -- \
  wget -qO- "http://127.0.0.1:8083/api/search?origin=BOM&destination=SIN" >/dev/null
sleep 35
curl -sG http://localhost:19090/api/v1/query \
  --data-urlencode 'query=sum(increase(http_requests_total{service="search",path="/api/search"}[5m]))' | jq '.data.result'
```

## Diagnosing absent vs. down scrape targets

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| Target missing from `/api/v1/targets` | `ServiceMonitor` missing label `app.kubernetes.io/part-of: apollo-airlines` or placed in wrong namespace | `kubectl get prometheus apollo -n apollo-observability -o jsonpath='{.spec.serviceMonitorSelector}'` | Match `Prometheus.spec.serviceMonitorSelector` and `serviceMonitorNamespaceSelector` |
| Target missing despite matching `ServiceMonitor` labels | `spec.selector` doesn't match `Service` labels, or `endpoints[].port` uses number (`8082`) instead of port name (`http`) | `kubectl get svc booking -n apollo-airlines-apps -o jsonpath='{.metadata.labels}{"\n"}{.spec.ports}'` | Align `spec.selector.matchLabels` with Service labels and use `port: http` |
| Target listed in `/api/v1/targets` with `health: down` (`up == 0`) | Network blocked, wrong `path` (`/metric` typo), Pod crashing, or response > `scrapeTimeout` | `curl -s localhost:19090/api/v1/targets \| jq '.data.activeTargets[] \| select(.health!="up") \| {url:.scrapeUrl,err:.lastError}'` | Fix the underlying HTTP error reported in `lastError` |
| Operator logs `forbidden: cannot list resource "endpoints"` | Prometheus `serviceAccountName` lacks cluster-wide `get/list/watch` RBAC on `services`, `endpoints`, `pods` | `kubectl auth can-i list endpoints --as=system:serviceaccount:apollo-observability:observability-stack -A` | Bind required ClusterRole to `observability-stack` ServiceAccount |

## Prometheus Operator misconceptions

- **"The `ServiceMonitor` scrapes my Pods."** A `ServiceMonitor` is a passive Kubernetes CRD. The Prometheus Operator translates it into scrape config, and the **Prometheus Pod** executes the HTTP scrapes against Pod IPs.
- **"A missing target and a `down` target have the same cause."** A missing target means discovery failed (Link 2); a `down` target (`up == 0`) means discovery succeeded and the HTTP scrape failed (Link 3).
- **"If `ServiceMonitor` exists and `kubectl get servicemonitor` succeeds, metrics are being collected."** Kubernetes validates CRD schema, not whether any Service or Pod matches the selector. Always verify `/api/v1/targets` and advancing sample timestamps.
- **"Adding `prometheus.io/scrape: "true"` annotations on Pods is what makes Prometheus Operator scrape them."** Prometheus Operator ignores Pod annotations unless you explicitly configure custom `additionalScrapeConfigs`; in Stage 6, discovery is driven strictly by `ServiceMonitor` CRs.

## Self-check questions

<details>
<summary>1. You open <code>/api/v1/targets</code> and see <code>serviceMonitor/apollo-observability/booking/0</code> listed with <code>health: "down"</code> and <code>lastError: "Get http://10.244.1.14:8082/metrics: context deadline exceeded"</code>. Is this a discovery failure or a scrape failure?</summary>

A **scrape failure** (Link 3). Discovery worked completely — the Operator matched the `ServiceMonitor`, Prometheus resolved the `booking` Service to Pod IP `10.244.1.14`, and attempted to scrape `:8082/metrics`. The HTTP request timed out after `scrapeTimeout: 10s`, so check Pod CPU throttling, event-loop starvation, or network policy/connectivity between `apollo-observability` and `apollo-airlines-apps`.
</details>

<details>
<summary>2. You deploy a new microservice <code>loyalty</code> in <code>apollo-airlines-apps</code> with a <code>ServiceMonitor</code> in <code>apollo-airlines-apps</code> labeled <code>app.kubernetes.io/part-of: apollo-airlines</code>, yet it never appears in Prometheus. Why?</summary>

Check `Prometheus.spec.serviceMonitorNamespaceSelector` in `apollo`. It restricts discovery to `ServiceMonitor` resources located in `apollo-observability` (`kubernetes.io/metadata.name: apollo-observability`). A `ServiceMonitor` created inside `apollo-airlines-apps` is ignored by the Operator even when its labels match.
</details>

<details>
<summary>3. Why does <code>booking-sm.yaml</code> set <code>honorLabels: true</code>?</summary>

Both the application's `/metrics` payload (`http_requests_total{service="booking",...}`) and Prometheus's Kubernetes service discovery can attach labels with overlapping names. `honorLabels: true` instructs Prometheus to keep the label value emitted by the target rather than renaming it to `exported_service`, keeping PromQL queries consistent across services.
</details>

<details>
<summary>4. Why does the lab warn against backing up a live <code>ServiceMonitor</code> with <code>kubectl get -o yaml</code> and reapplying it later?</summary>

A live object dump includes server-managed metadata (`resourceVersion`, `uid`, `generation`). Reapplying it embeds `resourceVersion` into the `kubectl.kubernetes.io/last-applied-configuration` annotation, causing subsequent declarative applies (like `signals-lab.sh apply`) to fail with `metadata.resourceVersion: Invalid value`. Always restore from the declarative source (Helm chart or Kustomize base).
</details>

## Where this leads

Once Prometheus is reliably scraping all five Apollo services and writing samples to its TSDB, you need to turn raw series into operational queries, alerting rules, and an explicit booking availability SLO. Next: [Queries, alerts, and objectives](./queries-alerts-and-objectives).

## References

- [Prometheus Operator: ServiceMonitor Specification](https://prometheus-operator.dev/docs/api-reference/api/#monitoring.coreos.com/v1.ServiceMonitor)
- [Prometheus Operator: Troubleshooting ServiceMonitor Changes](https://prometheus-operator.dev/docs/getting-started/design/)
- [Prometheus HTTP API (`/api/v1/targets`)](https://prometheus.io/docs/prometheus/latest/querying/api/#targets)
- [Blackbox Exporter Configuration](https://github.com/prometheus/blackbox_exporter/blob/master/CONFIGURATION.md)
