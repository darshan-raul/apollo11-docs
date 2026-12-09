---
title: "Operate Grafana in Apollo's Stage 6 stack"
description: "Task runbook: check Grafana's datasources, use Explore across Prometheus, Loki and Tempo, build a booking SLO dashboard from the recording rules with a service variable, debug empty panels, and save the dashboard back as provisioned code."
---

# Operate Grafana

*Runbook · Stage 6 dashboards (`deploy/grafana`, `ConfigMap/grafana-datasources`, five `grafana-dashboard-*` ConfigMaps)*

The [Stage 6 walkthrough](../stage-6.md) opens the five provisioned dashboards. None of them shows the booking SLO, and none has a variable. On this page you build that dashboard yourself, debug it when it is empty, and turn it into provisioned code. The concepts are in [Correlating a booking](../learn/observability/correlating-a-booking.md).

**You will be able to:**

- Check that each datasource reaches its backend, from the UI and the API.
- Build panels from Apollo's SLO recording rules, with units, thresholds and a query variable.
- Explain an empty panel with the query inspector.
- Export a dashboard and load it the way the chart loads its own: from a ConfigMap.

:::caution[Unverified]
The commands and UI paths on this page were written against Grafana 10.4.2 and the Stage 6 chart at the pinned commit. They have not yet been run on a live cluster. Menu names can differ slightly between Grafana patch releases.
:::

## Before you start

- **Cluster:** Stage 6 at substage 3 or later, so that the SLO recording rules exist.
- **Run from:** the `Apollo11` repo root, with `export KUBE_CONTEXT=kind-apollo11`.

```bash
kubectl port-forward -n apollo-observability svc/grafana 13000:3000 >/dev/null 2>&1 &
G() { curl -su admin:apollo-admin "localhost:13000$1" "${@:2}"; }
```

- **Sign in** at `http://localhost:13000` (or `https://grafana.apollo.local` through the Gateway once `/etc/hosts` is set; see [local access](../labs/local-access.md)) as `admin` / `apollo-admin` (from `observability.grafana` in `values.yaml`). Anonymous visitors get the Viewer role and can look but not edit.
- **Make some booking traffic** so the SLO rules have data: `bash stages/stage6/scripts/trace-test.sh` creates and cancels one booking. `bash stages/stage6/scripts/slo-lab.sh` creates a 150-second burst of failures.

## Task 1: Check datasources and the server

```bash
G /api/health | jq -c .
G /api/datasources | jq -r '.[] | "\(.uid) \(.type) \(.url)"'
for ds in prometheus loki tempo; do echo -n "$ds: "; G /api/datasources/uid/$ds/health | jq -r '.status + " " + .message'; done
G '/api/search?folderUIDs=&query=' | jq -r '.[] | select(.type=="dash-db") | "\(.folderTitle)/\(.title)"'
```

Expected:

```text
{"commit":"...","database":"ok","version":"10.4.2"}
prometheus prometheus http://prometheus:9090
loki loki http://loki:3100
tempo tempo http://tempo:3100
prometheus: OK Successfully queried the Prometheus API.
loki: OK Data source successfully connected.
tempo: OK Data source is working
Apollo11/Apollo Overview
Apollo11/Booking Service
...
```

- **The datasources and dashboards are file-provisioned** from ConfigMaps (only UI state, users and manual "Save as" copies live in SQLite on `PVC/grafana-data`):

  | What | Source in the chart | Mounted at | Behaviour |
  |---|---|---|---|
  | Datasources `Prometheus` (`prometheus`), `Loki` (`loki`), `Tempo` (`tempo`) | `ConfigMap/grafana-datasources` (`datasources.yaml`) | `/etc/grafana/provisioning/datasources` | Applied at startup |
  | Dashboard provider `Apollo11` → folder `Apollo11` | `ConfigMap/grafana-dashboard-provider` | `/etc/grafana/provisioning/dashboards` | Scans `/var/lib/grafana/dashboards` for JSON files |
  | Five dashboards | One `ConfigMap/grafana-dashboard-<name>` each (`dashboard.json`) | Projected into `/var/lib/grafana/dashboards/*.json` | Reloaded when the file changes |

  Before substages 4 and 5 install Loki and Tempo, their health checks fail: a datasource being configured does not mean its backend exists. Check `G /api/dashboards/uid/apollo-booking | jq .meta.provisioned` (`true`, versus `false` for UI-created dashboards).
- **The same check in the UI:** Connections → Data sources → pick one → **Save & test**.

## Task 2: Use Explore

Open **Explore** from the left menu.

1. **Prometheus:** switch the query editor from **Builder** to **Code** and run `sum by (service) (rate(http_requests_total{path!~"/healthz.*|/readyz"}[2m]))`. Open the **Metrics browser** to list label values without typing them.
2. **Split view:** click **Split**. Pick **Loki** on the right and run `{namespace="apollo-airlines-apps", service="booking"} | json`. Both panes share one time range, which is how you move from a metric spike to the log lines in the same window.
3. **Loki → Tempo:** expand a booking log line that has a `trace_id` and click **View trace**. The `derivedFields` regex in the Loki datasource extracts the ID.
4. **Tempo → Loki:** on a span, click **Logs for this span**. That runs the `tracesToLogsV2` query, `{service=~".+"} | json | trace_id="..."`, from 2 minutes before the span to 2 minutes after.
5. **Inspector:** on any query, open **Query inspector → Query** to see the exact request that Grafana sent to the backend.

## Task 3: Build the booking SLO dashboard

Create **Dashboards → New → New dashboard**, then add these items one at a time. Each one uses a recording rule from `PrometheusRule/apollo-services`.

| Item | Visualization | Query | Settings |
|---|---|---|---|
| Budget remaining (28d) | Stat | `apollo:booking_error_budget_remaining:28d` | Unit: **Percent (0.0-1.0)**. Thresholds: base red, `0` orange, `0.5` green |
| Burn: 5m and 1h error ratio | Time series | A: `apollo:booking_error_ratio:5m`, B: `apollo:booking_error_ratio:1h` | Unit: Percent (0.0-1.0). Thresholds: `0.072` red, shown as a line (**Show thresholds: As lines**) |
| Requests by status (variable) | Time series | `sum by (status) (rate(http_requests_total{service=~"$service", path!~"/healthz.*\|/readyz"}[5m]))` | Legend: `{{status}}` |

Add the variable first, before the third panel: **Dashboard settings → Variables → New variable**.

- Type **Query**, name `service`, datasource Prometheus.
- Query `label_values(http_requests_total, service)`.
- Turn on **Multi-value** and **Include All option**.
- Optional on the third panel: under **Panel options → Repeat options**, repeat by `service` to get one panel per selected service. Changing the drop-down adds `var-service=...` to the URL so the view stays shareable.

Expected: a `service` dropdown listing `booking`, `flight`, `identity`, `notification`, `search`.

| Panel setting | Why it matters in operations |
|---|---|
| **Unit** | `ms`, `reqps`, `percentunit`: avoids misreading `0.07` as `7 ms` |
| **Legend** `{{service}}` | Names series by label instead of printing the full label set |
| **Min interval** / `$__rate_interval` | The Prometheus datasource sets `timeInterval: 30s`; write `rate(x[$__rate_interval])` so zoomed-out panels never shrink below two scrapes |
| **Thresholds** | Colour states that match your alert thresholds rather than arbitrary numbers |
| **Stat calculation** | *Last \** for "now", *Mean* or *Max* for "over this range" — they answer different questions |

- **Why `0.072`:** the burn alert fires when both windows exceed 14.4 × 0.005. Draw the same line on the graph and the panel shows the alert condition.
- **Run `slo-lab.sh`** and watch: the 5m line jumps toward 1, the 1h line rises more slowly, and the stat goes negative and red. A negative budget is shown as it is, not clamped.
- **Save** the dashboard as `Booking SLO` in a new folder `Learner`.

<details>
<summary>Reference JSON for the finished dashboard (compare with yours)</summary>

```json
{
  "uid": "apollo-booking-slo",
  "title": "Booking SLO",
  "tags": ["apollo", "slo"],
  "schemaVersion": 39,
  "time": {"from": "now-1h", "to": "now"},
  "refresh": "30s",
  "templating": {"list": [{
    "name": "service", "type": "query",
    "datasource": {"type": "prometheus", "uid": "prometheus"},
    "query": {"query": "label_values(http_requests_total, service)", "refId": "service"},
    "multi": true, "includeAll": true, "refresh": 2
  }]},
  "panels": [
    {"id": 1, "type": "stat", "title": "Budget remaining (28d)",
     "gridPos": {"h": 6, "w": 6, "x": 0, "y": 0},
     "datasource": {"type": "prometheus", "uid": "prometheus"},
     "targets": [{"refId": "A", "expr": "apollo:booking_error_budget_remaining:28d"}],
     "fieldConfig": {"defaults": {"unit": "percentunit",
       "thresholds": {"mode": "absolute", "steps": [
         {"color": "red", "value": null}, {"color": "orange", "value": 0}, {"color": "green", "value": 0.5}]}}}},
    {"id": 2, "type": "timeseries", "title": "Burn: 5m and 1h error ratio",
     "gridPos": {"h": 8, "w": 18, "x": 6, "y": 0},
     "datasource": {"type": "prometheus", "uid": "prometheus"},
     "targets": [
       {"refId": "A", "expr": "apollo:booking_error_ratio:5m", "legendFormat": "5m"},
       {"refId": "B", "expr": "apollo:booking_error_ratio:1h", "legendFormat": "1h"}],
     "fieldConfig": {"defaults": {"unit": "percentunit",
       "custom": {"thresholdsStyle": {"mode": "line"}},
       "thresholds": {"mode": "absolute", "steps": [
         {"color": "green", "value": null}, {"color": "red", "value": 0.072}]}}}},
    {"id": 3, "type": "timeseries", "title": "Requests by status ($service)",
     "gridPos": {"h": 8, "w": 24, "x": 0, "y": 8},
     "datasource": {"type": "prometheus", "uid": "prometheus"},
     "targets": [{"refId": "A", "legendFormat": "{{status}}",
       "expr": "sum by (status) (rate(http_requests_total{service=~\"$service\", path!~\"/healthz.*|/readyz\"}[5m]))"}]}
  ]
}
```

</details>

## Task 4: Explain an empty panel

Before any booking exists, the two SLO panels show **No data**. Work out why, step by step:

1. **Query inspector → Data:** 0 series. Grafana asked and Prometheus answered with nothing, so Grafana itself is not the problem.
2. **Same query in Prometheus:** `curl -sG localhost:19090/api/v1/query --data-urlencode 'query=apollo:booking_error_ratio:5m' | jq .data.result` returns `[]`. The rule returns no value when there is no eligible traffic. This is intended: no traffic is not the same as 100% success.
3. **The input series:** `http_requests_total{service="booking",method="POST",path="/api/bookings"}`. If this is empty too, no booking was created inside the window.

Then break the third panel on purpose:

| Change | Result | Lesson |
|---|---|---|
| `[5m]` → `[20s]` | Gaps or **No data** | The window must hold at least two 30s scrapes |
| `service=~"$service"` → `service="$service"` with **All** selected | **No data** | With multi-value variables, use `=~` |
| Datasource → Loki | Error | The datasource and the query language must match |
| Time range → `Last 5 minutes` before any traffic | **No data** | Check the time picker first |

## Task 5: Try to edit a provisioned dashboard

Open **Apollo11 → Booking Service**, change a panel title and click **Save**.

Expected: Grafana says it **cannot save a provisioned dashboard** and offers to copy the JSON or save as a new dashboard. The provider in `ConfigMap/grafana-dashboard-provider` does not set `allowUiUpdates`, so the files in the ConfigMaps stay the source of truth. Copies you **Save as** live in the Grafana database on the `grafana-data` PVC, and Git knows nothing about them.

## Task 6: Load your dashboard the way the chart does

Every Stage 6 dashboard is a ConfigMap. The Grafana Deployment mounts them through one `projected` volume with an **explicit list** of ConfigMaps. A new ConfigMap therefore does nothing until the list includes it.

Export your dashboard from **Share → Export**, with **Export for sharing externally** turned **off** (leaving it on replaces `{"type":"prometheus","uid":"prometheus"}` with `${DS_PROMETHEUS}`, which file provisioning does not resolve), and save it as `learner-work/stage6/work/live/booking-slo.json`. Validate with `python3 -m json.tool learner-work/stage6/work/live/booking-slo.json >/dev/null && echo valid`, or export via the API:

```bash
G /api/dashboards/uid/apollo-booking-slo | jq '.dashboard | del(.id, .version)' > learner-work/stage6/work/live/booking-slo.json
kubectl create configmap grafana-dashboard-slo -n apollo-observability \
  --from-file=dashboard.json=learner-work/stage6/work/live/booking-slo.json --dry-run=client -o yaml | kubectl apply -f -
kubectl get deploy grafana -n apollo-observability -o jsonpath='{range .spec.template.spec.volumes[*]}{.name}{"\n"}{end}'
```

Expected volume order: `data`, `datasources`, `dashboards`, `dashboard-provider`. The `dashboards` volume is index `2`.

```bash
kubectl patch deploy grafana -n apollo-observability --type=json -p '[{"op":"add",
  "path":"/spec/template/spec/volumes/2/projected/sources/-",
  "value":{"configMap":{"name":"grafana-dashboard-slo","items":[{"key":"dashboard.json","path":"slo.json"}]}}}]'
kubectl rollout status deploy/grafana -n apollo-observability --timeout=180s
G '/api/search?query=Booking%20SLO' | jq -r '.[] | "\(.folderTitle) \(.title) \(.uid)"'
```

Expected: two entries. One is `Apollo11 Booking SLO apollo-booking-slo`, the provisioned copy. The other is the copy you saved by hand, in `Learner`. Grafana refuses two dashboards with the same `uid`, so delete the manual copy first (`G /api/dashboards/uid/apollo-booking-slo -X DELETE`), or change the `uid` in the file.

- **Making it permanent** in your fork means two changes to the chart. Add `templates/observability/grafana/dashboard-booking-slo.yaml`, a ConfigMap named `grafana-dashboard-slo` holding the JSON. Then add one entry to the `projected.sources` list in `templates/observability/grafana/deployment.yaml`. Because the name starts with `grafana`, `select-signals.py` puts it in substage 2 like the other dashboards.
  - **Helm escaping:** Helm treats `{{ ... }}` as template code. Every Grafana legend such as `{{status}}` or `{{service}}` inside a chart template must be written as `{{ "{{status}}" }}` so `helm template` does not fail or eat the legend.
  - **Render and validate before applying:**
    ```bash
    helm template apollo11 stages/stage6/helm/apollo11 -f stages/stage6/helm/apollo11/values-dev.yaml \
      -s templates/observability/grafana/dashboard-booking-slo.yaml \
      | python3 -c 'import sys,yaml,json; d=yaml.safe_load(sys.stdin); json.loads(d["data"]["dashboard.json"]); print("valid JSON")'
    helm template apollo11 stages/stage6/helm/apollo11 -f stages/stage6/helm/apollo11/values-dev.yaml \
      -s templates/observability/grafana/deployment.yaml | kubectl diff -f -
    ```
  - **Reload vs restart:** editing an *already mounted* dashboard ConfigMap updates the projected file within ~1 minute and reloads without restarting Grafana. Adding a new ConfigMap changes the Deployment (`strategy: Recreate`), so Grafana restarts and you must restart your port-forward. The Kustomize path uses pre-rendered `overlays/base/generated.yaml`, so use the Helm path here.
- **Undo:** `git checkout -- stages/stage6/helm/apollo11/templates/observability/grafana/deployment.yaml`, delete your new template, and run `signals-lab.sh apply <current> helm` (which does not prune removed ConfigMaps, so also run `kubectl delete cm grafana-dashboard-slo -n apollo-observability`) or `apply.sh --mode helm --env dev --skip-build` (`helm upgrade --install` prunes it automatically).

## Break and fix

:::caution[Unverified]
These provisioning and dashboard authoring drills were written from the Stage 6/7 charts and Grafana 10.4 docs and have not yet been captured from a live run.
:::

All reversible: restore with `git checkout` on any edited chart files, re-apply, and delete extra ConfigMaps.

1. **Fix a real dashboard bug.** The shipped `Booking Service` dashboard (`dashboard-booking.yaml`) colours its p50/p95/p99 latency stat panels yellow at `80` and red at `95` — numbers copied from a percentage. Change their thresholds through the chart to match `ApolloBookingLatencyP95High` (`250` / `500` ms) and verify the provisioned JSON changed.
2. **Per-service 5xx ratio panel with a variable.** Add a panel to your `Booking SLO` dashboard driven by `$service` that computes the 5xx error ratio per service and returns *nothing* for services with zero traffic. Ship it through the chart with a `{{service}}` legend.
3. **Datasource drift.** Edit the Prometheus datasource's *Scrape interval* in the UI, restart `deploy/grafana`, and explain what happens to your edit.
4. **Annotations from alerts.** Configure `Booking SLO` to draw a vertical marker whenever `ApolloBookingErrorBudgetBurn` is firing, then trigger `slo-lab.sh` to see it.
5. **Stage 7: cache hit ratio.** On Stage 7, add a *Search cache hit ratio* panel to a shipped dashboard, run the k6 load with cache on (ratio > 0.9) and cache off (0 or empty).

<details>
<summary>How to check / solution</summary>

1. In `stages/stage6/helm/apollo11/templates/observability/grafana/dashboard-booking.yaml`, set the three latency stat panels' `fieldConfig.defaults.thresholds.steps` to green base (`null`), yellow `250`, red `500` (leave the *Booking Error Rate* `percentunit` stat at `0.01`/`0.05`). Re-apply and check: `G /api/dashboards/uid/apollo-booking | jq '.dashboard.panels[] | select(.type=="stat" and (.title | endswith("(ms)"))) | {title, steps: .fieldConfig.defaults.thresholds.steps}'`.
2. Query: `(sum by (service) (rate(http_requests_total{service=~"$service",status=~"5.."}[$__rate_interval])) or sum by (service) (rate(http_requests_total{service=~"$service"}[$__rate_interval])) * 0) / sum by (service) (rate(http_requests_total{service=~"$service"}[$__rate_interval]))`. In a Helm template, `$service` and `$__rate_interval` need no escaping, while `{{service}}` must be written `{{ "{{service}}" }}`. Check `.dashboard.templating.list[].name` includes `service` and `.meta.provisioned` is `true`.
3. Provisioned datasources are re-applied from `ConfigMap/grafana-datasources` at startup, so UI changes disappear on restart (`G /api/datasources/uid/prometheus | jq .jsonData.timeInterval` returns `"30s"`). Edit the ConfigMap in the chart to persist datasource changes.
4. Dashboard settings → **Annotations → New**: datasource Prometheus, query `ALERTS{alertname="ApolloBookingErrorBudgetBurn", alertstate="firing"}`, *Series value as timestamp* off. Run `slo-lab.sh`; an annotation marker spans the firing window.
5. Query: `sum(rate(cache_hits_total{service="search"}[$__rate_interval])) / (sum(rate(cache_hits_total{service="search"}[$__rate_interval])) + sum(rate(cache_misses_total{service="search"}[$__rate_interval])))`, unit `Percent (0.0-1.0)`, editing `stages/stage7/helm/apollo11/templates/observability/grafana/`. With no search traffic the ratio is empty (`0/0`), which is expected. See [cache-aside](../learn/scaling/cache-aside.md) and [Stage 7](../stage-7.md).

</details>

## If it fails

| You see | Likely cause | First command |
|---|---|---|
| `Save & test` fails for Loki or Tempo | Backend not installed yet (substage below 4 or 5) or not Ready | `kubectl get pods -n apollo-observability` |
| Variable dropdown empty | Wrong datasource on the variable, or metric name typo | Variables → **Preview of values** |
| Panel shows **No data** | Empty window, rule returns nothing on purpose, wrong range, `=` used with multi-value, or `$__rate_interval` too short | Query inspector → Data, then the same query in Prometheus |
| *Datasource not found* in a shipped dashboard | Exported "for sharing externally" (`${DS_...}`) or wrong uid | `grep -o '"uid":"[^"]*"' learner-work/stage6/work/live/booking-slo.json \| sort -u` |
| Legends blank after shipping | Helm consumed `{{service}}` | Render with `helm template` and inspect `legendFormat` |
| New ConfigMap dashboard never appears | Not listed in the projected volume, or JSON invalid | `kubectl exec -n apollo-observability deploy/grafana -- ls /var/lib/grafana/dashboards`; `kubectl logs deploy/grafana -n apollo-observability --tail=30 \| grep -i provision` |
| "A dashboard with the same uid already exists" | A manual copy has the same `uid` | Delete the copy or change `uid` |
| No edit buttons in the UI | Viewing anonymously as Viewer | Sign in as `admin` |
| Login fails | The password comes from `Secret/grafana-admin` | `kubectl get secret grafana-admin -n apollo-observability -o jsonpath='{.data.password}' \| base64 -d` |

## Check yourself

<details>
<summary>Grafana is scaled to zero for an hour. What data is lost?</summary>

No telemetry. Grafana stores only datasources, dashboards and users. Metrics, logs and traces stay in Prometheus, Loki and Tempo. Dashboards saved by hand in its database survive too, because that database lives on the `grafana-data` PVC.
</details>

<details>
<summary>Why does the burn panel show nothing on a fresh cluster even though Prometheus is healthy?</summary>

The ratio rules return no value when there are no eligible booking requests, by design. Create a booking, or run `slo-lab.sh`.
</details>

<details>
<summary>Why can you not save a change to "Booking Service" in the UI?</summary>

It is provisioned from a file, and the provider does not allow UI updates. Change the ConfigMap in Git (the chart) instead.
</details>

<details>
<summary>A panel uses <code>rate(x[1m])</code> and goes blank when you zoom out to 7 days. Why, and what is the fix?</summary>

At a wide range Grafana picks a step larger than the window, so samples are skipped or the window holds fewer than two samples. Use `$__rate_interval`, which is at least four times the datasource's `timeInterval` and grows with the step.
</details>
