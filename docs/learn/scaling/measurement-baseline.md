---
title: "Measurement before optimization"
description: "Why one fast curl is not a baseline, how to deploy Stage 7, and how k6 runs a fair before/after test."
---

# Measurement before optimization

*Stage 7 · Orbital Maneuvering*

Through Stage 6, `search` forwards every `GET /api/search` call to `flight` and `flight-db`. When search feels slow, it is tempting to flip on Redis caching, scale replicas, and run one `curl` to declare victory. That proves nothing: `search-hpa` might scale mid-test, an empty date returns in `2 ms` because `[]` is cheap, or your laptop's load generator slows down before the cluster does.

Before tuning anything, lock every variable except one and record a repeatable **"before"** number.

## How `metrics-server` and `k6` measure fairly

### The `metrics-server` pipeline (no historical TSDB)

Kubernetes autoscaling and `kubectl top` rely on a short-lived, in-memory pipeline rather than a time-series database:

1. **`cAdvisor` (inside `kubelet`):** Reads container CPU and memory cgroup counters directly on each worker node.
2. **`kubelet` resource-metrics endpoint (`/metrics/resource`):** Exposes each node's latest container and Pod CPU/memory over HTTPS.
3. **`metrics-server` (in-memory store):** Scrapes every node's `/metrics/resource` every `15s` (`--metric-resolution=15s`) and keeps only the most recent sample window in RAM—never persisting historical series to disk or an external TSDB.
4. **`kube-apiserver` (`v1beta1.metrics.k8s.io`):** Registers `metrics-server` as an aggregated API so `kubectl top` and HPA read live utilization via the standard Kubernetes API.

Stage 6's Prometheus stores long-term history for Grafana dashboards and SLO alerts; `metrics-server` stays lightweight in memory so the control plane can poll current CPU/memory every 15 seconds. (In `kind`, `metrics-server` passes `--kubelet-insecure-tls` because kind kubelets serve self-signed certificates that omit node `InternalIP` SANs.)

### Open-loop k6, coordinated omission, and why averages lie

How a load generator schedules requests determines whether it reveals queueing cliffs or hides them:

| Load model | k6 executor | Behavior when `search` slows down |
|---|---|---|
| **Closed-loop** | `constant-vus` | Each virtual user waits for a reply before sending the next request, automatically lowering throughput under saturation (**coordinated omission**). |
| **Open-loop** | `constant-arrival-rate` (`search.js`), `ramping-arrival-rate` (`capacity.js`) | Launches requests on a fixed arrival schedule (`RATE` req/s) regardless of whether earlier replies returned; if queueing exceeds `maxVUs`, k6 records `dropped_iterations > 0`. |

**Why averages lie:** If 95% of requests finish in `5 ms` and 5% stall for `800 ms` waiting on `flight-db`, the arithmetic mean (`avg`) looks healthy at ~`45 ms` even though 1 in 20 travelers waits nearly a second. Track `p(95)` and `p(99)` tail percentiles instead, and inspect `http_req_waiting` (Time To First Byte, TTFB) alongside `http_req_duration` to isolate server/DB processing time from response download time.

### What makes `search.js` a fair baseline

`stages/stage7/k6/search.js` controls four things one `curl` misses:

- **Fixed arrival rate (open-loop):** Starts `50` requests/s for `2m` so queueing delay accumulates honestly instead of easing off like a closed-loop worker pool.
- **Warmup separated:** `setup()` hits the 6 seeded routes first so the cache keys exist before measuring. Those 6 requests are not iterations, but k6 still records them as `http_req_*` samples. The Apollo11 scripts now scope the HTTP thresholds to `{scenario:search}` so the warm-up does not count (post-pin; at the course pin the unscoped thresholds include them, which is negligible at 6 000 requests). Read the `{ scenario:search }` rows of the summary.
- **Payload assertions:** `checks: ['rate==1']` verifies every reply actually contains flight data (and `X-Cache` matches `EXPECT_CACHE`), so a fast error never looks like high speed.
- **Local acceptance gate vs SLO:** `p(95)<200` ms is only a local experiment pass/fail gate — never treat laptop `kind` latency as a production capacity guarantee.

## Step 1: Deploy Stage 7 and verify `metrics-server`

From the root of `Apollo11`, tear down Stage 6 cleanly so Stage 7 installs its updated `search` image and `metrics-server`, then deploy Stage 7 in `dev` mode (requires [k6](https://grafana.com/docs/k6/latest/) installed for Step 2):

```bash
export KUBE_CONTEXT=kind-apollo11
bash stages/stage6/scripts/teardown.sh --purge
bash stages/stage7/scripts/apply.sh --env dev

kubectl get deploy metrics-server -n kube-system
kubectl get apiservice v1beta1.metrics.k8s.io
kubectl top pods -n apollo-airlines-apps -l app=search
```

```text
NAME                      CPU(cores)   MEMORY(bytes)
search-75d78747dd-xcmh2   4m           23Mi
```

- `CPU(cores)` is real use in millicores; `MEMORY(bytes)` is the working set. Divide CPU by the Pod's request (`100m` for `search`) to get the number the HPA sees: `4m` = `4%`.
- Useful variants: `kubectl top pods -n apollo-airlines-apps --sort-by=cpu`, `kubectl top pods -l app=search --containers -n apollo-airlines-apps`, `kubectl top nodes` (percent of **allocatable**, not of requests).

Wait ~30 seconds if `kubectl top` says metrics are not available yet; `metrics-server` scrapes kubelets every `15s`. If `kubectl top` or `search-hpa` still fails, inspect the aggregated API registration, logs, and container flags:

```bash
kubectl describe apiservice v1beta1.metrics.k8s.io
kubectl logs -n kube-system deploy/metrics-server --tail=40
kubectl get deploy metrics-server -n kube-system -o jsonpath='{.spec.template.spec.containers[0].args}{"\n"}'
```

`stages/stage7/helm/apollo11/bundles/metrics-server-install.yaml` sets `--kubelet-preferred-address-types=InternalIP,ExternalIP,Hostname`, `--metric-resolution=15s`, and `--kubelet-insecure-tls`.

## Step 2: Run the cache-off baseline

To isolate caching alone, pause `search-hpa`, pin `search` to `1` replica, bypass the Gateway via `port-forward`, and set `CACHE_ENABLED=false`:

```bash
NS=apollo-airlines-apps
kubectl delete hpa search-hpa -n $NS
kubectl scale deploy/search -n $NS --replicas=1
kubectl set env deploy/search -n $NS CACHE_ENABLED=false
kubectl rollout status deploy/search -n $NS

kubectl port-forward -n $NS svc/search 18083:8083 >/dev/null 2>&1 &
PF_PID=$!

export SEARCH_DATE=$(date -u +%F)
BASE_URL=http://localhost:18083 EXPECT_CACHE=off \
  k6 run --summary-export baseline-summary.json stages/stage7/k6/search.js

kill $PF_PID 2>/dev/null || true
```

If k6 exits with code `99` because `p(95)<200` breached under uncached load, **keep that result** — exit code `99` means a threshold failed, which is baseline data, not a broken lab.

## Reading k6 stdout summary and environment knobs

k6 prints a summary table to stdout after each run and exits `0` on pass or `99` on any threshold breach:

| Output metric / field | What it tells you |
|---|---|
| `http_req_duration` (`avg`, `p(90)`, `p(95)`) | End-to-end HTTP request time (wait + response transfer); `search.js` and `capacity.js` gate on `p(95)<200` ms. The indented `{ scenario:search }` row excludes `setup()` requests |
| `http_req_waiting` | Time waiting for the first response byte (TTFB); isolates server/DB processing from body download |
| `http_req_failed` | Fraction of HTTP/network errors; threshold is `rate<0.01` |
| `iterations` | Total completed requests during the measured window (excluding `setup()`) |
| `dropped_iterations` | Iterations k6 could not start at the target arrival rate because `maxVUs` saturated (`count==0` required) |
| `vus` / `vus_max` | Active concurrent virtual users vs. the `maxVUs` cap (`100` in `search.js`, `200` in `capacity.js`) |

Exit code `107` means the script itself failed, most often `setup()` calling `fail()` because `SEARCH_DATE` has no seeded flights. Script anatomy, real annotated summaries, and the `--summary-export` JSON (where `true` under `thresholds` means **failed**) are covered in [Operate: k6 load tests](../../operate/k6.md#task-7-read-the-built-in-summary---summary-export-json-and-real-stage-7-runs).

Both Stage 7 k6 scripts read environment variables so you can adjust runs without editing JavaScript:

| Script | Env var | Default | Purpose |
|---|---|---|---|
| `search.js` | `BASE_URL` | `https://search.apollo.local` | Target base URL (`http://localhost:18083` for `port-forward`) |
| `search.js` | `RATE` / `DURATION` | `50` / `2m` | Constant arrival rate (`req/s`) and measured window |
| `search.js` | `SEARCH_DATE` | Today (UTC `YYYY-MM-DD`) | Seeded flight date (`setup()` fails if no flights exist on that date) |
| `search.js` | `EXPECT_CACHE` | `on` | `off` requires `cache_hit_rate == 0`; `on` requires `cache_hit_rate > 0.9` |
| `capacity.js` | `BASE_URL` / `HOST_HEADER` | `https://search.apollo.local` / `search.apollo.local` | Target URL and HTTP `Host` header for Envoy Gateway routing |
| `capacity.js` | `SEARCH_DATE` | Today (UTC `YYYY-MM-DD`) | Seeded date for the 14-minute `10→50→100→200→10 req/s` ramp |

These knobs only change the existing scripts. To write your own scenario (ramping stages, per-route tags and thresholds, HIT/MISS latency split, `handleSummary`) and run it inside the cluster so the HPA sees it, follow [Operate: k6 load tests](../../operate/k6.md).

To restore `search-hpa` and `CACHE_ENABLED=true` after any experiment, run:

```bash
bash stages/stage7/scripts/apply.sh --env dev --skip-build
```

<details>
<summary>Under the hood (optional): queueing knees and port-forward overhead</summary>

1. **Queueing knees:** Once utilization passes roughly 70–80%, wait time rises nonlinearly with every extra request per second (Little's Law: $L = \lambda W$). That is why `constant-arrival-rate` reveals sudden tail-latency cliffs (`p(95)`, `p(99)`) while fixed-worker loops flatten out.
2. **Port-forward ceiling:** `kubectl port-forward` tunnels TCP over a single SPDY/WebSocket stream through `kube-apiserver`. Keeping the same `port-forward` path across both `CACHE_ENABLED=false` and `CACHE_ENABLED=true` ensures tunnel overhead stays constant between runs; when you want to test the full Envoy Gateway + TLS edge path later, `stages/stage7/k6/capacity.js` hits `https://search.apollo.local` directly on Linux (or `BASE_URL=https://127.0.0.1:18443 HOST_HEADER=search.apollo.local k6 run --insecure-skip-tls-verify` via Envoy `port-forward` on Docker Desktop because the self-signed cert lacks a `127.0.0.1` IP SAN — see [Normal-policy capacity](../../stage-7#normal-policy-capacity-and-cache-correctness)).

</details>

<KnowledgeCheck
  title="Check your understanding"
  questions={[
    {
      question: "Why does the baseline delete search-hpa and pin replicas=1 before testing CACHE_ENABLED=false?",
      options: [
        "Because k6 refuses to connect when more than 1 Pod exists.",
        "So autoscaling cannot mix horizontal replica changes into the cache on/off comparison.",
        "Because Redis only works with 1 search replica."
      ],
      answer: 1,
      explanation: "Changing one variable at a time proves how much caching alone helps before adding HPA scaling."
    },
    {
      question: "What hides tail latency in a closed-loop 'wait for reply, then send next' load script?",
      options: [
        "As soon as the server slows down, the client automatically lowers its request rate.",
        "Closed-loop clients skip TLS handshakes.",
        "Open-loop clients ignore HTTP 500 errors."
      ],
      answer: 0,
      explanation: "Coordinated omission means the test eases off right when the server starts queueing; constant-arrival-rate prevents that."
    },
    {
      question: "If baseline k6 exits non-zero because p(95)<200ms failed, what should you do?",
      options: [
        "Treat it as invalid and delete baseline-summary.json.",
        "Record the baseline numbers and compare them against CACHE_ENABLED=true next.",
        "Remove the checks assertion from search.js."
      ],
      answer: 1,
      explanation: "A missed baseline threshold simply documents the starting bottleneck before you enable caching or scaling."
    }
  ]}
/>

**Next chapter:** [Cache-aside](./cache-aside)
