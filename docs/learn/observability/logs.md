---
title: "Logs"
description: "Structured logs, the Alloy → Loki pipeline, and what a log line can prove."
---

# Logs

*Stage 6 · Mission Operations*

:::info[What you will learn]
- Explain why containers emit **structured JSON to `stdout`** instead of managing log files or calling log servers directly.
- Trace the Stage 6 **Grafana Alloy → Grafana Loki** log pipeline, including how Alloy discovers local Pods and maps Kubernetes metadata into Loki stream labels.
- Explain **Loki's label-indexed architecture** (why Loki indexes labels rather than full-text lines, and why `trace_id` and `request_id` stay inside the JSON body rather than becoming labels).
- Write efficient **LogQL** queries combining stream selectors, line filters, and `| json` field filters, and prove live log delivery with a fresh marker.
:::

## Why kubectl logs fails across ephemeral replicas

Prometheus tells you `apollo:booking_error_ratio:5m` spiked to `0.42` at 14:30 UTC. A metric cannot tell you whether `booking` failed because `flight` returned HTTP `503`, `booking-db` threw a unique-constraint violation, or JSON unmarshaling failed on a malformed payload.

Running `kubectl logs -n apollo-airlines-apps deploy/booking` helps for one live Pod, but breaks down immediately in real operations:

- **Ephemeral Pods:** When a Pod is OOMKilled, evicted, or replaced during a rollout, its local container log file disappears with it.
- **Multi-replica / multi-service fan-out:** A single booking touches `booking` (2 replicas), `identity` (2 replicas), `flight` (2 replicas), and `notification` (2 replicas). Manually grepping eight Pod streams does not scale.
- **Unstructured text is brittle:** Parsing `ERROR booking failed for user 1234: duplicate key` with regex breaks the moment a developer edits the message string.

## Structured stdout JSON, Alloy DaemonSet collection, and Loki's label index

<FlowStepper
  title="Kubernetes Structured Log Pipeline: stdout -> containerd -> Alloy -> Loki -> Grafana"
  subtitle="Applications write JSON to stdout without knowing Loki exists; containerd and Grafana Alloy handle rotation, metadata enrichment, and push."
  viewBox="0 0 780 220"
  nodes={[
    {id: "app", label: "App Container", sublabel: "logContext() JSON -> stdout", x: 85, y: 110, width: 145, height: 64, tone: "workload"},
    {id: "cri", label: "containerd + kubelet", sublabel: "/var/log/pods (rotated)", x: 265, y: 110, width: 155, height: 64, tone: "edge"},
    {id: "alloy", label: "Grafana Alloy", sublabel: "DaemonSet scoped to NODE_NAME", x: 460, y: 110, width: 165, height: 64, tone: "control"},
    {id: "loki", label: "Loki v2.9.8 + Grafana", sublabel: "TSDB v13 index (168h) / LogQL", x: 670, y: 110, width: 165, height: 64, tone: "data"},
  ]}
  edges={[
    {id: "e1", from: "app", to: "cri", label: "stdout pipe", tone: "workload"},
    {id: "e2", from: "cri", to: "alloy", label: "pods/log + labels", tone: "edge"},
    {id: "e3", from: "alloy", to: "loki", label: "POST /loki/api/v1/push", tone: "control"},
  ]}
  steps={[
    {
      title: "1. Process emits single-line JSON to stdout",
      badge: "logContext()",
      description: "Service code writes structured JSON lines (timestamp, level, trace_id, msg) to stdout without any log-shipping SDK or local disk config.",
      activeNodes: ["app"],
      activeEdges: [],
    },
    {
      title: "2. containerd writes & rotates node log files; kubelet serves pods/log",
      badge: "CRI rotation",
      description: "containerd captures stdout/stderr into node-local rotated files and exposes them via kubelet / kube-apiserver pods/log streams.",
      activeNodes: ["app", "cri"],
      activeEdges: ["e1"],
    },
    {
      title: "3. Grafana Alloy enriches Kubernetes labels (namespace, service, pod)",
      badge: "DaemonSet",
      description: "Grafana Alloy watches pods on its local NODE_NAME and attaches low-cardinality Kubernetes stream labels (namespace, service, pod, container).",
      activeNodes: ["cri", "alloy"],
      activeEdges: ["e2"],
    },
    {
      title: "4. Loki indexes labels (TSDB v13, 168h) for Grafana LogQL queries",
      badge: "LogQL",
      description: "Alloy pushes batches to Loki (HTTP POST /loki/api/v1/push); Grafana Explore runs fast LogQL queries correlated by trace_id.",
      activeNodes: ["alloy", "loki"],
      activeEdges: ["e3"],
    },
  ]}
/>

### 1. Why structured JSON to `stdout`

Every Apollo service writes one single-line JSON object per event to `stdout` (`logContext()` in Go, `log_json()` in Python):

```json
{
  "timestamp": "2026-10-24T10:14:22Z",
  "level": "INFO",
  "service": "booking-service",
  "request_id": "stage6-9a1b2c3d4e5f60718293a4b5c6d7e8f9",
  "trace_id": "9a1b2c3d4e5f60718293a4b5c6d7e8f9",
  "span_id": "3c8e71a904b2110f",
  "message": "Booking created",
  "ref": "AA-2026-4F9C1A"
}
```

- **No local file management:** Containers never rotate files or risk filling ephemeral storage. `containerd` captures `stdout`/`stderr` and enforces node-level log rotation.
- **Machine-parseable fields:** LogQL's `| json` parser extracts `level`, `trace_id`, `request_id`, and `ref` cleanly without regex guesswork.
- **Built-in signal correlation:** Because `logContext()` (Go) and `log_json()` (Python) read the active OpenTelemetry span and `X-Request-ID` from the request context, every request-scoped log in `booking`, `flight`, `search`, `notification`, and `identity` carries `request_id`, `trace_id`, and `span_id` (startup and shutdown `logJSON()` calls emit `"request_id": ""`).

### 2. Why Alloy uses a DaemonSet and `pods/log` instead of `Deployment` or `hostPath`

**Grafana Alloy** (`v1.18.0`) runs as a **`DaemonSet`** in `apollo-observability`, not a `Deployment`:

- **How `DaemonSet` differs from `Deployment`:** A `Deployment` maintains a target replica count (`spec.replicas`) anywhere in the cluster. A `DaemonSet` controller schedules **exactly one Pod onto every eligible node** (node-pinned via `spec.nodeName` / node affinity). When a new worker node joins the cluster, the `DaemonSet` controller automatically schedules an Alloy Pod onto it without editing replica counts. Inspect both objects together with `kubectl get ds,pods -n apollo-observability -l app.kubernetes.io/name=alloy`.
- **Why `loki.source.kubernetes` (`pods/log`) instead of privileged `hostPath` mounts:** Legacy collectors like Promtail required mounting the host node's `/var/log/pods` directory with a privileged `hostPath` volume. Apollo's Alloy DaemonSet mounts **only** its `alloy-config` ConfigMap (`/etc/alloy`)—no `hostPath` volumes at all. Instead, each Alloy Pod receives its own node name via the Downward API (`env NODE_NAME` from `spec.nodeName`), scopes `discovery.kubernetes` to `field = "spec.nodeName=" + sys.env("NODE_NAME")`, and tails logs through the Kubernetes API `pods/log` subresource using its `observability-stack` `ClusterRole`.
- **Label filtering & push:** `discovery.relabel` keeps only Apollo workloads (`apollo-airlines-(.*-)?(apps|ui)`) and maps four low-cardinality labels (`namespace`, `service` from Pod label `app`, `pod`, and `container`) before pushing batches to `http://loki.apollo-observability.svc.cluster.local:3100/loki/api/v1/push`.

### 3. How Loki indexes logs (and why it differs from Elasticsearch)

Loki follows the same cardinality philosophy as Prometheus:

- **Loki indexes only stream labels** (`{namespace="apollo-airlines-apps", service="booking", pod="booking-...", container="booking"}`), **not** the full text of every log line.
- Log lines belonging to the same label set are compressed into immutable chunks stored on disk (`/var/loki/chunks`, TSDB v13 index with 24h index periods and `168h` retention).
- When you run a LogQL query, Loki uses the **stream selector** (`{...}`) to narrow down the exact compressed chunks to read, then parallelizes line scanning (`|=`) and JSON parsing (`| json`) across those chunks.

:::warning[Never promote `trace_id` or `request_id` to Loki stream labels]
If you configured Alloy to extract `trace_id` as a Loki stream label, every single HTTP request would create a brand-new Loki stream with tiny uncompressed chunks and an exploding label index — the exact same cardinality failure mode as Prometheus. Keep `trace_id` and `request_id` inside the JSON log body and filter them with `| json | trace_id="..."`.
:::

### What to log — and what never to log

| Always include | Never log |
|---|---|
| `trace_id`, `span_id`, `request_id` | Raw JWTs (`Authorization` header), `JWT_SECRET` |
| Structured `level`, error reason, upstream status code | Passwords, bcrypt hashes, database credentials |
| Safe domain identifiers (`ref` booking reference, `flight_id`) | Payment card numbers, personal identity documents |

### What Grafana Alloy and Loki do NOT do

Separating the **control/scheduling path** (`DaemonSet` controller → `kube-apiserver` → `kubelet`, plus `ClusterRole` `apollo-observability` granting `get/list/watch` on `pods` and `pods/log`) from the **data path** (container `stdout` → `containerd` node file → `pods/log` API stream → Alloy → `POST /loki/api/v1/push` → Loki) clarifies the exact guarantees of each layer:

| Component / layer | What it DOES | What it does NOT do |
|---|---|---|
| **Grafana Alloy (`DaemonSet`)** | Runs one Pod per node, reads `pods/log` for local Pods via `ClusterRole`, and attaches `namespace`, `service`, `pod`, and `container` labels | Does **not** mount `/var/log/pods` via `hostPath` in Stage 6 and does **not** invent missing JSON fields inside application logs |
| **`observability-stack` `ClusterRole`** | Grants read-only `get, list, watch` on `pods` and `pods/log` (plus Services/Endpoints/CRDs) | Does **not** grant write permissions or `exec` access into application Pods |
| **Grafana Loki (`v2.9.8`)** | Indexes low-cardinality stream labels in TSDB v13 and stores compressed log chunks (`1Gi` PVC, `168h` retention) | Does **not** full-text index log lines or promote `trace_id`/`request_id` to stream labels |
| **Historical Loki query results** | Confirms Loki's read path and stored chunks within the `168h` retention window | Does **not** prove Alloy is currently shipping new logs (only a fresh `X-Request-ID` marker proves live ingestion) |

## Anatomy of the Alloy DaemonSet, RBAC, and LogQL pipeline

### 0. Schema discovery for `DaemonSet`

Inspect the `DaemonSet` API contract before reading Apollo's `alloy` manifest:

```bash
kubectl api-resources | grep daemonsets
kubectl explain daemonset.spec.updateStrategy
kubectl explain daemonset.spec.template.spec
```

### 1. Alloy `DaemonSet` and `ClusterRole` `pods/log` wiring (`alloy.yaml` & `serviceaccount.yaml`)

Notice how `DaemonSet/alloy` binds to `observability-stack`, injects `NODE_NAME` via `fieldRef: { fieldPath: spec.nodeName }`, and mounts only `alloy-config` (while `ClusterRole/apollo-observability` grants `pods/log` read access):

```yaml
# stages/stage6/helm/apollo11/templates/observability/loki/alloy.yaml (trimmed)
apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: alloy
  namespace: apollo-observability
spec:
  selector:
    matchLabels: { app.kubernetes.io/name: alloy }
  template:
    spec:
      serviceAccountName: observability-stack    # Bound to ClusterRole with pods + pods/log
      containers:
        - name: alloy
          image: "grafana/alloy:v1.18.0"
          args: ["run", "/etc/alloy/config.alloy", "--server.http.listen-addr=0.0.0.0:12345"]
          env:
            - name: NODE_NAME
              valueFrom:
                fieldRef: { fieldPath: spec.nodeName }
          readinessProbe:
            httpGet: { path: /-/ready, port: http }
          volumeMounts:
            - { name: config, mountPath: /etc/alloy }  # No hostPath /var/log/pods mount
      volumes:
        - name: config
          configMap: { name: alloy-config }
```

```yaml
# stages/stage6/helm/apollo11/templates/observability/serviceaccount.yaml (trimmed)
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: apollo-observability
rules:
  - apiGroups: [""]
    resources: [services, endpoints, pods, pods/log, configmaps, namespaces]
    verbs: [get, list, watch]
```

### 2. Grafana Alloy pipeline (`alloy-config`)

```hcl
// stages/stage6/helm/apollo11/templates/observability/loki/alloy.yaml (trimmed)
discovery.kubernetes "pods" {
  role = "pod"
  selectors {
    role  = "pod"
    // Each DaemonSet Pod handles only Pods on its own Kubernetes node
    field = "spec.nodeName=" + sys.env("NODE_NAME")
  }
}

discovery.relabel "pod_logs" {
  targets = discovery.kubernetes.pods.targets
  rule {
    source_labels = ["__meta_kubernetes_namespace"]
    regex         = "apollo-airlines-(.*-)?(apps|ui)" // Ignore kube-system & observability noise
    action        = "keep"
  }
  rule {
    source_labels = ["__meta_kubernetes_namespace"]
    target_label  = "namespace"
  }
  rule {
    source_labels = ["__meta_kubernetes_pod_label_app"]
    target_label  = "service"  // Maps Pod label app="booking" -> Loki label service="booking"
  }
  rule {
    source_labels = ["__meta_kubernetes_pod_name"]
    target_label  = "pod"
  }
  rule {
    source_labels = ["__meta_kubernetes_pod_container_name"]
    target_label  = "container"
  }
}

loki.source.kubernetes "pods" {
  targets    = discovery.relabel.pod_logs.output
  forward_to = [loki.write.local.receiver]
}

loki.write "local" {
  endpoint {
    url = "http://loki.apollo-observability.svc.cluster.local:3100/loki/api/v1/push"
  }
}
```

### 3. Efficient LogQL query anatomy

Always order LogQL stages from **cheapest to most expensive**: stream selector first, fast substring line filter (`|=`) second, JSON parser (`| json`) third, parsed field filter fourth:

```logql
# 1. All ERROR logs from booking in apollo-airlines-apps
{namespace="apollo-airlines-apps", service="booking"} |= "ERROR" | json | level="ERROR"

# 2. Follow one request across all Apollo services by trace_id
{namespace="apollo-airlines-apps", service=~".+"} |= "9a1b2c3d4e5f60718293a4b5c6d7e8f9" | json | trace_id="9a1b2c3d4e5f60718293a4b5c6d7e8f9"

# 3. Follow one request by X-Request-ID marker
{namespace="apollo-airlines-apps"} |= "marker-1730000000" | json | request_id="marker-1730000000"
```

:::note[Stream label `service` vs. JSON field `service`]
In Apollo11, Alloy sets the Loki stream label `service="booking"` (from Pod label `app: booking`), while Go's `logContext()` writes `"service": "booking-service"` inside the JSON body. Put `service="booking"` inside `{...}` (the stream selector), and if you filter after `| json`, be aware that `| json` extracts the JSON `service` field into a parsed label.
:::

## Lab: Prove live log shipping with X-Request-ID and break Alloy scheduling

Port-forward Loki in a dedicated terminal:

```bash
kubectl port-forward -n apollo-observability svc/loki 13100:3100
```

### 1. Inspect: prove live log shipping with a unique request marker

Historical logs in Loki do **not** prove Alloy is shipping right now. Generate a fresh unique `X-Request-ID` marker and verify it appears in both `kubectl logs` (ground truth) and Loki:

```bash
MARKER="marker-$(date +%s)"
echo "Sending $MARKER"

kubectl exec -n apollo-airlines-apps deploy/flight -- \
  wget -qO- --header="X-Request-ID: $MARKER" "http://127.0.0.1:8081/api/flights" >/dev/null

# Wait briefly for Alloy batch flush, then query Loki HTTP API
sleep 5
curl -sG http://localhost:13100/loki/api/v1/query_range \
  --data-urlencode "query={namespace=\"apollo-airlines-apps\",service=\"flight\"} |= \"$MARKER\" | json | request_id=\"$MARKER\"" \
  --data-urlencode "limit=5" \
  | jq '.data.result[0].values'
```

Expected output (nanosecond timestamp, `count`, `request_id`, `span_id`, `timestamp`, and `trace_id` vary per run):

```json
[
  [
    "1729764862104912000",
    "{\"level\":\"INFO\",\"message\":\"Flight search\",\"count\":186,\"request_id\":\"marker-1729764862\",\"service\":\"flight-service\",\"span_id\":\"...\",\"timestamp\":\"2026-10-24T10:14:22Z\",\"trace_id\":\"...\"}"
  ]
]
```

### 2. Break: stop Alloy scheduling and observe stale-vs-live proof

Temporarily exclude all nodes from the `alloy` DaemonSet using a nonexistent `nodeSelector` (never delete Loki PVCs):

```bash
kubectl -n apollo-observability patch daemonset alloy --type=merge \
  -p '{"spec":{"template":{"spec":{"nodeSelector":{"apollo11.io/log-break":"true"}}}}}'

kubectl get pods -n apollo-observability -l app.kubernetes.io/name=alloy
```

Expected output: `No resources found in apollo-observability namespace.`

Now send a **new** marker (`MARKER_BROKEN`) and query Loki for both the old marker and the new marker:

```bash
MARKER_BROKEN="marker-broken-$(date +%s)"
kubectl exec -n apollo-airlines-apps deploy/flight -- \
  wget -qO- --header="X-Request-ID: $MARKER_BROKEN" "http://127.0.0.1:8081/api/flights" >/dev/null
sleep 5

# Old marker is STILL searchable in Loki:
curl -sG http://localhost:13100/loki/api/v1/query_range \
  --data-urlencode "query={namespace=\"apollo-airlines-apps\",service=\"flight\"} |= \"$MARKER\"" \
  | jq '.data.result | length'

# New marker is ABSENT (0 results), proving live ingestion stopped:
curl -sG http://localhost:13100/loki/api/v1/query_range \
  --data-urlencode "query={namespace=\"apollo-airlines-apps\",service=\"flight\"} |= \"$MARKER_BROKEN\"" \
  | jq '.data.result | length'
```

Expected output: `1` for `$MARKER`, `0` for `$MARKER_BROKEN`.

### 3. Recover: remove the temporary `nodeSelector` and prove live shipping resumes

```bash
kubectl -n apollo-observability patch daemonset alloy --type=merge \
  -p '{"spec":{"template":{"spec":{"nodeSelector":{"apollo11.io/log-break":null}}}}}'
kubectl -n apollo-observability rollout status daemonset/alloy --timeout=120s

MARKER_RECOVERED="marker-recovered-$(date +%s)"
kubectl exec -n apollo-airlines-apps deploy/flight -- \
  wget -qO- --header="X-Request-ID: $MARKER_RECOVERED" "http://127.0.0.1:8081/api/flights" >/dev/null
sleep 5

curl -sG http://localhost:13100/loki/api/v1/query_range \
  --data-urlencode "query={namespace=\"apollo-airlines-apps\",service=\"flight\"} |= \"$MARKER_RECOVERED\"" \
  | jq '.data.result | length'
```

Expected output: `1`.

## Diagnosing missing streams and slow LogQL queries

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| Loki returns historical logs, but new requests never appear | Alloy DaemonSet unscheduled, crash-looping, or unable to push to `loki:3100` | `kubectl get ds,pods -n apollo-observability -l app.kubernetes.io/name=alloy` and `kubectl logs -n apollo-observability ds/alloy --tail=30` | Fix Alloy scheduling/RBAC or Loki ingestion errors (`429` rate limit / `500`) |
| `kubectl logs` shows lines, but a specific namespace never appears in Loki | Namespace does not match Alloy's `discovery.relabel` regex `apollo-airlines-(.*-)?(apps\|ui)` | `kubectl get cm alloy-config -n apollo-observability -o yaml` | Update `discovery.relabel` `keep` regex to include the target namespace |
| Loki rejects pushed batches with `400 entry too far behind` | `reject_old_samples: true` (`reject_old_samples_max_age: 168h`) or node clock skew | Check Alloy logs for `400 Bad Request` responses from `/loki/api/v1/push` | Sync node NTP clocks; do not replay week-old logs into live Loki |
| LogQL query times out across a wide time window | Missing fast line filter (`\|=`) before `\| json`, forcing Loki to JSON-parse every line in the window | Inspect query in Grafana Explore | Add `\|= "<id>"` before `\| json` so non-matching lines are skipped cheaply |

## Logging pipeline misconceptions

- **"If Loki returns search results, the logging pipeline is healthy."** Loki retains chunks for `168h` (7 days). Seeing yesterday's logs proves Loki's read path works, not that Alloy is shipping today's logs. Always test with a fresh unique marker.
- **"Loki full-text indexes every word in every log line."** Loki only indexes stream labels (`namespace`, `service`, `pod`, `container`). Text search (`|=`) scans compressed chunks on demand, which is why narrow label selectors and pre-parse `|=` filters matter.
- **"Apps should log directly to Loki over HTTP to avoid running Alloy."** Coupling app code to Loki introduces network failure modes into business logic, loses crash/OOM startup logs, and duplicates Kubernetes metadata enrichment across every service.
- **"Logging full request headers and payloads speeds up debugging."** Logging `Authorization: Bearer ...` headers leaks valid passenger and `SERVICE` JWTs into centralized log storage, turning observability into a credential-exposure vulnerability.

## Self-check questions

<details>
<summary>1. Loki returns logs from 20 minutes ago when you query <code>&#123;service="booking"&#125;</code>, but a passenger reports an error 30 seconds ago that does not show up. How do you distinguish "the error never happened on booking" from "Alloy stopped shipping"?</summary>

Check `kubectl logs -n apollo-airlines-apps deploy/booking --tail=50` (ground truth directly from the Pod's container runtime) and send a request carrying a fresh unique `X-Request-ID` marker. If the marker appears in `kubectl logs` but never arrives in Loki, the Alloy → Loki pipeline is broken.
</details>

<details>
<summary>2. Why does Alloy run as a <code>DaemonSet</code> with <code>field = "spec.nodeName=" + sys.env("NODE_NAME")</code> instead of a single <code>Deployment</code> replica?</summary>

Sharding collection by `spec.nodeName` distributes log-tailing CPU, memory, and API stream load linearly as cluster nodes scale, guarantees every newly added node automatically receives a collector, and prevents a single centralized collector replica from becoming a bottleneck or single point of failure for all Pods in the cluster.
</details>

<details>
<summary>3. Compare these two LogQL queries over a 6-hour window:<br/>A: <code>&#123;namespace="apollo-airlines-apps"&#125; | json | trace_id="4bf92f..."</code><br/>B: <code>&#123;namespace="apollo-airlines-apps"&#125; |= "4bf92f..." | json | trace_id="4bf92f..."</code><br/>Why is B dramatically faster?</summary>

Loki does not index JSON fields. Query A forces Loki to run the JSON parser on *every single log line* emitted by every Apollo service over 6 hours before checking `trace_id`. Query B uses `|= "4bf92f..."` first to reject 99.99% of lines with a cheap byte-substring scan, invoking the JSON parser only on the handful of matching lines.
</details>

<details>
<summary>4. Why did Stage 6 configure Alloy to label streams with <code>namespace</code>, <code>service</code>, <code>pod</code>, and <code>container</code>, while leaving <code>trace_id</code> and <code>request_id</code> strictly inside the JSON body?</summary>

`namespace`, `service`, `pod`, and `container` have low, bounded cardinality, keeping Loki's TSDB label index small and fast. `trace_id` and `request_id` are unique per request; turning them into stream labels would create millions of single-line streams, fragmenting chunks and degrading both ingestion and query performance.
</details>

## Where this leads

Logs capture what happened inside one process at a time, but a single `POST /api/bookings` call crosses four services (`booking`, `identity`, `flight`, `notification`) plus PostgreSQL. Next: [Distributed traces](./traces).

## References

- [Grafana Loki Architecture (Labels vs. Full-Text Indexing)](https://grafana.com/docs/loki/latest/get-started/architecture/)
- [LogQL Query Language Reference](https://grafana.com/docs/loki/latest/query/)
- [Grafana Alloy `loki.source.kubernetes` Component](https://grafana.com/docs/alloy/latest/reference/components/loki/loki.source.kubernetes/)
- [Kubernetes Logging Architecture](https://kubernetes.io/docs/concepts/cluster-administration/logging/)
