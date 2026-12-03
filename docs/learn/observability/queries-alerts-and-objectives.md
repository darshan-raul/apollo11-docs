---
title: "Queries, alerts and objectives"
description: "Learn PromQL step by step (instant vs range vectors, rate(), sum by (le) with histogram_quantile()), read Apollo's 99.5% booking SLO and multi-window burn alerts, and separate Alertmanager from remediation."
---

# Queries, alerts and objectives

*Stage 6 · Mission Operations*

:::info[What you will build and learn]
- Build PromQL expressions from scratch: **instant vs. range vectors (`[5m]`)**, why counters require **`rate()`**, grouping with **`sum by (...)`**, and preserving **`le`** in **`histogram_quantile()`**.
- Query live Prometheus targets (`curl localhost:19090/api/v1/query`).
- Read Apollo's **99.5% booking SLO** recording rules and multi-window burn-rate alert in `prometheus/rules.yaml`.
- Separate **Prometheus** (`PrometheusRule`), **Alertmanager** (routes/silences notifications), and **Blackbox Exporter** (external HTTPS edge probes).
:::

Having `/metrics` scraped means nothing if you don't know how to ask questions of the time-series data. Let's build the exact PromQL patterns Apollo's dashboards and SLO alerts rely on.

## PromQL fundamentals in four building blocks

1. **Metric selector (Instant vector):**
   `http_requests_total{service="booking"}`
   Returns the latest cumulative total for each matching label set (`status="200"`, `status="502"`, …). Because **counters only go up** (resetting to `0` on Pod restart), querying a raw counter shows an ever-growing number, not current traffic.

2. **Range vector + `rate()`:**
   `rate(http_requests_total{service="booking"}[2m])`
   Adding `[2m]` selects all samples from the last 2 minutes; `rate()` converts that cumulative counter into **requests per second** and automatically handles Pod counter resets! *(Contrast with gauges like `process_resident_memory_bytes`, which go up and down naturally and do not use `rate()`.)*

3. **Label aggregation (`sum by (...)` + regex):**
   `sum by (service) (rate(http_requests_total{status=~"5.."}[5m]))`
   Sums across Pods/routes per service (keeping only `service`) and filters with regex `=~"5.."` for server failures.

4. **Histograms & `histogram_quantile()` (keep `le`!):**
   `histogram_quantile(0.95, sum by (le, service) (rate(http_request_duration_ms_bucket[5m])))`
   Prometheus histograms store cumulative counts inside buckets labeled `le` ("less than or equal": `50`, `100`, `250`, `+Inf`). **Critical rule:** whenever you aggregate buckets with `sum`, you **must include `le` in `sum by (le, ...)`**—dropping `le` erases the bucket boundaries and breaks `histogram_quantile()`.

Run these queries live against Prometheus (`kubectl port-forward -n apollo-observability svc/prometheus 19090:9090`):

```bash
curl -sG localhost:19090/api/v1/query \
  --data-urlencode 'query=sum by (service) (rate(http_requests_total[2m]))' | jq -r '.data.result[] | "\(.metric.service) \(.value[1])"'
```

## Reading Apollo's 99.5% booking SLO (`prometheus/rules.yaml`)

Instead of eyeballing raw numbers, `stages/stage6/helm/apollo11/templates/observability/prometheus/rules.yaml` defines a **99.5% Service Level Objective (SLO)** for `POST /api/bookings` (`0.5%` = `0.005` error budget over 28 days):

```yaml
# prometheus/rules.yaml (group apollo.booking-slo, trimmed)
- record: apollo:booking_error_ratio:5m     # Also :1h and :28d recording rules
  expr: |
    (sum(rate(http_requests_total{service="booking",method="POST",path="/api/bookings",status=~"5.."}[5m])) or vector(0))
    / sum(rate(http_requests_total{service="booking",method="POST",path="/api/bookings",status=~"2..|5.."}[5m]))
    and sum(rate(http_requests_total{service="booking",method="POST",path="/api/bookings",status=~"2..|5.."}[5m])) > 0
- record: apollo:booking_error_budget_remaining:28d
  expr: 1 - apollo:booking_error_ratio:28d / 0.005
- alert: ApolloBookingErrorBudgetBurn
  expr: apollo:booking_error_ratio:5m > (14.4 * 0.005) and apollo:booking_error_ratio:1h > (14.4 * 0.005)
  for: 2m
```

Look closely at three subtle design details in that YAML:
- **Only `2xx` and `5xx` are eligible:** `4xx` responses (a wrong password `401` or sold-out flight `409`) mean `booking` validated input accurately—they must **not** burn reliability error budget.
- **Why `and ... > 0` at the end:** When zero traffic arrives, dividing `0 / 0` yields `NaN`. Clamping "no traffic" to `100%` healthy would hide a complete DNS/Gateway outage where zero requests reach `booking`. Leaving it empty signals missing traffic.
- **Multi-window burn-rate alerting (`14.4 × 0.005`):** At `14.4×` normal burn rate, you would exhaust a 30-day budget in ~2 days. Checking **both** `5m` (fast detection) and `1h` (sustained confirmation) for `for: 2m` catches real incidents quickly without paging on a brief 10-second hiccup.

## Roles & negative boundaries: Prometheus vs. Alertmanager vs. Blackbox

| Component | What it does | What it does **NOT** do |
|---|---|---|
| **Prometheus** | Evaluates recording rules and alerts every `30s`; pushes firing alerts to Alertmanager | Never restarts failing Pods or patches Deployments |
| **Alertmanager** | Deduplicates, groups, silences, and routes notifications to receivers (`alert-receiver`) | Never runs `kubectl` or remediates outages |
| **Blackbox Exporter** | Probes `https://booking.apollo.local` / `frontend` synthetically from outside the app Pods | Only verifies edge reachability & TLS cert expiry—not internal app internals |

*(Practice writing and unit-testing your own `PrometheusRule` offline with `promtool test rules` in `Apollo11/learner-work/stage6/`!)*

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: queries, alerts, and objectives"
  questions={[
    {
      question: "Why does histogram_quantile(0.95, ...) fail if you write sum by (service) (rate(http_request_duration_ms_bucket[5m]))?",
      options: [
        "rate() cannot run on buckets.",
        "Dropping the 'le' label merges all bucket boundaries together; you must keep 'le' in sum by (le, service).",
        "0.95 requires Prometheus v3."
      ],
      answer: 1,
      explanation: "histogram_quantile needs each 'le' upper-bound series preserved to interpolate percentiles."
    },
    {
      question: "Why does Apollo's booking SLO exclude 4xx responses (401, 409) when calculating error budget burn?",
      options: [
        "Prometheus cannot match 4xx labels.",
        "4xx are expected client/business rejections (wrong password, sold-out flight); only 5xx server failures spend service reliability budget.",
        "4xx responses go to Tempo only."
      ],
      answer: 1,
      explanation: "Availability SLOs measure server reliability (2xx vs 5xx), not client validation errors."
    },
    {
      question: "ApolloBookingErrorBudgetBurn requires BOTH 5m and 1h ratios above 14.4 × 0.005 (for: 2m). Why check two windows?",
      options: [
        "So a short multi-second blip doesn't page on-call, while a fast real outage still triggers quickly.",
        "Because 1h windows disable 5m windows.",
        "To let Alertmanager restart booking Pods."
      ],
      answer: 0,
      explanation: "Multi-window burn-rate alerts balance fast reaction time with low false-positive noise."
    },
    {
      question: "If Envoy Gateway's TLS Secret breaks so passengers see TLS errors while booking Pods stay Ready, which tool catches it?",
      options: [
        "booking's internal /metrics.",
        "Blackbox Exporter running synthetic HTTPS edge probes (`probe_success == 0`).",
        "kube-scheduler events."
      ],
      answer: 1,
      explanation: "Internal Pod metrics never see edge routing or TLS failures; Blackbox probes test the external path."
    }
  ]}
/>

Next: [Logs](./logs) shows how Grafana Alloy ships JSON logs into Loki—and why `trace_id` stays out of Loki stream labels.
