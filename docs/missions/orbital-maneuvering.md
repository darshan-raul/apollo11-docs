---
title: "Stage 7 — Orbital Maneuvering: Respond to Demand"
sidebar_label: "Mission briefing"
---

# Stage 7 · Orbital Maneuvering: scaling

:::info[Module overview]
- **Status:** Runnable local lab (`Apollo11/stages/stage7` — Helm/dev 227/227, Kustomize/dev 216/216)
- **Prerequisites:** [Stage 6 · Mission Operations](./mission-operations) (Prometheus metrics, Grafana dashboards, OpenTelemetry traces)
- **Estimated study time:** 3.5–4.5 hours (5 chapters + Stage 7 walkthrough)
- **Architectural shift:** Static 1-replica `search` proxying every query to `flight` → measured load baseline, Redis cache-aside (`X-Cache: HIT/MISS`, 5-minute TTL, graceful degradation), CPU-driven `HorizontalPodAutoscaler` (`search-hpa` backed by `metrics-server`), recommendation-only `VerticalPodAutoscaler` (`search-vpa`, `updateMode: Off`), and live exercise of Stage 4's scheduling placement constraints (`nodeTaintsPolicy: Honor`) during scale-out
:::

## The mission problem

Flight search is Apollo Airlines' highest-traffic read path. Through Stage 6, `search` runs with a static replica count and forwards every `GET /api/search` directly to `flight` and PostgreSQL. When a fare sale multiplies search volume, a static single replica saturates CPU, latency climbs, and adding replicas blindly without fixing redundant upstream queries just pushes the bottleneck straight into `flight-db`.

Stage 7 teaches disciplined, measurement-first elasticity: record a load baseline first, cut redundant work per request with a **Redis cache-aside** layer (`cache_hits_total` / `cache_misses_total` + OTel spans), scale replica count automatically with **`search-hpa`** backed by `metrics-server`, and right-size container requests using **`search-vpa`** (`VPA 1.7.0`, `updateMode: Off`) while exercising Stage 4's scheduling constraints under live scale-out.

## What changes in this module

<ArchitectureCanvas
  title="Stage 7: Cache-Aside, HPA Scaling & VPA Right-Sizing"
  subtitle="Measure first with k6, eliminate redundant work with Redis cache-aside, and autoscale search replicas safely."
  flow={["k6 Load", "search Deployment", "Redis Cache (HIT / MISS)", "flight -> Postgres", "metrics-server + HPA + VPA (Off)"]}
  zones={[
    {
      id: "traffic",
      title: "Load & Request Path",
      subtitle: "GET /api/search",
      tone: "edge",
      items: [
        {
          id: "k6",
          name: "k6 Load Generator",
          badge: "Baseline",
          sublabel: "search.js & capacity.js",
          tone: "edge",
          connectsTo: ["search"],
          detail: "Captures before/after p95 latency, error rate, and dropped iterations so caching and HPA gains are proven quantitatively."
        },
        {
          id: "search",
          name: "search Deployment",
          badge: "1–3+ replicas",
          sublabel: "HPA + topologySpread + PriorityClass",
          tone: "workload",
          connectsTo: ["redis", "flight"],
          detail: "Checks Redis first, exposes cache_hits_total / cache_misses_total and X-Cache headers, and scales across workers via search-hpa."
        }
      ]
    },
    {
      id: "cache",
      title: "Cache & Upstream",
      subtitle: "Graceful degradation",
      tone: "data",
      items: [
        {
          id: "redis",
          name: "Redis 7 Cache-Aside",
          badge: "300s TTL",
          sublabel: "search:{origin}:{dest}:{date}",
          tone: "data",
          detail: "Returns X-Cache: HIT in milliseconds when warm. If redis-0 goes down, search fails open to flight instead of failing readiness."
        },
        {
          id: "flight",
          name: "flight -> flight-db",
          badge: "MISS path",
          sublabel: "X-Cache: MISS populates Redis",
          tone: "workload",
          detail: "Queried on cache misses (or Redis outages). booking always calls flight directly so seat inventory is never stale."
        }
      ]
    },
    {
      id: "autoscale",
      title: "Autoscaling & Capacity",
      subtitle: "metrics-server + VPA 1.7.0",
      tone: "control",
      items: [
        {
          id: "hpa",
          name: "search-hpa (HPA)",
          badge: "70% CPU",
          sublabel: "metrics.k8s.io + 300s scaleDown",
          tone: "control",
          connectsTo: ["search"],
          detail: "Polls metrics-server every 15s and scales search replicas within [minReplicas, maxReplicas] using a 300s downscale stabilization window."
        },
        {
          id: "vpa",
          name: "search-vpa (VPA)",
          badge: "updateMode: Off",
          sublabel: "Advisory CPU/RAM sizing",
          tone: "warn",
          detail: "Runs in Off mode (outside dev) to recommend right-sized resource requests for Git review without mutating CPU requests under HPA."
        }
      ]
    }
  ]}
/>

### Elasticity & caching controls introduced

| Control | Target workload | How you observe it |
|---|---|---|
| **Redis cache-aside** | `search` (`search:{origin}:{destination}:{date}`, 300s TTL) | `X-Cache: HIT/MISS` header, `cache_hits_total`/`cache_misses_total`, and `cache.get` Tempo spans |
| **`search-hpa` (`HorizontalPodAutoscaler`)** | `search` (default `2–10` @ `70%` CPU; dev `1–3`; prod `3–20` @ `60%`) | `kubectl get hpa` shows live scaling `1 → 3 → 1` across both worker nodes |
| **`search-vpa` (`VerticalPodAutoscaler`)** | `search` (`VPA 1.7.0`, `updateMode: "Off"`, disabled in `values-dev.yaml`) | Emits CPU/memory recommendations without fighting the CPU HPA |
| **Scheduling under scale-out (from Stage 4)** | `search` (`PriorityClass`, tolerations, `nodeAffinity`, `topologySpreadConstraints` with `nodeTaintsPolicy: Honor`) | `scripts/scaling-lab.sh` prints where scaled-out Pods land (`-o wide`); it does not taint or label nodes. Toleration and affinity are exercised in [Operate: HPA and VPA, Task 6](../operate/hpa-and-vpa.md#task-6-watch-affinity-and-spread-place-scaled-out-pods) |

## Chapter roadmap

| # | Chapter | Focus | Est. Time |
|---|---|---|---|
| 1 | [Measurement baseline](../learn/scaling/measurement-baseline) | Recording throughput, p95 latency, error rate, and CPU/memory utilization before changing anything | 25 min |
| 2 | [Cache-aside](../learn/scaling/cache-aside) | Redis `search:{origin}:{destination}:{date}` keys, 5-minute TTL, `X-Cache` headers, OTel spans, and fail-open degradation | 35 min |
| 3 | [Horizontal Pod Autoscaling](../learn/scaling/hpa) | `metrics-server`, desired-replica ratio math, `minReplicas`/`maxReplicas`, and stabilization windows | 35 min |
| 4 | [VPA and capacity](../learn/scaling/vpa-and-capacity) | Why VPA runs in `Off` mode beside CPU HPA, right-sizing requests, and capacity planning across worker nodes | 35 min |
| 5 | [Node autoscaling and Kubernetes FinOps](../learn/scaling/node-autoscaling-and-finops) | Cluster Autoscaler vs. Karpenter, request-driven cloud waste, CEL `ValidatingAdmissionPolicy`, and expand-and-contract migrations | 25 min |

## Hands-on walkthrough & lab track

Follow the [Stage 7 walkthrough](../stage-7) from `Apollo11/stages/stage7`.

<LabCard
  title="Stage 7: Redis Cache-Aside, HPA Scaling & k6 Baseline"
  badge="OFFLINE + 227 CHECKS"
  directory="Apollo11"
  command="export KUBE_CONTEXT=kind-apollo11 && bash learner-work/stage7/check.sh && bash stages/stage7/scripts/apply.sh --env dev --mode helm && bash stages/stage7/scripts/scaling-lab.sh"
  environment="kind-apollo11 (metrics-server + HPA + Redis + k6)"
  duration="35–45 min"
  verify="X-Cache HITs verified, HPA scales search under in-cluster HTTP load (scaling-lab.sh), and Redis outage degrades gracefully."
  walkthroughTo="/docs/stage-7"
  walkthroughLabel="Open Stage 7 walkthrough →"
/>

In the walkthrough you will:
- **Author first (optional offline lab):** Write `search-hpa.yaml` in `Apollo11/learner-work/stage7/` and validate it offline with `bash learner-work/stage7/check.sh`.
- **Build & deploy** the upgraded `search` service with Redis cache-aside, `metrics-server`, `search-hpa`, `PriorityClass`es, and (outside dev) `search-vpa` (`updateMode: "Off"`) via Helm (227 checks) or Kustomize (216 checks).
- **Inspect** `X-Cache: MISS` → `HIT` headers, `cache_hits_total` / `cache_misses_total` counters in Prometheus, `cache.get` child spans in Tempo, and live HPA target utilization.
- **Break & stress** the system using `stages/stage7/k6/search.js`, `stages/stage7/k6/capacity.js`, and `scripts/scaling-lab.sh` in reversible experiments: (1) drive sustained in-cluster `wget` load to watch `search` autoscale `1 → 3 → 1` and see which workers the new Pods land on, and (2) interrupt Redis to prove `search` degrades gracefully to uncached responses and lazily reconnects.
- **Operate** the tools beyond the scripts: break and fix `search-hpa`, add an HPA to `flight`, act on VPA advice, work a capacity worksheet, and watch toleration and affinity under scale-out in [Operate: HPA and VPA](../operate/hpa-and-vpa.md); read script anatomy, `--summary-export` results, and write and run your own k6 scenario in [Operate: k6 load tests](../operate/k6.md).
- **Recover** cleanly and verify metrics, replicas, and cluster state return to baseline.

**Start reading:** [Measurement baseline](../learn/scaling/measurement-baseline).
