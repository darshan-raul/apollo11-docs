---
title: "Correlating a booking"
description: "Triage a booking outage end-to-end across all three signals: Prometheus SLO spike -> Tempo failing/slow trace -> Loki logs via shared trace_id and request_id."
---

# Correlating a booking

*Stage 6 · Mission Operations*

:::info[What you will build and learn]
- Run a complete 3-signal incident investigation: **Metrics** (*that* something broke & since when) → **Traces** (*which hop* failed or waited) → **Logs** (*why* in the service's own words).
- Query Prometheus, Tempo, and Loki together on one failing/recovering booking (`slo-lab.sh` + `trace_id` + `request_id`).
- Understand Grafana's built-in correlation links (`tracesToLogsV2` and Loki `derivedFields`), plus negative cases where a failure produces zero log lines.
:::

Each telemetry signal sees only one slice of an outage:

| Signal | What it answers cleanly | What it cannot answer |
|---|---|---|
| **Metrics** (Prometheus) | **When** errors rose, **how fast** budget burns (`apollo:booking_error_ratio:5m`) | Which individual passenger request failed |
| **Traces** (Tempo) | **Where** in `booking → identity → flight → notification` the request failed or waited | Detailed application error text inside a service |
| **Logs** (Loki) | **Why**, in the service's words (`User check failed`, `notification failed`)—even after Pod deletion | Trends, percentiles, or error ratios over time |

Together, **timestamp** links Metrics to Traces, and shared **`trace_id`** (plus **`request_id`** from `X-Request-ID`) links Traces straight to Logs.

## Walkthrough: 3-signal triage from metric alert to root log line

### Step 1 — Detect the burn with Metrics (or trigger `slo-lab.sh`)

When `ApolloBookingErrorBudgetBurn` fires (or if you run `bash stages/stage6/scripts/slo-lab.sh`, which briefly scales `flight` to `0`, sends real bookings that fail `502`, and restores `flight`):

```bash
# Confirm when and which status code spiked (requires port-forward to svc/prometheus 19090:9090)
curl -sG localhost:19090/api/v1/query \
  --data-urlencode 'query=sum by (status) (rate(http_requests_total{service="booking"}[5m]))' | jq -r '.data.result[] | "\(.metric.status): \(.value[1])"'
```

### Step 2 — Pinpoint the failing hop with Traces (Tempo)

Open **Grafana** at `https://grafana.apollo.local` (or `kubectl port-forward -n apollo-observability svc/grafana 13000:3000`, login `admin` / `apollo-admin`) → **Trace Viewer** (or **Explore → Tempo**) from that outage window, or query a known `TRACE_ID` via CLI:

```bash
# Shows which services participated and span error flags (port-forward svc/tempo 13200:3100)
curl -s localhost:13200/api/traces/$TRACE_ID | jq '.batches | length'
```

Look for the red error span or long duration bar: did `identity` time out, did `flight` reject seats (`502`), or did `notification` fail *after* `201 Created`?

### Step 3 — Pivot from `trace_id` to Logs (Loki)

Inside Grafana Explore, clicking **Logs for this span** (`tracesToLogsV2`) jumps straight to Loki filtered by `trace_id`—or from the CLI (`port-forward svc/loki 13100:3100`):

```bash
curl -sG localhost:13100/loki/api/v1/query_range \
  --data-urlencode "query={namespace=\"apollo-airlines-apps\"} |= \"$TRACE_ID\"" \
  | jq -r '.data.result[] | "\(.stream.service): \(.values[0][1])"'

# Or filter using the JSON parser by request_id (X-Request-ID):
# {namespace="apollo-airlines-apps"} | json | request_id="<request-id>"
```

*(Note the negative boundary from `slo-lab.sh`: not every failure writes a log line! When `flight` is down and `booking` returns `502`, the **Tempo failed `booking → flight` span** is the smoking gun even when logs are sparse—or conversely, when async `notification` fails after `booking` already returned `201 Created`, the booking succeeds while the Tempo child span and Loki error line expose the silent email drop.)*

:::tip[Test yourself blind with `fault-drill.sh`]
Once Stage 6 is deployed, practice debugging 4 real observability failures (`--list`, `--inject`, `--verify`, `--restore`) without spoilers via `bash stages/stage6/scripts/fault-drill.sh` in the [Stage 6 walkthrough](../../stage-6).
:::

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: correlating a booking"
  questions={[
    {
      question: "booking returns 201 Created to the passenger, yet confirmation emails disappear. Where do you find the root cause?",
      options: [
        "Metric status codes (201 looks healthy), so check Tempo's async child span to notification and correlate via trace_id in Loki.",
        "Restart frontend Deployment.",
        "Check PVC size on booking-db."
      ],
      answer: 0,
      explanation: "Because booking notifies notification asynchronously via context.WithoutCancel, only the Tempo child span and Loki error log catch the background failure."
    },
    {
      question: "In Loki, why do you filter by trace_id using line filtering (|= \"<trace_id>\") or | json rather than putting trace_id into Loki stream labels?",
      options: [
        "Loki only indexes stream labels (namespace, service, pod); high-cardinality trace_ids as stream labels would blow up Loki's index.",
        "Loki cannot search JSON bodies.",
        "Grafana strips trace_id from stream labels."
      ],
      answer: 0,
      explanation: "Keep stream labels low-cardinality and filter high-cardinality trace_id/request_id inside log lines."
    },
    {
      question: "A Grafana dashboard panel shows an active Tempo datasource configured during Stage 6 Substage 2 (before Tempo is installed). Does that prove tracing works?",
      options: [
        "Yes—configured datasources auto-deploy Tempo.",
        "No—a configured datasource is just connection metadata; real traces require OTel Collector + Tempo running and receiving spans.",
        "Prometheus automatically stores Tempo spans."
      ],
      answer: 1,
      explanation: "Verify collection on the backend itself (targets up, real trace_id in Tempo, real log lines in Loki), not just UI configuration."
    }
  ]}
/>

Now complete the full [Stage 6 walkthrough](../../stage-6) (`signals-lab.sh`, `slo-lab.sh`, `observability-lab.sh`, and `fault-drill.sh`), then head to [Stage 7 · Orbital Maneuvering](../../missions/orbital-maneuvering) to put measurements to work with Redis caching and HPA autoscaling.
