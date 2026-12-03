---
title: "How signals leave a service"
description: "See how Apollo's Go and Python services expose /metrics (pull), push OTLP spans (:4317), propagate W3C traceparent, and log JSON to stdout."
---

# How signals leave a service

*Stage 6 · Mission Operations*

:::info[What you will build and learn]
- Contrast the three delivery directions: **pull** (`/metrics`), **push** (OTLP gRPC `:4317`), and **stdout** (JSON logs).
- Inspect live Prometheus metrics and structured JSON logs (`request_id`, `trace_id`, `span_id`) straight from `booking`.
- Understand how W3C `traceparent` links `booking` → `identity` / `flight` / `notification` into one trace.
:::

Stage 6 instruments all five Apollo backends (`booking`, `flight`, `search`, `notification` in Go; `identity` in Python) without changing their public REST APIs:

| Signal | Direction | Endpoint / Output | Where it goes |
|---|---|---|---|
| **Metrics** | **Pulled** by Prometheus | `GET /metrics` (`:8080`–`:8084`) | Prometheus scrapes every 30s |
| **Traces** | **Pushed** by app OTel SDK | OTLP gRPC (`otel-collector.apollo-observability.svc.cluster.local:4317`) | OTel Collector → Tempo |
| **Logs** | **Written** to `stdout` | Single-line JSON (`request_id`, `trace_id`, `span_id`, `level`, `msg`) | `kubelet` log file → Alloy DaemonSet → Loki |

**Two separate correlation IDs:** Stage 6 logs keep `request_id` (from `X-Request-ID`) and `trace_id` / `span_id` (from OpenTelemetry) as distinct JSON fields. And whenever `booking` calls `identity`, `flight`, or `notification`, it injects the W3C `traceparent` HTTP header so the downstream service joins the same trace instead of starting an orphaned root trace.

## Inspect live metrics and structured JSON logs from `booking`

```bash
kubectl exec -n apollo-airlines-apps deploy/booking -- \
  wget -qO- http://127.0.0.1:8082/metrics | grep -E '^http_requests_total' | head -n 5

kubectl logs -n apollo-airlines-apps deploy/booking --tail=5
```

Look for real Prometheus counter/histogram lines and single-line JSON logs containing `"service"`, `"level"`, `"trace_id"`, and `"request_id"`.

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: how signals leave a service"
  questions={[
    {
      question: "How do metrics, traces, and logs leave an Apollo Pod differently?",
      options: [
        "Prometheus pulls GET /metrics, the OTel SDK pushes spans to OTel Collector :4317, and JSON logs go to stdout for Alloy to collect.",
        "All three are pushed directly into Grafana.",
        "Prometheus scrapes stdout logs."
      ],
      answer: 0,
      explanation: "Metrics use pull scraping; OTLP traces push asynchronously to the Collector; logs write to stdout so pods stay decoupled from Loki."
    },
    {
      question: "If booking forgets to inject the W3C traceparent header when calling flight, what happens in Tempo?",
      options: [
        "flight creates a separate, disconnected root trace instead of a child span under booking.",
        "flight rejects the HTTP request with 400.",
        "OTel Collector guesses the parent span by timestamp."
      ],
      answer: 0,
      explanation: "Distributed tracing relies on explicit traceparent propagation across every HTTP boundary."
    },
    {
      question: "Why do Apollo Pods write JSON logs to stdout instead of directly opening HTTP connections to Loki?",
      options: [
        "Writing to stdout keeps app code simple and fast while the node's Alloy DaemonSet handles buffering and shipping to Loki.",
        "Loki only accepts plain text over SSH.",
        "Go cannot send JSON over HTTP."
      ],
      answer: 0,
      explanation: "Decoupling stdout logging from log shipping prevents a slow log backend from blocking application handlers."
    }
  ]}
/>

Next: [Discovery and collection](./discovery-and-collection) shows how Prometheus finds Targets via `ServiceMonitor`s and how Alloy and the OTel Collector run in `apollo-observability`.
