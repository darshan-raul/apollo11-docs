---
title: "Cache-aside"
description: "Turn on Redis cache-aside for search, compare against baseline-summary.json, and verify fail-open behavior."
---

# Cache-aside

*Stage 7 · Orbital Maneuvering*

Why fix caching *before* autoscaling? Because if every `GET /api/search` query hits `flight` and `flight-db`, adding more `search` Pods just sends more identical SQL queries to PostgreSQL. `flight-db` saturates long before `search` runs out of CPU.

In Stage 7, `search` uses **cache-aside** with Apollo's existing `redis` StatefulSet (`redis://redis:6379`): `search` checks Redis first under key `search:<origin>:<destination>:<date>`, calls `flight` only on a miss, and caches successful HTTP `200` JSON for `300s` (5 minutes).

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

jq '.metrics | {p95: .http_req_duration["p(95)"], failed: .http_req_failed.value, hit_rate: .cache_hit_rate.value, dropped: .dropped_iterations.count}' \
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

Restore `search-hpa` before moving on (`bash stages/stage7/scripts/apply.sh --env dev --skip-build`) or keep going to the outage check first.

## Break it: Fail-open degradation when Redis goes down

What happens if `redis-0` dies? Scale `redis` to `0`, watch `search` keep serving `200`, then immediately restore `redis` (because `notification` also uses Redis):

```bash
kubectl scale sts/redis -n $NS --replicas=0
kubectl exec -n $NS deploy/search -- wget -qO- http://127.0.0.1:8083/healthz/ready
# {"cache":"unreachable","status":"ready"}

kubectl scale sts/redis -n $NS --replicas=1
kubectl rollout status sts/redis -n $NS
```

Notice the crucial design choice: **optional dependencies must never fail readiness.** If `search` returned `503` on `/healthz/ready` whenever Redis blinked, Kubernetes would pull `search` out of `Service/search` endpoints and turn a cache slowdown into a site outage.

## Mental model: When staleness is acceptable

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

<details>
<summary>Under the hood (optional): staleness, TTLs, and cold misses</summary>

1. **Bounded keyspace:** `search:<origin>:<destination>:<date>` only creates keys for valid airport/date combinations, preventing unbounded growth inside Redis's `128Mi` memory limit.
2. **Never negative-cache upstream errors:** `search/main.go` only calls `SET EX 300` when `flight` returns valid HTTP `200` JSON. If `flight` briefly fails (`502`), the next request recovers immediately instead of serving cached failure for 5 minutes.
3. **Concurrent cold misses:** Because `search` does not lock keys globally across Pods, several requests arriving simultaneously on a cold key can each miss Redis and hit `flight` once before the first `SET` lands (`go test -race ./...` in `stages/stage7/code/search` covers this explicitly).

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
