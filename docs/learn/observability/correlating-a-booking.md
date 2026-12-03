---
title: "Correlating a booking"
description: "Walk the 3-signal triage loop in Grafana (grafana.apollo.local): Prometheus metric spike -> Tempo slow span -> Loki JSON logs via shared trace_id."
---

# Correlating a booking

*Stage 6 · Mission Operations*

:::info[What you will build and learn]
- Follow the unified observability workflow: **Alert / Metric** (what broke?) → **Trace** (which hop?) → **Logs** (exact error?).
- Understand how Grafana links Tempo traces to Loki logs (`tracesToLogsV2`) and Loki logs back to Tempo (`derivedFields`) via shared `trace_id`.
- Practice the full ordered signal lab and 4 blind observability drills in the Stage 6 walkthrough.
:::

## The 3-step triage loop in Grafana

When an alert like `ApolloBookingLatencyP95High` or `ApolloBookingErrorBudgetBurn` fires:

1. **Metrics (Grafana `Apollo Overview` / `Booking Service`):** Confirm *which* endpoint (`POST /api/bookings`) spiked in `5xx` errors or `p95` latency and *when* it started.
2. **Traces (Tempo `Trace Viewer` / Explore):** Pull one slow or failed trace from that time window. Look at the waterfall—is the long bar inside `booking`, `identity`, `flight`, or `booking-db`?
3. **Logs (Loki via `Logs for this span` / `trace_id`):** Click straight from the Tempo span into Loki (configured via `tracesToLogsV2`), or run `{namespace="apollo-airlines-apps"} |= "<trace_id>" | json` to read the exact JSON error message from that Pod—even if the Pod restarted five minutes later.

*(And if you start from an error log in Loki, Grafana's `derivedFields` regex turns `"trace_id": "..."` into a clickable button straight into Tempo!)*

## Open Grafana and verify the correlation UI

Access Grafana at `https://grafana.apollo.local` (or `kubectl port-forward -n apollo-observability svc/grafana 13000:3000`, login `admin` / `apollo-admin`) and explore the five provisioned dashboards in folder **`Apollo11`**:
- `Apollo Overview`, `Booking Service`, `Service Errors`, `Service Runtime`, and `Trace Viewer`.

*(To watch each signal added one by one, trigger a controlled SLO burn, and diagnose all 4 blind faults in `scripts/fault-drill.sh`, run the [Stage 6 walkthrough](../../stage-6).)*

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: correlating a booking"
  questions={[
    {
      question: "A dashboard shows booking p95 latency jumped to 1,200 ms. What is the fastest path to find which downstream dependency caused it?",
      options: [
        "Guess and restart booking Pods.",
        "Open a slow trace from that window in Tempo to see which child span took ~1,200 ms, then pivot via trace_id to Loki logs on that service.",
        "Increase Prometheus retention to 90 days."
      ],
      answer: 1,
      explanation: "Metrics locate the when/where, Tempo traces pinpoint the slow hop, and Loki logs reveal the exact error or DB condition."
    },
    {
      question: "If Grafana's Tempo datasource is configured in Stage 6 before Tempo itself is deployed, what happens?",
      options: [
        "Grafana returns healthy, and Tempo queries fail until Tempo is actually running and receiving spans.",
        "Grafana automatically deploys Tempo.",
        "Prometheus stops scraping."
      ],
      answer: 0,
      explanation: "A configured Grafana datasource only defines where Grafana sends queries—it does not prove the backend exists or holds data."
    },
    {
      question: "Why can Loki still show the error logs from a crashed booking Pod that Kubernetes already deleted 10 minutes ago?",
      options: [
        "Alloy shipped the container's stdout JSON logs to Loki's persistent PVC before the Pod vanished.",
        "kube-apiserver archives Pod stdout forever.",
        "Tempo stores stdout."
      ],
      answer: 0,
      explanation: "Centralized log collection ships logs off ephemeral Pod sandboxes into persistent Loki storage."
    }
  ]}
/>

Now run the full [Stage 6 walkthrough](../../stage-6) (`signals-lab.sh`, `slo-lab.sh`, and `fault-drill.sh`), then move to [Stage 7 · Orbital Maneuvering](../../missions/orbital-maneuvering) to put these measurements to work with Redis caching and autoscaling.
