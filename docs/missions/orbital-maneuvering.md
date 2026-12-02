---
title: "Stage 7 — Orbital Maneuvering: Respond to Demand"
sidebar_label: "Mission briefing"
---

# Stage 7 · Orbital Maneuvering: scaling

:::info[Module overview]
- **Status:** Runnable local lab (`Apollo11/stages/stage7` — Helm/dev 227/227, Kustomize/dev 216/216)
- **Prerequisites:** [Stage 6 · Mission Operations](./mission-operations) (Prometheus metrics, Grafana dashboards, OpenTelemetry traces)
- **Estimated study time:** 3–4 hours (4 chapters + Stage 7 walkthrough)
- **Architectural shift:** Static 1-replica `search` proxying every query to `flight` → measured load baseline, Redis cache-aside (`X-Cache: HIT/MISS`, 5-minute TTL, graceful degradation), CPU-driven `HorizontalPodAutoscaler` (`search-hpa` backed by `metrics-server`), recommendation-only `VerticalPodAutoscaler` (`search-vpa`, `updateMode: Off`), and live exercise of Stage 4's scheduling placement constraints (`nodeTaintsPolicy: Honor`) during scale-out
:::

## The mission problem

Flight search is Apollo Airlines' highest-traffic read path. Through Stage 6, `search` runs with a static replica count and forwards every `GET /api/search` directly to `flight` and PostgreSQL. When a fare sale multiplies search volume, a static single replica saturates CPU, latency climbs, and adding replicas blindly without fixing redundant upstream queries just pushes the bottleneck straight into `flight-db`.

Stage 7 teaches disciplined, measurement-first elasticity: record a load baseline first, cut redundant work per request with a **Redis cache-aside** layer (`cache_hits_total` / `cache_misses_total` + OTel spans), scale replica count automatically with **`search-hpa`** backed by `metrics-server`, and right-size container requests using **`search-vpa`** (`VPA 1.7.0`, `updateMode: Off`) while exercising Stage 4's scheduling constraints under live scale-out.

## What changes in this module

```mermaid
flowchart LR
  LOAD["Load Traffic<br/>GET /api/search"] --> SEARCH["search Deployment<br/>search-hpa: 1 -> 3 -> 1 replicas"]
  SEARCH -->|"1. cache.get (TTL 300s)"| REDIS[("Redis 7<br/>HIT -> X-Cache: HIT")]
  SEARCH -->|"2. on MISS / Redis down"| FLIGHT["flight Service -> Postgres<br/>X-Cache: MISS"]
  MS["metrics-server"] -->|"CPU utilization"| HPA["search-hpa (HPA)<br/>bounds + stabilization window"]
  HPA -.->|"scales replicas"| SEARCH
  VPA["search-vpa (VPA 1.7.0)<br/>updateMode: Off (recommend only)"] -.->|"tracks usage"| SEARCH
```

### Elasticity & caching controls introduced

| Control | Target workload | How you observe it |
|---|---|---|
| **Redis cache-aside** | `search` (`search:{origin}:{destination}:{date}`, 300s TTL) | `X-Cache: HIT/MISS` header, `cache_hits_total`/`cache_misses_total`, and `cache.get` Tempo spans |
| **`search-hpa` (`HorizontalPodAutoscaler`)** | `search` (default `2–10` @ `70%` CPU; dev `1–3`; prod `3–20` @ `60%`) | `kubectl get hpa` shows live scaling `1 → 3 → 1` across both worker nodes |
| **`search-vpa` (`VerticalPodAutoscaler`)** | `search` (`VPA 1.7.0`, `updateMode: "Off"`, disabled in `values-dev.yaml`) | Emits CPU/memory recommendations without fighting the CPU HPA |
| **Live scheduling exercise (from Stage 4)** | `search` (`PriorityClass`, tolerations, `nodeAffinity`, `topologySpreadConstraints` with `nodeTaintsPolicy: Honor`) | Reversible taint/toleration, `nodeAffinity`, and spread proof during `scripts/scaling-lab.sh` scale-out |

## Chapter roadmap

| # | Chapter | Focus | Est. Time |
|---|---|---|---|
| 1 | [Measurement baseline](../learn/scaling/measurement-baseline) | Recording throughput, p95 latency, error rate, and CPU/memory utilization before changing anything | 25 min |
| 2 | [Cache-aside](../learn/scaling/cache-aside) | Redis `search:{origin}:{destination}:{date}` keys, 5-minute TTL, `X-Cache` headers, OTel spans, and fail-open degradation | 35 min |
| 3 | [Horizontal Pod Autoscaling](../learn/scaling/hpa) | `metrics-server`, desired-replica ratio math, `minReplicas`/`maxReplicas`, and stabilization windows | 35 min |
| 4 | [VPA and capacity](../learn/scaling/vpa-and-capacity) | Why VPA runs in `Off` mode beside CPU HPA, right-sizing requests, and capacity planning across worker nodes | 35 min |

## Hands-on walkthrough & lab track

Follow the [Stage 7 walkthrough](../stage-7) from `Apollo11/stages/stage7`.

In the walkthrough you will:
- **Author first (optional offline lab):** Write `search-hpa.yaml` in `Apollo11/learner-work/stage7/` and validate it offline with `bash learner-work/stage7/check.sh`.
- **Build & deploy** the upgraded `search` service with Redis cache-aside, `metrics-server`, `search-hpa`, `PriorityClass`es, and (outside dev) `search-vpa` (`updateMode: "Off"`) via Helm (227 checks) or Kustomize (216 checks).
- **Inspect** `X-Cache: MISS` → `HIT` headers, `cache_hits_total` / `cache_misses_total` counters in Prometheus, `cache.get` child spans in Tempo, and live HPA target utilization.
- **Break & stress** the system using `stages/stage7/k6/search.js`, `stages/stage7/k6/capacity.js` (whose 2026-10-22 baseline scaled `search` `1 → 2 → 3` with zero failed HTTP requests while `dropped_iterations` breached `count==0`), and `scripts/scaling-lab.sh` in three reversible experiments: (1) drive sustained load to watch `search` autoscale `1 → 3 → 1` across 2 worker nodes, (2) interrupt Redis to prove `search` degrades gracefully to uncached responses and lazily reconnects, and (3) apply a reversible node taint/label to exercise Stage 4's toleration, `nodeAffinity`, and `nodeTaintsPolicy: Honor` topology-spread behavior under live HPA scale-out.
- **Recover** cleanly and verify metrics, replicas, and cluster state return to baseline.

## Readiness gate: before you move on

You are ready for Command Module when you can answer these without checking notes:

1. Which baseline metrics must you capture *before* enabling caching or an HPA so you can prove your change actually helped?
2. Compare adding a Redis cache-aside layer vs adding more `search` replicas: which one reduces work done per request, and which one increases aggregate capacity?
3. Given an HPA targeting 50% CPU utilization on a Pod requesting `100m` CPU currently using `150m`, how many replicas does the HPA formula compute—and how does the downscale stabilization window avoid thrashing (without being a fixed sleep)?
4. Why does Apollo configure VPA in `updateMode: "Off"` when an HPA is already scaling `search` on CPU?
5. What happens to `GET /api/search` requests if `redis-0` becomes unreachable in Stage 7?
