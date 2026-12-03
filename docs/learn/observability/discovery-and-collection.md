---
title: "Discovery and collection"
description: "Trace the Prometheus -> ServiceMonitor -> Service selector chain, see Alloy and OTel Collector configs, and avoid silent scrape/collection drops."
---

# Discovery and collection

*Stage 6 · Mission Operations*

:::info[What you will build and learn]
- Separate the **Prometheus Operator** (reconciles CRDs) from **Prometheus** (executes scrapes).
- Trace every hop of the `Prometheus` → `ServiceMonitor` → `Service` (named `http` port) discovery chain.
- Read the real `Alloy` log collector and `OTel Collector` pipelines in `apollo-observability`.
- Know why `ServiceMonitor` existing is not proof—only `up` targets in `/api/v1/targets` prove scraping works.
:::

Pods get recreated constantly with brand-new IPs, so hardcoding Pod IPs in a `prometheus.yml` breaks on the first rollout. Stage 6 solves discovery declaratively for **all three signals** inside the shared `apollo-observability` namespace.

## 1. Metrics: The `Prometheus` → `ServiceMonitor` → `Service` chain

<ServiceMonitorViz />

The **Prometheus Operator** (installed in `bundles/prometheus-operator-v0.93.0.yaml` outside the chart so its massive CRDs don't bloat Helm release Secrets) watches `ServiceMonitor` and `PrometheusRule` custom resources and generates Prometheus's scrape config automatically.

Compare the two objects side by side (`stages/stage6/helm/apollo11/templates/observability/`):

```yaml
# prometheus/deployment.yaml (trimmed)
kind: Prometheus                         # Operator creates a StatefulSet from this CRD
spec:
  serviceMonitorSelector:
    matchLabels:
      app.kubernetes.io/part-of: apollo-airlines   # Hop 1: which ServiceMonitors Prometheus watches
  retention: "30d"
  storage: {volumeClaimTemplate: ...}    # 1Gi PVC preserves history across restarts
---
# servicemonitors/booking-sm.yaml (trimmed)
kind: ServiceMonitor
metadata:
  name: booking
  namespace: apollo-observability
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
```

### The #1 silent failure in Prometheus Operator

Notice why `kubectl apply` gives zero warnings if discovery breaks:
1. Missing `app.kubernetes.io/part-of: apollo-airlines` on the `ServiceMonitor` → **ignored silently**.
2. Writing `port: 8082` (integer) instead of **`port: http` (the Service's named port)** → **matches zero endpoints silently**.
3. Using Pod annotations (`prometheus.io/scrape: "true"`) → **ignored completely** by Prometheus Operator unless a `ServiceMonitor` exists.

## 2. Logs & Traces: Alloy DaemonSet and OTel Collector

- **Logs (`loki/alloy.yaml`):** `grafana/alloy` runs as a `DaemonSet` (one Pod per node scoped to `spec.nodeName`), reads Pod logs over the Kubernetes `pods/log` API (`loki.source.kubernetes`—no host `/var/log/pods` mounts needed), filters to `apollo-airlines-(.*-)?(apps|ui)`, and pushes streams (`namespace`, `service`, `pod`, `container`) to Loki.
- **Traces (`otel-collector/config.yaml`):** Instrumented Pods push OTLP gRPC (`:4317`) to one nearby `otel-collector` endpoint, which enforces `memory_limiter` + `batch` (`timeout: 2s`) before exporting to `tempo:4317`.

## Inspect live discovery targets and collectors

```bash
kubectl get servicemonitor,prometheusrule -n apollo-observability
kubectl get pods -n apollo-observability

# Inspect active targets inside Prometheus itself
kubectl port-forward -n apollo-observability svc/prometheus 19090:9090 >/dev/null 2>&1 &
PF_PID=$!
sleep 2
curl -s localhost:19090/api/v1/targets | jq -r '.data.activeTargets[] | "\(.labels.job) \(.health)"' | sort
kill $PF_PID
```

*(Want to author a `ServiceMonitor` from scratch? Complete the offline `flight` `ServiceMonitor` authoring exercise in `Apollo11/learner-work/stage6/` before running the full Stage 6 walkthrough.)*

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
      question: "If a ServiceMonitor sets endpoints[0].port to 8082 instead of 'http', what happens?",
      options: [
        "Prometheus scrapes zero targets silently because ServiceMonitor endpoints reference Service.spec.ports[].name, not port numbers.",
        "Prometheus automatically falls back to 8082.",
        "kube-apiserver rejects the YAML."
      ],
      answer: 0,
      explanation: "Always verify the target Service exposes a matching named port (name: http)."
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
