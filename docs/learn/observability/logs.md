---
title: "Logs"
description: "Understand Loki's label-index + compressed-chunk architecture vs Elasticsearch, keep trace_id out of stream labels, and query fast with LogQL."
---

# Logs

*Stage 6 · Mission Operations*

:::info[What you will build and learn]
- Contrast **Loki** (index only stream labels + compressed chunks) with **Elasticsearch** (full-text inverted index) and understand `TSDB v13` flush and compaction.
- See how **Grafana Alloy** (`DaemonSet`) collects container logs via `loki.source.kubernetes` into **Loki** with stream labels `namespace`, `service`, `pod`, and `container`.
- Know the golden rule of Loki cardinality: put low-cardinality metadata (`namespace`, `service`) in **stream labels**, and high-cardinality IDs (`trace_id`, `request_id`) inside the **JSON log body**.
- Write fast LogQL queries using line filters (`|=`, `!=`, `|~`, `!~`), parsers (`| json`, `| logfmt`), parsed label filters, and log metric queries (`rate()`, `count_over_time()`).
- Query Loki in **Grafana Explore**, via HTTP API (`/loki/api/v1/label/service/values`, `/loki/api/v1/query_range`), and debug missing logs via Alloy `:12345` and `pods/log` RBAC.
:::

`kubectl logs` only shows one Pod at a time and loses history when that Pod is deleted. Stage 6 runs a **Grafana Alloy `DaemonSet`** that streams every Apollo container's `stdout` JSON logs into **Loki** (`1Gi` PVC).

## How Loki stores logs (vs. Elasticsearch)

Traditional log stores like **Elasticsearch** build a **full-text inverted index** over every word in every log message. That makes arbitrary keyword queries fast, but the inverted index consumes large amounts of RAM and disk—often matching or exceeding the raw log volume.

Loki takes the opposite design: **index only stream labels, and compress raw log lines into chunks**:

| Concern | Elasticsearch | Grafana Loki (Stage 6) |
|---|---|---|
| **What gets indexed** | Every tokenized word in every log body | Only the stream label set (`namespace`, `service`, `pod`, `container`) |
| **Storage layout** | Lucene inverted index + document store | **`TSDB v13`** label index (24h periods) + **compressed chunk blocks** (`1Gi` PVC) |
| **Write path** | Parse, tokenize, and index on ingest | Buffer in **ingester memory** → flush immutable compressed chunks to block storage → the **compactor** merges index files and, *only when `compactor.retention_enabled: true`*, deletes chunks past `retention_period` (Stage 6 does not enable it, so nothing is deleted) |
| **How search works** | Index lookup on any term | Label index narrows down matching streams → query-time parallel scan over compressed chunk bytes (`\|= "..."`) |

**Why `namespace`, `service`, `pod`, and `container` stay labels while `trace_id` stays in JSON:** Because those four labels form a small, bounded set, Loki's `TSDB v13` index stays tiny and quickly narrows queries to the right chunks. Meanwhile, `trace_id`, `request_id`, and `message` stay inside the JSON line body where `|= "..."` scans compressed bytes at query time and `| json` extracts fields only for matching lines.

## The #1 Loki mistake: indexing `trace_id` as a stream label

Just like Prometheus metrics, **Loki creates a separate log stream and index entry for every unique label combination**. In Stage 6 (`loki/alloy.yaml`), Alloy relabels `__meta_kubernetes_pod_label_app` to **`service`** and sets **only four stream labels** (`app` and `node_name` do not exist in Loki):
- **Safe stream labels (small, fixed sets):** `namespace`, `service`, `pod`, `container`.
- **Unsafe stream labels (millions of unique values):** `trace_id`, `request_id`, `user_id`, `booking_id`. Putting `trace_id` into Loki labels creates millions of tiny chunks and grinds Loki to a halt.

Keep `trace_id` and `request_id` inside the JSON log line body—and query them fast with LogQL's line filter **before** JSON parsing:

```logql
# FAST: filter raw bytes for the trace_id first, then parse matching JSON lines
{namespace="apollo-airlines-apps"} |= "4bf92f3577b34da6a3ce929d0e0e4736" | json

# All ERROR logs from booking (note: Alloy maps pod label app -> stream label service)
{namespace="apollo-airlines-apps", service="booking"} | json | level="ERROR"

# Negative & regex line filters (discard noisy health checks before parsing)
{namespace="apollo-airlines-apps", service="booking"} != "/healthz" |~ "booking|flight" !~ "debug"
```

## LogQL parsers, label filters, and log metric queries

Once line filters narrow the stream, extract fields and turn logs into numbers:

| Pattern | Example | When to use |
|---|---|---|
| **`\| json`** | `{namespace="apollo-airlines-apps", service="booking"} \| json \| level="ERROR"` | Apollo's 5 backends emit single-line JSON (`timestamp`, `level`, `service`, `request_id`, `trace_id`, `span_id`, `message`). The body's `service` (`booking-service`) clashes with the stream label `service` (`booking`), so Loki exposes it as `service_extracted` |
| **`\| logfmt`** | `{namespace="kube-system"} \| logfmt \| level="error"` | Containers emitting `key=value` text instead of JSON. Stage 6 Alloy does **not** collect `kube-system`, so this example returns nothing in the lab |
| **`count_over_time()`** | `sum by (service) (count_over_time({namespace="apollo-airlines-apps"} \|= "ERROR" [5m]))` | Count matching log lines per service over 5 minutes |
| **`rate()` on logs** | `sum by (service) (rate({namespace="apollo-airlines-apps"} \|= "ERROR" [5m]))` | Error-log lines per second per service |

## Two Stage 6 gotchas

- **`service` exists twice.** The stream label is `service="booking"`, set by Alloy from the Pod's `app` label. The JSON body *also* has `"service":"booking-service"`, written by `logJSON`. When `| json` extracts a field whose name matches an existing label, Loki keeps the label and renames the extracted field to **`service_extracted`**.

  ```logql
  {namespace="apollo-airlines-apps"} | json | service="booking-service"            # empty: matches the label, not the field
  {namespace="apollo-airlines-apps"} | json | service_extracted="booking-service"  # matches the JSON field
  ```

- **Retention is configured, not enforced.** `values.yaml` sets `loki.retention: 168h` and the config renders `limits_config.retention_period`. Loki 2.9 deletes old chunks only when the compactor runs with `retention_enabled: true`, and Stage 6's [`loki/config.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/helm/apollo11/templates/observability/loki/config.yaml) has no `compactor:` block. On a long-running lab the `1Gi` PVC fills before anything expires.

## Check logs in Grafana Explore and via Loki HTTP API

- **Grafana Explore:** Port-forward Grafana (`kubectl port-forward -n apollo-observability svc/grafana 13000:3000`), open `http://localhost:13000`, click **Explore**, switch the datasource dropdown to **Loki**, and run `{namespace="apollo-airlines-apps", service="booking"} | json`. Expanding any log row shows the parsed fields (`trace_id`, `request_id`, `message`) and a **View trace** link into Tempo.
- **Loki CLI (`svc/loki`):**

```bash
kubectl get ds -n apollo-observability -l app.kubernetes.io/name=alloy
kubectl port-forward -n apollo-observability svc/loki 13100:3100 >/dev/null 2>&1 &
sleep 2

# Confirm which service labels Loki actually has
curl -s localhost:13100/loki/api/v1/label/service/values | jq -r '.data[]'
# Expected: booking, booking-db, flight, flight-db, frontend, identity, identity-db, notification, redis, search
# (plus seed-*-db while seed Job Pods exist: every Pod with an `app` label in the apps/ui namespaces is collected)

# Fetch recent booking log lines (omitting start/end defaults to [now-1h, now])
curl -sG localhost:13100/loki/api/v1/query_range \
  --data-urlencode 'query={namespace="apollo-airlines-apps", service="booking"}' \
  --data-urlencode 'limit=5' | jq -r '.data.result[].values[][1]'
```

:::note[Loki `query_range` timestamps use nanoseconds]
When `start` and `end` are omitted on `/loki/api/v1/query_range`, Loki defaults to `[now-1h, now]`. When you pass them explicitly, Loki accepts RFC3339 strings or **nanosecond** Unix epochs (unlike Prometheus's second-resolution timestamps):

```bash
START_NS="$(date -u -d '15 minutes ago' +%s)000000000"
END_NS="$(date -u +%s)000000000"
curl -sG localhost:13100/loki/api/v1/query_range \
  --data-urlencode 'query={namespace="apollo-airlines-apps", service="booking"}' \
  --data-urlencode "start=$START_NS" \
  --data-urlencode "end=$END_NS" \
  --data-urlencode 'limit=5' | jq -r '.data.result[].values[][1]'
```
:::

### Debugging missing logs

If a query returns zero streams, check the four collection stages in order:
1. **Namespace regex in `alloy-config`:** Alloy keeps only Pods whose namespace matches `apollo-airlines-(.*-)?(apps|ui)`. Logs from `apollo-observability` or `kube-system` are excluded intentionally.
2. **Pod `app` label:** Alloy maps `__meta_kubernetes_pod_label_app` to `service`. A Pod without `metadata.labels.app` won't appear under `service="..."`.
3. **Alloy DaemonSet logs & `:12345` HTTP UI:**
   ```bash
   kubectl logs -n apollo-observability ds/alloy --tail=30
   kubectl -n apollo-observability port-forward ds/alloy 12345:12345
   # Open http://localhost:12345 to inspect loki.source.kubernetes and loki.write health
   ```
4. **`pods/log` RBAC:** Alloy tails logs via the Kubernetes API (`loki.source.kubernetes`). Verify `ClusterRole/apollo-observability` grants `get, list, watch` on `pods` and `pods/log` for `ServiceAccount/observability-stack`.

*(Retention caveat: `values.yaml` sets Loki `retention: 168h`, but the Stage 6 Loki config does not turn on compactor retention, so chunks are never deleted and the `1Gi` claim fills over time. Check with `kubectl exec -n apollo-observability deploy/loki -- df -h /var/loki`. A LogQL workout and a live-collection marker test are in [Operate the Collector, Loki and Tempo](../../operate/otel-loki-tempo.md#task-3-logql-workout).)*

*(You will inspect live correlated JSON log entries across `booking`, `identity`, `flight`, and `notification` in Grafana and via `scripts/trace-test.sh` in the [Stage 6 walkthrough](../../stage-6).)*

**Practise it:** [Operate the Collector, Loki and Tempo](../../operate/otel-loki-tempo.md#task-3-logql-workout) covers Alloy's component graph, a safe pipeline change (dropping health-check lines), and LogQL challenges with answers you can check against live Loki.

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: logs"
  questions={[
    {
      question: "Why must trace_id and request_id stay inside the JSON log body instead of being promoted to Loki stream labels?",
      options: [
        "Loki rejects hexadecimal strings in labels.",
        "Every unique label value creates a new Loki stream and index entry—high-cardinality IDs fragment storage and hurt performance.",
        "JSON parsers cannot read labels."
      ],
      answer: 1,
      explanation: "Keep Loki stream labels bounded (namespace, service, pod, container) and put per-request IDs inside the log line."
    },
    {
      question: "Between LogQL query A (`{namespace=\"apollo-airlines-apps\"} | json | trace_id=\"abc\"`) and B (`{namespace=\"apollo-airlines-apps\"} |= \"abc\" | json | trace_id=\"abc\"`), why is B much faster?",
      options: [
        "B scans raw text for 'abc' first and only runs the JSON parser on matching lines.",
        "A skips Loki's index.",
        "|= disables compression."
      ],
      answer: 0,
      explanation: "Line filters (`|=`) discard non-matching log lines cheaply before expensive JSON parsing."
    },
    {
      question: "How does Stage 6's Grafana Alloy DaemonSet ship container logs to Loki?",
      options: [
        "By querying pods/log through the Kubernetes API via loki.source.kubernetes.",
        "By running kubectl logs in every app container.",
        "By scraping /metrics."
      ],
      answer: 0,
      explanation: "Alloy discovers Pods via discovery.kubernetes and tails logs through loki.source.kubernetes."
    }
  ]}
/>

Next: [Traces](./traces) follows one booking request end-to-end across all four services into Grafana Tempo.
