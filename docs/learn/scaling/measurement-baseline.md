---
title: "Measurement before optimization"
description: "What a valid baseline contains, why one fast curl is not a result, and how the k6 experiment is run."
---

# Measurement before optimization

*Stage 7 · Orbital Maneuvering*

:::info[What you will learn]
- How to construct a controlled performance baseline with five required elements: workload, environment, success criteria, saturation signals, and steady-state window.
- Why open-loop load generation (`constant-arrival-rate`) exposes queueing and tail latency that closed-loop tests and single `curl` requests hide.
- How `stages/stage7/k6/search.js` validates real flight payloads, warms keys outside the measured window, and enforces exit-code thresholds.
- How to isolate a single variable (`CACHE_ENABLED`) in Kubernetes by pausing `search-hpa` and pinning `replicas=1`, then cleanly restoring cluster state.
:::

## Why one fast curl is not a performance baseline

In Apollo Airlines, `search` (`apollo-airlines-apps`, port `8083`) fans out every `GET /api/search` request to `flight:8081`, which queries `flight-db` (PostgreSQL). When search latency feels sluggish, the natural impulse is to enable Redis caching or raise replica counts and run a quick `curl` to confirm it "feels faster."

That workflow produces anecdotes, not engineering evidence. Without a controlled baseline, at least four confounders silently invalidate the conclusion:

1. **Autoscaling mid-run:** `search-hpa` adjusts `spec.replicas` dynamically during the test, mixing horizontal scaling effects with caching effects.
2. **Cold-start skew:** The first request for each route fills Redis or warms PostgreSQL buffer pools, polluting steady-state latency percentiles.
3. **Fast-failing responses:** An upstream error or an unseeded date returning `{"results": [], "total": 0}` completes in under 2 ms—making a broken deployment look "faster" than a working one.
4. **Load-generator saturation:** If your local machine or `k6` VU pool saturates before `search` does, you measure the client's bottleneck rather than the service's.

Before tuning cache TTLs, CPU requests, or HPA targets, you need a repeatable baseline that changes **one variable at a time** and fails loudly when the test conditions are invalid.

## How open-loop arrival rates expose queueing that closed-loop tests hide

### Open-loop vs. closed-loop arrival models

A naive benchmark spawns $N$ workers in a tight loop ("send request, wait for reply, repeat"). That is a **closed-loop** model: if `search` slows down from 10 ms to 200 ms, each worker sends 20× fewer requests per second. The load generator slows its request submission rate automatically right when the system starts queueing, hiding tail latency—a classic measurement bug known as **coordinated omission**.

Apollo11's `stages/stage7/k6/search.js` uses k6's **open-loop** `constant-arrival-rate` executor instead:

- k6 schedules a new iteration every `20 ms` (`rate: 50`, `timeUnit: '1s'`) regardless of whether previous requests have finished.
- k6 maintains a pool of Virtual Users (`preAllocatedVUs: 20`, scaling up to `maxVUs: 100`) to absorb in-flight concurrency when latency rises.
- If all `100` VUs are still blocked waiting for responses when the next scheduled arrival fires, k6 cannot start the iteration and increments `dropped_iterations`. A non-zero `dropped_iterations` counter is a **saturation signal**: either the service stalled beyond the client's concurrency budget or the load generator itself ran out of CPU/VUs.

<FlowStepper
  title="k6 Load Baseline & Automated Threshold Gate"
  subtitle="Every baseline test warms routes cleanly in setup(), drives a fixed arrival rate to catch queueing latency, validates payloads, and writes machine-readable JSON for jq diffs."
  viewBox="0 0 780 220"
  nodes={[
    {id: "setup", label: "setup()", sublabel: "Warm 6 seeded routes", x: 90, y: 110, width: 145, height: 60, tone: "edge"},
    {id: "load", label: "50 req/s (2m)", sublabel: "constant-arrival-rate 20..100 VUs", x: 270, y: 110, width: 175, height: 64, tone: "control"},
    {id: "check", label: "GET /api/search", sublabel: "check() status, body & X-Cache", x: 480, y: 110, width: 170, height: 64, tone: "workload"},
    {id: "gate", label: "Thresholds & Export", sublabel: "Exit 0 / 99 + JSON jq diff", x: 675, y: 110, width: 155, height: 64, tone: "data"},
  ]}
  edges={[
    {id: "e1", from: "setup", to: "load", label: "Excluded from SLO", tone: "edge"},
    {id: "e2", from: "load", to: "check", label: "svc/search:8083", tone: "control"},
    {id: "e3", from: "check", to: "gate", label: "Evaluate p95/cache", tone: "workload"},
  ]}
  steps={[
    {
      title: "1. setup() warms 6 seeded routes outside latency metrics",
      badge: "Cold-cache excluded",
      description: "Populates Redis/query caches on 6 routes before measurement starts so cold-start outliers don't skew p95 baseline latency.",
      activeNodes: ["setup"],
      activeEdges: ["e1"],
    },
    {
      title: "2. constant-arrival-rate pushes 50 req/s for 2m across 20..100 VUs",
      badge: "Open-model load",
      description: "Spawns extra VUs up to 100 whenever backend slows down, preventing coordinated omission during queueing spikes.",
      activeNodes: ["load"],
      activeEdges: ["e2"],
    },
    {
      title: "3. Assert HTTP 200, non-empty results, and X-Cache vs EXPECT_CACHE",
      badge: "Per-request checks",
      description: "Verifies functional correctness alongside raw HTTP timing: http_req_duration, cache_hit_rate, and dropped_iterations.",
      activeNodes: ["check"],
      activeEdges: ["e3"],
    },
    {
      title: "4. Threshold gate exits 0 or 99 -> export JSON for jq comparison",
      badge: "--summary-export",
      description: "CI / operator fails fast on exit 99 if p95 or error thresholds breach, and diffs --summary-export JSON before vs. after scaling changes.",
      activeNodes: ["gate"],
      activeEdges: [],
    },
  ]}
/>

### The five parts of a valid baseline

| # | Component | What it controls | Apollo11 `search.js` implementation |
|---|---|---|---|
| 1 | **Workload** | Request rate, duration, and route mix | `constant-arrival-rate`: 50 req/s for `2m` cycling deterministically over 6 seeded routes (`BOM↔SIN`, `DEL↔DXB`, `BOM→LHR`, `DEL→JFK`) |
| 2 | **Environment** | Cluster, image, replicas, network path, date | Same `kind-apollo11` cluster, same image digest, HPA paused, `replicas=1`, same `port-forward` path, fixed UTC `SEARCH_DATE` |
| 3 | **Success criteria** | Functional correctness + latency/error bounds | `checks: rate==1`, `http_req_failed: rate<0.01`, `http_req_duration: p(95)<200`, `dropped_iterations: count==0`, `cache_hit_rate` (`==0` or `>0.9`) |
| 4 | **Saturation signals** | Whether the service, DB, or generator hit a ceiling | `kubectl top pods`, `kubectl top nodes`, `dropped_iterations`, and host CPU load average |
| 5 | **Steady-state window** | Separation of warmup from measured traffic | `setup()` warms all 6 route keys before the 2-minute scenario starts; `setup()` requests are excluded from `search` scenario thresholds |

:::warning[Lab thresholds are not production SLOs]
The `p(95) < 200ms` threshold in `stages/stage7/k6/search.js` is an experiment acceptance gate for a local `kind` cluster. It controls k6's process exit code (`0` on pass, `99` on threshold failure) so automated runs cannot silently pass with degraded behavior. Never treat local `kind` latency numbers as production capacity guarantees.
:::

### Why `search.js` and `capacity.js` are separate scripts

Stage 7 ships two distinct k6 scripts in `stages/stage7/k6/` because **cache isolation** and **autoscaling/capacity** require different network paths and load profiles:

| Aspect | `stages/stage7/k6/search.js` | `stages/stage7/k6/capacity.js` |
|---|---|---|
| **Purpose** | Isolate `CACHE_ENABLED=false` vs `true` | Observe HPA scale-out/in and capacity boundary |
| **Executor** | `constant-arrival-rate` (50 req/s, 2m) | `ramping-arrival-rate` (10→50→100→200→10 req/s, 14m) |
| **Network path** | `port-forward service/search 18083:8083` (bypasses Envoy TLS for both runs) | `https://search.apollo.local` through Envoy Gateway + MetalLB (with `SSL_CERT_FILE`) |
| **Replicas / HPA** | HPA paused, `replicas=1` fixed | Normal HPA active (`minReplicas`..`maxReplicas`) |

Never compare a direct-Service `port-forward` run against an Envoy Gateway HTTPS run—TLS handshakes, Envoy proxying, and MetalLB routing change the latency floor independently of `search` itself.

### Control path vs. data path and negative boundaries

Understanding *where* a request travels determines what a benchmark can actually measure:

- **Control-plane tunnel (`kubectl port-forward service/search 18083:8083`):** Opens an authenticated SPDY/WebSocket stream through `kube-apiserver` to the `kubelet` hosting **one** selected `search` Pod. Traffic bypasses MetalLB, Envoy Gateway, and `kube-proxy`/Service load balancing across replicas. That single-Pod tunnel is intentional for `search.js` (when `replicas=1`) to isolate `search` + Redis latency, and explicitly forbidden by `stages/stage7/PERFORMANCE.md` for `capacity.js` because it would defeat multi-Pod Service load balancing during HPA scale-out.
- **Cluster data path (`https://search.apollo.local`):** Traverses MetalLB L2 ARP, Envoy Gateway TLS termination, and Envoy's `ClusterIP`/`EndpointSlice` load balancing across all `Ready` `search` Pods.

#### What k6 and a local baseline do NOT prove

| What k6 / local baseline does | What it does NOT do or prove |
|---|---|
| Measures latency and errors for a fixed local workload (`50 req/s` on `kind`) | Does **not** establish production capacity, hardware sizing, or production SLOs |
| Counts `X-Cache: HIT` vs `MISS` via `cache_hit_rate` | Does **not** prove Redis reduced latency or CPU unless `http_req_duration` and `kubectl top` also improve |
| Asserts `results.length > 0` and `total > 0` in `valid(res)` | Does **not** validate seat-count freshness; cached `200` responses can still reflect up to 300s of TTL staleness |
| Isolates `CACHE_ENABLED` when HPA is paused and `replicas=1` | Does **not** attribute causes if you change two variables at once (e.g., replicas, cache, or network path) |
| Exercises one Pod over `kubectl port-forward` in `search.js` | Does **not** test Envoy TLS overhead, Service `EndpointSlice` load balancing, or HPA scale-out |

## Inside stages/stage7/k6/search.js and capacity.js

Below is the real benchmark script from `stages/stage7/k6/search.js` with inline annotations explaining the control mechanics:

```javascript
// Source: stages/stage7/k6/search.js
import http from 'k6/http';
import { check, fail } from 'k6';
import { Counter, Rate } from 'k6/metrics';

export const cacheHits = new Counter('cache_hits');
export const cacheMisses = new Counter('cache_misses');
export const cacheHitRate = new Rate('cache_hit_rate');

const BASE_URL = (__ENV.BASE_URL || 'https://search.apollo.local').replace(/\/$/, '');
const EXPECT_CACHE = __ENV.EXPECT_CACHE || 'on';
// Pin UTC date so both runs hit the exact same 31-day flight seed window
const DATE = __ENV.SEARCH_DATE || new Date().toISOString().split('T')[0];

// Six seeded routes cycled deterministically across both runs
const ROUTES = [
  ['BOM', 'SIN'], ['SIN', 'BOM'], ['DEL', 'DXB'],
  ['DXB', 'DEL'], ['BOM', 'LHR'], ['DEL', 'JFK'],
];

export const options = {
  scenarios: {
    search: {
      executor: 'constant-arrival-rate', // Open-loop: avoids coordinated omission
      rate: Number(__ENV.RATE || 50),
      timeUnit: '1s',
      duration: __ENV.DURATION || '2m',
      preAllocatedVUs: 20,
      maxVUs: 100,                       // Ceiling before dropped_iterations increments
    },
  },
  thresholds: {
    checks: ['rate==1'],                 // Every response must contain real flights
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<200'],
    dropped_iterations: ['count==0'],    // Generator saturation invalidates the run
    cache_hit_rate: EXPECT_CACHE === 'off' ? ['rate==0'] : ['rate>0.9'],
  },
};

function request(route) {
  return http.get(`${BASE_URL}/api/search?origin=${route[0]}&destination=${route[1]}&date=${DATE}`, {
    headers: { Host: 'search.apollo.local', Accept: 'application/json' },
  });
}

function valid(res) {
  try {
    const body = res.json();
    // Reject fast HTTP 200 empty arrays (e.g., unseeded date)
    return res.status === 200 && Array.isArray(body.results) && body.results.length > 0 && body.total > 0;
  } catch (_) { return false; }
}

export function setup() {
  if (!['on', 'off'].includes(EXPECT_CACHE)) fail('EXPECT_CACHE must be on or off');
  // Warm all 6 keys outside the measured window; abort immediately if seed data is missing
  for (const route of ROUTES) {
    if (!valid(request(route))) fail(`No seeded results for ${route.join(' -> ')} on ${DATE}; reseed or set SEARCH_DATE`);
  }
}

export default function () {
  const res = request(ROUTES[(__VU + __ITER) % ROUTES.length]);
  const state = res.headers['X-Cache'];
  check(res, {
    'returns seeded flights': valid,
    'reports cache state': () => state === 'HIT' || state === 'MISS',
    'cache bypass gives MISS': () => EXPECT_CACHE !== 'off' || state === 'MISS',
  });
  cacheHitRate.add(state === 'HIT');
  if (state === 'HIT') cacheHits.add(1);
  if (state === 'MISS') cacheMisses.add(1);
}
```

### How `stages/stage7/k6/capacity.js` differs

Whereas `search.js` holds arrival rate constant to compare cache off vs. on, `stages/stage7/k6/capacity.js` probes cluster behavior under a rising load ramp:

- **Executor & profile:** `ramping-arrival-rate` starting at `10 req/s`, ramping `10 → 50 (2m) → 100 (3m) → 200 (3m) → 10 (6m)` over **14 minutes** total (`preAllocatedVUs: 30`, `maxVUs: 200`).
- **Target & path:** Queries `BOM → SIN` on `${BASE_URL}/api/search` (default `https://search.apollo.local` with `Host: search.apollo.local`) through Envoy Gateway + MetalLB—never through `port-forward`.
- **Payload check:** Validates `res.status === 200 && res.json().results.length > 0` on every iteration.
- **Thresholds:** Enforces `checks: ['rate==1']`, `http_req_failed: ['rate<0.01']`, `http_req_duration: ['p(95)<200']`, and `dropped_iterations: ['count==0']`—identifying where the tested cluster/host reaches its capacity boundary.

## Running a controlled cache baseline on Apollo Airlines

Run this workflow from the Apollo11 repository root after deploying Stage 7 (`apollo-airlines-apps` namespace).

### 1. Inspect and pin the environment

In terminal 1, forward the `search` Service so both runs share the exact same network path without edge TLS overhead:

```bash
kubectl --context kind-apollo11 -n apollo-airlines-apps port-forward service/search 18083:8083
```

In terminal 2, first inspect the `HorizontalPodAutoscaler` API registration and schema so you can see why server-managed `metadata` and `status` fields must be stripped before saving and re-applying `search-hpa`:

```bash
export KUBE_CONTEXT=kind-apollo11
kubectl --context "$KUBE_CONTEXT" api-resources | grep horizontalpodautoscalers
kubectl --context "$KUBE_CONTEXT" explain hpa.spec --api-version=autoscaling/v2
kubectl --context "$KUBE_CONTEXT" explain hpa.status --api-version=autoscaling/v2
```

Then record cluster metadata, save `search-hpa` (stripping server-managed fields), register a cleanup `trap` (using `kubectl apply --dry-run=server -f "$baseline_dir/hpa.json"` if you want to pre-flight validate the saved JSON against the API server before restoring), pause the HPA, and pin `search` to `replicas=1`:

```bash
set -euo pipefail
export KUBE_CONTEXT=kind-apollo11
kube() { kubectl --context "$KUBE_CONTEXT" -n apollo-airlines-apps "$@"; }

# Record environment metadata alongside your results
git rev-parse --short HEAD
kubectl --context "$KUBE_CONTEXT" top nodes

baseline_dir=$(mktemp -d)
kube get hpa search-hpa -o json | python3 -c '
import json,sys
d=json.load(sys.stdin); d.pop("status", None)
for k in ("resourceVersion", "uid", "creationTimestamp", "managedFields"):
    d["metadata"].pop(k, None)
print(json.dumps(d))' > "$baseline_dir/hpa.json"

original_replicas=$(kube get deployment search -o jsonpath='{.spec.replicas}')
original_cache=$(kube get deployment search -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="CACHE_ENABLED")].value}')

restore_baseline() {
  result=$?
  set +e
  kube set env deployment/search CACHE_ENABLED="${original_cache:-true}"
  kube scale deployment/search --replicas="$original_replicas"
  kube rollout status deployment/search --timeout=120s
  kube apply -f "$baseline_dir/hpa.json"
  rm -rf "$baseline_dir"
  exit "$result"
}
trap restore_baseline EXIT

kube delete hpa search-hpa
kube scale deployment/search --replicas=1
export SEARCH_DATE=$(date -u +%F)
```

### 2. Run the baseline (`CACHE_ENABLED=false`) and optimized (`CACHE_ENABLED=true`) benchmarks

```bash
# Baseline run: cache disabled, expect 100% MISS
kube set env deployment/search CACHE_ENABLED=false
kube rollout status deployment/search --timeout=120s
# Restart terminal 1 port-forward if the Pod rollout closed the tunnel
BASE_URL=http://localhost:18083 EXPECT_CACHE=off \
  k6 run --summary-export baseline-summary.json stages/stage7/k6/search.js

# Optimized run: cache enabled, expect >90% HIT
kube set env deployment/search CACHE_ENABLED=true
kube rollout status deployment/search --timeout=120s
# Restart terminal 1 port-forward if the Pod rollout closed the tunnel
BASE_URL=http://localhost:18083 EXPECT_CACHE=on \
  k6 run --summary-export optimized-summary.json stages/stage7/k6/search.js

# Compare both summaries side by side
jq '.metrics | {http_req_duration, http_req_failed, checks, cache_hit_rate, dropped_iterations}' \
  baseline-summary.json optimized-summary.json
```

Expected `jq` output (abbreviated; actual millisecond values depend on host CPU and disk I/O):

```json
{
  "http_req_duration": { "avg": 11.42, "med": 9.81, "p(90)": 18.6, "p(95)": 24.3, "max": 88.1 },
  "http_req_failed":   { "passes": 0, "fails": 6006, "value": 0 },
  "checks":            { "passes": 18000, "fails": 0, "value": 1 },
  "cache_hit_rate":    { "passes": 0, "fails": 6000, "value": 0 },
  "dropped_iterations": null
}
{
  "http_req_duration": { "avg": 2.95, "med": 2.41, "p(90)": 4.82, "p(95)": 6.14, "max": 31.2 },
  "http_req_failed":   { "passes": 0, "fails": 6006, "value": 0 },
  "checks":            { "passes": 18000, "fails": 0, "value": 1 },
  "cache_hit_rate":    { "passes": 6000, "fails": 0, "value": 1 },
  "dropped_iterations": null
}
```

Notice what each metric proves:
- `cache_hit_rate.value` moved from `0` (all misses) to `1` (100% hits across all 6,000 measured iterations after the 6 `setup()` warmup calls; `setup()` calls `valid()` directly without `check()`, so `checks.passes` is `6000 × 3 = 18000` while `http_req_failed` counts all `6000 + 6 = 6006` requests).
- `checks.value == 1` confirms every single response returned non-empty seeded flight JSON and the expected `X-Cache` header.
- `dropped_iterations: null` confirms the k6 generator never exhausted its `maxVUs: 100` pool.
- `http_req_duration["p(95)"]` dropped from `24.3 ms` to `6.14 ms` under identical concurrency and replica count.

:::note[Report what the data actually shows]
On a fast local workstation with a tiny 186-row PostgreSQL table already warm in OS page cache, the latency delta between `CACHE_ENABLED=false` and `CACHE_ENABLED=true` may be only a few milliseconds. Report the measured numbers honestly—never lower thresholds or cherry-pick a single `curl` to manufacture a dramatic speedup. Similarly, during Apollo11's `2026-10-22` validation of `stages/stage7/k6/capacity.js` on a 6-core/16 GiB host, `search` scaled `1 → 2 → 3` with zero failed HTTP requests while `dropped_iterations` breached `count==0`—confirming `stages/stage7/PERFORMANCE.md`'s rule that a failed threshold identifies the tested local capacity ceiling, not a broken HPA.
:::

### 3. Break: prove the test catches invalid baselines

Test two failure modes that a naive benchmark would miss:

```bash
# Failure A: unseeded date -> setup() aborts immediately before wasting 2 minutes
BASE_URL=http://localhost:18083 SEARCH_DATE=2099-01-01 EXPECT_CACHE=on \
  k6 run stages/stage7/k6/search.js
```

Expected output:

```text
ERRO[0000] GoError: No seeded results for BOM -> SIN on 2099-01-01; reseed or set SEARCH_DATE
```

```bash
# Failure B: cache disabled while asserting EXPECT_CACHE=on -> threshold fails with exit code 99
kube set env deployment/search CACHE_ENABLED=false
kube rollout status deployment/search --timeout=120s
BASE_URL=http://localhost:18083 DURATION=10s EXPECT_CACHE=on \
  k6 run stages/stage7/k6/search.js ; echo "k6 exit code: $?"
```

Expected output:

```text
     ✗ cache_hit_rate.................: 0.00%  ✓ 0    ✗ 500
ERRO[0010] thresholds on metrics 'cache_hit_rate' have been breached
k6 exit code: 99
```

### 4. Recover: restore cluster state and verify

Exit terminal 2 (triggering `restore_baseline`), or run the restore commands manually, then prove the HPA and live search are healthy:

```bash
kubectl --context kind-apollo11 -n apollo-airlines-apps get hpa search-hpa
kubectl --context kind-apollo11 -n apollo-airlines-apps get deploy search
curl -sS "http://localhost:18083/api/search?origin=BOM&destination=SIN&date=$(date -u +%F)" | jq '{total, first: .results[0].flightNumber}'
```

Expected output:

```text
NAME         REFERENCE           TARGETS       MINPODS   MAXPODS   REPLICAS   AGE
search-hpa   Deployment/search   cpu: 3%/70%   1         3         1          18s
```

```json
{
  "total": 1,
  "first": "AA101"
}
```

## Diagnosing invalid baselines and load-generator saturation

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| `setup()` fails with `No seeded results` | `SEARCH_DATE` is outside the 31-day window seeded by `seed-flight-db` (using ServiceAccount `init-flight-db`), or PVC holds stale data | `kubectl -n apollo-airlines-apps exec flight-db-0 -- psql -U postgres -d flight -c "SELECT min(departure_time), max(departure_time) FROM flights;"` | Set `SEARCH_DATE` inside the seeded range or re-run the flight seed Job |
| `connection refused` on `localhost:18083` after `kubectl set env` | `kubectl port-forward service/search` binds to a single backing Pod; the rollout replaced that Pod | Check terminal 1 for `error copying from local connection to remote stream` | Restart `kubectl port-forward service/search 18083:8083` after every rollout |
| `EXPECT_CACHE=off` still returns `X-Cache: HIT` | Running a stale `apollo11/search:latest` image built before `CACHE_ENABLED` support | `kubectl -n apollo-airlines-apps get pod -l app=search -o jsonpath='{.items[0].status.containerStatuses[0].imageID}'` | Rebuild and load images with `stages/stage7/scripts/build-images.sh` and restart `deployment/search` |
| `dropped_iterations > 0` | `search` latency exceeded what `maxVUs: 100` can absorb at 50 req/s, or host CPU is saturated | `uptime` and `kubectl top nodes` | Stop background builds/containers on the host; inspect `search` and `flight-db` CPU throttling before re-running |
| `checks` fails on `returns seeded flights` while p95 is `< 5 ms` | Upstream `flight` returned HTTP 502/503 or malformed JSON fast | `curl -i "http://localhost:18083/api/search?origin=BOM&destination=SIN&date=$(date -u +%F)"` | Read the response body and `kubectl logs -n apollo-airlines-apps -l app=search` before interpreting latency |

## Measurement traps to avoid

- **"One fast `curl` proves the optimization worked."** A single serial request has zero concurrency, zero queueing, and cannot distinguish a cold miss from a warm hit or an empty-array fast failure. Tail latency (`p95`/`p99`) only appears under sustained open-loop arrival rates.
- **"A 99% cache hit rate proves the cache improved performance."** Hit rate measures *how often* Redis served the request, not whether latency, error rate, or CPU usage improved. If Redis network round-trips or serialization cost as much as a local indexed query, hit rate can be 100% while p95 barely moves.
- **"I can enable caching and raise replicas in one run to save time."** Changing two independent variables simultaneously destroys attribution. You cannot tell whether a latency reduction came from Redis, from doubling CPU capacity, or from both.
- **"Removing `checks` fixes a failing benchmark."** Weakening payload validation turns a broken service (returning 200 with `results: []` or 502) into a falsely "fast" benchmark. Always inspect response bodies first.

## Check your understanding

<details>
<summary>1. Why does <code>stages/stage7/k6/README.md</code> delete <code>search-hpa</code> and pin <code>replicas=1</code> before running <code>search.js</code>?</summary>

If `search-hpa` remains active, CPU load during the `CACHE_ENABLED=false` baseline could trigger a scale-out to 2 or 3 replicas mid-run, while the lighter `CACHE_ENABLED=true` run stays at 1 replica. Comparing a 3-replica uncached run against a 1-replica cached run conflates horizontal scaling with caching and invalidates the experiment.
</details>

<details>
<summary>2. What does <code>dropped_iterations: 42</code> tell you in a <code>constant-arrival-rate</code> k6 run, and why does <code>search.js</code> fail the run if it is non-zero?</summary>

It means 42 scheduled request arrivals could not start because all `maxVUs` (100) were still occupied waiting for earlier responses (or the host running k6 was CPU-starved). Because the test did not actually deliver the target 50 req/s arrival rate, the resulting latency percentiles are censored and cannot be fairly compared against a run that sustained the full 50 req/s.
</details>

<details>
<summary>3. Why does <code>setup()</code> query all six routes before the <code>search</code> scenario starts?</summary>

Two reasons: first, it acts as a preflight assertion that seeded flight data exists for `SEARCH_DATE`, failing in under a second instead of running a pointless 2-minute benchmark. Second, for `EXPECT_CACHE=on`, it populates the six Redis keys outside the measured window so `http_req_duration` and `cache_hit_rate` reflect steady-state serving rather than the initial cold-cache fill.
</details>

<details>
<summary>4. You ran the baseline through <code>port-forward service/search 18083:8083</code> and the cached run through <code>https://search.apollo.local</code>, and p95 went <em>up</em> by 8 ms. Did caching make Search slower?</summary>

You cannot tell. The second run added Envoy Gateway proxying, MetalLB routing, and TLS termination on top of `search`. Because the network path changed alongside `CACHE_ENABLED`, the experiment is confounded. Both runs must traverse the identical path.
</details>

## Where this leads

With a reproducible measurement harness in place, you can now examine the first optimization lever in detail: [Cache-aside](./cache-aside.md) explores how `search` implements Redis caching, TTL selection, observability, and graceful degradation when Redis or `flight` fails.

### Further reading

- [k6 Executors: Constant Arrival Rate](https://grafana.com/docs/k6/latest/using-k6/scenarios/executors/constant-arrival-rate/)
- [k6 Thresholds Reference](https://grafana.com/docs/k6/latest/using-k6/thresholds/)
- [Stage 7 Benchmark Runbook (`stages/stage7/k6/README.md`)](https://github.com/darshan-raul/Apollo11)
