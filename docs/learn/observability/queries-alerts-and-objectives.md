---
title: "Queries, alerts and objectives"
description: "Query Prometheus with rate() and histogram_quantile(), understand Apollo's 99.5% booking SLO and burn-rate alerts, and separate Alertmanager from remediation."
---

# Queries, alerts and objectives

*Stage 6 · Mission Operations*

:::info[What you will build and learn]
- Write practical PromQL queries with **`rate()`** and **`histogram_quantile()`** (p95 latency).
- Understand Apollo's **99.5% booking SLO**, error budget, and why `4xx` client errors don't burn error budget.
- Separate **Prometheus** (evaluates `PrometheusRule`), **Alertmanager** (routes/silences notifications—never restarts Pods!), and **Blackbox Exporter** (synthetic edge probes).
:::

## Practical PromQL in 3 patterns

Run these against Prometheus (`kubectl port-forward -n apollo-observability svc/prometheus 19090:9090`):

1. **Request rate per service:**
   `sum by (service) (rate(http_requests_total[2m]))`
2. **5xx error rate:**
   `sum by (service) (rate(http_requests_total{status=~"5.."}[5m]))`
3. **p95 latency (in ms) from histogram buckets:**
   `histogram_quantile(0.95, sum by (le, service) (rate(http_request_duration_ms_bucket[5m])))`

## Turning "Is booking OK?" into a number (Apollo's 99.5% SLO)

In `stages/stage6/helm/apollo11/templates/observability/prometheus/rules.yaml`, Apollo defines a **99.5% Service Level Objective (SLO)** for `POST /api/bookings` (`0.5%` error budget over 28 days):
- **Only `2xx` and `5xx` count as eligible requests:** A wrong password (`401`) or sold-out flight (`409`) is the service working properly—not an outage burning your error budget.
- **No traffic = empty, not `100%` healthy:** Dividing by zero traffic would falsely hide an outage where nothing can reach `booking` at all.
- **Multi-window burn-rate alert (`ApolloBookingErrorBudgetBurn`):** Checks both `5m` and `1h` windows (`> 14.4 × 0.005`) for `2m` so alerts fire fast on real incidents without paging on a 10-second blip.

**Remember what each component does NOT do:**
- **Prometheus** evaluates alert rules and sends firing alerts to **Alertmanager**; it never restarts failing Pods.
- **Alertmanager** deduplicates, groups, silences, and routes notifications—it never runs `kubectl` or fixes broken services.
- **Blackbox Exporter** probes HTTP/HTTPS endpoints synthetically from outside (`booking.apollo.local`) so you catch Gateway/TLS failures even when internal Pod metrics look fine.

*(Practice writing and unit-testing your own `PrometheusRule` offline with `promtool test rules` in `Apollo11/learner-work/stage6/`!)*

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: queries, alerts, and objectives"
  questions={[
    {
      question: "Why does Apollo's booking SLO exclude 4xx responses (like 401 bad password or 409 flight full) when calculating error budget burn?",
      options: [
        "Prometheus cannot count 4xx status codes.",
        "4xx responses are valid client errors (expected business validation), whereas only 5xx server failures spend reliability budget.",
        "4xx errors are recorded in Tempo instead."
      ],
      answer: 1,
      explanation: "SLOs measure service reliability (2xx vs 5xx), not whether users typed a wrong password."
    },
    {
      question: "ApolloBookingErrorBudgetBurn fires and reaches Alertmanager. What does Alertmanager do?",
      options: [
        "Scales booking to 5 replicas.",
        "Deduplicates, groups, applies any active silences, and routes the alert notification to configured receivers.",
        "Restarts booking-db-0."
      ],
      answer: 1,
      explanation: "Alertmanager manages alert delivery, grouping, and silences—never cluster remediation."
    },
    {
      question: "If Envoy Gateway's TLS Secret breaks so passengers get TLS errors at the edge while booking Pods stay Ready, which metric source catches the outage?",
      options: [
        "booking's internal /metrics.",
        "Blackbox Exporter probing the external HTTPS endpoint.",
        "Loki stream labels."
      ],
      answer: 1,
      explanation: "External blackbox probes test the real edge path from outside the app Pods."
    }
  ]}
/>

Next: [Logs](./logs) shows how Grafana Alloy collects JSON logs into Loki—and why `trace_id` must stay out of Loki stream labels.
