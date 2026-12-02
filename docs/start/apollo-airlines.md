---
title: "Meet Apollo Airlines"
description: "The ten components, exact /api routes and booking call chain, probe progression, and how each stage grows the platform."
---

# Meet Apollo Airlines

**You will be able to:** name all 10 components, trace `POST /api/bookings` through exact `/api/...` endpoints, and distinguish runnable stages from planned ones.

## Components

| Component | Tech | Port | Job |
|---|---|---|---|
| `frontend` | React + NGINX | 3000 | Passenger SPA; browser JavaScript calls backend APIs directly |
| `identity` | Python / FastAPI | 8080 | Registration, HS256 JWT login (`24h`), passenger profiles |
| `flight` | Go / Gin | 8081 | Airports, flight inventory, seat availability updates |
| `booking` | Go / Gin | 8082 | Reservations (the flagship multi-service workflow) |
| `search` | Go / Gin | 8083 | Flight search proxy (`flight /api/flights`); adds Redis cache-aside in Stage 7 |
| `notification` | Go / Gin | 8084 | Confirmation fan-out; pushes events onto Redis `notifications:queue` from Launchpad |
| `identity-db`, `flight-db`, `booking-db` | PostgreSQL 15 | 5432 | One dedicated database per stateful service |
| `redis` | Redis 7 | 6379 | `notification` event queue (`notifications:queue`) from Launchpad; `search` cache-aside (`search:{origin}:{destination}:{date}`) added in Stage 7 |

Launchpad also includes an optional Dozzle log viewer (`--profile tools`, port `8085`). It is tooling only, not an Apollo Airlines workload.

## One booking, end to end

```mermaid
architecture-beta
  service browser(internet)[Browser]

  group ui(cloud)[UI tier]
  service frontend(server)[Frontend] in ui

  group apps(cloud)[Backend tier]
  service booking(server)[Booking] in apps
  service identity(server)[Identity] in apps
  service flight(server)[Flight] in apps
  service notification(server)[Notification] in apps
  service bookingdb(database)[booking db] in apps
  junction calls in apps

  browser:R --> L:frontend
  frontend:R --> L:booking
  booking:T --> B:identity
  booking:B --> T:bookingdb
  booking:R -- L:calls
  calls:T --> B:flight
  calls:B --> T:notification
```

All Apollo API routes use strict `/api/...` prefixes (there is no `/api/v1/...`):

1. A passenger logs in via `identity` (`POST /api/users/login`) and submits `POST /api/bookings` (with `Bearer` JWT) to `booking` (`:8082`).
2. `booking` validates the JWT signature locally (`JWT_SECRET`), then forwards the passenger token to `identity` (`GET /api/users/{id}`) to confirm the passenger is active.
3. `booking` reads flight details from `flight` (`GET /api/flights/{id}`), mints a short-lived (5-minute) `SERVICE` JWT, and decrements inventory via `PATCH /api/flights/{id}/seats` (`{"delta": -1}`).
4. `booking` inserts the reservation into `booking-db`. If that database insert fails after the seat was decremented, `booking` runs a compensating `PATCH /api/flights/{id}/seats` (`{"delta": 1}`) (using `context.WithoutCancel` from Stage 6 onward).
5. `booking` dispatches an asynchronous `POST /api/notify` (`202 Accepted`) to `notification` (`:8084`), which pushes the payload onto Redis list `notifications:queue`.

Notice the operational consequence: **`booking` can stay running as a process while `booking-db`, `identity`, `flight`, or `notification` is unreachable, and reservations will still fail.**

- **Health & metrics contract:** Launchpad through Stage 3 expose `/healthz` (process alive), `/readyz` (dependency checks), and `/metrics`. Stage 4 onward adds dedicated Kubernetes probe endpoints `/healthz/startup`, `/healthz/live`, and `/healthz/ready` while keeping `/healthz` and `/readyz` compatibility.

## What each stage adds

| Stage | Status | Adds | New boundary |
|---|---|---|---|
| Launchpad | Runnable | 10 containers on one Docker bridge network, non-root + hardened flags | One host |
| Ignition | Runnable | 3-node `kind` cluster (`kind-apollo11`), one bare Pod | Control plane + 2 workers |
| 1 Liftoff | Runnable | Deployments, ClusterIP Services, ConfigMaps, Secrets, Jobs, 13 tokenless SAs | Namespace `apollo-airlines` |
| 2 Guidance | Runnable | 5-substage access ladder (DNS → NodePort → Traefik+TLS → MetalLB → Envoy Gateway) | `apollo-airlines-apps` + `apollo-airlines-ui` |
| 3 Mission Data | Runnable | StatefulSets, headless Services, `1Gi` PVCs, `pg-backup` CronJob, Redis AOF | Data survives Pod replacement |
| 4 Flight Control | Runnable | Probes (`/healthz/{startup,live,ready}`), `preStop`/SIGTERM, Guaranteed QoS, `LimitRange`, `ResourceQuota`, `PriorityClass`, scheduling/spread, PDBs | Safe restarts, quotas, and drains |
| 5 Payload | Runnable | Helm chart (`19` templates), Kustomize overlays, GitHub Actions CI/GHCR, optional Argo CD | Git and chart values drive deployments |
| 6 Operations | Runnable | Prometheus, Alertmanager, Loki, Grafana Alloy, Tempo, Grafana, OTel | `apollo-observability` |
| 7 Orbital | Runnable | `search` Redis cache-aside (`X-Cache: HIT\|MISS`), `metrics-server`, HPA, VPA, k6 load testing | Load-driven scaling & cache performance |
| 8 Command Module | *Planned clean rebuild* | RBAC, PSA `restricted`, Calico NetworkPolicy, Vault + ESO + Reloader, Kyverno/Trivy/Cosign | Security enforcement (not yet built) |
| 9 Lunar Orbit | *Planned* | Terraform + AWS EKS lifecycle, EKS Pod Identity, Cluster Autoscaler, Velero restore, GKE analysis | Cloud capstone (not yet built) |
| 10 Mission Extensions | *2 live, catalog planned* | Runnable `cloudnativepg` & `falco` optional missions; Linkerd, Argo Rollouts, Kubeshark, Chaos Mesh planned | Independent optional labs |
| 11 Towards Mars | *Planned* | Operators/CRDs, KEDA, k3s, Backstage, Kubecost, Cluster API | Independent specializations |

Note also `stages/eks/`: it is a **Prototype / Research input only** combining Stage 2 Substage 5 and Stage 3 workloads on AWS EKS—not a validated learner lifecycle.

## Keep one question in mind

> Can the passenger complete a booking, and can I prove why or why not from live cluster or container evidence?

Next: [Launchpad briefing](../missions/launchpad).
