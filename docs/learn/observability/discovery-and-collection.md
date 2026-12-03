---
title: "Discovery and collection"
description: "See how Prometheus Operator turns ServiceMonitor CRDs into scrape targets, why silent selector mismatches happen, and how OTel Collector and Alloy fit in."
---

# Discovery and collection

*Stage 6 · Mission Operations*

:::info[What you will build and learn]
- Separate the **Prometheus Operator** (watches CRDs) from **Prometheus** (actually scrapes `/metrics`).
- Trace the three-hop selector chain from `Prometheus` → `ServiceMonitor` → `Service` (named port `http`).
- Inspect live `ServiceMonitor`s, Prometheus targets, OTel Collector, and Grafana Alloy in `apollo-observability`.
:::

## How Prometheus discovers Apollo Pods without hardcoded IPs

In `apollo-observability`, you never edit a static `prometheus.yml` list of Pod IPs. Instead, **Prometheus Operator** watches `ServiceMonitor` and `PrometheusRule` Custom Resources and generates Prometheus's scrape config automatically:

```yaml
# ServiceMonitor for booking (trimmed)
kind: ServiceMonitor
metadata:
  name: booking
  namespace: apollo-observability
  labels:
    app.kubernetes.io/part-of: apollo-airlines   # 1. Matched by Prometheus.spec.serviceMonitorSelector
spec:
  selector:
    matchLabels: {app: booking}                  # 2. Matches Service/booking labels
  namespaceSelector:
    any: true                                    # 3. Looks across namespaces (apollo-airlines-apps)
  endpoints:
    - port: http                                 # 4. MUST match Service.spec.ports[].name ("http", not "8082")
      path: /metrics
      interval: 30s
```

**The #1 silent failure in Prometheus Operator:** If `app.kubernetes.io/part-of: apollo-airlines` is missing on the `ServiceMonitor`, or `namespaceSelector` misses `apollo-airlines-apps`, or `Service/booking` omits `name: http` on port `8082`, `kubectl apply` succeeds quietly and Prometheus scrapes **zero** targets!

*(Note: Stage 6 also keeps `prometheus.io/scrape` Pod annotations in templates, yet this Operator-managed Prometheus ignores them—only `ServiceMonitor`s register scrape targets.)*

## Inspect collectors and live targets

```bash
kubectl get servicemonitor,prometheusrule -n apollo-observability
kubectl get pods -n apollo-observability

# Port-forward Prometheus and inspect active scrape targets
kubectl port-forward -n apollo-observability svc/prometheus 19090:9090 >/dev/null 2>&1 &
PF_PID=$!
sleep 2
curl -s localhost:19090/api/v1/targets | jq -r '.data.activeTargets[] | "\(.labels.job) \(.health)"' | sort
kill $PF_PID
```

Confirm all five Apollo services (`booking`, `flight`, `identity`, `notification`, `search`) show `up`—and remember: `ServiceMonitor` existing is only configuration; **`up` targets in `/api/v1/targets` prove collection.**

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
      explanation: "ServiceMonitor is declarative discovery metadata; Prometheus executes the scrapes."
    },
    {
      question: "You deploy a new ServiceMonitor in apollo-observability, yet Prometheus /api/v1/targets never lists it. What are the top three things to check?",
      options: [
        "ServiceMonitor metadata.labels (serviceMonitorSelector), spec.namespaceSelector, and matching named port (port: http) on the target Service.",
        "Restarting Grafana.",
        "Changing imagePullPolicy to Always."
      ],
      answer: 0,
      explanation: "Every hop in the selector chain (Prometheus -> ServiceMonitor -> Service -> named port) must match or the ServiceMonitor is silently skipped."
    },
    {
      question: "In Stage 6, if a ServiceMonitor points at port: 8082 instead of port: http, what happens?",
      options: [
        "Prometheus fails to match the endpoint because ServiceMonitor endpoints reference port names (http), not raw port numbers.",
        "Prometheus automatically guesses 8082.",
        "kube-apiserver rewrites 8082 to http."
      ],
      answer: 0,
      explanation: "ServiceMonitor endpoints.port matches Service.spec.ports[].name (http), not the integer port number."
    }
  ]}
/>

Next: [Queries, alerts and objectives](./queries-alerts-and-objectives) turns those scraped metrics into PromQL latency/error queries, an error-budget SLO, and Alertmanager notifications.
