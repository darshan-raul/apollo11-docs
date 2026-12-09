---
title: "Correlating a booking"
description: "Understand Grafana's stateless query-proxy architecture, Provisioning-as-Code vs ClickOps, Exemplars vs derivedFields, and triage an outage across Metrics, Traces, and Logs."
---

# Correlating a booking

*Stage 6 · Mission Operations*

:::info[What you will build and learn]
- Understand **Grafana's stateless query-proxy architecture** (**Data Sources** vs. **Dashboards** vs. **Explore**), **Provisioning-as-Code vs. ClickOps UI drift**, and what **Prometheus exemplars** are vs. Stage 6's `trace_id` links.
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

## How Grafana connects the three signals

### Stateless query-proxy, views, and Provisioning-as-Code

- **Stateless query-proxy:** Grafana stores **zero** metrics, logs, or traces of its own. It stores datasource definitions, dashboards, and query links, translating every panel or Explore tab into live HTTP queries against Prometheus, Loki, and Tempo on demand.
- **Data Sources vs. Dashboards vs. Explore:**
  - **Data Sources:** Query adapters (`prometheus`, `loki`, `tempo`) configured with cross-signal correlation metadata.
  - **Dashboards:** Curated, recurring views for steady-state health and SLO burn tracking.
  - **Explore:** Ad-hoc, unscripted workspace for pivoting between PromQL, TraceQL, and LogQL during an outage without editing saved dashboards.
- **Provisioning-as-Code vs. ClickOps UI drift:** Stage 6 mounts datasources and dashboards declaratively from Git via ConfigMaps (`grafana/datasources.yaml` and the `grafana/dashboard-*.yaml` ConfigMaps). Making ad-hoc edits in the Grafana UI ("ClickOps") diverges from Git. The file provider does not set `allowUiUpdates`, so Grafana refuses to save UI edits to a provisioned dashboard and offers **Save as** a copy instead. That copy lives in Grafana's SQLite database on the `grafana-data` `1Gi` PVC, survives restarts, and exists nowhere in Git. The provisioned originals are re-read from the ConfigMaps on every start—to change a provisioned dashboard, change its ConfigMap. [Operate Grafana](../../operate/grafana.md) walks through building a dashboard in the UI, exporting it, and loading it as a ConfigMap.

### What Prometheus exemplars are (and how Stage 6 pivots instead)

In OpenMetrics/Prometheus, **exemplars** attach a sampled `trace_id` (plus timestamp and exact observed duration) directly onto a Histogram `_bucket` scrape observation. When enabled, Grafana plots clickable dots over a `p95`/`p99` latency spike so you can jump directly from a **Metric** graph to a slow **Trace** in Tempo.

*(Stage 6 does **not** wire Prometheus exemplars. Instead, you pivot from Metrics to Traces by selecting the outage time window, and jump bidirectionally between Traces and Logs via `trace_id` using `derivedFields` and `tracesToLogsV2`.)*

## Walkthrough: 3-signal triage from metric alert to root log line

### Step 1 — Detect the burn with Metrics (or trigger `slo-lab.sh`)

When `ApolloBookingErrorBudgetBurn` fires (or if you run `bash stages/stage6/scripts/slo-lab.sh`, which briefly scales `flight` to `0`, sends real bookings that fail `502`, and restores `flight`):

```bash
kubectl port-forward -n apollo-observability svc/prometheus 19090:9090 >/dev/null 2>&1 &
sleep 2

# Confirm when and which status code spiked
curl -sG localhost:19090/api/v1/query \
  --data-urlencode 'query=sum by (status) (rate(http_requests_total{service="booking"}[5m]))' | jq -r '.data.result[] | "\(.metric.status): \(.value[1])"'
```

### Step 2 — Pinpoint the failing hop with Traces (Tempo)

Open **Grafana** at `https://grafana.apollo.local` (or `kubectl port-forward -n apollo-observability svc/grafana 13000:3000`, login `admin` / `apollo-admin`) → **Trace Viewer** (or **Explore → Tempo**) from that outage window, or query a `TRACE_ID` via CLI:

```bash
kubectl port-forward -n apollo-observability svc/tempo 13200:3100 >/dev/null 2>&1 &
sleep 2

# Grab the latest booking trace ID (or set TRACE_ID="PASTE_TRACE_ID_HERE" from trace-test.sh)
TRACE_ID=$(curl -sG localhost:13200/api/search --data-urlencode 'q={ resource.service.name="booking" }' | jq -r '.traces[0].traceID')
echo "TRACE_ID=$TRACE_ID"
curl -s "localhost:13200/api/traces/$TRACE_ID" | jq '.batches | length'
```

Look for the red error span or long duration bar: did `identity` time out, did `flight` reject seats (`502`), or did `notification` fail *after* `201 Created`?

### Step 3 — Pivot between Loki logs (`View trace`) and Tempo spans (`Logs`)

Grafana provisions two-way links between Loki and Tempo in `ConfigMap/grafana-datasources` (`grafana/datasources.yaml`):

```yaml
# grafana/datasources.yaml (trimmed)
- name: Loki
  uid: loki
  jsonData:
    derivedFields:
      - name: TraceID
        matcherRegex: '"trace_id"\s*:\s*"([0-9a-f]{32})"'
        datasourceUid: tempo
        url: '${__value.raw}'           # Escaped as $${__value.raw} in the Helm template
        urlDisplayLabel: View trace
- name: Tempo
  uid: tempo
  jsonData:
    tracesToLogsV2:
      datasourceUid: loki
      spanStartTimeShift: '-2m'
      spanEndTimeShift: '2m'
      customQuery: true
      query: '{service=~".+"} | json | trace_id="${__span.traceId}"'
```

Use either direction interactively in **Grafana Explore**:
1. **Loki → Tempo (`derivedFields` / `View trace`):** Select **Loki**, run `{namespace="apollo-airlines-apps", service="booking"} | json | trace_id="<trace_id>"` (or `{service=~".+"} | json | request_id="<request_id>"`), expand a `booking` JSON log line, and click **View trace**—Grafana extracts the 32-hex `trace_id` via `matcherRegex` and opens the Tempo waterfall.
2. **Tempo → Loki (`tracesToLogsV2` / `Logs for this span`):** From any Tempo span, click **Logs for this span** to run the `tracesToLogsV2` query across all services within `±2m` of the span.

Or correlate directly from the CLI (using `TRACE_ID` from Step 2, or set `TRACE_ID="PASTE_TRACE_ID_HERE"`):

```bash
kubectl port-forward -n apollo-observability svc/loki 13100:3100 >/dev/null 2>&1 &
sleep 2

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
