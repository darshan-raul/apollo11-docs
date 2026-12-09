---
title: "Meet Apollo Airlines"
description: "The ten components, how one booking flows end to end, and how each stage grows the platform."
---

# Meet Apollo Airlines

**You will be able to:** name all 10 components, trace one passenger booking from browser to database, and see how the course progresses from one laptop to Kubernetes.

## Components

| Component | Tech | Port | Job |
|---|---|---|---|
| `frontend` | React + NGINX | 3000 | Passenger web UI; browser calls backend APIs directly |
| `identity` | Python / FastAPI | 8080 | Registration, login tokens (JWT), passenger profiles |
| `flight` | Go / Gin | 8081 | Airports, flight schedules, seat availability updates |
| `booking` | Go / Gin | 8082 | Reservations (coordinates the multi-service booking flow) |
| `search` | Go / Gin | 8083 | Flight search service (queries `flight`; adds Redis caching in Stage 7) |
| `notification` | Go / Gin | 8084 | Confirmation worker; pushes events onto Redis `notifications:queue` |
| `identity-db`, `flight-db`, `booking-db` | PostgreSQL 15 | 5432 | One dedicated database per stateful service |
| `redis` | Redis 7 | 6379 | Async notification queue (`notifications:queue`) and search cache in Stage 7 |

Launchpad also includes an optional Dozzle log viewer (`--profile tools`, port `8085`). It is a helper tool, not part of the airline itself.

- **React SPA (`frontend`):** NGINX only serves the static HTML and compiled JavaScript bundle—the React app runs **inside the passenger's browser**, so your browser dials backend APIs directly (`localhost:8080–8083` in Launchpad, `*.apollo.local` in Stage 2).
- **JWT / Bearer token:** When you log in via `identity`, it returns a signed JSON Web Token (`JWT`); the browser sends it on later booking requests in the `Authorization: Bearer <token>` HTTP header.

## One booking, end to end

<ArchitectureCanvas
  title="Apollo Airlines End-to-End Service Topology"
  subtitle="Click any component or press Next → to trace how one passenger booking flows across all services and databases."
  flow={["Browser", "frontend (UI)", "booking (:8082)", "identity (:8080) + flight (:8081)", "booking-db + notification (:8084)"]}
  zones={[
    {
      id: "ui",
      title: "Edge & UI Tier",
      subtitle: "User entry point",
      tone: "edge",
      items: [
        {
          id: "browser",
          name: "Passenger Browser",
          badge: "Client",
          sublabel: "React SPA + Bearer token",
          tone: "edge",
          connectsTo: ["frontend"],
          detail: "Logs in via identity, searches flights via search, and sends POST /api/bookings with a Bearer token."
        },
        {
          id: "frontend",
          name: "frontend",
          badge: "React + NGINX",
          sublabel: "Port 3000",
          tone: "edge",
          connectsTo: ["booking"],
          detail: "Serves static UI assets from NGINX; the browser then calls backend APIs."
        }
      ]
    },
    {
      id: "core",
      title: "Core Booking Workflow",
      subtitle: "Go/Gin + Python/FastAPI",
      tone: "worker",
      items: [
        {
          id: "booking",
          name: "booking",
          badge: "Go · :8082",
          sublabel: "Coordinates reservation flow",
          tone: "control",
          connectsTo: ["identity", "flight", "bookingdb", "notification"],
          detail: "Validates the user token, checks user status with identity, reserves a seat on flight, writes booking-db (restoring the seat if insert fails), and notifies asynchronously."
        },
        {
          id: "identity",
          name: "identity",
          badge: "Python · :8080",
          sublabel: "Users + login -> identity-db",
          tone: "workload",
          detail: "Manages passenger accounts, issues login tokens at POST /api/users/login, and confirms active users."
        },
        {
          id: "flight",
          name: "flight",
          badge: "Go · :8081",
          sublabel: "Routes + seats -> flight-db",
          tone: "workload",
          detail: "Owns flight schedules and atomic seat decrements via PATCH /api/flights/{id}/seats."
        }
      ]
    },
    {
      id: "async",
      title: "Data & Async Notification",
      subtitle: "PostgreSQL 15 + Redis 7",
      tone: "data",
      items: [
        {
          id: "bookingdb",
          name: "booking-db",
          badge: "Postgres 15",
          sublabel: "Durable booking records",
          tone: "data",
          detail: "Stores confirmed bookings. If saving fails after a seat was decremented, booking sends a compensating +1 seat restore."
        },
        {
          id: "notification",
          name: "notification -> Redis",
          badge: "Go · :8084",
          sublabel: "202 Accepted -> notifications:queue",
          tone: "warn",
          detail: "Accepts async POST /api/notify payloads from booking and queues them in Redis."
        }
      ]
    }
  ]}
/>

Every Apollo API uses `/api/...` routes:

1. A passenger logs in through `identity` (`POST /api/users/login`) and sends `POST /api/bookings` to `booking` (`:8082`).
2. `booking` checks the passenger's token and asks `identity` (`GET /api/users/{id}`) whether the account is active.
3. `booking` checks the flight on `flight` (`GET /api/flights/{id}`) and reserves a seat (`PATCH /api/flights/{id}/seats` with `{"delta": -1}`).
4. `booking` saves the reservation in `booking-db` (and restores the seat with `{"delta": 1}` if the database write fails).
5. `booking` sends an async notification (`POST /api/notify`) to `notification` (`:8084`), which queues it in Redis (`notifications:queue`).

Notice why this app makes a great Kubernetes lab: **`booking` can keep running as a process while `booking-db`, `identity`, `flight`, or `notification` is broken—and reservations will fail.**

## How the runnable course progresses

You deploy Apollo Airlines again at each stage, solving one real operational limit at a time:

| Stage | Adds | Problem it solves |
|---|---|---|
| **Launchpad** | 10 Docker containers on one Compose network | Replaces manual local setup on one machine |
| **Ignition** | 3-node local `kind` Kubernetes cluster + first Pod | Leaves single-host limits; teaches cluster parts live |
| **1 · Liftoff** | Deployments, Services, ConfigMaps, Secrets, Jobs | Self-healing, rolling updates, and internal discovery |
| **2 · Guidance** | Namespaces, NodePort, Ingress + TLS, LoadBalancer, Gateway | One clean front door instead of five `port-forward` tunnels |
| **3 · Mission Data** | Persistent volumes, StatefulSets, backup CronJob, Redis AOF | Database rows survive Pod restarts and node rescheduling |
| **4 · Flight Control** | Startup/liveness/readiness probes, quotas, scheduling, PDBs | Safe restarts, resource limits, and zero-downtime node drains |
| **5 · Payload** | Helm, Kustomize, CI builds, optional GitOps (Argo CD) | Repeatable `dev` / `staging` / `prod` environments without YAML drift |
| **6 · Operations** | Metrics (Prometheus), Logs (Loki), Traces (Tempo), Grafana | Finding *why* a booking is slow or failing across services |
| **7 · Orbital** | Redis caching on `search`, HPA & VPA autoscaling, `k6` load tests | Handling traffic spikes without over-provisioning |

:::note[Beyond Stage 7 (optional & planned)]
- **Stage 10 (2 live optional labs):** Standalone labs for PostgreSQL operators ([CloudNativePG](../labs/cloudnativepg)) and runtime security ([Falco](../labs/falco)).
- **Stages 8, 9, and 11:** **Planned** design chapters covering cluster security, AWS EKS cloud deployment, and advanced extensions (no runnable labs yet; `stages/eks/` is a prototype only).
:::

## Keep one question in mind

> Can the passenger complete a booking, and can I prove why or why not from live cluster or container evidence?

Next: [Launchpad briefing](../missions/launchpad).
