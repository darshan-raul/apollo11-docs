---
title: "Logs"
description: "Collect structured JSON logs with Grafana Alloy, keep high-cardinality trace_id out of Loki stream labels, and query fast with LogQL."
---

# Logs

*Stage 6 · Mission Operations*

:::info[What you will build and learn]
- See how **Grafana Alloy** (`DaemonSet`) collects container logs via `loki.source.kubernetes` into **Loki**.
- Know the golden rule of Loki cardinality: put low-cardinality metadata (`namespace`, `app`) in **stream labels**, and high-cardinality IDs (`trace_id`, `request_id`) inside the **JSON log body**.
- Write fast LogQL queries that filter raw text (`|= "<trace_id>"`) **before** parsing `| json`.
:::

`kubectl logs` only shows one Pod at a time and loses history when that Pod is deleted. Stage 6 runs a **Grafana Alloy `DaemonSet`** that streams every Apollo container's `stdout` JSON logs into **Loki** (`1Gi` PVC).

## The #1 Loki mistake: indexing `trace_id` as a stream label

Just like Prometheus metrics, **Loki creates a separate log stream and index entry for every unique label combination**:
- **Safe stream labels (small, fixed sets):** `namespace`, `app`, `container`, `node_name`.
- **Unsafe stream labels (millions of unique values):** `trace_id`, `request_id`, `user_id`, `booking_id`. Putting `trace_id` into Loki labels creates millions of tiny chunks and grinds Loki to a halt.

Keep `trace_id` and `request_id` inside the JSON log line body—and query them fast with LogQL's line filter **before** JSON parsing:

```logql
# FAST: filter raw bytes for the trace_id first, then parse matching JSON lines
{namespace="apollo-airlines-apps"} |= "4bf92f3577b34da6a3ce929d0e0e4736" | json

# All error logs across booking
{namespace="apollo-airlines-apps", app="booking"} | json | level="ERROR"
```

## Check logs in Loki live

```bash
kubectl get ds -n apollo-observability -l app.kubernetes.io/name=alloy
```

*(You will inspect live correlated JSON log entries across `booking`, `identity`, `flight`, and `notification` in Grafana and via `scripts/trace-test.sh` in the [Stage 6 walkthrough](../../stage-6).)*

## Under the hood (optional)

<details>
<summary>Under the hood (optional): Alloy pods/log collection and Loki TSDB v13 index</summary>

1. **How Alloy collects without mounting `/var/log` host paths:** Stage 6's Alloy config (`loki.source.kubernetes`) uses `discovery.kubernetes` + `discovery.relabel` to read Pod logs through the Kubernetes API (`pods/log` subresource), requiring a ClusterRole with `pods/log` read access.
2. **Loki storage:** Loki stores compressed log chunks paired with a lightweight TSDB v13 index (24h index periods) over low-cardinality stream labels, scanning matching chunk bytes quickly when you add `|= "..."` line filters.

</details>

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
      explanation: "Keep Loki stream labels bounded (namespace, app) and put per-request IDs inside the log line."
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
