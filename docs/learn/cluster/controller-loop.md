---
title: "The controller loop"
description: "Desired versus observed state, the observe-compare-act loop, why Kubernetes is built from many small controllers, and why they recover from missed events."
---

# The controller loop

*Ignition*

:::info[What you will learn]
- Trace the `Observe -> Diff -> Act` reconciliation cycle in distributed-systems terms without treating Kubernetes as a black box.
- Read `spec`, `status`, `metadata.generation`, and `status.observedGeneration` on a live ReplicaSet or Deployment in `apollo-airlines`.
- Explain why level-triggered Informer caches (`List` + `Watch` via `resourceVersion` + workqueue + periodic resync) recover from missed events, and how `Lease` objects prevent split-brain actions across `kube-controller-manager` replicas.
- Pause `kube-controller-manager` on `kind-apollo11`, prove reconciliation halts, restore it, and verify HTTP recovery.
:::

A bare Pod like `apollo-shell` disappears permanently if deleted because no object in `etcd` declares that it ought to exist. Keeping workloads alive, scaling replicas, maintaining `EndpointSlice` lists, and rolling out versions all rely on a single distributed-systems pattern: **continuous closed-loop reconciliation**.

## Closed-loop reconciliation: observe, diff, act

Every Kubernetes controller runs an endless control loop against `kube-apiserver`:

<FlowStepper
  title="The Kubernetes Reconciliation Control Loop"
  subtitle="Controllers never push directly to nodes—they watch kube-apiserver, diff desired vs. observed state, and act back through the API."
  viewBox="0 0 900 320"
  zones={[
    {id: "api", label: "API State & Store", x: 18, y: 18, width: 250, height: 280, tone: "control"},
    {id: "ctrl", label: "Controller Loop (e.g. ReplicaSet)", x: 300, y: 18, width: 320, height: 280, tone: "worker"},
    {id: "nodes", label: "Cluster Runtime", x: 650, y: 18, width: 232, height: 280, tone: "data"}
  ]}
  nodes={[
    {id: "spec", label: "Desired spec", sublabel: "replicas: 2 in etcd", x: 42, y: 66, width: 202, height: 56, tone: "control"},
    {id: "obs", label: "Observed status", sublabel: "1 Ready Pod in cluster", x: 42, y: 204, width: 202, height: 56, tone: "workload"},
    {id: "cmp", label: "Diff: spec vs. status", sublabel: "Delta = +1 Pod needed", x: 344, y: 66, width: 232, height: 56, tone: "warn"},
    {id: "act", label: "Act via kube-apiserver", sublabel: "POST new Pod (or patch)", x: 344, y: 204, width: 232, height: 56, tone: "control"},
    {id: "world", label: "Scheduler + kubelet", sublabel: "Place & start Pod", x: 676, y: 135, width: 180, height: 58, tone: "data"}
  ]}
  edges={[
    {id: "e1", from: "spec", to: "cmp", label: "Informer Watch"},
    {id: "e2", from: "obs", to: "cmp", label: "Observed state"},
    {id: "e3", from: "cmp", to: "act", label: "Drift detected"},
    {id: "e4", from: "act", to: "world", label: "New Pod bound"},
    {id: "e5", from: "world", to: "obs", label: "Status patched", dashed: true}
  ]}
  steps={[
    {
      badge: "Step 1 · Watch",
      title: "Controller reads desired spec and live observed state",
      description: "Informers stream Watch events from kube-apiserver so the controller holds both desired spec (e.g., replicas: 2) and current observed Pods.",
      activeNodes: ["spec", "obs", "cmp"],
      activeEdges: ["e1", "e2"]
    },
    {
      badge: "Step 2 · Diff",
      title: "Level-triggered diff detects a gap (1 < 2)",
      description: "Instead of relying on what event just fired, the controller compares total desired vs. actual state and finds one Pod missing.",
      activeNodes: ["cmp"],
      activeEdges: ["e3"]
    },
    {
      badge: "Step 3 · Act",
      title: "Controller creates one Pod via kube-apiserver",
      description: "Controllers never SSH into worker nodes or call containerd. It writes one new Pod object back to kube-apiserver.",
      activeNodes: ["cmp", "act"],
      activeEdges: ["e3"]
    },
    {
      badge: "Step 4 · Converge",
      title: "Scheduler and kubelet bring up the replacement Pod",
      description: "kube-scheduler assigns a node and kubelet starts the container, then patches Pod.status back to kube-apiserver.",
      activeNodes: ["act", "world", "obs"],
      activeEdges: ["e4", "e5"]
    },
    {
      badge: "Step 5 · Steady State",
      title: "Observed matches desired—loop keeps watching",
      description: "Next pass computes zero delta and requeues for future Watch/resync events so any future Pod loss is corrected automatically.",
      activeNodes: ["spec", "obs", "cmp"],
      activeEdges: ["e1", "e2"]
    }
  ]}
/>

Three properties define this loop:

1. **Indirect actuation via the API server:** As shown in [Architecture and the basic flow](./architecture), a controller never connects to a node or calls `containerd`. To fix a missing Pod, the controller writes a new Pod object to `kube-apiserver`; `kube-scheduler` and `kubelet` react separately.
2. **Idempotent incremental steps:** Each pass computes the current delta and takes one bounded step toward convergence, then re-observes on the next pass.
3. **Never terminates while the parent object exists:** Reaching `replicas: 2` does not end the loop—it keeps observing indefinitely so any future drift (a Pod deletion, a node failure, a `spec` edit) is corrected automatically.

## `spec` vs. `status` (and `observedGeneration`) on a ReplicaSet

Goal-holding Kubernetes objects pair user intent and controller telemetry in the same resource:

```yaml
# Excerpt from Stage 1 booking ReplicaSet in namespace apollo-airlines
apiVersion: apps/v1
kind: ReplicaSet
metadata:
  name: booking-7f8d9c6b4d
  namespace: apollo-airlines
  generation: 1                # incremented by kube-apiserver when spec changes
spec:                          # desired state: owned by the parent Deployment (or user)
  replicas: 2
  selector:
    matchLabels:
      app: booking
      pod-template-hash: 7f8d9c6b4d
status:                        # observed state: written exclusively by ReplicaSet controller
  observedGeneration: 1        # latest spec generation the controller has processed
  replicas: 2
  fullyLabeledReplicas: 2
  readyReplicas: 1             # only 1 of 2 Pods currently passes /readyz
  availableReplicas: 1
```

<FlowStepper
  title="Reading generation vs. observedGeneration on a ReplicaSet"
  subtitle="Separate intent changes (metadata.generation) from controller progress (status.observedGeneration)."
  viewBox="0 0 900 280"
  nodes={[
    {id: "user", label: "User / Deployment", sublabel: "Writes spec (generation++)", x: 24, y: 110, width: 204, height: 58, tone: "edge"},
    {id: "obj", label: "ReplicaSet in etcd", sublabel: "spec + status.observedGen", x: 320, y: 110, width: 224, height: 58, tone: "control"},
    {id: "rc", label: "ReplicaSet Controller", sublabel: "Lists/Watches Pods + diffs", x: 642, y: 46, width: 234, height: 58, tone: "workload"},
    {id: "api", label: "kube-apiserver", sublabel: "Creates/deletes Pods", x: 642, y: 176, width: 234, height: 58, tone: "data"}
  ]}
  edges={[
    {id: "e1", from: "user", to: "obj", label: "Edit spec"},
    {id: "e2", from: "obj", to: "rc", label: "Watch event"},
    {id: "e3", from: "rc", to: "api", label: "Reconcile Pods"},
    {id: "e4", from: "rc", to: "obj", label: "Patch status + observedGen", dashed: true}
  ]}
  steps={[
    {
      badge: "Step 1 · Edit Intent",
      title: "Writing spec increments metadata.generation",
      description: "Scaling replicas or changing template increments metadata.generation on the ReplicaSet stored in etcd.",
      activeNodes: ["user", "obj"],
      activeEdges: ["e1"]
    },
    {
      badge: "Step 2 · Observe & Diff",
      title: "ReplicaSet controller sees generation > observedGeneration",
      description: "If observedGeneration < generation, the controller hasn't processed the new edit yet. It lists/watches matching Pods and computes the delta.",
      activeNodes: ["obj", "rc"],
      activeEdges: ["e2"]
    },
    {
      badge: "Step 3 · Act & Stamp",
      title: "Controller creates/deletes Pods and updates observedGeneration",
      description: "Once the controller reconciles against kube-apiserver, it writes status.observedGeneration = metadata.generation.",
      activeNodes: ["rc", "api", "obj"],
      activeEdges: ["e3", "e4"]
    }
  ]}
/>

- **`spec`:** Desired state authored by you or an upstream controller (`Deployment`).
- **`status`:** Observed state reported by the owning controller.
- **`metadata.generation` vs. `status.observedGeneration`:** If `observedGeneration < generation`, the controller has not yet processed your latest `spec` edit. If `observedGeneration == generation` but `status.readyReplicas < spec.replicas`, the controller processed your spec and created the Pod(s), and something downstream (scheduling, image pull, or `/readyz`) is blocking readiness.

## Level-triggered vs. edge-triggered control (and Informer watches)

Distributed controllers can react to changes in two ways:

- **Edge-triggered:** React strictly to change events (*"PodDeleted event arrived → create 1 Pod"*). If the controller process crashes, restarts, or drops its network socket while the event fires, that work is permanently lost.
- **Level-triggered:** Compute action from current state (*"Observed 1 matching Pod, desired 2 → create 1 Pod"*). Even if events were missed during downtime, the next state inspection sees the exact gap.

<FlowStepper
  title="Level-Triggered Safety: Recovering Missed Events After Controller Restart"
  subtitle="Even if the ReplicaSet controller crashes for 15 seconds while a Pod is deleted, List + Watch from resourceVersion restores desired replicas."
  viewBox="0 0 900 280"
  nodes={[
    {id: "api", label: "kube-apiserver (etcd)", sublabel: "booking Pod deleted (1 < 2)", x: 30, y: 110, width: 224, height: 58, tone: "danger"},
    {id: "list", label: "Reflector: LIST + Watch", sublabel: "resourceVersion=4102", x: 332, y: 110, width: 226, height: 58, tone: "control"},
    {id: "wq", label: "Workqueue Diff", sublabel: "Want 2, have 1 -> POST Pod", x: 636, y: 110, width: 238, height: 58, tone: "data"}
  ]}
  edges={[
    {id: "e1", from: "api", to: "list", label: "Full LIST on boot"},
    {id: "e2", from: "list", to: "wq", label: "Compare state"}
  ]}
  steps={[
    {
      badge: "Step 1 · Missed Event",
      title: "Controller is offline 15s while a booking Pod is deleted",
      description: "An edge-triggered system would lose that delete notification permanently. Matching Pods drop from 2 to 1 in etcd.",
      activeNodes: ["api"],
      activeEdges: []
    },
    {
      badge: "Step 2 · List & Watch",
      title: "On restart, Informer performs LIST at resourceVersion=4102",
      description: "The Reflector fetches a consistent snapshot of all ReplicaSets and Pods, then opens an HTTPS Watch from resourceVersion=4102 forward.",
      activeNodes: ["api", "list"],
      activeEdges: ["e1"]
    },
    {
      badge: "Step 3 · Level Diff",
      title: "Workqueue sees 1 < 2 and creates replacement Pod",
      description: "Because reconciliation inspects current state rather than relying on past events, it immediately creates 1 replacement Pod.",
      activeNodes: ["list", "wq"],
      activeEdges: ["e2"]
    }
  ]}
/>

Inside `kube-controller-manager`, controllers achieve both low latency and level-triggered safety using the **Informer** pattern:

1. **Reflector (`List` + `Watch`):** On startup, the controller lists all relevant objects at a consistent `etcd` `resourceVersion`, then opens a long-lived HTTPS Watch stream from that `resourceVersion` forward (never polling `etcd` every second).
2. **Thread-safe local cache:** Incoming Watch events update an in-memory cache so controllers read state locally without hammering `kube-apiserver`.
3. **Deduplicating Workqueue:** Events enqueue only object keys (`apollo-airlines/booking-7f8d9c6b4d`), not full payloads. Multiple rapid events coalesce into one reconciliation pass that reads current state from the cache.
4. **Periodic resync:** Every resync interval, the Informer re-enqueues cached keys as a safety net against subtle state drift.

## Composing controllers and leader election

Complex behavior emerges by chaining single-purpose controllers, where one controller's output object is the next controller's input:

<LayerStack
  title="Layered Control Hierarchy: Deployment → ReplicaSet → Pod → Node → Container"
  subtitle="Each controller manages only its immediate boundary—Deployment doesn't pick nodes, and kubelet doesn't know Deployments exist."
  direction="top-down"
  layers={[
    {
      id: "dep",
      name: "1. Deployment Controller",
      badge: "apps/v1",
      sublabel: "Creates, scales, and retains ReplicaSet revisions",
      tone: "control",
      detail: "Manages rollout templates and pod-template-hash ReplicaSets; never creates Pods or picks worker nodes."
    },
    {
      id: "rs",
      name: "2. ReplicaSet Controller",
      badge: "apps/v1",
      sublabel: "Maintains N Pod objects (spec.nodeName empty)",
      tone: "workload",
      detail: "Watches matching labels and creates/deletes Pod records in kube-apiserver; never schedules Pods onto nodes."
    },
    {
      id: "sch",
      name: "3. kube-scheduler",
      badge: "Placement",
      sublabel: "Writes spec.nodeName on unscheduled Pods",
      tone: "edge",
      detail: "Filters taints, resources, and spread constraints to bind each Pod to a healthy worker node."
    },
    {
      id: "kub",
      name: "4. kubelet + containerd (CRI/CNI)",
      badge: "Node Runtime",
      sublabel: "Starts Pod sandbox + containers on worker",
      tone: "data",
      detail: "Watches Pods bound to its node, sets up kindnet IP + volumes, starts containers, and patches Pod.status."
    }
  ]}
/>

Each loop is isolated: `kubelet` does not know Deployments exist, and the Deployment controller never picks worker nodes. Most built-in cluster controllers run inside a single binary, `kube-controller-manager`:

| Built-in controller | Reconciled goal | API writes performed |
|---|---|---|
| **ReplicaSet** | Maintain N Pods matching `selector` | Creates or deletes `Pod`s; updates `ReplicaSet.status` |
| **Deployment** | Progress template revisions safely | Creates, scales, and retains `ReplicaSet`s |
| **StatefulSet** | Ordered Pods with stable ordinal identities and PVCs | Creates/deletes Pods and PVCs sequentially (Stage 3) |
| **DaemonSet** | One Pod per eligible node | Creates node-pinned Pods (e.g., `kindnet`, `kube-proxy`) |
| **Job / CronJob** | Complete N successful runs (or on cron schedule) | Creates `Pod`s until `completions` satisfied |
| **EndpointSlice** | Mirror ready Pod IPs behind each `Service` | Updates `EndpointSlice` addresses as `Ready` changes (Stage 1) |
| **Node lifecycle** | Detect unresponsive nodes | Marks nodes `NotReady` and evicts Pods after grace timeout |
| **Garbage collector** | Remove orphaned dependents | Deletes child objects once `ownerReferences` target vanishes |

### Leader election via `Lease` objects

Multi-node production clusters run multiple `kube-controller-manager` (and `kube-scheduler`) replicas for high availability. If three controller managers acted simultaneously, a single missing Pod would trigger three duplicate replacements. Kubernetes prevents split-brain writes using **`Lease` objects in `kube-system`**: only the replica currently holding the active `kube-controller-manager` Lease runs the reconciliation loops; standby replicas wait and take over if the leader fails to renew its Lease before `leaseDurationSeconds` expires.

## What reconciliation does not guarantee

| What a controller loop does | What it does NOT do |
|---|---|
| Replaces a deleted or evicted Pod from its template | Does **not** recover ephemeral memory or writable-layer files from the lost Pod |
| Keeps `spec.replicas` Pods running | Does **not** verify business logic correctness beyond configured probes |
| Retries failed reconciliations indefinitely | Does **not** fix invalid image tags, missing Secrets, or insufficient cluster CPU/RAM |
| Recovers missed Watch events after restart | Does **not** undo side effects written to databases while a broken version ran |

## Five diagnostic questions for any Kubernetes resource

Whenever you encounter a new Kubernetes resource (in Ignition, Stage 1 Services, Stage 3 StatefulSets, or Stage 7 HPAs), answer these five questions:

1. **What problem does it solve?** (e.g., keeping N identical stateless Pods alive.)
2. **Where is the desired state declared?** (e.g., `spec.replicas` and `spec.template`.)
3. **Which controller watches it?** (e.g., the ReplicaSet controller inside `kube-controller-manager`.)
4. **What API objects does that controller create or mutate?** (e.g., creates/deletes `Pod` objects and writes `ReplicaSet.status`.)
5. **What behavioral proof confirms success—and what boundary remains?** (e.g., `kubectl port-forward` + `curl` returns `200`, noting container memory is still ephemeral.)

## Lab: pause `kube-controller-manager` and prove level-triggered recovery

On `kind-apollo11`, pause `kube-controller-manager` by moving its static-Pod manifest out of `/etc/kubernetes/manifests`, delete a Pod while no controller is watching, and prove that restoring the controller reconciles purely from current cluster state.

:::caution
Moving `/etc/kubernetes/manifests/kube-controller-manager.yaml` halts all built-in cluster controllers temporarily. Run this drill only on your local `kind` practice cluster, and restore the file at the end.
:::

1. **Inspect leader election `Lease`s and launch an `apollo-web` Deployment (`busybox:1.36.1` HTTP server):**

```bash
kubectl -n kube-system get leases
```

Output (excerpt — holder name and ages vary per run):

```text
NAME                                         HOLDER                                            AGE
apiserver-7x4n2p9q8v...                      apiserver-7x4n2p9q8v...                           25m
kube-controller-manager                      apollo11-control-plane_8e4f1a29-3c10-4b88...      25m
kube-scheduler                               apollo11-control-plane_19a2d5c4-7f02-4a11...      25m
```

Create a two-replica `apollo-web` Deployment running the same BusyBox HTTP server used in Ignition:

```bash
kubectl apply -f - <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: apollo-web
spec:
  replicas: 2
  selector:
    matchLabels:
      app: apollo-web
  template:
    metadata:
      labels:
        app: apollo-web
    spec:
      containers:
        - name: apollo-web
          image: busybox:1.36.1
          imagePullPolicy: IfNotPresent
          command: ["sh", "-c", "mkdir -p /www && printf 'Apollo11 loop ok\n' > /www/index.html && exec httpd -f -p 8080 -h /www"]
          ports:
            - containerPort: 8080
YAML
kubectl rollout status deployment/apollo-web
kubectl get pods -l app=apollo-web
```

Output (excerpt):

```text
deployment.apps/apollo-web created
deployment "apollo-web" successfully rolled out
NAME                          READY   STATUS    RESTARTS   AGE
apollo-web-6b9d8f4c7d-9k2mx   1/1     Running   0          7s
apollo-web-6b9d8f4c7d-p4v8z   1/1     Running   0          7s
```

2. **Stop `kube-controller-manager` and delete both Pods while it is down:**

```bash
docker exec apollo11-control-plane mv /etc/kubernetes/manifests/kube-controller-manager.yaml /tmp/
sleep 12
kubectl -n kube-system get pods | grep controller-manager || echo "controller-manager stopped"
kubectl delete pod -l app=apollo-web --wait=true
kubectl get rs,pods -l app=apollo-web
```

Output (excerpt):

```text
controller-manager stopped
pod "apollo-web-6b9d8f4c7d-9k2mx" deleted
pod "apollo-web-6b9d8f4c7d-p4v8z" deleted
NAME                                    DESIRED   CURRENT   READY   AGE
replicaset.apps/apollo-web-6b9d8f4c7d   2         2         2       45s

No resources found in default namespace.
```

Look closely at that `ReplicaSet` line: `DESIRED 2`, yet `CURRENT 2` is stale because `kube-controller-manager` is down and nobody is reconciling `ReplicaSet.status` or creating new Pods.

3. **Restore `kube-controller-manager` and prove level-triggered recovery + HTTP behavior:**

```bash
docker exec apollo11-control-plane mv /tmp/kube-controller-manager.yaml /etc/kubernetes/manifests/
kubectl -n kube-system wait --for=condition=Ready pod/kube-controller-manager-apollo11-control-plane --timeout=60s
kubectl rollout status deployment/apollo-web --timeout=60s
kubectl get rs,pods -l app=apollo-web
kubectl exec deployment/apollo-web -- wget -qO- http://127.0.0.1:8080/
kubectl delete deployment apollo-web
```

Output (excerpt — Pod suffixes vary per run):

```text
pod/kube-controller-manager-apollo11-control-plane condition met
deployment "apollo-web" successfully rolled out
NAME                                    DESIRED   CURRENT   READY   AGE
replicaset.apps/apollo-web-6b9d8f4c7d   2         2         2       95s

NAME                          READY   STATUS    RESTARTS   AGE
apollo-web-6b9d8f4c7d-f7n2q   1/1     Running   0          10s
apollo-web-6b9d8f4c7d-m3x9r   1/1     Running   0          10s

Apollo11 loop ok
deployment.apps "apollo-web" deleted
```

No missed `DELETE` event was replayed. On startup, the ReplicaSet controller listed current state from `kube-apiserver`, compared `0` observed Pods against `spec.replicas: 2`, and created two new Pods whose HTTP server responded `Apollo11 loop ok`.

## Common misconceptions

- **"Controllers run once at `kubectl apply` time."** Every controller runs continuously for as long as its target resource exists in `etcd`.
- **"If a controller misses a delete event, the cluster stays out of sync forever."** Controllers are level-triggered and build an Informer cache via `List` + `Watch` + periodic resync, so they detect the state discrepancy on restart.
- **"Controllers start containers directly."** Controllers only write API objects (`Pod`s, `ReplicaSet`s, `status`). `kube-scheduler` assigns nodes and `kubelet` calls `containerd`.
- **"Multiple `kube-controller-manager` replicas double-create Pods."** Leader election via `Lease` objects in `kube-system` ensures only one replica actively reconciles at a time.

## Check yourself

<details>
<summary>What two components of the Informer loop allow a controller to both react immediately and recover if its process crashes?</summary>

A `List` + `Watch` stream anchored on `etcd`'s `resourceVersion` gives real-time event delivery into a local cache and deduplicating workqueue without polling, while re-listing on startup plus periodic resync ensures level-triggered recovery from any missed events.
</details>

<details>
<summary>In Stage 1's <code>apollo-airlines</code> namespace, <code>metadata.generation</code> equals <code>status.observedGeneration</code> on the <code>booking</code> ReplicaSet, yet <code>status.readyReplicas</code> is <code>1</code> out of <code>spec.replicas: 2</code>. What does that indicate?</summary>

The controller already observed the latest `spec` and acted on it, so the loop itself is not stuck before processing. One of the two Pods is blocked downstream (unscheduled, image pulling, crashing, or failing `/readyz`). Inspect `kubectl get pods -n apollo-airlines -l app=booking` and `kubectl describe pod`.
</details>

<details>
<summary>Why does <code>kube-system</code> contain <code>Lease</code> objects for <code>kube-controller-manager</code> and <code>kube-scheduler</code>?</summary>

To coordinate leader election across multiple control-plane replicas so only one active leader reconciles objects or binds Pods at any given moment.
</details>

## Where this leads

The first concrete controller you will examine is the one responsible for keeping `N` identical Pods alive. [ReplicaSets: keeping N Pods alive](./replicasets) inspects how `selector`, `template`, and `ownerReferences` operate, followed by [Deployments: changing versions safely](./deployments) for versioned rollouts.
