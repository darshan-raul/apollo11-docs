---
title: "Why Kubernetes?"
description: "Where single-host Docker Compose hits a wall, what Kubernetes adds across multiple nodes, and how Compose concepts map to Kubernetes objects."
---

# Why Kubernetes?

*Ignition*

:::info[What you will learn]
- Identify the five concrete walls you hit when running Apollo Airlines on a single Docker host.
- See the shift from **one-shot CLI commands** (`docker compose up`) to **continuous reconciliation** (`kubectl apply`).
- Map Launchpad's `booking` Compose definition to Kubernetes objects (`Deployment`, `Service`, `ConfigMap`, `Secret`).
- Know what Kubernetes does **not** solve on its own.
:::

In Launchpad, `docker compose up -d` started all ten Apollo Airlines containers on one laptop. That setup is great for local development, and it fails the moment you need a service to survive a dead machine, keep running when a container is removed, or update without dropping passenger traffic.

## Five walls a single Docker host hits

| What you need | What happens in Launchpad's `docker-compose.yml` |
|---|---|
| **Survive a machine crash** | All 10 containers run under one local Docker daemon. If that laptop or VM dies, nothing moves Apollo to another host. |
| **Scale past one machine** | Every container shares one host's CPU, RAM, and host port table (`3000`, `8080–8084`). |
| **Replace deleted containers** | `restart: always` restarts a crashed process inside an existing container—but `docker rm -f launchpad-booking-1` leaves `0` booking containers running. |
| **Update without downtime** | Recreating a container stops the old copy or swaps it on the same port, with no built-in readiness-gated gradual shift. |
| **Stop routing to unhealthy instances** | Compose's internal DNS keeps returning `flight`'s IP even after `/readyz` drops to `503`. |

## The big shift: one-shot CLI vs. continuous reconciliation

<ComparisonView
  title="One-Shot CLI (Docker Compose) vs. Continuous Reconciliation (Kubernetes)"
  subtitle="The real difference is where desired state lives after your terminal command exits 0."
  left={{
    title: "Docker Compose (One-Shot CLI)",
    badge: "docker compose up -d",
    tone: "warn",
    summary: "Reads compose.yml once, calls the local Docker daemon, and exits—leaving no cluster watcher.",
    points: [
      {label: "After CLI exits", value: "No controller watches replica count"},
      {label: "docker rm -f booking", value: "0 booking containers running; stays gone"},
      {label: "Where spec lives", value: "Only inside your local YAML file"}
    ],
    verdict: "Great for one-host dev; no cross-node placement or deletion recovery"
  }}
  right={{
    title: "Kubernetes (API + Controllers)",
    badge: "kubectl apply -f",
    tone: "control",
    summary: "Stores your desired spec in the cluster database so controllers continuously fix drift 24/7.",
    points: [
      {label: "After CLI exits", value: "Controllers keep watching cluster state"},
      {label: "kubectl delete pod", value: "Observed (1) < Desired (2) -> replacement Pod created"},
      {label: "Where spec lives", value: "Centralized in the cluster API store (etcd)"}
    ],
    verdict: "Self-healing and scheduling keep working even when your laptop is off"
  }}
/>

When `docker compose up` finishes, your desired count lives nowhere in the runtime. When `kubectl apply` finishes, the Kubernetes API stores your desired state inside the cluster (`etcd`), and background controllers compare **desired state** against **actual cluster state** continuously—placing Pods across multiple nodes, shifting traffic away from unready Pods, and rolling out new versions gradually.

## How Launchpad's `booking` translates to Kubernetes

In Docker Compose, one `booking:` block in `stages/launchpad/docker-compose.yml` bundles build instructions, replica count, port publishing, environment variables, secrets, and health checks together. Kubernetes splits those jobs into focused objects:

| Launchpad Compose setting | Kubernetes equivalent (Stage 1+) | Why split it? |
|---|---|---|
| `booking` container image & `restart: always` | **`Deployment`** (creates `ReplicaSet` → `Pod`s) | Lets you run N replicas across multiple nodes and roll out `v1` → `v2` safely |
| `ports: ["8082:8082"]` + service name `booking` | **`Service`** (`ClusterIP`) | Gives callers a stable DNS name and routes only to Pods passing `/readyz` |
| `FLIGHT_SERVICE_URL: http://flight:8081` | **`ConfigMap`** | Shares non-secret settings without rebuilding images |
| `.env` (`POSTGRES_PASSWORD`, `JWT_SECRET`) | **`Secret`** | Separates sensitive credentials from plain config |
| `healthcheck: /readyz` | **`readinessProbe` & `livenessProbe`** | Decides both traffic routing (readiness) and container restarts (liveness) |
| `volumes: flight-db-data:...` | **`PersistentVolumeClaim`** + **`StatefulSet`** (Stage 3) | Lets database storage follow or reattach cleanly across Pod replacements |

## What Kubernetes does NOT solve on its own

- **Bad application code or missing probes:** Kubernetes restarts crashed containers, but it cannot fix a bug in your Go code or guess how to check `/readyz` unless you configure a probe.
- **Database backups or replication:** Running `replicas: 2` on a Postgres Pod does not replicate SQL data; you still need stateful storage (Stage 3) and tested backups.
- **Network or security defaults:** Out of the box, Pods can talk to each other freely unless you enforce NetworkPolicies and Pod security rules.

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: why Kubernetes?"
  questions={[
    {
      question: "In Launchpad, you run `docker rm -f launchpad-booking-1`. Why doesn't `restart: always` bring it back?",
      options: [
        "`restart: always` only restarts a crashed process inside an existing container; Compose has no background controller watching for deleted containers.",
        "`restart: always` only works for databases.",
        "Docker needs `--force` to enable `restart: always`."
      ],
      answer: 0,
      explanation: "Docker's local daemon restarts exited processes inside a container, but nothing watches and recreates a removed container until Kubernetes controllers enter the picture."
    },
    {
      question: "Where does desired state live after `kubectl apply` exits 0?",
      options: [
        "Only inside your terminal history.",
        "Inside the cluster's control plane store (`etcd`), where controllers continuously compare it against running Pods.",
        "Inside each worker container's `/tmp` directory."
      ],
      answer: 1,
      explanation: "Kubernetes stores declared objects in the API server's etcd store so controllers can reconcile drift even after your laptop disconnects."
    },
    {
      question: "If you run a buggy image whose `/readyz` endpoint always returns `503`, will Kubernetes fix the bug?",
      options: [
        "Yes—Kubernetes rewrites the HTTP handler automatically.",
        "No—Kubernetes can keep the old working Pods serving and stall the bad rollout, but you still must fix and rebuild the image.",
        "Yes—after 3 retries Kubernetes rolls back the Go source code."
      ],
      answer: 1,
      explanation: "Kubernetes protects traffic via readiness gating and rollbacks, but application logic and image builds are still yours."
    }
  ]}
/>

Next: [Architecture and the basic flow](./architecture) boots your 3-node `kind` cluster so you can inspect every Kubernetes component live.
