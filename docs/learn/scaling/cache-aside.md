---
title: "Cache-aside"
description: "The four branches of cache-aside, TTL by data volatility, and failure behaviour."
---

# Cache-aside

*Stage 7 · Orbital Maneuvering*

:::info[What you will learn]
- How the cache-aside (lazy-loading) pattern separates read acceleration from the database of record.
- How `stages/stage7/code/search/main.go` implements all four execution branches: hit, miss, upstream `flight` failure, and Redis outage.
- Why `/healthz/ready` reports `"cache": "unreachable"` with HTTP 200 instead of failing readiness, and how bounded reconnect cooldowns prevent request serialization.
- How to choose TTLs by data volatility, reason about stale seat counts vs. booking correctness, and verify cache behavior with four independent signals.
:::

## Why scaling search pods without caching overloads flight-db

In Apollo Airlines, `search` is read-heavy and repetitive: hundreds of passengers query popular routes (`BOM → SIN`, `DEL → DXB`, `BOM → LHR`) for the same travel dates. Without caching, every `GET /api/search` request triggers an HTTP call to `flight:8081` and a PostgreSQL query against `flight-db`.

Because PostgreSQL connections and CPU are finite, scaling `search` replicas alone only amplifies load on `flight` and `flight-db`. The database becomes the bottleneck long before `search` runs out of CPU. We need a read layer that absorbs repeated identical queries in memory without turning that cache into a single point of failure or a source of corrupt flight inventory.

## How search orchestrates Redis across hits, misses, and outages

In **cache-aside** (also called lazy-loading), the application orchestrates both the cache and the upstream source of truth. PostgreSQL (`flight-db`) and `flight` do not know Redis exists.

For every `GET /api/search?origin=<O>&destination=<D>&date=<Y-M-D>` request, `search` constructs a deterministic key:

```text
search:<origin>:<destination>:<date>
# Example: search:BOM:SIN:2026-11-26
```

With 6 seeded airports and 31 seeded dates, the keyspace is naturally bounded, preventing unbounded memory growth in Redis (`128Mi` limit in `values.yaml`).

<FlowStepper
  title="Search Cache-Aside Request Path & Fail-Open Degradation"
  subtitle="Step through Cache HIT, Cache MISS, negative-caching protection (never cache 502), and graceful fallback when Redis is down."
  viewBox="0 0 900 340"
  nodes={[
    {id: "req", label: "GET /api/search", sublabel: "search:BOM:SIN:2026-11-26", x: 20, y: 136, width: 174, height: 58, tone: "edge"},
    {id: "redis", label: "Redis GET", sublabel: "1s timeout · span cache.get", x: 256, y: 66, width: 186, height: 58, tone: "control"},
    {id: "hit", label: "X-Cache: HIT (200)", sublabel: "cache_hits_total++", x: 526, y: 36, width: 174, height: 54, tone: "data"},
    {id: "flight", label: "GET flight:8081", sublabel: "10s timeout · traceparent", x: 256, y: 212, width: 186, height: 58, tone: "workload"},
    {id: "set", label: "Redis SET EX 300", sublabel: "X-Cache: MISS (200)", x: 526, y: 176, width: 174, height: 54, tone: "data"},
    {id: "err", label: "HTTP 502 (Uncached)", sublabel: "Skip SET if flight fails", x: 526, y: 256, width: 174, height: 54, tone: "danger"},
    {id: "degrade", label: "Fail-Open Fallback", sublabel: "Redis down -> bypass 5s", x: 726, y: 136, width: 154, height: 58, tone: "warn"}
  ]}
  edges={[
    {id: "e1", from: "req", to: "redis", label: "Check key"},
    {id: "e2", from: "redis", to: "hit", label: "Found"},
    {id: "e3", from: "redis", to: "flight", label: "redis.Nil (MISS)"},
    {id: "e4", from: "flight", to: "set", label: "HTTP 200 JSON"},
    {id: "e5", from: "flight", to: "err", label: "Non-200 / timeout", dashed: true},
    {id: "e6", from: "redis", to: "degrade", label: "Redis error", dashed: true},
    {id: "e7", from: "degrade", to: "flight", label: "Serve direct", dashed: true}
  ]}
  steps={[
    {
      badge: "Fast Path · Cache HIT",
      title: "Redis returns cached JSON with X-Cache: HIT",
      description: "search checks Redis with a 1s timeout. On a hit, it increments cache_hits_total, returns HTTP 200 immediately, and never touches flight or flight-db.",
      activeNodes: ["req", "redis", "hit"],
      activeEdges: ["e1", "e2"]
    },
    {
      badge: "Cold Path · Cache MISS",
      title: "On redis.Nil, search queries flight upstream",
      description: "When the key is absent, search increments cache_misses_total and calls http://flight:8081/api/flights with W3C traceparent injected.",
      activeNodes: ["req", "redis", "flight"],
      activeEdges: ["e1", "e3"]
    },
    {
      badge: "Populate · TTL 300s",
      title: "Valid HTTP 200 JSON populates Redis for 5 minutes",
      description: "search runs a best-effort Redis SET EX 300 (span cache.set) and returns HTTP 200 with X-Cache: MISS so the next passenger hits Redis.",
      activeNodes: ["flight", "set"],
      activeEdges: ["e4"]
    },
    {
      badge: "Safety · No Negative Cache",
      title: "Upstream 5xx errors return 502 and NEVER populate Redis",
      description: "If flight fails or returns invalid JSON, search skips Redis SET so the route recovers immediately when flight heals instead of serving poisoned errors for 5m.",
      activeNodes: ["flight", "err"],
      activeEdges: ["e5"]
    },
    {
      badge: "Resilience · Fail Open",
      title: "If redis-0 goes down, search degrades gracefully",
      description: "Redis errors log a WARN, trigger a 5s reconnect cooldown, and fall back to flight directly—keeping /healthz/ready at 200 so search stays in Service endpoints.",
      activeNodes: ["redis", "degrade", "flight"],
      activeEdges: ["e6", "e7"]
    }
  ]}
/>

### Branch-by-branch mechanics and risks

| Branch | Exact behavior in `search/main.go` | Primary risk & mitigation |
|---|---|---|
| **1. Cache HIT** | Returns cached JSON bytes directly with `X-Cache: HIT`, increments `cache_hits_total{service="search"}`, ends `cache.get` span with `cache.hit=true`. `flight` and `flight-db` are untouched. | **Bounded staleness:** seat counts may lag up to `CACHE_TTL_SECONDS` (`300s`). Mitigated by keeping `booking` strictly on `flight` (never reading Redis). |
| **2. Cache MISS** | Increments `cache_misses_total{service="search"}`, calls `flight:8081/api/flights`, transforms results, executes best-effort `SET key payload 300s` (1s timeout), returns `X-Cache: MISS`. | **Cold latency & thundering herd:** concurrent cold misses for the same key all call `flight` because `search` does not implement distributed singleflight. |
| **3. Upstream `flight` failure** | If `flight` returns non-200, times out, or returns invalid/null JSON, `search` returns `HTTP 502` (`Flight service unavailable`) and **skips `Redis SET`**. | **Negative caching hazard:** caching a 502 or empty array would poison the route for 300s. Skipping `SET` ensures recovery is immediate once `flight` returns. |
| **4. Redis outage** | `GET` times out after `1s` (or fails immediately during the `5s` `redisReconnectCooldown`), logs a `WARN`, degrades to a miss, and serves from `flight`. `/healthz/ready` still returns `HTTP 200` with `"cache":"unreachable"`. | **Cache stampede:** if Redis disappears under peak load, 100% of search traffic immediately hits `flight` and `flight-db`. Never rely on a cache to hide an under-provisioned database. |

### Why Redis failure must NOT fail `/healthz/ready`

A common production bug is wiring an optional cache into the Kubernetes readiness probe so that a Redis outage returns HTTP 503 on `/healthz/ready`. If you do that, kubelet removes **every** `search` Pod from the `search` Service's EndpointSlice the moment Redis restarts—turning a latency degradation into a total search outage.

In `stages/stage7/code/search/main.go`, `/healthz/ready` pings Redis with a 1-second timeout and always returns `HTTP 200`, surfacing cache health in the JSON body (`"cache": "ok" | "unreachable" | "disabled"`). Furthermore, `getRedisClient()` runs its network `Ping` **outside** `redisMu` with a `5s` reconnect cooldown (`redisReconnectCooldown`) so concurrent requests never serialize behind a dead TCP socket, and once `redis-0` returns, `search` reconnects lazily without a Pod restart.

### Choosing a TTL by data volatility

TTL is a trade-off between upstream load reduction and acceptable staleness:

| Data class | Volatility | Appropriate TTL | Apollo Airlines rule |
|---|---|---|---|
| Airport metadata (`BOM`, `SIN`, `LHR`) | Rarely changes | Hours (e.g., `3600s`–`86400s`) | Static lookup data |
| Search results (`search:<O>:<D>:<date>`) | Schedules rarely change; seat counts change on booking | `300s` (`CACHE_TTL_SECONDS`) | Cached in Redis; stale seat counts are acceptable for browsing |
| Seat reservation & inventory mutation | Changes per transaction; double-booking is unacceptable | **0 (never cached)** | `booking` always calls `flight` directly against `flight-db` |

### Control path vs. data path and negative boundaries

Separating control-plane readiness from data-plane cache fallback is what keeps Redis optional:

- **Control path (`/healthz/ready` → `kubelet` → `EndpointSlice`):** When `kubelet` polls `/healthz/ready`, `search` returns `HTTP 200` with `{"status":"ready","cache":"unreachable"}` during a Redis outage. Keeping readiness `200` preserves all `search` Pod IP addresses in `Service/search`'s `EndpointSlice` so Envoy continues forwarding requests.
- **Data path (`Envoy Gateway` → `search` → `redis` / `flight`):** On `GET /api/search`, `search` attempts a `1s`-bounded `GET` against `redis:6379` (or skips immediately during the `5s` reconnect cooldown) and falls back to `http://flight:8081/api/flights` on `redis.Nil` or error.

#### What Redis cache-aside does NOT do

| What Redis cache-aside does | What it does NOT do |
|---|---|
| Serves repeated identical route queries within `CACHE_TTL_SECONDS` (`300s`) | Does **not** enforce live seat-count accuracy (`booking` always queries `flight` directly) |
| Caches valid `200` JSON responses per `search:{origin}:{destination}:{date}` key | Does **not** coalesce concurrent cold misses (`search/main.go` has no `singleflight`, verified by `TestSearchCacheLifecycle` in `handler_test.go`) |
| Offloads repeated read queries from `flight` and `flight-db` | Does **not** replace `flight-db` as system of record (Redis holds disposable cache snapshots even though `redis-0` enables AOF for `notification`) |
| Returns live results when Redis is unreachable | Does **not** mask `flight` or `flight-db` failures on uncached routes (returns `HTTP 502` and never calls `SET`) |
| Shares `redis-0` with `notification` in Stage 7 | Does **not** isolate search cache memory from `notification` fan-out (`redis-0` has a single `128Mi` memory limit in `values.yaml`) |

## How search/main.go and Helm wire the Redis cache

### 1. Deployment environment wiring and schema discovery (`stages/stage7/helm/apollo11/`)

Inspect the rendered Deployment/StatefulSet manifests and verify the underlying field contracts against the cluster schema before inspecting the template excerpt:

```bash
helm template apollo11 stages/stage7/helm/apollo11 -s templates/apps/search.yaml
kubectl api-resources | grep -E 'deployments|statefulsets'
kubectl explain deployment.spec.template.spec.containers.env
kubectl explain statefulset.spec.volumeClaimTemplates
```

In `stages/stage7/helm/apollo11/templates/infra/redis.yaml` and `values.yaml`, `redis` is a single-replica `StatefulSet` backed by a `1Gi` `ReadWriteOnce` PVC, `--appendonly yes` AOF persistence, and `100m` CPU / `128Mi` memory requests and limits. `search` wires its cache configuration via container environment variables:

```yaml
# Source: stages/stage7/helm/apollo11/templates/apps/search.yaml (excerpt)
env:
  - name: PORT
    value: "8083"
  # ... (JWT_SECRET, OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_SERVICE_NAME omitted)
  - name: CACHE_ENABLED
    value: {{ .Values.apps.search.cacheEnabled | quote }}  # "true" by default; toggled in k6 baseline
  - name: REDIS_URL
    value: {{ .Values.redis.url | quote }}                 # "redis://redis:6379" (shared StatefulSet)
  - name: CACHE_TTL_SECONDS
    value: {{ .Values.redis.cache.ttlSeconds | quote }}    # "300" (5-minute expiry)
```

### 2. Core cache-aside handler (`stages/stage7/code/search/main.go`)

```go
// Source: stages/stage7/code/search/main.go (lines 459-604, trimmed)
cacheKey := fmt.Sprintf("search:%s:%s:%s", origin, destination, date)

// --- 1. Cache GET (1s bounded timeout, degrades to miss on error) ---
cacheClient, _ := getRedisClient(ctx, time.Second)
if cacheClient != nil {
    _, cacheSpan := tracer.Start(ctx, "cache.get",
        trace.WithAttributes(attribute.String("cache.key", cacheKey)))
    cacheCtx, cancel := context.WithTimeout(ctx, 1*time.Second)
    cached, cerr := cacheClient.Get(cacheCtx, cacheKey).Result()
    cancel()
    if cerr == nil {
        cacheSpan.SetAttributes(attribute.Bool("cache.hit", true))
        cacheSpan.End()
        cacheHitsTotal.WithLabelValues("search").Inc() // Prometheus counter
        c.Header("X-Cache", "HIT")                     // Observable HTTP header
        c.Header("Content-Type", "application/json")
        c.String(http.StatusOK, cached)
        return
    }
    if !errors.Is(cerr, redis.Nil) {
        // Real Redis error (not key-not-found): trace error, log WARN, continue to flight
        cacheSpan.RecordError(cerr)
        cacheSpan.SetStatus(codes.Error, cerr.Error())
    }
    cacheSpan.SetAttributes(attribute.Bool("cache.hit", false))
    cacheSpan.End()
}
cacheMissesTotal.WithLabelValues("search").Inc()

// --- 2. Upstream call to flight:8081/api/flights ---
// Non-200 or malformed JSON returns HTTP 502 and NEVER populates Redis
if resp.StatusCode != http.StatusOK || decodeErr != nil || flightResp.Flights == nil {
    c.JSON(http.StatusBadGateway, gin.H{"error": "Flight service unavailable"})
    return
}

// --- 3. Best-effort Cache SET (failure logs WARN, response still served) ---
if cacheClient != nil {
    if payloadBytes, mErr := json.Marshal(payload); mErr == nil {
        setCtx, cancel := context.WithTimeout(ctx, 1*time.Second)
        _ = cacheClient.Set(setCtx, cacheKey, payloadBytes, getCacheTTL()).Err()
        cancel()
    }
}
c.Header("X-Cache", "MISS")
c.JSON(http.StatusOK, payload)
```

## Proving cache hits, TTL expiry, and Redis outage fallback

### 1. Inspect: prove caching with four independent signals

Export the lab TLS certificate once (or use `port-forward` if testing without the Gateway) and query the same route twice:

```bash
export KUBE_CONTEXT=kind-apollo11
kube() { kubectl --context "$KUBE_CONTEXT" -n apollo-airlines-apps "$@"; }
DATE=$(date -u +%F)
kube get secret apollo-edge-tls -o jsonpath='{.data.tls\.crt}' | base64 -d > /tmp/apollo-edge.crt

# Signal 1: HTTP X-Cache header (first call MISS, second call HIT)
curl -sS --cacert /tmp/apollo-edge.crt -D - -o /dev/null \
  "https://search.apollo.local/api/search?origin=BOM&destination=SIN&date=${DATE}" | grep -i '^x-cache:'
curl -sS --cacert /tmp/apollo-edge.crt -D - -o /dev/null \
  "https://search.apollo.local/api/search?origin=BOM&destination=SIN&date=${DATE}" | grep -i '^x-cache:'

# Signal 2: Redis key TTL (counts down from 300 seconds)
kube exec redis-0 -- redis-cli ttl "search:BOM:SIN:${DATE}"

# Signal 3: Redis global hit/miss counters
kube exec redis-0 -- redis-cli INFO stats | grep -E 'keyspace_(hits|misses)'

# Signal 4: Search Prometheus metrics (/metrics)
kube exec deploy/search -- wget -qO- http://localhost:8083/metrics | grep -E '^cache_(hits|misses)_total'
```

Expected output:

```text
X-Cache: MISS
X-Cache: HIT
298
keyspace_hits:1
keyspace_misses:1
cache_hits_total{service="search"} 1
cache_misses_total{service="search"} 1
```

In Prometheus / Grafana (Stage 6), you can compute the rolling cache hit ratio across all `search` replicas with:

```promql
sum(rate(cache_hits_total{service="search"}[5m]))
/
(sum(rate(cache_hits_total{service="search"}[5m])) + sum(rate(cache_misses_total{service="search"}[5m])))
```

### 2. Break: simulate a complete Redis outage

Save `redis` replicas, scale `sts/redis` to `0`, and prove `search` degrades gracefully instead of failing:

```bash
original=$(kube get sts redis -o jsonpath='{.spec.replicas}')
trap 'kube scale sts/redis --replicas="$original"' EXIT

kube scale sts/redis --replicas=0
kube wait --for=delete pod/redis-0 --timeout=120s

# Search must still return HTTP 200 with real flights and X-Cache: MISS
curl -sS --cacert /tmp/apollo-edge.crt -D - \
  "https://search.apollo.local/api/search?origin=BOM&destination=SIN&date=${DATE}" | head -n 15

# Readiness stays HTTP 200, but explicitly reports cache: unreachable
kube exec deploy/search -- wget -qO- http://localhost:8083/healthz/ready
```

Expected output:

```text
HTTP/2 200
content-type: application/json; charset=utf-8
x-cache: MISS
...
{"limit":20,"page":1,"results":[{"availableSeats":180,"flightNumber":"AA101",...}],"total":1}
```

```json
{"cache":"unreachable","status":"ready"}
```

:::note[Shared Redis blast radius]
Because `redis-0` also backs `notification` event fan-out in Stage 7, inspect `kubectl -n apollo-airlines-apps get pods -l app=notification` during this experiment. In production, isolating ephemeral cache Redis from messaging/queue Redis prevents cache memory eviction (`maxmemory-policy`) from dropping notification events.
:::

### 3. Recover: restore Redis and prove automatic reconnection

```bash
kube scale sts/redis --replicas="$original"
kube rollout status sts/redis --timeout=180s
trap - EXIT

# Wait >5s for redisReconnectCooldown if a failed attempt just occurred, then query twice
sleep 6
curl -sS --cacert /tmp/apollo-edge.crt -D - -o /dev/null \
  "https://search.apollo.local/api/search?origin=BOM&destination=SIN&date=${DATE}" | grep -i '^x-cache:'
curl -sS --cacert /tmp/apollo-edge.crt -D - -o /dev/null \
  "https://search.apollo.local/api/search?origin=BOM&destination=SIN&date=${DATE}" | grep -i '^x-cache:'

kube exec deploy/search -- wget -qO- http://localhost:8083/healthz/ready
rm -f /tmp/apollo-edge.crt
```

Expected output:

```text
X-Cache: MISS
X-Cache: HIT
{"cache":"ok","status":"ready"}
```

Notice that `search` Pods were never restarted: `getRedisClient()` re-established the connection lazily after the 5-second cooldown, repopulated the key on the first `MISS`, and served the second request as a `HIT`.

For fast, deterministic verification of these branches outside a cluster, `stages/stage7/code/search/` includes a unit suite (`handler_test.go` and `cache_test.go` backed by `miniredis`) runnable with `go test -race ./...`. It verifies `MISS → HIT`, TTL expiry, stale seat snapshots, 12 concurrent cold misses (confirming no `singleflight`), uncached `502` responses, simulated Redis outage and recovery, and `request_id` JSON logging.

## Diagnosing misses, stale seat counts, and stampedes

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| Every request returns `X-Cache: MISS` | `CACHE_ENABLED=false`, Redis unreachable, or `SEARCH_DATE` changing per request | `kube exec deploy/search -- wget -qO- http://localhost:8083/healthz/ready` | Verify `CACHE_ENABLED=true` on `deploy/search` and `redis-0` is `1/1 Running` |
| `redis-cli ttl` returns `-2` | Key does not exist (expired after 300s or never written) | `kube exec redis-0 -- redis-cli keys 'search:*'` | Issue a search request for that exact `origin`, `destination`, and UTC `date` |
| `search` shows old `availableSeats` after a booking | Expected staleness within the 300s TTL | Compare `GET /api/search` vs `GET /api/flights` for the same route | Wait for TTL expiry; confirm `booking` still validates seats directly against `flight` |
| `flight-db` CPU spikes suddenly while `search` traffic is flat | Redis restarted or flushed (`FLUSHALL`), causing a cache stampede | `kube logs -l app=search \| grep "Redis GET failed"` and `kube get pods -l app=redis` | Ensure `flight-db` can survive uncached baseline load; consider request coalescing (`singleflight`) for hot keys |
| `search` returns `HTTP 502` on uncached routes while cached routes return `200` | `flight` service or `flight-db` is down; cached keys still serve until TTL expires | `kube get pods -l app=flight` and `kube logs -l app=search \| grep "Flight service"` | Restore `flight`/`flight-db`; note that `search` did not cache the 502 |

## Cache-aside assumptions that cause outages

- **"Redis is now the source of truth for flights."** Redis is a disposable acceleration layer. `flight-db` (PostgreSQL) remains the sole system of record; if Redis is wiped, `search` repopulates it lazily from `flight`.
- **"Showing a stale seat count in search results is a bug."** Within the 300-second TTL, bounded staleness is an intentional trade-off for read scalability. Correctness is enforced on the write path: `booking` always calls `flight` directly before decrementing seats.
- **"Cache-aside eliminates the need to size PostgreSQL."** If Redis restarts or expires a hot key under peak load, all concurrent misses fall straight through to `flight` and `flight-db`. A cache reduces average database load, not worst-case survival requirements.
- **"If Redis goes down, `/healthz/ready` should return 503."** Failing readiness on an optional cache removes all healthy `search` Pods from Service endpoints, turning a degraded-latency event into a complete outage.

## Check your understanding

<details>
<summary>1. A passenger books the last seat on <code>AA101</code> (BOM → SIN). Ten seconds later, another user searches <code>BOM → SIN</code> and still sees <code>availableSeats: 1</code>. What happens if they try to book it, and is the search output a bug?</summary>

It is not a bug—it is expected staleness within `search`'s 300-second TTL (`CACHE_TTL_SECONDS=300`). When the second user submits a booking, `booking` calls `flight` directly (bypassing Redis and `search`), checks live inventory in `flight-db`, and rejects the booking cleanly because `available_seats` is `0`.
</details>

<details>
<summary>2. Why does <code>search/main.go</code> refuse to call <code>cacheClient.Set(...)</code> when <code>flight</code> returns HTTP 500 or invalid JSON?</summary>

Caching an error or disguising an upstream failure as an empty `{"results": []}` payload would serve broken responses for the entire 300-second TTL even if `flight` recovered two seconds later. Returning `HTTP 502` without writing to Redis keeps failures visible and allows immediate recovery.
</details>

<details>
<summary>3. During a Redis outage, why does <code>getRedisClient()</code> execute <code>candidate.Ping(ctx)</code> outside <code>redisMu</code> with a 5-second <code>redisReconnectCooldown</code>?</summary>

If `Ping` ran while holding `redisMu`, every concurrent `/api/search` goroutine would queue behind a 1-second network timeout, collapsing throughput across the entire Pod. Releasing the lock before I/O and recording `lastRedisFail` ensures failed reconnects short-circuit immediately for 5 seconds while requests fall through to `flight` at full concurrency.
</details>

<details>
<summary>4. You flush Redis at peak traffic and see 40 identical requests for <code>BOM → SIN</code> hit <code>flight</code> within the same 50 ms. Why did that happen?</summary>

`search/main.go` implements standard cache-aside without per-key request coalescing (`singleflight`). When a hot key is cold or expires, all concurrent requests that arrive before the first `SET` completes observe `redis.Nil` and call `flight` simultaneously.
</details>

## Where this leads

Caching reduces work per request, but even cached JSON serving consumes CPU when traffic jumps tenfold. Next, [Horizontal Pod Autoscaling](./hpa.md) explains how Kubernetes automatically scales `search` replicas against CPU utilization—and why Pod CPU requests define the denominator of every scaling decision.

### Further reading

- [Redis Cache-Aside Pattern Documentation](https://redis.io/glossary/cache-aside/)
- [Stage 7 Search Handler (`stages/stage7/code/search/main.go`)](https://github.com/darshan-raul/Apollo11)
- [Stage 7 Performance & Correctness Runbook (`stages/stage7/PERFORMANCE.md`)](https://github.com/darshan-raul/Apollo11)
