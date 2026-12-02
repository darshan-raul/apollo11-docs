---
title: "Why Kubernetes?"
description: "What one Docker host cannot do, what an orchestrator adds, and how Kubernetes compares with Docker Compose."
---

# Why Kubernetes?

*Ignition*

:::info[What you will learn]
- Identify the structural limits of running Apollo Airlines on a single Docker host in `stages/launchpad/docker-compose.yml`.
- Explain how a container orchestrator separates intent storage, placement, health-gated routing, and self-healing across multiple nodes.
- Compare Launchpad's `booking` Compose definition directly against Stage 1's `booking` Deployment and `ClusterIP` Service.
- State what Kubernetes reconciliation does **not** solve on its own.
:::

In Launchpad, Docker Compose ran all ten Apollo Airlines components on one machine. A single `docker compose up -d` command read `stages/launchpad/docker-compose.yml`, created the `apollo-airlines` bridge network, and launched six application containers alongside three PostgreSQL containers and Redis. That model works well for local development on one laptop. It breaks down as soon as you need availability across machines, automated recovery when a host or container disappears, or traffic-safe updates.

## Where a single Docker host stops

Every guarantee in `stages/launchpad/docker-compose.yml` depends on one local Docker daemon (`dockerd`):

<ArchitectureCanvas
  title="Single Docker Host Limits in Launchpad Compose"
  subtitle="All 10 containers run under one dockerd on one machine—if the host crashes or a container is deleted manually, nothing schedules replacements."
  zones={[
    {
      id: "daemon",
      title: "Single Docker Daemon (localhost)",
      subtitle: "bridge network: apollo-airlines",
      tone: "warn",
      items: [
        {
          id: "apps",
          name: "App Containers (restart: always)",
          badge: "Ports 3000, 8080–8084",
          sublabel: "frontend · booking · search · flight · identity · notification",
          tone: "workload",
          detail: "One host kernel, one host memory pool, and one host port table. docker rm -f launchpad-booking-1 leaves 0 booking containers running."
        },
        {
          id: "dbs",
          name: "State Containers (no restart policy)",
          badge: "Local volumes",
          sublabel: "booking-db :5432 · redis :6379",
          tone: "data",
          detail: "Pinned to one machine's disk. If the host crashes or panics, all 10 containers stop because no external control plane holds the spec."
        }
      ]
    }
  ]}
/>

Inspecting `stages/launchpad/docker-compose.yml` reveals five concrete limits:

| Operational need | What happens in Launchpad's Docker Compose |
|---|---|
| **Survive a host failure** | All ten containers run under one `dockerd`. App services (`frontend`, `identity`, `flight`, `booking`, `search`, `notification`) set `restart: always`, and `booking-db`/`redis` set no `restart:` key at all—when the host stops, nothing moves containers to another machine. |
| **Scale beyond one machine's CPU and RAM** | Docker Compose has no cluster scheduler. Every container shares the same kernel, memory pool, and host port namespace (`3000`, `8080`–`8084`). |
| **Maintain N replicas continuously** | `docker compose up` creates one container per service. If someone runs `docker rm -f launchpad-booking-1`, Docker Compose does not watch the system and will not replace the removed container. |
| **Roll out an image without dropping traffic** | Recreating a container stops the old process or swaps it on the same host port. There is no built-in readiness-gated gradual shift from `v1` to `v2`, nor automatic pause when `v2` fails its health check. |
| **Keep unhealthy instances out of DNS** | Docker's embedded DNS on `apollo-airlines` continues resolving `flight` to an existing container even after its `/readyz` healthcheck turns `unhealthy`. |

## What Kubernetes adds across a cluster

An orchestrator manages a **cluster**—a group of Linux hosts (**nodes**) coordinated as a single compute pool—and continuously enforces declared state.

<FlowStepper
  title="Multi-Node Scheduling & Self-Healing in Kubernetes"
  subtitle="Splitting the control plane from worker nodes lets Kubernetes schedule replicas across machines and replace lost Pods automatically."
  viewBox="0 0 900 300"
  nodes={[
    {id: "ops", label: "kubectl apply", sublabel: "stages/stage1/k8s/", x: 20, y: 120, width: 158, height: 58, tone: "edge"},
    {id: "cp", label: "Control Plane", sublabel: "etcd + scheduler + controllers", x: 246, y: 120, width: 224, height: 58, tone: "control"},
    {id: "w1", label: "apollo11-worker", sublabel: "booking-7d9f · search-5c8b", x: 560, y: 54, width: 310, height: 58, tone: "danger"},
    {id: "w2", label: "apollo11-worker2", sublabel: "booking-4a2c · flight-8f1d", x: 560, y: 186, width: 310, height: 58, tone: "data"}
  ]}
  edges={[
    {id: "e1", from: "ops", to: "cp", label: "Desired spec"},
    {id: "e2", from: "cp", to: "w1", label: "Place Pods"},
    {id: "e3", from: "w1", to: "cp", label: "Node / Pod lost", dashed: true},
    {id: "e4", from: "cp", to: "w2", label: "Reschedule Pod"}
  ]}
  steps={[
    {
      badge: "Step 1 · Declare",
      title: "kubectl apply stores desired replicas in the Control Plane",
      description: "Desired state lives inside etcd on the control plane—not inside a temporary laptop CLI process.",
      activeNodes: ["ops", "cp"],
      activeEdges: ["e1"]
    },
    {
      badge: "Step 2 · Spread",
      title: "kube-scheduler distributes Pods across healthy worker nodes",
      description: "Replicas of booking, search, and flight run across apollo11-worker and apollo11-worker2 without host port collisions.",
      activeNodes: ["cp", "w1", "w2"],
      activeEdges: ["e2", "e4"]
    },
    {
      badge: "Step 3 · Self-Heal",
      title: "If worker1 fails or a Pod dies, controller schedules replacement on worker2",
      description: "Controllers continuously reconcile observed < desired and schedule a healthy replacement Pod onto surviving capacity.",
      activeNodes: ["w1", "cp", "w2"],
      activeEdges: ["e3", "e4"]
    }
  ]}
/>

Splitting the cluster into a control plane and worker nodes adds six capabilities that a single-host runner lacks:

1. **Cluster-wide scheduling:** `kube-scheduler` places Pods on any healthy worker node that satisfies CPU, memory, and label constraints.
2. **Continuous reconciliation:** Controllers watch stored objects and recreate missing Pods if a process is deleted or a node stops reporting.
3. **Horizontal scaling:** Changing `replicas: 2` to `replicas: 4` creates two additional Pods across available workers without host port collisions.
4. **Readiness-gated service discovery:** A Kubernetes `Service` updates `EndpointSlice` records so only Pods passing `readinessProbe` receive traffic.
5. **Gradual rollouts and rollback:** A `Deployment` replaces Pods incrementally, pauses automatically if new Pods never become ready, and keeps prior `ReplicaSet` revisions for rollback.
6. **Decoupled configuration and identity:** `ConfigMap`, `Secret`, `ServiceAccount`, and `PersistentVolumeClaim` objects separate runtime config, credentials, API identity, and storage from container templates.

## Imperative one-shot execution vs. continuous reconciliation

The fundamental difference between `docker compose up` and `kubectl apply` is where the desired state lives after your command exits:

<ComparisonView
  title="One-Shot CLI (Docker Compose) vs. Continuous Reconciliation (Kubernetes)"
  subtitle="The real shift is where desired state lives after your terminal command exits 0."
  left={{
    title: "Docker Compose (One-Shot CLI)",
    badge: "docker compose up -d",
    tone: "warn",
    summary: "Reads compose.yml once, calls dockerd imperatively, and exits—leaving no active replica reconciler.",
    points: [
      {label: "After CLI exits", value: "No controller watches container count"},
      {label: "docker rm -f booking", value: "0 booking containers running; nothing replaces it"},
      {label: "Where spec lives", value: "Only in your local YAML file"}
    ],
    verdict: "Great for single-host dev; no automatic cross-node or deletion recovery"
  }}
  right={{
    title: "Kubernetes (API + Controllers)",
    badge: "kubectl apply -f",
    tone: "control",
    summary: "Persists desired spec in etcd so controllers continuously restore observed state to match.",
    points: [
      {label: "After CLI exits", value: "ReplicaSet controller keeps watching etcd"},
      {label: "kubectl delete pod", value: "Observed (1) < Desired (2) -> replacement Pod created"},
      {label: "Where spec lives", value: "Cluster-wide inside kube-apiserver / etcd"}
    ],
    verdict: "Self-healing works 24/7 even when your laptop is closed"
  }}
/>

`docker compose up` reads a YAML file once and translates it into imperative Docker API calls. Once the CLI exits, the desired count is nowhere in the runtime. `kubectl apply` writes a declarative object to `kube-apiserver`, which persists it in `etcd`. Independent controllers compare that stored specification against observed cluster state for as long as the object exists. That mechanism is covered in [The controller loop](./controller-loop).

## Apollo's `booking` service: Compose vs. Kubernetes

Comparing the actual `booking` service in Launchpad (`stages/launchpad/docker-compose.yml`) with Stage 1 (`stages/stage1/k8s/apps/booking/booking-dep.yaml` and `booking-svc.yaml`) shows how one Compose block maps into decoupled Kubernetes resources:

```yaml
# Launchpad: stages/launchpad/docker-compose.yml (excerpt)
services:
  booking:
    build:
      context: ./code/booking
      dockerfile: Dockerfile
    restart: always
    ports:
      - "8082:8082"
    environment:
      DATABASE_URL: postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@booking-db:5432/booking
      FLIGHT_SERVICE_URL: http://flight:8081
      IDENTITY_SERVICE_URL: http://identity:8080
      NOTIFICATION_SERVICE_URL: http://notification:8084
      JWT_SECRET: ${JWT_SECRET}
      PORT: "8082"
    healthcheck:
      test: ["CMD", "wget", "-q", "-O", "-", "http://127.0.0.1:8082/readyz"]
      interval: 5s
      timeout: 3s
      retries: 10
    depends_on:
      booking-db:
        condition: service_healthy
    networks:
      - apollo-airlines
```

```yaml
# Stage 1: stages/stage1/k8s/apps/booking/booking-dep.yaml (excerpt)
apiVersion: apps/v1
kind: Deployment
metadata:
  name: booking
  namespace: apollo-airlines
spec:
  replicas: 2
  selector:
    matchLabels:
      app: booking
  template:
    metadata:
      labels:
        app: booking
    spec:
      serviceAccountName: booking
      containers:
        - name: booking
          image: apollo11/booking:latest
          imagePullPolicy: IfNotPresent
          ports:
            - containerPort: 8082
          env:
            - name: POSTGRES_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: apollo-airlines-secrets
                  key: POSTGRES_PASSWORD
            - name: DATABASE_URL
              value: "postgresql://postgres:$(POSTGRES_PASSWORD)@booking-db:5432/booking?sslmode=disable"
            # ... FLIGHT_SERVICE_URL, IDENTITY_SERVICE_URL, NOTIFICATION_SERVICE_URL, JWT_SECRET, PORT
          livenessProbe:
            httpGet:
              path: /healthz
              port: 8082
          readinessProbe:
            httpGet:
              path: /readyz
              port: 8082
---
# Stage 1: stages/stage1/k8s/apps/booking/booking-svc.yaml
apiVersion: v1
kind: Service
metadata:
  name: booking
  namespace: apollo-airlines
spec:
  type: ClusterIP
  selector:
    app: booking
  ports:
    - port: 8082
      targetPort: 8082
```

Notice why Kubernetes separates these concerns into distinct objects instead of keeping one monolithic file:

- **`Deployment` (`booking-dep.yaml`)** owns replica count (`replicas: 2`), Pod template, health probes (`/healthz` for restarts, `/readyz` for traffic gating), and rollout history.
- **`Service` (`booking-svc.yaml`)** owns the stable internal virtual IP (`type: ClusterIP`) and DNS name `booking` inside namespace `apollo-airlines`, decoupled from individual Pod IPs.
- **`ConfigMap` (`apollo-airlines-config`) and `Secret` (`apollo-airlines-secrets`)** hold shared URLs, ports, and credentials outside the Deployment template so multiple services (`identity`, `flight`, `booking`, `search`, `notification`) reference one source.
- **`ServiceAccount` (`booking`)** gives the Pod an explicit cluster identity with `automountServiceAccountToken: false`.

| Concern | Launchpad (`docker-compose.yml`) | Stage 1 Kubernetes (`stages/stage1/k8s/`) |
|---|---|---|
| **Runtime boundary** | 1 Docker host (`dockerd`) | 3 nodes (`apollo11-control-plane`, `apollo11-worker`, `apollo11-worker2`) |
| **Building images** | `build:` directly inside Compose | Built separately (`stages/stage1/scripts/build-images.sh`) and pulled/loaded by `containerd` |
| **Crash recovery** | `restart: always` on apps (none on DB/Redis) | `kubelet` enforces `restartPolicy: Always`; `livenessProbe` (`/healthz`) detects wedged processes |
| **Deleted container / Pod** | Not recreated | `ReplicaSet` controller creates a replacement Pod |
| **Service discovery** | Docker bridge DNS (`apollo-airlines`) | `Service` (`ClusterIP`) + CoreDNS + `EndpointSlice` |
| **Traffic gating** | Docker `healthcheck` updates status only | Failing `readinessProbe` (`/readyz`) removes Pod IP from `EndpointSlice` |
| **Startup ordering** | `depends_on: condition: service_healthy` | No global startup lock; `init-booking-db` Job + readiness retries handle dependencies |

### When Compose remains the right choice

Kubernetes introduces control-plane components, YAML schemas, networking overlays, and operational overhead. Docker Compose remains the better tool when you run on a single host for local inner-loop development (such as Apollo11's Launchpad), ephemeral CI integration tests on one runner, or small single-node tools where brief restart downtime is acceptable. Reach for Kubernetes when workloads need multi-node scheduling, zero-downtime rolling updates, health-gated load balancing, or unified multi-team API governance.

## What Kubernetes does not do

"Self-healing" applies strictly to cluster objects and container processes—not application correctness or lost in-memory state.

| What Kubernetes does | What Kubernetes does NOT do |
|---|---|
| Recreates a deleted or evicted Pod from its template | Does not restore state held only in the lost Pod's RAM or writable container layer |
| Stops routing `Service` traffic to Pods failing `readinessProbe` | Does not guarantee upstream dependencies (or your SQL schema) are healthy or compatible |
| Rolls back a `Deployment` template to a prior `ReplicaSet` | Does not revert database rows written or external API calls made by the broken release |
| Restarts an exited container via `kubelet` | Does not fix the application bug or OOM leak causing the exit |
| Schedules Pods onto healthy worker nodes | Does not build container images from source code (`Dockerfile` builds happen outside the cluster) |

## Lab: inspect the cluster boundary, break reconciliation, and prove recovery

In Ignition, [kind](https://kind.sigs.k8s.io/) simulates a three-node cluster using Docker containers as machines (`stages/ignition/kind-config.yaml`). One host runs three Docker containers, and inside each container `containerd` runs Kubernetes Pods:

### 1. Inspect the multi-node cluster

```bash
docker ps --filter label=io.x-k8s.kind.cluster=apollo11 --format 'table {{.Names}}\t{{.Status}}'
```

Output (excerpt — container uptime varies per run):

```text
NAMES                    STATUS
apollo11-control-plane   Up 12 minutes
apollo11-worker          Up 12 minutes
apollo11-worker2         Up 12 minutes
```

Querying the Kubernetes API treats those three separate nodes as one cluster:

```bash
kubectl get nodes -o wide -L node-role,workload
```

Output (excerpt — versions, IPs, and ages vary per run):

```text
NAME                     STATUS   ROLES           AGE   VERSION   INTERNAL-IP   OS-IMAGE                         KERNEL-VERSION     NODE-ROLE       WORKLOAD
apollo11-control-plane   Ready    control-plane   12m   v1.32.2   172.18.0.2    Debian GNU/Linux 12 (bookworm)   6.8.0-45-generic   control-plane
apollo11-worker          Ready    <none>          11m   v1.32.2   172.18.0.3    Debian GNU/Linux 12 (bookworm)   6.8.0-45-generic   worker          app
apollo11-worker2         Ready    <none>          11m   v1.32.2   172.18.0.4    Debian GNU/Linux 12 (bookworm)   6.8.0-45-generic   worker          app
```

In Launchpad, `docker compose ps` showed containers on one host. Here, `kubectl get nodes` lists the capacity pool onto which the scheduler will place Pods.

### 2. Break: contrast single-host Compose removal with Kubernetes Pod deletion

Run the two halves of the reconciliation boundary side by side:

1. **In Launchpad (`stages/launchpad/`), removing `launchpad-booking-1` stays broken:**

```bash
docker rm -f launchpad-booking-1
curl -i http://localhost:8082/readyz || echo "booking unreachable: Compose has no reconciliation loop"
```

Output (excerpt):

```text
launchpad-booking-1
curl: (7) Failed to connect to localhost port 8082 after 0 ms: Couldn't connect to server
booking unreachable: Compose has no reconciliation loop
```

Recover Launchpad manually with `docker compose up -d --wait booking` and prove `curl --fail http://localhost:8082/readyz` returns `{"status":"ok"}`.

2. **On `kind-apollo11`, bare Pods (`stages/ignition/pod.yaml`) vs. a Deployment (`replicas: 2`):**

Apply Ignition's bare Pod, then contrast it with a controller-managed workload (either Stage 1's `booking` Deployment once applied, or a temporary 2-replica `Deployment` directly on Ignition):

```bash
# Bare Pod: deleting it leaves 0 Pods until you reapply manually
kubectl apply -f stages/ignition/pod.yaml
kubectl wait --for=condition=Ready pod/apollo-shell --timeout=90s
kubectl delete pod apollo-shell --wait=true
kubectl get pod apollo-shell || true
```

Output (excerpt):

```text
pod/apollo-shell created
pod/apollo-shell condition met
pod "apollo-shell" deleted
Error from server (NotFound): pods "apollo-shell" not found
```

Now test a controller-managed `Deployment` (if Stage 1 is already deployed in `apollo-airlines`, target `-n apollo-airlines deployment/booking` on port `8082` `/readyz`; on a bare Ignition cluster, run the temporary 2-replica Deployment below):

```bash
kubectl create deployment booking-probe \
  --image=busybox:1.36.1 \
  --replicas=2 \
  -- sh -c 'mkdir -p /www && printf "Apollo11 Ignition ready\n" > /www/index.html && httpd -f -p 8080 -h /www'
kubectl rollout status deployment/booking-probe --timeout=90s

# Capture one Pod name + UID, then delete that Pod
OLD_POD=$(kubectl get pod -l app=booking-probe -o jsonpath='{.items[0].metadata.name}')
OLD_UID=$(kubectl get pod "${OLD_POD}" -o jsonpath='{.metadata.uid}')
kubectl delete pod "${OLD_POD}" --wait=true
```

### 3. Recover and prove HTTP behavior

Watch the `ReplicaSet` controller replace the deleted Pod automatically with a new name and `metadata.uid`, then prove the recovered workload serves HTTP `200`:

```bash
kubectl rollout status deployment/booking-probe --timeout=90s
kubectl get pods -l app=booking-probe -o custom-columns='NAME:.metadata.name,UID:.metadata.uid,STATUS:.status.phase,NODE:.spec.nodeName'
echo "Deleted UID was: ${OLD_UID}"

kubectl port-forward deployment/booking-probe 18080:8080 >/tmp/pf-why-k8s.log 2>&1 &
PF_PID=$!
sleep 2
curl --fail http://127.0.0.1:18080/
kill "${PF_PID}"
kubectl delete deployment booking-probe
```

*(When Stage 1 is deployed in `apollo-airlines`, deleting one `app=booking` Pod produces the same automatic replacement under `stages/stage1/k8s/apps/booking/booking-dep.yaml`, and `kubectl -n apollo-airlines port-forward svc/booking 18082:8082` + `curl --fail http://127.0.0.1:18082/readyz` returns `{"status":"ok"}`.)*

Output (excerpt — Pod suffixes, UIDs, and node placement vary per run):

```text
deployment "booking-probe" successfully rolled out
NAME                             UID                                    STATUS    NODE
booking-probe-6b7c9d4f5b-8xk2p   a1c9e4f0-221a-4b88-9a01-7e5c3b1209af   Running   apollo11-worker
booking-probe-6b7c9d4f5b-m9q4t   f3d2091b-8c44-4d17-b512-0c8a91e43211   Running   apollo11-worker2
Deleted UID was: 4e8b102c-77d1-4a90-8113-9f2a4c6018de

Apollo11 Ignition ready
deployment.apps "booking-probe" deleted
```

## Common misconceptions

- **"Kubernetes replaces Docker."** Docker builds OCI images and runs containers on a single host. Kubernetes orchestrates Pods across nodes and relies on a container runtime (`containerd` in `kind`) on every node to actually start containers.
- **"`kubectl apply` launches containers synchronously."** `kubectl apply` only persists the object in the API server. Asynchronous components (controllers, scheduler, `kubelet`) reconcile it afterwards.
- **"Self-healing protects application data."** Replacing a Pod creates an empty container filesystem from the image. Persistent storage requires explicit `PersistentVolumeClaim`s (Stage 3).
- **"Putting `restart: always` in Compose equals a Kubernetes Deployment."** Compose `restart: always` only restarts a crashed process on that single host; it never replaces a deleted container (`docker rm -f`), never moves work off a dead machine, and never performs readiness-gated rollouts.

## Check yourself

<details>
<summary>In Launchpad, <code>booking</code> sets <code>restart: always</code> and <code>depends_on: condition: service_healthy</code>. Why can Compose still route traffic to an unhealthy dependency or fail to recover a removed container?</summary>

Docker Compose only evaluates `depends_on` during startup and relies on the local Docker daemon to restart exited processes. Removing a container (`docker rm -f`), losing the host, or having an already-running container fail `/readyz` later does not trigger container recreation or dynamic DNS removal on the `apollo-airlines` bridge network.
</details>

<details>
<summary>Why does Stage 1 split Launchpad's single <code>booking</code> Compose entry into <code>booking-dep.yaml</code>, <code>booking-svc.yaml</code>, <code>apollo-airlines-config</code>, and <code>apollo-airlines-secrets</code>?</summary>

Separating lifecycle (`Deployment`), network identity and load balancing (`Service`), shared non-sensitive settings (`ConfigMap`), and credentials (`Secret`) allows multiple replicas to share configuration and rotate independently without tying Pod IPs or image rollouts to stable service names.
</details>

<details>
<summary>If a bad release of <code>booking</code> corrupts rows in <code>booking-db</code>, does rolling back the Kubernetes Deployment undo those rows?</summary>

No. Rolling back restores the `Deployment`'s Pod template to a previous `ReplicaSet`. It does not undo mutations written to external databases or messages emitted by the bad containers.
</details>

## Next: inside the cluster

Kubernetes achieves continuous reconciliation using several narrowly scoped components rather than one monolithic daemon. [Architecture and the basic flow](./architecture) maps the control-plane and worker-node binaries, defines what each component does and does **not** do, and traces how an object moves from `kubectl apply` to a running container. For deeper background on the reconciliation pattern itself, see [The controller loop](./controller-loop).
