---
title: "Stage 7 — Orbital Maneuvering: Performance, Caching & Autoscaling"
description: "Measure search first, then add a Redis cache-aside layer, CPU-based HPA scaling (with Stage 4 placement inherited into Helm), and read-only VPA advice, and understand why each needs what earlier stages built."
sidebar_label: "Stage 7: Orbital (Scaling)"
---

# Stage 7: Orbital Maneuvering

:::info[Page type · stage walkthrough]
- Repo folder: [`stages/stage7`](https://github.com/darshan-raul/Apollo11/tree/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage7) at the [pinned commit](./labs/setup#prepare-the-verified-workspace). Run commands from the repo root.
- Builds on: the Stage 6 chart, including its observability stack, on the `kind-apollo11` cluster (two workers needed for Step 6). Tear down Stage 6 first. Namespace for this stage's changes: `apollo-airlines-apps`. Step 3 needs [k6](https://grafana.com/docs/k6/latest/) installed.
- Concepts behind this stage: [Measurement before optimization](./learn/scaling/measurement-baseline) · [Cache-aside](./learn/scaling/cache-aside) · [Horizontal Pod Autoscaling](./learn/scaling/hpa) · [VPA and capacity planning](./learn/scaling/vpa-and-capacity) · [Node autoscaling and FinOps](./learn/scaling/node-autoscaling-and-finops) · [Requests, limits and pressure](./learn/reliability/requests-limits-and-pressure) · [Scheduling and placement](./learn/reliability/scheduling)
- Operating these tools yourself (break/fix, a new HPA, acting on VPA advice, writing k6 scripts): [Operate: HPA and VPA](./operate/hpa-and-vpa.md) · [Operate: k6 load tests](./operate/k6.md)
:::

## Where we left off

- **Stage 6** gave Apollo metrics, dashboards, a booking SLO, logs and traces. For the first time we can *measure*.
- The measurements show two problems:
  - **Search repeats the same work.** Every `/api/search` call becomes a call to flight, which queries flight-db. Ten passengers searching BOM → SIN for the same date cause ten identical database reads. In Prometheus, flight's `/api/flights` request rate tracks search's rate one-for-one. In Tempo, every search trace has a `search → flight` span.
  - **Replica counts are fixed.** Stage 5's values set them per environment: dev 1, staging 2, prod 3, whatever the traffic. At quiet times those Pods sit idle (the *Service Runtime* dashboard shows it). In a spike, the same number of Pods must take everything, and booking's p95 and error ratio are what suffer.
- One more gap: **Stage 4's CPU and memory requests were educated guesses** (search: 100m CPU, 128Mi). Nothing tells us whether they are right.
- And `kubectl top pods` returns an error: kind has no metrics-server, so Kubernetes itself has no CPU numbers for Pods.

Stage 7 fixes these in a fixed order: **measure first, then cache, then scale out, then get advice on sizing.**

## What changes in this stage

| Concern | Stage 6 | Stage 7 | Why it's better |
|---|---|---|---|
| Repeated searches | search → flight → flight-db, every time | **Cache-aside** in Redis: key `search:<origin>:<destination>:<date>`, TTL 300 s | Identical searches are answered from memory; flight and its database see less load |
| Knowing if it worked | Dashboards, but no repeatable load | **k6** benchmark: fixed rate, fixed routes, cache off vs on | One variable changes; the result is a measurement, not an impression |
| Cache visibility | — | `X-Cache: HIT/MISS` header, `cache_hits_total` / `cache_misses_total`, `cache.get` / `cache.set` spans | The Stage 6 signals now show the cache's effect too |
| Pod CPU numbers for Kubernetes | None (`kubectl top` fails) | **metrics-server** v0.8.1 in `kube-system` | The `metrics.k8s.io` API the HPA reads |
| Number of search Pods | Fixed per environment | **HPA** `search-hpa`: CPU target 70%, chart default 2–10, dev 1–3, prod 3–20 at 60% | Replicas follow load: more in a spike, fewer when quiet |
| Right-sizing requests | Stage 4 guess, never revisited | **VPA** `search-vpa` with `updateMode: "Off"` (staging/prod only) | Recommendations from real usage, applied by a person |
| Where search Pods land | Scheduling policy defined in Stage 4 (chart used `ScheduleAnyway` in Stages 5–6) | **Inherited from Stage 4** into Helm `values.yaml`: `workload=search:NoSchedule` toleration, soft `nodeAffinity` (`apollo11.io/search-pool=dedicated`), and `DoNotSchedule` spread (`nodeTaintsPolicy: Honor`) | HPA scale-out replicas distribute deterministically across workers without untolerated control-plane taints blocking them |
| Priority classes | Defined since Stage 4 | **Inherited from Stage 4** into Helm `values.yaml`: booking and search are `apollo-airlines-app-critical`; notification is `apollo-airlines-app-low` | If HPA scale-out fills worker nodes, critical services preempt low-priority ones |

## What's in the folder

`diff -r stages/stage6 stages/stage7` shows that only search's code changed. Every other service is the Stage 6 code.

| Path | What it is | New or replaces |
|---|---|---|
| `code/search/main.go`, `go.mod` | Redis client (`go-redis/v9`), cache-aside, `X-Cache`, cache counters and spans, cache state in readiness | Changes Stage 6's search |
| `code/search/cache_test.go`, `handler_test.go` | Cache configuration plus HTTP handler, expiry, concurrency and recovery tests | New |
| `k6/capacity.js`, `PERFORMANCE.md` | Normal-policy capacity run, cache correctness and staging VPA procedure | New |
| `helm/apollo11/templates/autoscaling/search-hpa.yaml` | The HPA | New |
| `helm/apollo11/templates/autoscaling/search-vpa.yaml` | The VPA, `Off` mode | New |
| `helm/apollo11/templates/autoscaling/metrics-server-install.yaml`, `vpa-install.yaml` + `bundles/` | metrics-server v0.8.1 (with kind's `--kubelet-insecure-tls`); VPA 1.7.0 recommender and updater, no admission webhook | New |
| `helm/apollo11/templates/apps/search.yaml` | + `CACHE_ENABLED`, `REDIS_URL`, and Stage 4's `search` placement policy (`tolerations`, `nodeAffinity`, `topologySpreadConstraints`) wired from `values.yaml` | Changes Stage 6's |
| `helm/apollo11/values.yaml` | + `redis.url`, `redis.cache.ttlSeconds`, `autoscaling`, `vpa`, `priorityClasses` names/values, preserved Stage 4 `search` placement policy | Extends Stage 6's |
| `helm/apollo11/values-dev.yaml` / `values-prod.yaml` | Dev: HPA 1–3, VPA off. Prod: HPA 3–20 at 60%, VPA on | Extends Stage 6's |
| `overlays/dev/kustomization.yaml` | Same dev changes for the Kustomize path: patches the HPA to 1–3 and deletes the VPA | Extends Stage 6's |
| `k6/search.js`, `k6/README.md` | The search benchmark and its procedure | New |
| `scripts/apply.sh` | Installs metrics-server (and VPA outside dev) before the chart | Extends Stage 6's |
| `scripts/scaling-lab.sh` | Real load → HPA scale-out across workers → scale-in, then restores everything | New |
| `scripts/fault-drill.sh` | Five blind metrics-server / HPA / cache faults with `--inject`, `--verify`, `--restore` (added after the course pin; not yet run live) | New (post-pin) |
| `../../learner-work/stage7/` | Author-Before-Bootstrap `search-hpa.yaml` (`autoscaling/v2`) lab | Offline authoring practice before bootstrapping |
| — | `signals-lab.sh`, `select-signals.py` | Removed (`observability-lab.sh` replaces them; `slo-lab.sh` remains) |

## Walkthrough

```bash
export KUBE_CONTEXT=kind-apollo11
```

### Practice before bootstrapping (`learner-work/stage7/`)

Before deploying Stage 7, author `search-hpa.yaml` (`autoscaling/v2`, `minReplicas: 2`, `maxReplicas: 10`, CPU target `70%`, asymmetric `scaleUp`/`scaleDown` behavior) offline in [`learner-work/stage7/`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/learner-work/stage7/README.md) and compare it against the chart render:

```bash
mkdir -p learner-work/stage7/work
cp learner-work/stage7/starter/*.yaml learner-work/stage7/work/
# Edit learner-work/stage7/work/search-hpa.yaml
bash learner-work/stage7/check.sh
bash learner-work/stage7/check.sh --solution
helm template apollo11 stages/stage7/helm/apollo11 \
  -s templates/autoscaling/search-hpa.yaml | diff -u - learner-work/stage7/work/search-hpa.yaml || true
```

### Step 1: Deploy, and see what's new in the cluster

```bash
bash stages/stage7/scripts/apply.sh --env dev
kubectl get deploy metrics-server -n kube-system
kubectl get apiservice v1beta1.metrics.k8s.io
kubectl top pods -n apollo-airlines-apps -l app=search        # works now
kubectl get hpa search-hpa -n apollo-airlines-apps
```

- **What happens:** [`apply.sh`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage7/scripts/apply.sh) installs the Stage 6 stack as before, plus metrics-server. In dev it skips the VPA bundle unless `--with-vpa` is passed. The HPA starts reporting `TARGETS` like `3%/70%` within about 30 s.
- **What metrics-server is:** a small cluster add-on that collects CPU and memory from each kubelet and serves them as the `metrics.k8s.io` API. `kubectl top` and the HPA both read it.
- **Inspecting metrics-server:** if `kubectl top` or `search-hpa` returns errors or `<unknown>`, check `kubectl describe apiservice v1beta1.metrics.k8s.io`, `kubectl logs -n kube-system deploy/metrics-server --tail=40`, and its args (`kubectl get deploy metrics-server -n kube-system -o jsonpath='{.spec.template.spec.containers[0].args}{"\n"}'`). `stages/stage7/helm/apollo11/bundles/metrics-server-install.yaml` configures `--kubelet-preferred-address-types=InternalIP,ExternalIP,Hostname`, `--metric-resolution=15s`, and `--kubelet-insecure-tls` (required on `kind` because kind kubelets use self-signed serving certs without node `InternalIP` SANs).
- **Why not use Prometheus for this?** Prometheus (Stage 6) is for people and alerts. The HPA reads the standard resource-metrics API, which metrics-server provides. Two consumers, two purposes.

### Step 2: Read the cache-aside code

[`search/main.go`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage7/code/search/main.go), trimmed:

```go
cacheKey := fmt.Sprintf("search:%s:%s:%s", origin, destination, date)   // same 3 inputs = same answer

cacheClient, _ := getRedisClient(ctx, time.Second)       // nil if CACHE_ENABLED=false or Redis is down
if cacheClient != nil {
    _, cacheSpan := tracer.Start(ctx, "cache.get", ...)  // shows up in the Stage 6 trace
    cached, cerr := cacheClient.Get(cacheCtx, cacheKey).Result()   // 1 s timeout
    if cerr == nil {
        cacheHitsTotal.WithLabelValues("search").Inc()
        c.Header("X-Cache", "HIT")
        c.String(http.StatusOK, cached)                  // flight is never called
        return
    }
}
cacheMissesTotal.WithLabelValues("search").Inc()
// ... call flight, build the result ...
cacheClient.Set(setCtx, cacheKey, payloadBytes, time.Duration(cacheTTLSeconds)*time.Second)   // 300 s
c.Header("X-Cache", "MISS")
```

- **What cache-aside means:** the application, not Redis, decides. Look in the cache; on a miss, ask the source of truth (flight) and store the answer with an expiry (TTL).
- **Why a TTL and not "update the cache when a seat is booked":** search results can be up to 5 minutes old without harm. Booking never reads this cache; it asks flight directly for seats. A TTL keeps the design simple and bounds how stale an answer can be.
- **Why the cache is optional:** every Redis call has a 1 s timeout. On any error the code logs a warning and treats it as a miss. Redis failing makes search slower, not broken.
- **Why Redis is already there:** Redis has been a StatefulSet with a PVC since Stage 3, used by notification. Stage 7 reuses it (`REDIS_URL=redis://redis:6379`).
- **`CACHE_ENABLED`:** set from `apps.search.cacheEnabled` in values. Setting it to `false` turns the cache off without a new image. Step 3 uses that for the baseline.

### Step 3: Measure the baseline before turning the cache on

A change is only "better" against a measured "before". The [k6 README](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage7/k6/README.md) holds the full procedure, with a trap that restores everything on exit. Its core:

```bash
NS=apollo-airlines-apps
kubectl delete hpa search-hpa -n $NS                  # pause autoscaling: replica count must not change mid-run
kubectl scale deploy/search -n $NS --replicas=1
export SEARCH_DATE=$(date -u +%F)

kubectl set env deploy/search -n $NS CACHE_ENABLED=false
kubectl rollout status deploy/search -n $NS
kubectl port-forward -n $NS svc/search 18083:8083 >/dev/null 2>&1 &   # bypass the Gateway: measure the app, not TLS
PF_PID=$!; sleep 2
BASE_URL=http://localhost:18083 EXPECT_CACHE=off \
  k6 run --summary-export baseline-summary.json stages/stage7/k6/search.js
kill "$PF_PID" 2>/dev/null || true
```

What [`search.js`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage7/k6/search.js) holds fixed:

```js
const ROUTES = [['BOM','SIN'], ['SIN','BOM'], ['DEL','DXB'], ['DXB','DEL'], ['BOM','LHR'], ['DEL','JFK']];
scenarios: { search: { executor: 'constant-arrival-rate', rate: 50, timeUnit: '1s', duration: '2m' } },
thresholds: {
  checks: ['rate==1'],                    // every response must contain real flights
  http_req_duration: ['p(95)<200'],       // lab acceptance criteria, not an SLO (post-pin: scoped to {scenario:search})
  dropped_iterations: ['count==0'],       // k6 itself must keep up
  cache_hit_rate: EXPECT_CACHE === 'off' ? ['rate==0'] : ['rate>0.9'],
},
// setup() warms the six keys first: not counted as iterations, but its 6 requests
// still emit http_req_* samples (the post-pin script scopes thresholds to {scenario:search})
```

- **What a fair comparison needs:** same image, date, routes, request rate and replica count. Only `CACHE_ENABLED` changes. That is why the HPA is paused: if replicas also changed, you couldn't tell which change helped.
- **Why constant arrival rate:** k6 sends 50 requests/s whether responses are fast or slow. A slow service then shows up as latency or dropped iterations, not as fewer requests.
- **Use Stage 6 while it runs:** in Prometheus, `sum(rate(http_requests_total{service="flight",path="/api/flights"}[1m]))` shows the load search puts on flight. With the cache off it matches search's rate.
- **Reading k6 stdout and exit code `99`:** k6 prints `http_req_duration` (`avg`, `p(90)`, `p(95)`), `http_req_waiting` (server TTFB), `http_req_failed`, `iterations`, `dropped_iterations`, and `vus`/`vus_max`. If any threshold fails (such as `p(95)<200`), k6 exits with code `99` (`0` on pass). That is baseline data, not a broken lab.
- **Script env knobs:** `search.js` honors `BASE_URL`, `RATE` (default `50`), `DURATION` (default `2m`), `SEARCH_DATE`, and `EXPECT_CACHE` (`on`/`off`); `capacity.js` honors `BASE_URL`, `HOST_HEADER` (default `search.apollo.local`), and `SEARCH_DATE`.

### Step 4: Turn the cache on, and prove it three ways

```bash
NS=apollo-airlines-apps
kubectl set env deploy/search -n $NS CACHE_ENABLED=true
kubectl rollout status deploy/search -n $NS
kubectl port-forward -n $NS svc/search 18083:8083 >/dev/null 2>&1 &
PF_PID=$!; sleep 2
BASE_URL=http://localhost:18083 EXPECT_CACHE=on \
  k6 run --summary-export optimized-summary.json stages/stage7/k6/search.js
kill "$PF_PID" 2>/dev/null || true
jq '.metrics | {p95: (.["http_req_duration{scenario:search}"] // .http_req_duration)["p(95)"],
  failed: (.["http_req_failed{scenario:search}"] // .http_req_failed).value,
  hit_rate: .cache_hit_rate.value, dropped: (.dropped_iterations.count // 0)}' \
  baseline-summary.json optimized-summary.json
```

- **Why `// 0`:** k6 only records `dropped_iterations` when it drops something. On a clean run the key is missing, and without the default jq prints `null`.

Then look at one key directly:

```bash
NS=apollo-airlines-apps
D=$(date -u +%F); URL="http://localhost:8083/api/search?origin=BOM&destination=SIN&date=$D"
kubectl exec -n $NS redis-0 -- redis-cli del "search:BOM:SIN:$D"
kubectl exec -n $NS deploy/search -- sh -c "wget -S -O /dev/null '$URL' 2>&1 | grep -i x-cache"   # MISS
kubectl exec -n $NS deploy/search -- sh -c "wget -S -O /dev/null '$URL' 2>&1 | grep -i x-cache"   # HIT
kubectl exec -n $NS redis-0 -- redis-cli ttl "search:BOM:SIN:$D"                                 # <= 300, counting down
kubectl exec -n $NS deploy/search -- wget -qO- http://127.0.0.1:8083/metrics | grep '^cache_'
```

- **The three proofs:** the header says which code path ran; the counters say how often; the Redis key says what is stored and for how long. The header alone could be wrong; the three together can't all be.
- **What to expect:** hit rate 0 with the cache off, above 0.9 with it on. Flight's request rate in Prometheus drops sharply. Whether p95 improves on a laptop with six routes is **an observation, not a given**. Record what you measured.
- **Why the hit rate is so high here:** six routes repeat. Each (origin, destination, date) is its own key, so real traffic spread over many routes and dates gets a lower hit rate.
- **Restore before moving on:** if you followed the k6 README's script, exit its terminal to trigger its restore trap; if you ran Step 3's `kubectl delete hpa` directly, restore the HPA via `bash stages/stage7/scripts/apply.sh --env dev --skip-build`. Check `kubectl get hpa search-hpa -n $NS` is back.

What the cache costs, so you know it when you see it:

- **Stale answers:** book a seat on a cached flight and, for up to 300 s, search still shows the old seat count with `X-Cache: HIT`. Flight shows the new count. `redis-cli del` on the key, or waiting for the TTL, fixes it.
- **Redis down:** `kubectl scale sts/redis -n $NS --replicas=0` and search keeps answering `200`, all misses. Its readiness endpoint reports the cache but stays ready: `kubectl exec -n $NS deploy/search -- wget -qO- http://127.0.0.1:8083/healthz/ready` returns `{"cache":"unreachable","status":"ready"}`. Flight takes the full load again. Notification also uses Redis, so scale it back to 1 right away. Search reconnects by itself.
- **Compared with Stage 4:** readiness there meant "my required dependencies work". Here the cache is *optional*, so readiness reports it but doesn't fail on it. Pulling search out of the Service because Redis is down would turn a slowdown into an outage.

### Step 5: Read the HPA, and why it needs Stages 4 and 6

An **HPA** (HorizontalPodAutoscaler) is a controller that changes a Deployment's replica count to keep a metric near a target. [`search-hpa.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage7/helm/apollo11/templates/autoscaling/search-hpa.yaml):

```yaml
kind: HorizontalPodAutoscaler
spec:
  scaleTargetRef: {kind: Deployment, name: search}
  minReplicas: 2            # values-dev.yaml: 1
  maxReplicas: 10           # values-dev.yaml: 3
  metrics:
    - type: Resource
      resource:
        name: cpu
        target: {type: Utilization, averageUtilization: 70}   # % of the CPU *request*
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 0            # react at once
      policies: [{type: Percent, value: 100, periodSeconds: 30}, {type: Pods, value: 4, periodSeconds: 30}]
      selectPolicy: Max                        # whichever adds more
    scaleDown:
      stabilizationWindowSeconds: 300          # wait 5 min of lower load before removing Pods
      policies: [{type: Percent, value: 50, periodSeconds: 60}]
```

```bash
NS=apollo-airlines-apps
kubectl explain horizontalpodautoscaler.spec.behavior
kubectl describe hpa search-hpa -n $NS | sed -n '/Metrics:/,$p'   # conditions and the SuccessfulRescale events
kubectl get deploy search -n $NS -o jsonpath='{.spec.template.spec.containers[0].resources}{"\n"}'
```

- **The formula:** `desired = ceil(current replicas × current utilisation ÷ target)`. Two Pods at 140% against 70% → `ceil(2 × 140 / 70) = 4`, then capped at `maxReplicas` (3 in dev).
- **Why it needs Stage 4:** utilisation is *usage ÷ request*. Search requests 100m CPU (requests = limits, Guaranteed QoS), so 70% means 70m per Pod. Without a CPU request there is no denominator. The HPA shows `<unknown>/70%` and does nothing.
- **Why it needs Stage 4's probes too:** new replicas get traffic only once their readiness probe passes. Without that, scaling out would send requests to Pods still starting.
- **Why it comes after Stage 6:** you can't tune a target you can't see. The Stage 6 dashboards show whether more replicas actually lowered latency, or whether the bottleneck is elsewhere (flight, the database).
- **Why scale up fast and down slow:** a spike hurts passengers now; extra Pods for five minutes only cost a little. Removing Pods on every dip would cause churn.
- **How to read it:** `TARGETS` is current/target utilisation; the `AbleToScale`, `ScalingActive` and `ScalingLimited` conditions carry a reason (`ScaleDownStabilized`, `FailedGetResourceMetric`, `TooManyReplicas` …), and each `SuccessfulRescale` event records `New size: N; reason: …`. [Operate: HPA and VPA, Task 1](./operate/hpa-and-vpa.md#task-1-read-a-healthy-hpa) annotates a real capture.
- **Compared with Stage 5:** `apps.search.replicas` in values is now the floor the HPA starts from, and the HPA changes the count at runtime. At the course pin, [`templates/apps/search.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage7/helm/apollo11/templates/apps/search.yaml) still renders `replicas:`, so every `helm upgrade` (including `apply.sh --skip-build`) puts search back to that floor until the HPA scales it up again. Post-pin, the chart omits `replicas:` while `autoscaling.search.enabled` is true (not yet run live); Kustomize overlays still set `replicas`, and Argo CD avoids fighting the HPA with `ignoreDifferences` on `search`'s `/spec/replicas` (plus `RespectIgnoreDifferences=true`). See [Operate: HPA and VPA, Task 8](./operate/hpa-and-vpa.md#task-8-avoid-the-helm-replicas-reset).

### Step 6: Watch it scale under real load, and where the new Pods land

```bash
# terminal 2
watch -n3 "kubectl get hpa search-hpa -n apollo-airlines-apps; kubectl get pods -n apollo-airlines-apps -l app=search -o wide"
# terminal 1
bash stages/stage7/scripts/scaling-lab.sh run
```

[`scaling-lab.sh`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage7/scripts/scaling-lab.sh) does **not** label or taint any worker node during `run`; instead, it relies on Stage 4's `search` placement rules preserved in `values.yaml` and does, in order:

1. Verifies at least two `node-role=worker` nodes exist (needed by Stage 4's `DoNotSchedule` topology spread) and that `metrics-server` is returning data.
2. Saves `search-hpa`'s original target/window in annotations and patches it temporarily to `10%` CPU target and a `30s` scale-down window so a laptop run demonstrates scaling quickly.
3. Deploys `search-load` (`4` replicas running `wget` loops against `http://search:8083/api/search`) to generate real HTTP load.
4. Waits for `search`'s ready replicas to rise above `minReplicas`, then prints the Pods with `-o wide`. It does not assert placement: check the `NODE` column yourself.
5. Deletes `search-load` and waits for scale-in back to `minReplicas`.
6. On exit (`cleanup`), restores `search-hpa` and deletes `search-load` (and defensively clears any leftover manual `workload=search:NoSchedule` taint or `apollo11.io/search-pool` label). If killed mid-run: `bash stages/stage7/scripts/scaling-lab.sh cleanup`.

The inherited Stage 4 `search` scheduling rules carried into Stage 7's `values.yaml`:

```yaml
tolerations:                         # permission to run on a dedicated tainted node if an operator adds one
  - {key: workload, operator: Equal, value: search, effect: NoSchedule}
affinity:
  nodeAffinity:
    preferredDuringSchedulingIgnoredDuringExecution:   # soft: raises a dedicated node's score
      - weight: 100
        preference: {matchExpressions: [{key: apollo11.io/search-pool, operator: In, values: [dedicated]}]}
topologySpreadConstraints:           # preserved from Stage 4's search-dep.yaml into Helm values
  - maxSkew: 1
    topologyKey: kubernetes.io/hostname
    whenUnsatisfiable: DoNotSchedule
    nodeTaintsPolicy: Honor
    labelSelector: {matchLabels: {app: search}}
```

- **What you see:** `TARGETS` climbs above 10%, `REPLICAS` goes 1 → 3, the new Pods land across *both* workers, then it drops back to 1.
- **In a UI instead of `watch`:** [k9s](./flight-deck/k9s) `:hpa` shows `TARGETS` and `REPLICAS` refreshing every 2 s while the load runs; in [Headlamp](./flight-deck/headlamp): Configuration → Horizontal Pod Autoscalers.
- **Why both workers:** Stage 4's `topologySpreadConstraints` (`maxSkew: 1`, `DoNotSchedule`, `nodeTaintsPolicy: Honor`) pushes scaled-out replicas evenly across the two workers while excluding the untolerated control-plane node from skew calculations. If an operator later isolates a node pool with `workload=search:NoSchedule` and `apollo11.io/search-pool=dedicated`, `search` can use it without depending on it.
- **Why this placement policy matters here:** with a fixed replica count, placement was decided once. With an HPA, the scheduler places new Pods during every spike.
- **Watch out:** the HPA changes a number, it doesn't create capacity. If nodes are full or `maxSkew: 1` cannot be met, extra Pods stay `Pending` (`Insufficient cpu` or spread constraints), as in Stage 4.
- **Priority:** search and booking run as `apollo-airlines-app-critical`, notification as `apollo-airlines-app-low`. When a scale-out has no room left, the scheduler can evict low-priority Pods to make room for critical ones.

### Step 7: VPA: advice on requests, not action

A **VPA** (VerticalPodAutoscaler) watches a workload's real CPU and memory use and recommends requests. Dev turns it off by default, so either render the staging template locally or pass `--with-vpa` to `apply.sh --env dev` (no need to reinstall `staging` first):

```bash
C=stages/stage7/helm/apollo11
helm template apollo11 $C -f $C/values-staging.yaml --show-only templates/autoscaling/search-vpa.yaml

# Optional: enable search-vpa directly on dev without reinstalling staging
bash stages/stage7/scripts/apply.sh --env dev --skip-build --with-vpa
kubectl get deploy,pods -n kube-system | grep vpa   # vpa-recommender + vpa-updater only

# When finished: remove search-vpa again, or verify.sh --env dev fails
# "vpa/search-vpa exists in dev (expected disabled)"
bash stages/stage7/scripts/apply.sh --env dev --skip-build
```

```yaml
# search-vpa.yaml
kind: VerticalPodAutoscaler
spec:
  targetRef: {kind: Deployment, name: search}
  updatePolicy:
    updateMode: "Off"            # recommend only; never change running Pods
  resourcePolicy:
    containerPolicies:
      - containerName: search
        minAllowed: {cpu: 50m, memory: 64Mi}
        maxAllowed: {cpu: 1, memory: 512Mi}
        controlledResources: ["cpu", "memory"]
```

- **Where the advice appears (staging/prod):** `kubectl describe vpa search-vpa -n apollo-airlines-apps` → `Recommendation` with `Target`, `Lower Bound`, `Upper Bound`. It stays empty until the recommender has collected samples.
- **Why `Off`:** the HPA scales on *usage ÷ request*. If the VPA also changed the request, every change would move the HPA's ratio, the HPA would add or remove Pods, which changes per-Pod usage, and the two controllers would chase each other.
- **How advice is used:** a person reads the recommendation and changes search's requests in `values.yaml`, then rolls it out through Helm or Argo CD (Stage 5). The change stays reviewed and in Git. Because a lower CPU request raises the HPA's utilisation for the same load, rerun the same k6 load after changing requests.
- **Watch out:** search's requests come from the shared `default` tier, which `flight` also uses, and the values schema only accepts the existing tier names. Editing `tiers.default` resizes both services. [Operate: HPA and VPA, Task 9](./operate/hpa-and-vpa.md#task-9-read-a-vpa-recommendation-and-act-on-it) shows how to test a recommendation on search alone.
- **Why no admission webhook:** in `Off` mode the VPA never changes Pods, so the bundle installs only the recommender and updater.
- **Why off in dev:** its controllers cost resources, and a short-lived local cluster has too little history for useful advice.
- **Compared with Stage 4:** the 100m / 128Mi tiers were chosen by reasoning. The VPA is the first thing in the course that checks them against real usage.

## Inherited alert delivery and correlation

Stage 7 carries the Stage 6 Alertmanager, local webhook receiver, Blackbox
Exporter and Grafana correlation configuration. On the installed Stage 7
snapshot run:

```bash
bash stages/stage7/scripts/observability-lab.sh
bash stages/stage7/scripts/trace-test.sh
```

See [alert delivery and trusted edge probes](./stage-6#alert-delivery-and-trusted-edge-probes)
for manual inspection. Use Stage 7 paths throughout; do not apply another
stage's chart to the running release.

## Normal-policy capacity and cache correctness

The cache benchmark fixes one replica to isolate cache impact. Capacity is a
separate run through the Gateway, preserving the HPA's normal 70% target and
stabilization windows. First extract the edge certificate:

```bash
export KUBE_CONTEXT=kind-apollo11
kubectl --context "$KUBE_CONTEXT" -n apollo-airlines-apps get secret apollo-edge-tls \
  -o jsonpath='{.data.tls\.crt}' | base64 -d > /tmp/apollo-capacity.crt
```

- **Linux (direct MetalLB + `/etc/hosts` for `search.apollo.local`):**

```bash
SSL_CERT_FILE=/tmp/apollo-capacity.crt BASE_URL=https://search.apollo.local \
  k6 run --summary-export capacity.json stages/stage7/k6/capacity.js
```

- **Docker Desktop (macOS / Windows, via Envoy Gateway `port-forward`):** forward port `18443` to the Envoy Gateway Service in one terminal and pass `HOST_HEADER=search.apollo.local` in a second:

```bash
# Terminal 1
ENVOY_SERVICE=$(kubectl --context "$KUBE_CONTEXT" -n envoy-gateway-system get svc \
  -l gateway.envoyproxy.io/owning-gateway-name=apollo-gateway \
  -o jsonpath='{.items[0].metadata.name}')
kubectl --context "$KUBE_CONTEXT" -n envoy-gateway-system port-forward "svc/$ENVOY_SERVICE" 18443:443

# Terminal 2 (--insecure-skip-tls-verify is needed on 127.0.0.1 because apollo-edge-tls SANs are DNS:*.apollo.local)
BASE_URL=https://127.0.0.1:18443 HOST_HEADER=search.apollo.local \
  k6 run --insecure-skip-tls-verify --summary-export capacity.json stages/stage7/k6/capacity.js
```

Watch `kubectl get hpa,pods -n apollo-airlines-apps -w` in another terminal.
The 14-minute profile ramps 10→50→100→200 requests/s and returns to 10. Record
p95, failures, dropped iterations, Pod CPU, desired/current replicas and Pending
Pods. The October rerun scaled 1→2→3 with 2+1 worker placement and no Pending
samples, but dropped iterations failed a threshold: do not call it an all-pass.

Search now uses hard `DoNotSchedule` spread. `nodeTaintsPolicy: Honor` excludes
the untolerated control-plane taint from spread domains; otherwise the third
replica can remain Pending despite free worker capacity. Booking's earlier
soft-spread example remains unchanged.

For Redis outage/recovery, stale seat counts, concurrent misses, and the required
staging VPA recommendation exercise, follow the pinned
[PERFORMANCE.md](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage7/PERFORMANCE.md).
Dev skips VPA by default (pass `--with-vpa` to `apply.sh --env dev` for quick local testing, or tear dev down before installing staging); require nonempty lower,
target and upper recommendations while update mode stays `Off`. These staging
steps were not rerun in the October 22 verification pass.

The Search handler tests use simulated Redis and HTTP upstreams:

```bash
(cd stages/stage7/code/search && go test -race ./...)
```

They cover MISS/HIT, expiry, stale values, concurrent cold misses, upstream and
Redis errors, and recovery. Multiple cold requests may reach Flight: there is
no distributed request coalescing guarantee.

## When something looks wrong

| You see | Likely cause | First command |
|---|---|---|
| HPA `TARGETS <unknown>/70%`, `ScalingActive=False`, `FailedGetResourceMetric` | No CPU request on the Pods, or metrics-server not ready | `kubectl describe hpa search-hpa -n apollo-airlines-apps`; `kubectl top pods -n apollo-airlines-apps` |
| `kubectl top` fails | metrics-server missing or not ready | `kubectl get deploy metrics-server -n kube-system` |
| HPA wants more replicas, Pods `Pending` | Nodes are full | `kubectl describe pod <pending-pod>` → Events |
| Replicas don't drop after load stops | Scale-down window is 300 s by design | Wait; `kubectl get hpa -w` |
| Always `X-Cache: MISS` | `CACHE_ENABLED=false` left over, or Redis unreachable | `kubectl exec -n apollo-airlines-apps deploy/search -- wget -qO- http://127.0.0.1:8083/healthz/ready` |
| Search shows old seat counts | Cached answer within its 300 s TTL | `kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli ttl search:<from>:<to>:<date>` |
| k6 setup: no seeded results | `SEARCH_DATE` outside the seeded range | Set `SEARCH_DATE` to a date within the next 30 days |
| `kubectl get vpa` errors with `the server doesn't have a resource type "vpa"` | Dev does not install the VPA CRD | `apply.sh --env dev --skip-build --with-vpa`, or render with `helm template -f values-staging.yaml` |
| `verify.sh --env dev` fails `vpa/search-vpa exists in dev` | `--with-vpa` left the VPA in place | `bash stages/stage7/scripts/apply.sh --env dev --skip-build` |
| search drops to the floor after a deploy, then climbs back | `helm upgrade` re-applies `replicas:` from values | Expected with Helm; see [Operate: HPA and VPA, Task 8](./operate/hpa-and-vpa.md#task-8-avoid-the-helm-replicas-reset) |
| `search-load` or a `workload=search` taint left behind | `scaling-lab.sh` was killed | `bash stages/stage7/scripts/scaling-lab.sh cleanup` |
| `REPLICAS` stuck at `MAXPODS`, `ScalingLimited=True TooManyReplicas` | Load beyond `maxReplicas` (3 in dev) | `kubectl describe hpa search-hpa -n apollo-airlines-apps`; raise the limit in `values-<env>.yaml` |
| `AbleToScale=False FailedGetScale` | `scaleTargetRef` names a missing Deployment | `kubectl get hpa search-hpa -n apollo-airlines-apps -o jsonpath='{.spec.scaleTargetRef}'` |
| search drops to 1–2 Pods right after `apply.sh` or `kubectl apply -k` | Chart/overlay writes `spec.replicas` (see Step 5) | `kubectl get events -n apollo-airlines-apps --field-selector involvedObject.name=search-hpa` |
| k6 exits `107` | Script error, usually `setup()` found no seeded flights | Check the first error line; set `SEARCH_DATE` |
| k6 `dropped_iterations > 0` with `vus_max` at its cap | Responses too slow for the arrival rate (or k6 host overloaded) | Compare `http_req_waiting` with `kubectl top pods` |
| `search` replicas jump between the HPA value and the chart value under Argo CD | Self-heal reverting HPA scaling | `argocd app diff apollo11-dev --grpc-web`; check `ignoreDifferences` + `RespectIgnoreDifferences=true` on the Application ([Operate Argo CD](./operate/argocd.md#pausing-self-heal-and-keeping-intentional-drift-ignoredifferences)) |

The [troubleshooting page](./troubleshooting) has more. To operate these tools beyond the walkthrough and practise failures on purpose, use [Operate: HPA and VPA](./operate/hpa-and-vpa.md) (`kubectl top`, HPA, VPA, capacity worksheet, break-and-fix drills) and [Operate k6](./operate/k6.md) (script anatomy, reading results, writing a scenario).

## What this stage does not solve yet

| Limitation you can see now | Why it hurts | Fixed in |
|---|---|---|
| The HPA can add Pods, not nodes | A big spike ends with `Pending` Pods | [Stage 9](./stage-9) (planned): Lunar Orbit, Cluster Autoscaler on EKS |
| Only search autoscales, and only on CPU | Work driven by queues or events doesn't show up as CPU | [Stage 11](./stage-11) (planned): KEDA track |
| Search results can be up to 5 minutes stale | A sold-out flight may still show seats in search | A deliberate trade-off; booking checks flight directly |
| VPA advice must be applied by hand, and dev has none | Requests drift from reality unless someone reads it | — (by design in `Off` mode) |
| Secrets are base64 in Git, no RBAC, NetworkPolicies not enforced, Grafana open | This deployment is not hardened. Do not describe it as such | [Stage 8](./stage-8) (planned): Command Module (security) |
| No view of what all these replicas cost | Scaling decisions are made without cost data | [Stage 11](./stage-11) (planned): Kubecost track |
| Everything still runs on a local kind cluster | No real load balancer, disks or node failures | [Stage 9](./stage-9) (planned): Lunar Orbit (AWS lifecycle) |

## The journey so far

| Concern | Launchpad | Ignition | Stage 1 | Stage 2 | Stage 3 | Stage 4 | Stage 5 | Stage 6 | **Stage 7** |
|---|---|---|---|---|---|---|---|---|---|
| Runs on | One Docker host | 3-node kind | Same | Same | Same | Same | Same | Same | Same |
| Unit of deployment | Compose service | Bare Pod | Deployment | Deployment | + StatefulSet | Same | Helm release | + observability | Same |
| Recovery | `restart:` | None | ReplicaSet | Same | Same | + probes restart / drain | + Argo CD self-heal | Same | Same |
| Service discovery | Docker DNS | Pod IP | Service + DNS | + cross-namespace DNS | + headless Services | Same | Same | + ServiceMonitors | Same |
| Entry point | `ports:` | `port-forward` | `ClusterIP` + `port-forward` | DNS → NodePort → Traefik + TLS → MetalLB → Envoy Gateway API | Envoy Gateway | Same | Same | + `grafana.apollo.local` | Same |
| Config / secrets | `environment:` | Inline | ConfigMap / Secret | Same | Same | Same | Rendered from values | + `observability:` | + `autoscaling:`, `vpa:`, `redis.cache` |
| Data | Named volume | — | `emptyDir` | `emptyDir` | PVCs | Same | Same | + telemetry PVCs | + Redis as search cache |
| Health checks | Compose healthcheck | None | Liveness + readiness | Same | Same | Startup / liveness / readiness | Same | + SLO and alerts | Search readiness reports cache state |
| Resources | None | None | None | None | None | Requests = limits, PDBs | Per-env values | Same | + VPA advice (staging/prod) |
| How it's deployed | `docker compose up` | `kubectl apply` | `apply.sh` | Same | Same | Same | Helm / Kustomize / Argo CD | + `signals-lab.sh` | + metrics-server, k6, `scaling-lab.sh` |
| Observability | `docker logs` | `kubectl logs` | `kubectl logs` | Same | Same | Same | Same | Metrics, dashboards, SLO, logs, traces | + cache counters and spans |
| Scaling | Fixed | — | Fixed (2) | Fixed | Fixed | Fixed | Fixed per env | Fixed per env | **HPA on search (dev 1–3, default 2–10, prod 3–20)** |

## Clean up

```bash
pkill -f 'port-forward' || true
kubectl get hpa,deploy -n apollo-airlines-apps        # HPA present, no search-load
bash stages/stage7/scripts/verify.sh --mode helm --env dev    # 227/227 Helm/dev checks (216/216 Kustomize/dev; non-root 10001/101; staging 211/211 on 2026-08-25)
bash stages/stage7/scripts/teardown.sh --purge
kubectl get ns | grep apollo                          # nothing
```

`--purge` also removes metrics-server, the VPA controllers (if installed), the access stack and related CRDs.

## You should now be able to explain

- Why we measured search with the cache off before turning it on, and why the HPA had to be paused for that.
- How cache-aside works, what the 300 s TTL trades away, and why booking never reads the cache.
- Why a Redis outage makes search slower but leaves it Ready.
- Why the HPA cannot scale on CPU without Stage 4's requests, and what `<unknown>` means.
- How to work out the HPA's next replica count, and why scale-down waits five minutes.
- The difference between a taint, a toleration, preferred affinity and topology spread.
- Why the VPA runs in `Off` mode next to a CPU-based HPA.

**Next:** this completes the supported local path. Trace one booking end to end in [Capstone: Follow a Booking](./learn/capstone/a-booking-through-kubernetes) and [Core Capstone](./capstone), then test yourself in [Capstone Incident Drill](./capstone-incident); [Stage 8: Command Module briefing](./missions/command-module) (planned) is where security hardening begins.
