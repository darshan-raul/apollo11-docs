---
title: "Launchpad — Make the Airline Run"
sidebar_label: "Mission briefing"
---

# Launchpad: containers on one machine

:::info[Module overview]
- **Status:** Runnable local lab (`Apollo11/stages/launchpad`)
- **Prerequisites:** Basic Linux shell, Git, and YAML fluency
- **Estimated study time:** 2.5–3.5 hours (5 chapters + Compose walkthrough)
- **Architectural shift:** Ten uncoordinated source repositories → a reproducible 10-container Docker Compose stack with isolated networks, named volumes, dependency-aware readiness, and non-root read-only containers
:::

## The mission problem

Apollo Airlines is not one binary. It is six application services (`identity`, `flight`, `booking`, `search`, `notification`, and `frontend`) backed by three PostgreSQL 15 databases (`identity-db`, `flight-db`, `booking-db`) and `redis`. Running them directly on a laptop mixes Python and Go toolchains, binds conflicting ports, leaks environment variables across terminals, and leaves database state scattered across host directories.

Before Kubernetes enters the picture, you need a clean mental model of what a container actually is on a Linux host: an isolated process started from an immutable image, wired into a virtual bridge network, attached to explicit volumes for state, and restricted to least-privilege kernel capabilities. Everything Kubernetes orchestrates later is built on these primitives.

## What changes in this module

<ArchitectureCanvas
  title="Launchpad Architecture: 10-Container Compose Stack"
  subtitle="Click any component or step through with Next → to inspect host-to-bridge networking, volumes, and hardening."
  flow={["Host Browser (:3000)", "frontend (NGINX)", "Backend APIs (:8080–8084)", "3× PostgreSQL 15 + Redis 7", "Named Volumes"]}
  zones={[
    {
      id: "host",
      title: "Host Machine",
      subtitle: "localhost port mappings",
      tone: "edge",
      items: [
        {
          id: "browser",
          name: "Browser / curl",
          badge: "Host",
          sublabel: "localhost:3000 & 8080–8083",
          tone: "edge",
          connectsTo: ["fe", "apps"],
          detail: "Because React executes inside your host browser outside Docker's bridge network, frontend calls published localhost ports rather than Compose service names."
        }
      ]
    },
    {
      id: "apps",
      title: "Compose Bridge · App Containers",
      subtitle: "non-root · read_only · cap_drop ALL",
      tone: "worker",
      items: [
        {
          id: "fe",
          name: "frontend",
          badge: "NGINX :3000",
          sublabel: "USER nginx · /tmp tmpfs",
          tone: "edge",
          connectsTo: ["apps"],
          detail: "Serves the Vite/React SPA from read-only rootfs, writing nginx.pid and proxy temp directories into RAM-backed /tmp tmpfs."
        },
        {
          id: "apps",
          name: "5 Backend Services",
          badge: "Go + Python",
          sublabel: "identity · flight · booking · search · notification",
          tone: "workload",
          connectsTo: ["dbs"],
          detail: "All 5 backend services expose /healthz, /readyz, and /metrics, run as non-root UIDs with cap_drop: ALL and no-new-privileges, and call peers via Compose DNS (identity:8080, flight:8081)."
        }
      ]
    },
    {
      id: "data",
      title: "State & Persistence",
      subtitle: "Bridge DNS + Named Volumes",
      tone: "data",
      items: [
        {
          id: "dbs",
          name: "3 PostgreSQL 15 + Redis 7",
          badge: "Data",
          sublabel: "identity-db · flight-db · booking-db · redis",
          tone: "data",
          connectsTo: ["vols"],
          detail: "Backends connect over internal Compose DNS. Stopping booking-db keeps booking's /healthz at 200 while /readyz drops to 503."
        },
        {
          id: "vols",
          name: "Named Volumes",
          badge: "Persist",
          sublabel: "Survive docker compose down",
          tone: "warn",
          detail: "PostgreSQL data persists across docker compose down / up cycles—and is deleted only when you explicitly pass docker compose down -v."
        }
      ]
    }
  ]}
/>

### Runtime primitives introduced

| Primitive | Role in Apollo Airlines | Where it lives |
|---|---|---|
| **OCI Images** | Immutable build artifacts for all 6 app services (`identity` Python/FastAPI, 4 Go/Gin APIs, React/NGINX `frontend`) | Built from `stages/launchpad/code/*/Dockerfile` |
| **Bridge Network & DNS** | Lets `booking` resolve `identity:8080` and `flight:8081` while the host browser uses mapped `localhost` ports | Declared in `stages/launchpad/docker-compose.yml` |
| **Named Volumes** | Persists PostgreSQL 15 data across `docker compose down` / `up` cycles until explicit `-v` removal | Mounted into `identity-db`, `flight-db`, `booking-db` |
| **Health & Readiness Endpoints** | Distinguishes process liveness (`/healthz`) from downstream DB/service reachability (`/readyz`) | Exposed by every backend service |
| **Container Hardening** | Non-root runtime UIDs, `read_only: true`, `/tmp` tmpfs, `no-new-privileges`, `cap_drop: ALL` | Enforced in Compose & Dockerfiles |

## Chapter roadmap

| # | Chapter | Focus | Est. Time |
|---|---|---|---|
| 1 | [Process, image, container](../learn/containers/process-image-container) | Linux namespaces, cgroups, immutable image layers vs writable container runtime state | 25 min |
| 2 | [Images and runtime configuration](../learn/containers/images-and-configuration) | Build-time artifacts (`VITE_*`, compiled binaries) vs start-time env injection (`.env`) | 25 min |
| 3 | [Networks and clients](../learn/containers/networks-and-clients) | Why the browser hits `localhost:8080` while `booking` resolves `identity:8080` on the bridge | 25 min |
| 4 | [State and dependencies](../learn/containers/state-and-dependencies) | Named volumes vs anonymous storage, `/healthz` vs `/readyz`, and startup ordering | 30 min |
| 5 | [Least privilege for containers](../learn/containers/least-privilege) | Non-root runtime UIDs, read-only root filesystems, `/tmp` tmpfs, `no-new-privileges`, `cap_drop: ALL` | 25 min |

## Hands-on walkthrough & lab track

1. **Prepare your environment:** Complete [Prepare your launchpad](../labs/setup) to verify Docker, Compose, and local tooling.
2. **Run the lab:** Follow the [Launchpad walkthrough](../launchpad) from `Apollo11/stages/launchpad`.

<LabCard
  title="Launchpad: Boot & Verify Apollo Airlines with Compose"
  badge="74 CHECKS"
  directory="Apollo11/stages/launchpad"
  command="docker compose up -d --build && bash scripts/verify.sh"
  environment="Docker Engine + Compose v2"
  duration="20–30 min"
  verify="All 10 containers healthy, 74/74 checks pass, and bookings survive booking-db restart."
  walkthroughTo="/docs/launchpad"
  walkthroughLabel="Open Launchpad walkthrough →"
/>

In the walkthrough you will:
- **Build & deploy** all 10 Apollo components with `docker compose up -d --build` and verify container hardening (`scripts/verify.sh` runs 74 checks).
- **Inspect** container processes, bridge DNS resolution, JWT propagation from `booking` to `identity` and `flight`, and Prometheus `/metrics` output.
- **Break** `booking-db` while the stack is live and watch `booking` stay alive on `/healthz` while failing `/readyz` with HTTP 503.
- **Recover** the database, verify persisted bookings survive container recreation, and observe the boundary between `docker compose down` and `docker compose down -v`.

## Readiness gate: before you move on

<KnowledgeCheck
  title="Launchpad readiness check"
  questions={[
    {
      question: "If you rebuild the booking image while the old container is running, what happens to the running process?",
      options: [
        "The running container automatically hot-reloads the new binary.",
        "Nothing changes until the old container is stopped and recreated from the new image.",
        "Docker updates the container's read-only layer in place."
      ],
      answer: 1,
      explanation: "Running containers keep using their original image layers until recreated (e.g., via docker compose up -d --build)."
    },
    {
      question: "Which command actually deletes PostgreSQL named volumes and wipes persisted bookings?",
      options: [
        "docker compose stop",
        "docker compose down",
        "docker compose down -v"
      ],
      answer: 2,
      explanation: "docker compose down removes containers and networks, but named volumes survive until -v is passed."
    },
    {
      question: "Why does the React frontend call localhost:8080 while booking calls identity:8080?",
      options: [
        "The browser executes on the host outside Compose's bridge network, whereas booking resolves service DNS inside Compose.",
        "NGINX rewrites identity:8080 into localhost:8080 automatically.",
        "Go services cannot bind to localhost."
      ],
      answer: 0,
      explanation: "Browser code runs on the user's host machine and needs published host ports; backend containers share Compose's internal DNS."
    },
    {
      question: "Which failure causes booking to return 200 on /healthz while returning 503 on /readyz?",
      options: [
        "The booking process itself panicked and exited.",
        "booking-db is stopped or unreachable while the booking HTTP process stays alive.",
        "The frontend container failed to start."
      ],
      answer: 1,
      explanation: "/healthz checks liveness of the booking process, while /readyz verifies downstream dependencies such as booking-db."
    }
  ]}
/>
