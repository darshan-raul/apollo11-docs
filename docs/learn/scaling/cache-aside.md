---
title: "Cache-aside"
description: "Turn on Redis cache-aside for search, compare against baseline-summary.json, and verify fail-open behavior."
---

# Cache-aside

*Stage 7 · Orbital Maneuvering*

Why fix caching *before* autoscaling? Because if every `GET /api/search` query hits `flight` and `flight-db`, adding more `search` Pods just sends more identical SQL queries to PostgreSQL. `flight-db` saturates long before `search` runs out of CPU.

In Stage 7, `search` uses **cache-aside** with Apollo's existing `redis` StatefulSet (`redis://redis:6379`): `search` checks Redis first under key `search:<origin>:<destination>:<date>`, calls `flight` only on a miss, and caches successful HTTP `200` JSON for `300s` (5 minutes).

## Mental model: Cache-aside flow and tradeoffs

<FlowStepper
  title="Search Cache-Aside Request Path & Fail-Open Degradation"
  subtitle="Trace HIT, MISS, non-200 protection, and Redis outage fallback in search/main.go."
  viewBox="0 0 900 340"
  nodes={[
    {id: "req", label: "GET /api/search", sublabel: "search:BOM:SIN:date", x: 20, y: 136, width: 174, height: 58, tone: "edge"},
    {id: "redis", label: "Redis GET", sublabel: "1s timeout · cache.get", x: 256, y: 66, width: 186, height: 58, tone: "control"},
    {id: "hit", label: "X-Cache: HIT (200)", sublabel: "cache_hits_total++", x: 526, y: 36, width: 174, height: 54, tone: "data"},
    {id: "flight", label: "GET flight:8081", sublabel: "10s timeout · traceparent", x: 256, y: 212, width: 186, height: 58, tone: "workload"},
    {id: "set", label: "Redis SET EX 300", sublabel: "X-Cache: MISS (200)", x: 526, y: 176, width: 174, height: 54, tone: "data"},
    {id: "err", label: "HTTP 502 (Uncached)", sublabel: "Never cache errors", x: 526, y: 256, width: 174, height: 54, tone: "danger"},
    {id: "degrade", label: "Fail-Open Fallback", sublabel: "Bypass Redis on error", x: 726, y: 136, width: 154, height: 58, tone: "warn"}
  ]}
  edges={[
    {id: "e1", from: "req", to: "redis", label: "Check key"},
    {id: "e2", from: "redis", to: "hit", label: "Found"},
    {id: "e3", from: "redis", to: "flight", label: "redis.Nil (MISS)"},
    {id: "e4", from: "flight", to: "set", label: "HTTP 200"},
    {id: "e5", from: "flight", to: "err", label: "Upstream 5xx", dashed: true},
    {id: "e6", from: "redis", to: "degrade", label: "Redis down", dashed: true},
    {id: "e7", from: "degrade", to: "flight", label: "Serve direct", dashed: true}
  ]}
  steps={[
    {
      badge: "HIT",
      title: "Redis answers in memory without calling flight",
      description: "search checks Redis with a 1s timeout, increments cache_hits_total, and returns HTTP 200 with X-Cache: HIT.",
      activeNodes: ["req", "redis", "hit"],
      activeEdges: ["e1", "e2"]
    },
    {
      badge: "MISS",
      title: "On redis.Nil, search queries flight and caches HTTP 200 for 300s",
      description: "Only valid 200 JSON responses call SET EX 300; upstream 502 errors are never negative-cached.",
      activeNodes: ["req", "redis", "flight", "set"],
      activeEdges: ["e1", "e3", "e4"]
    },
    {
      badge: "Outage",
      title: "Redis unreachable triggers a cooldown and fail-open bypass",
      description: "search logs a warning, pauses reconnect attempts briefly, and calls flight directly while keeping /healthz/ready HTTP 200.",
      activeNodes: ["redis", "degrade", "flight"],
      activeEdges: ["e6", "e7"]
    }
  ]}
/>

Why can `search` tolerate a 300-second TTL while `booking` never touches Redis? Because stale seat counts in search results are an acceptable UX trade-off for 5 minutes — whereas reserving a seat requires live truth from `flight` and `flight-db` inside a transaction.

### Key caching tradeoffs and failure modes

- **TTL-only expiry vs. write-invalidation:** TTL-only expiry (`SET EX 300`) decouples `search` from writers and bounds staleness to 5 minutes with zero cross-service coordination. Write-invalidation (deleting or updating keys when `flight` or `booking` commits) delivers tighter freshness, but couples writers to cache key formats and still risks stale overwrites if a slow read finishes after an invalidation delete.
- **Cache stampede (thundering herd):** When a hot key expires or starts cold, dozens of concurrent requests see `redis.Nil` at once and stampede `flight` and `flight-db` before the first `SET` completes. Standard mitigations are **request coalescing (`singleflight`)** so one in-flight lookup serves waiting peers on the same Pod, **TTL jitter** (randomizing `300s +/- 10%`) to stagger expirations, and **probabilistic early refresh** (recomputing slightly before expiry). Stage 7 `search` keeps the code simple without distributed locks, so concurrent cold misses hit `flight` briefly until the first `SET EX 300` lands.
- **Eviction policies and shared-instance blast radius (`128Mi`):** Apollo's `redis-0` shares a `128Mi` container memory limit between `search:*` cache keys (with TTLs) and `notification`'s `notifications:queue` list (no TTL). Apollo starts Redis **without** `--maxmemory` (`templates/infra/redis.yaml`), so Redis has no memory ceiling of its own (`maxmemory_human:0B`) and no eviction policy ever runs. If the data outgrows 128Mi, the kernel OOM-kills the container instead. The policies below take effect only once `maxmemory` is set below the container limit (for example `--maxmemory 100mb`):

| `maxmemory-policy` | What it evicts when `maxmemory` is reached | Impact on Apollo's shared `redis-0` |
|---|---|---|
| `noeviction` (Redis default) | Nothing; returns OOM errors on writes | Breaks `notification` `LPUSH` on `notifications:queue` as well as `search` `SET` writes when cache fills `128Mi`. |
| `allkeys-lru` | Least-recently-used key across **all** keys | Can silently evict queued messages from `notifications:queue` to make room for `search:*` cache entries. |
| `volatile-lru` | Least-recently-used key **only among keys with a TTL** | Evicts `search:*` entries safely while preserving non-expiring `notifications:queue` items (separate Redis instances remove the shared blast radius completely). |

- **Fail-open vs. fail-closed resilience:** `search` **fails open**—when Redis times out, it logs a warning, pauses reconnect attempts briefly, keeps `/healthz/ready` at HTTP `200`, and calls `flight` directly. The risk of failing open under peak load is shifting 100% of read traffic straight onto `flight` and `flight-db`, which requires origin rate limits or circuit breakers to prevent database overload. By contrast, **failing closed** (returning an error when Redis is down) is mandatory for authoritative state such as distributed locks, rate-limit counters, or token revocation checks.
- **Persistence (`RDB` vs. `AOF`):**

| Mode | How it persists | Durability vs. speed tradeoff |
|---|---|---|
| `RDB` (point-in-time snapshots) | Forks periodically to write a compact binary snapshot | Fast restarts and tiny overhead, but loses every write since the last snapshot (fine for re-hydratable `search:*` keys, risky for `notifications:queue`). |
| `AOF` (append-only log) | Logs every write command; `appendfsync` sets flush cadence (`always`, `everysec`, `no`) | `everysec` bounds data loss to ~1s with modest overhead; `always` minimizes loss at high latency cost; `no` leaves flushing to the OS. |

## Hands-on: Measure cache-on vs. cache-off and prove it three ways

Re-enable caching (still with `1` replica and paused HPA from the previous chapter so only `CACHE_ENABLED` changes) and run k6 again:

```bash
NS=apollo-airlines-apps
kubectl set env deploy/search -n $NS CACHE_ENABLED=true
kubectl rollout status deploy/search -n $NS

kubectl port-forward -n $NS svc/search 18083:8083 >/dev/null 2>&1 &
PF_PID=$!

export SEARCH_DATE=$(date -u +%F)
BASE_URL=http://localhost:18083 EXPECT_CACHE=on \
  k6 run --summary-export optimized-summary.json stages/stage7/k6/search.js

kill $PF_PID 2>/dev/null || true

jq '.metrics | {p95: (.["http_req_duration{scenario:search}"] // .http_req_duration)["p(95)"],
  failed: (.["http_req_failed{scenario:search}"] // .http_req_failed).value,
  hit_rate: .cache_hit_rate.value, dropped: (.dropped_iterations.count // 0)}' \
  baseline-summary.json optimized-summary.json
```

Now confirm the cache from three independent angles — HTTP header, Prometheus counters, and the Redis key itself:

```bash
D=$(date -u +%F); URL="http://localhost:8083/api/search?origin=BOM&destination=SIN&date=$D"
kubectl exec -n $NS redis-0 -- redis-cli del "search:BOM:SIN:$D"
kubectl exec -n $NS deploy/search -- sh -c "wget -S -O /dev/null '$URL' 2>&1 | grep -i x-cache"   # X-Cache: MISS
kubectl exec -n $NS deploy/search -- sh -c "wget -S -O /dev/null '$URL' 2>&1 | grep -i x-cache"   # X-Cache: HIT
kubectl exec -n $NS redis-0 -- redis-cli ttl "search:BOM:SIN:$D"                                 # <= 300s
kubectl exec -n $NS deploy/search -- wget -qO- http://127.0.0.1:8083/metrics | grep '^cache_'
```

### Inspecting Redis state and hit-ratio math

Because `redis-0` serves **both** `search` cache-aside keys and `notification`'s `notifications:queue` list inside a `128Mi` memory limit, use non-blocking `redis-cli` checks:

```bash
# Connectivity, hit/miss stats, and memory use (maxmemory_human shows 0B: no Redis-side ceiling is set)
kubectl exec -n $NS redis-0 -- redis-cli PING
kubectl exec -n $NS redis-0 -- redis-cli INFO stats | grep -E 'keyspace_hits|keyspace_misses|expired_keys|evicted_keys'
kubectl exec -n $NS redis-0 -- redis-cli INFO memory | grep -E 'used_memory_human|maxmemory_human'

# Non-blocking key scan (prefer SCAN over blocking KEYS *) and JSON payload inspection
kubectl exec -n $NS redis-0 -- redis-cli SCAN 0 MATCH 'search:*' COUNT 50
kubectl exec -n $NS redis-0 -- redis-cli GET "search:BOM:SIN:$D"

# Check notification queue depth (shared Redis instance!)
kubectl exec -n $NS redis-0 -- redis-cli LLEN notifications:queue

# Brief live command stream: watch search GET/SET alongside notification LPUSH (Ctrl+C quickly)
kubectl exec -n $NS redis-0 -- redis-cli MONITOR
```

:::caution[Never run `FLUSHALL` or `FLUSHDB` to clear the search cache]
`redis-0` also stores `notifications:queue` for `notification`. `FLUSHALL` or `FLUSHDB` wipes pending booking notifications along with cached search responses. Delete individual keys with `redis-cli DEL "search:BOM:SIN:$D"` instead.
:::

Compute the cache hit ratio from either side:
- **Redis `INFO stats`:** `keyspace_hits / (keyspace_hits + keyspace_misses)` (covers all Redis lookups on `redis-0`).
- **PromQL (from `search` `/metrics`):** `sum(rate(cache_hits_total[5m])) / (sum(rate(cache_hits_total[5m])) + sum(rate(cache_misses_total[5m])))`, or `cache_hits_total / (cache_hits_total + cache_misses_total)` for cumulative totals.

Restore `search-hpa` before moving on (`bash stages/stage7/scripts/apply.sh --env dev --skip-build`) or keep going to the outage check first.

## Break it: Fail-open degradation when Redis goes down

What happens if `redis-0` dies? Scale `redis` to `0`, watch `search` keep serving `200`, then immediately restore `redis` (because `notification` also uses Redis):

```bash
kubectl scale sts/redis -n $NS --replicas=0
kubectl wait --for=delete pod/redis-0 -n $NS --timeout=60s
kubectl exec -n $NS deploy/search -- wget -qO- http://127.0.0.1:8083/healthz/ready
# {"cache":"unreachable","status":"ready"}

kubectl scale sts/redis -n $NS --replicas=1
kubectl rollout status sts/redis -n $NS
```

Notice the crucial design choice: **optional dependencies must never fail readiness.** If `search` returned `503` on `/healthz/ready` whenever Redis blinked, Kubernetes would pull `search` out of `Service/search` endpoints and turn a cache slowdown into a site outage.

<details>
<summary>Under the hood (optional): bounded keyspace, negative caching, and concurrency tests</summary>

1. **Bounded keyspace:** `search:<origin>:<destination>:<date>` only creates keys for valid airport/date combinations, preventing unbounded growth inside Redis's `128Mi` memory limit.
2. **Never negative-cache upstream errors:** `search/main.go` only calls `SET EX 300` when `flight` returns valid HTTP `200` JSON. If `flight` briefly fails (`502`), the next request recovers immediately instead of serving cached failure for 5 minutes.
3. **Concurrent cold misses:** `go test -race ./...` in `stages/stage7/code/search` covers concurrent cold-miss races explicitly (`search` does not lock keys globally across Pods).

</details>

<KnowledgeCheck
  title="Check your understanding"
  questions={[
    {
      question: "Why does booking query flight directly instead of reading search's Redis cache?",
      options: [
        "Redis cannot store integers.",
        "Search results tolerate up to 5 minutes of staleness, while seat reservations require exact live inventory.",
        "booking lives in a different cluster."
      ],
      answer: 1,
      explanation: "Cache-aside trades freshness for speed on read-heavy search while transactional writes read authoritative database state."
    },
    {
      question: "What does /healthz/ready return when redis-0 is scaled to 0?",
      options: [
        "HTTP 503 Not Ready so Envoy removes search from endpoints.",
        "HTTP 200 with {\"cache\":\"unreachable\",\"status\":\"ready\"}, failing open to flight.",
        "HTTP 404."
      ],
      answer: 1,
      explanation: "Redis is an accelerator, not a hard dependency; failing readiness on a cache outage would break search availability."
    },
    {
      question: "Which signal proves Redis actually stored the response rather than just returning a header?",
      options: [
        "X-Cache: HIT alone.",
        "Combining X-Cache: MISS->HIT, Prometheus cache_hits_total, Tempo cache.get spans, and redis-cli ttl <= 300.",
        "Deployment replica count."
      ],
      answer: 1,
      explanation: "Inspecting the header, Prometheus counter, trace span, and live Redis key together rules out false positives."
    }
  ]}
/>

**Next chapter:** [Horizontal Pod Autoscaling](./hpa)
