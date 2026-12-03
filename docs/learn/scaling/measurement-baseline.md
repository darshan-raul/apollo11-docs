---
title: "Measurement before optimization"
description: "Why one fast curl is not a baseline, how to deploy Stage 7, and how k6 runs a fair before/after test."
---

# Measurement before optimization

*Stage 7 · Orbital Maneuvering*

Through Stage 6, `search` forwards every `GET /api/search` call to `flight` and `flight-db`. When search feels slow, it is tempting to flip on Redis caching, scale replicas, and run one `curl` to declare victory. That proves nothing: `search-hpa` might scale mid-test, an empty date returns in `2 ms` because `[]` is cheap, or your laptop's load generator slows down before the cluster does.

Before tuning anything, lock every variable except one and record a repeatable **"before"** number.

## Step 1: Deploy Stage 7 and verify `metrics-server`

From the root of `Apollo11`, tear down Stage 6 cleanly so Stage 7 installs its updated `search` image and `metrics-server`, then deploy Stage 7 in `dev` mode (requires [k6](https://grafana.com/docs/k6/latest/) installed for Step 2):

```bash
export KUBE_CONTEXT=kind-apollo11
bash stages/stage6/scripts/teardown.sh
bash stages/stage7/scripts/apply.sh --env dev

kubectl get deploy metrics-server -n kube-system
kubectl top pods -n apollo-airlines-apps -l app=search
```

Wait ~30 seconds if `kubectl top` says metrics are not available yet; `metrics-server` scrapes kubelets every `15s`.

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

If k6 exits non-zero because `p(95)<200` breached under uncached load, **keep that result** — failing a threshold on the baseline is data, not a broken lab.

## What makes `search.js` a fair baseline

`stages/stage7/k6/search.js` controls four things one `curl` misses:

- **Fixed arrival rate (open-loop):** `constant-arrival-rate` starts `50` requests/s for `2m` whether earlier requests have finished or not. A naive loop ("send next request after reply") slows down when the server stalls, hiding queueing delay. If `search` backs up past `100` concurrent VUs, k6 records `dropped_iterations > 0`.
- **Warmup excluded:** `setup()` hits the 6 seeded routes first so cold startup doesn't skew the 2-minute window.
- **Payload assertions:** `checks: ['rate==1']` verifies every reply actually contains flight data (and `X-Cache` matches `EXPECT_CACHE`), so a fast error never looks like high speed.
- **Local acceptance gate vs SLO:** `p(95)<200` is only a local experiment pass/fail gate — never treat laptop `kind` latency as a production capacity guarantee.

To restore `search-hpa` and `CACHE_ENABLED=true` after any experiment, run:

```bash
bash stages/stage7/scripts/apply.sh --env dev --skip-build
```

<details>
<summary>Under the hood (optional): queueing knees and port-forward overhead</summary>

1. **Queueing knees:** Once utilization passes roughly 70–80%, wait time rises nonlinearly with every extra request per second (Little's Law: $L = \lambda W$). That is why `constant-arrival-rate` reveals sudden tail-latency cliffs (`p(95)`, `p(99)`) while fixed-worker loops flatten out.
2. **Port-forward ceiling:** `kubectl port-forward` tunnels TCP over a single SPDY/WebSocket stream through `kube-apiserver`. Keeping the same `port-forward` path across both `CACHE_ENABLED=false` and `CACHE_ENABLED=true` ensures tunnel overhead stays constant between runs; when you want to test the full Envoy Gateway + TLS edge path later, `stages/stage7/k6/capacity.js` hits `https://search.apollo.local` directly.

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
