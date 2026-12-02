---
title: "Pods: more than a container"
description: "What a Pod is, how it differs from a container, what its containers share, how a Pod moves through its life, and what happens when a container in it crashes."
---

# Pods: more than a container

*Ignition*

:::info[What you will learn]
- Explain how the `pause` sandbox container shares network, IPC, and UTS namespaces across a Pod's containers while isolating mount namespaces, PID namespaces, and cgroups.
- Read `stages/ignition/pod.yaml` (`apollo-shell`) line by line and generate an equivalent manifest with `kubectl run --dry-run=client -o yaml` and `kubectl explain`.
- Interpret Pod phases, conditions (`PodScheduled`, `Initialized`, `ContainersReady`, `Ready`), container states (`Waiting`, `Running`, `Terminated`), and `imagePullPolicy` rules.
- Execute a four-path lab on `apollo-shell` comparing in-place container crash recovery (same UID), `ImagePullBackOff`, and bare Pod deletion (stays `NotFound`).
:::

Kubernetes never schedules or runs a bare container directly. The atomic unit that `kube-scheduler` places onto a node and `kubelet` supervises is a **Pod**: one or more co-located containers wrapped in a shared execution boundary. Every higher-level workload object (`ReplicaSet`, `Deployment`, `Job`, `StatefulSet`, `DaemonSet`) manages Pods.

## Why Kubernetes schedules Pods instead of bare containers

On a single Docker host in Launchpad, each container received its own isolated network interface, IP address, filesystem, and process tree. Sometimes, however, an application process needs a tight companion—for example, a log collector tailing files written by the main binary, or a local proxy terminating TLS on `localhost`—that must always land on the same node, start/stop in lockstep, and share one network identity.

A **Pod** solves that by creating a shared kernel sandbox before any application container starts:

<LayerStack
  title="Inside a Kubernetes Pod: Sandbox Isolation & Shared Namespaces"
  subtitle="containerd starts the tiny pause container first to hold the Pod's IP and network namespace open across container restarts."
  direction="top-down"
  layers={[
    {
      id: "node",
      name: "Worker Node (apollo11-worker)",
      badge: "Host",
      sublabel: "Scheduled atomically by kube-scheduler",
      tone: "control",
      detail: "All containers inside the same Pod always co-locate on the exact same worker node."
    },
    {
      id: "pause",
      name: "pause Sandbox Container",
      badge: "10.244.1.x",
      sublabel: "Owns shared netns (IP/ports/localhost), IPC, and UTS",
      tone: "edge",
      detail: "Holds the Pod's IP address and loopback interface open—so crashing app containers keep the same IP when kubelet restarts them."
    },
    {
      id: "ctrs",
      name: "App & Optional Sidecar Containers",
      badge: "Isolated rootfs",
      sublabel: "Own mount ns · own PID ns · own cgroup limits",
      tone: "workload",
      items: ["app container (shell)", "optional sidecar (127.0.0.1:<port>)"],
      detail: "Join pause's network/IPC/UTS namespaces (talking over localhost and forbidden from binding the same port) while keeping isolated filesystems and cgroups."
    },
    {
      id: "vol",
      name: "Shared Pod Volumes (e.g. emptyDir)",
      badge: "Pod-scoped",
      sublabel: "Mounted into app + sidecar",
      tone: "data",
      detail: "Survives in-place container restarts inside the same Pod UID, and vanishes when the Pod object is deleted."
    }
  ]}
/>

When `kubelet` asks `containerd` to start a Pod:

1. `containerd` first creates a tiny **`pause` (sandbox) container** whose sole job is to hold open the Pod's **network namespace** (assigned one IP from `10.244.0.0/16` by `kindnet`), **IPC namespace**, and **UTS (hostname) namespace**.
2. Each application or sidecar container joins those shared namespaces, while keeping its own **mount namespace** (image filesystem + explicit `volumeMounts`), **PID namespace** (unless `shareProcessNamespace: true` is set), and **cgroup** CPU/memory limits.
3. Because the `pause` container owns the network namespace, the Pod's IP address and open `localhost` namespace survive even if an application container crashes and restarts.

| Property | Standalone container | Kubernetes Pod |
|---|---|---|
| **Scope** | One isolated process tree | One or more co-scheduled containers (`containers` + `initContainers`) |
| **Network identity** | Per-container | **Shared across all containers in the Pod** (one IP, shared port space, `localhost`) |
| **Filesystem** | Single container rootfs | Separate rootfs per container; files shared only via declared `volumes` |
| **Scheduled unit** | Never scheduled independently by Kubernetes | Placed atomically onto one node by `kube-scheduler` |
| **Failure unit** | Process restarted by runtime | Containers restart in place; deleted/evicted Pod is replaced only if owned by a controller |

### Co-locating containers vs. separate Pods

Only place two containers in the same Pod when they are tightly coupled and must scale 1-to-1 on the same machine:

<ComparisonView
  title="When to Share One Pod vs. Separate Pods"
  subtitle="Only bundle containers into the same Pod when they have strict 1:1 coupling on the same node."
  left={{
    title: "Same Pod (1:1 Coupling)",
    badge: "Valid Multi-Container",
    tone: "data",
    summary: "App container paired with tight lifecycle helpers that must scale and share localhost/volumes 1:1.",
    points: [
      {label: "Init containers", value: "Run sequentially to exit 0 before app containers start"},
      {label: "Sidecars", value: "Log shipper or local TLS proxy sharing localhost / emptyDir"},
      {label: "Scaling unit", value: "Always scales and schedules together atomically"}
    ],
    verdict: "Use for init helpers and 1:1 sidecars only"
  }}
  right={{
    title: "Separate Pods (Independent Lifecycle)",
    badge: "Apollo Service Model",
    tone: "control",
    summary: "booking (replicas: 2) and booking-db (replicas: 1) run in distinct Pods connected via booking-db:5432.",
    points: [
      {label: "Independent scale", value: "Scale booking horizontally without duplicating Postgres"},
      {label: "Independent upgrades", value: "Roll booking images without restarting booking-db"},
      {label: "Placement", value: "Scheduler can place app Pods on separate workers"}
    ],
    verdict: "Always keep apps and databases in separate Pods"
  }}
/>

In Apollo11 Stage 1, `booking` (`replicas: 2`) and `booking-db` (`replicas: 1`) run as **separate Pods** connected via `booking-db:5432`. Bundling them in one Pod would prevent independent scaling, upgrades, and restarts. Multi-container Pods are reserved for **init containers** (run sequentially to completion before app containers start) and **sidecars** (helpers extending a single Pod instance).

## Anatomy of `stages/ignition/pod.yaml` (and generating one with `kubectl run`)

Here is Ignition's actual Pod manifest (`stages/ignition/pod.yaml`), verbatim:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: apollo-shell
  labels:
    app: shell
    stage: ignition
spec:
  restartPolicy: Always
  containers:
    - name: shell
      image: busybox:1.36.1
      imagePullPolicy: IfNotPresent
      command:
        - sh
        - -c
        - |
          mkdir -p /www
          printf 'Apollo11 Ignition ready\n' > /www/index.html
          echo 'ignition HTTP server started'
          httpd -f -p 8080 -h /www &
          server_pid=$!
          wait "${server_pid}"
      ports:
        - name: http
          containerPort: 8080
          protocol: TCP
```

You do not have to memorize this YAML from scratch. Scaffold a starting Pod manifest with `--dry-run=client -o yaml` and inspect nested fields with `kubectl explain`:

```bash
kubectl run apollo-shell \
  --image=busybox:1.36.1 \
  --restart=Always \
  --labels=app=shell,stage=ignition \
  --port=8080 \
  --dry-run=client -o yaml
```

Output (excerpt):

```yaml
apiVersion: v1
kind: Pod
metadata:
  labels:
    app: shell
    stage: ignition
  name: apollo-shell
spec:
  containers:
  - image: busybox:1.36.1
    name: shell
    ports:
    - containerPort: 8080
    resources: {}
  dnsPolicy: ClusterFirst
  restartPolicy: Always
```

Check exact field behavior—such as `imagePullPolicy` or `terminationGracePeriodSeconds`—against the cluster's schema:

```bash
kubectl explain pod.spec.containers.imagePullPolicy
```

Output (excerpt):

```text
FIELD: imagePullPolicy <string>

DESCRIPTION:
    Image pull policy. One of Always, Never, IfNotPresent. Defaults to Always
    if :latest tag is specified, or IfNotPresent otherwise. ...
```

That default matters in `kind`: pinning an explicit tag (`busybox:1.36.1`) defaults to `IfNotPresent`, while `:latest` defaults to `Always`—which is why Stage 1 manifests (`apollo11/booking:latest` loaded locally into `kind`) explicitly set `imagePullPolicy: IfNotPresent` so `kubelet` does not try to pull local-only images from Docker Hub.

## Pod phases, conditions, and container states

A Pod's `status` reports three layers of detail:

<FlowStepper
  title="Kubernetes Pod Phase Lifecycle (status.phase)"
  subtitle="See how a Pod transitions from etcd admission through scheduling, execution, completion, or node loss."
  viewBox="0 0 900 320"
  nodes={[
    {id: "pending", label: "Pending", sublabel: "etcd · scheduling / pulling", x: 30, y: 126, width: 176, height: 58, tone: "warn"},
    {id: "running", label: "Running", sublabel: "Bound + container started", x: 294, y: 126, width: 186, height: 58, tone: "workload"},
    {id: "succeeded", label: "Succeeded", sublabel: "All exited 0 (Jobs)", x: 604, y: 36, width: 224, height: 54, tone: "data"},
    {id: "failed", label: "Failed", sublabel: "Non-zero exit / unrecoverable", x: 604, y: 126, width: 224, height: 54, tone: "danger"},
    {id: "unknown", label: "Unknown", sublabel: "Node heartbeat lost", x: 604, y: 218, width: 224, height: 54, tone: "control"}
  ]}
  edges={[
    {id: "e1", from: "pending", to: "running", label: "Scheduled + started"},
    {id: "e2", from: "running", to: "succeeded", label: "Exit 0 (Never/OnFailure)"},
    {id: "e3", from: "running", to: "failed", label: "Exit != 0 (no restart)"},
    {id: "e4", from: "pending", to: "failed", label: "Init / pull error", dashed: true},
    {id: "e5", from: "running", to: "unknown", label: "Kubelet unreachable", dashed: true}
  ]}
  steps={[
    {
      badge: "Phase 1 · Pending",
      title: "Pod accepted by kube-apiserver, waiting for node or image",
      description: "While kube-scheduler places the Pod or kubelet pulls images / waits for PVCs, status.phase remains Pending.",
      activeNodes: ["pending"],
      activeEdges: []
    },
    {
      badge: "Phase 2 · Running",
      title: "Bound to a worker node with at least one container started",
      description: "Note the trap: phase stays Running even while a container loops in CrashLoopBackOff or fails readiness (0/1 Ready). Always check conditions and Ready!",
      activeNodes: ["pending", "running"],
      activeEdges: ["e1"]
    },
    {
      badge: "Phase 3 · Succeeded",
      title: "All containers exited 0 (typical for Stage 1 seed Jobs)",
      description: "With restartPolicy: Never or OnFailure, a clean exit 0 transitions the Pod to Succeeded so Kubernetes stops scheduling restarts.",
      activeNodes: ["running", "succeeded"],
      activeEdges: ["e2"]
    },
    {
      badge: "Phase 4 · Failed",
      title: "Container terminated non-zero with no further restarts",
      description: "Occurs when restartPolicy: Never fails or an init/admission error cannot recover.",
      activeNodes: ["pending", "running", "failed"],
      activeEdges: ["e3", "e4"]
    },
    {
      badge: "Phase 5 · Unknown",
      title: "Control plane lost heartbeat from the worker kubelet",
      description: "If a worker node partitions or crashes, kube-controller-manager marks the Pod's state Unknown until node lease recovery or eviction.",
      activeNodes: ["running", "unknown"],
      activeEdges: ["e5"]
    }
  ]}
/>

| `status.phase` | Meaning |
|---|---|
| `Pending` | Accepted by `kube-apiserver`, waiting for scheduling, image pull, or volume attachment. |
| `Running` | Bound to a node and at least one container is running, starting, or restarting. |
| `Succeeded` | All containers exited `0` and `restartPolicy` prevents restart (typical for `Job` Pods). |
| `Failed` | All containers terminated and at least one exited non-zero without restart. |
| `Unknown` | Control plane lost communication with the node's `kubelet`. |

Because `phase: Running` can still mean a container is crashing every 20 seconds, always inspect **conditions** and **containerStatuses**:

<TimelineViz
  title="Pod Condition Progression (From Scheduling to Endpoint Eligibility)"
  subtitle="A Pod in phase Running is not routable until all four status conditions become True."
  stages={[
    {
      id: "c1",
      time: "1. PodScheduled",
      title: "kube-scheduler binds spec.nodeName",
      badge: "Scheduler",
      tone: "control",
      description: "Pod transitions from unscheduled Pending to assigned to a worker node.",
      metrics: [{label: "Readiness", value: "25%", percent: 25, tone: "control"}]
    },
    {
      id: "c2",
      time: "2. Initialized",
      title: "All initContainers exited 0",
      badge: "Init",
      tone: "edge",
      description: "Wait/init checks (e.g., Stage 3 wait-for-booking-db) finished before main containers start.",
      metrics: [{label: "Readiness", value: "50%", percent: 50, tone: "edge"}]
    },
    {
      id: "c3",
      time: "3. ContainersReady",
      title: "Every container passes its readinessProbe",
      badge: "Probes",
      tone: "workload",
      description: "kubelet verifies every container inside the Pod is healthy and ready to handle work.",
      metrics: [{label: "Readiness", value: "75%", percent: 75, tone: "workload"}]
    },
    {
      id: "c4",
      time: "4. Ready",
      title: "Pod IP is eligible for Service EndpointSlice",
      badge: "Traffic Live",
      tone: "data",
      description: "EndpointSlice controller marks conditions.ready=true so kube-proxy and Envoy Gateway route traffic here.",
      metrics: [{label: "Readiness", value: "100% Ready", percent: 100, tone: "data"}]
    }
  ]}
/>

Each container in `status.containerStatuses` is in one of three states:
- **`Waiting`:** Not yet executing; `reason` identifies the blocker (`ContainerCreating`, `ImagePullBackOff`, `CreateContainerConfigError`, `CrashLoopBackOff`).
- **`Running`:** Process executing under `containerd` (`startedAt` recorded).
- **`Terminated`:** Process exited (`exitCode`, `signal`, and `reason` such as `Completed`, `Error`, or `OOMKilled`).

## What survives a container restart (and what does not)

The `kubelet` monitors every container inside Pods bound to its node. When a container exits, `spec.restartPolicy` controls what happens next:

| `restartPolicy` | Behavior on container exit | Typical workload |
|---|---|---|
| `Always` (default) | Restart container regardless of exit code (`0` or non-zero) | Long-running services (`apollo-shell`, `booking`) |
| `OnFailure` | Restart only when exit code is non-zero | Batch `Job`s (`stages/stage1/k8s/jobs/init-booking-db.yaml` uses `Never`) |
| `Never` | Never restart container inside this Pod | One-shot tasks where `Job` replaces failed Pods |

Repeated crashes trigger **exponential backoff** (`10s` → `20s` → `40s` → `80s` → `160s` → capped at `300s` / 5 minutes). During that wait timer, `kubectl get pods` displays `STATUS: CrashLoopBackOff`.

When a container stops gracefully (for example, during Pod deletion), `kubelet` sends `SIGTERM` to PID 1 inside the container, waits up to `spec.terminationGracePeriodSeconds` (default `30s`), and sends `SIGKILL` if the process has not exited.

<TimelineViz
  title="CrashLoopBackOff: Exponential Restart Backoff Inside the Same Pod"
  subtitle="When a container keeps exiting non-zero, kubelet restarts it in place (same UID & IP) with an exponential delay capped at 5 minutes."
  stages={[
    {
      id: "r0",
      time: "Exit #1",
      title: "Container exits (e.g. code 137 / error) -> immediate restart",
      badge: "restartCount: 1",
      tone: "warn",
      description: "kubelet detects the exit and immediately starts a fresh container inside the exact same Pod UID and network sandbox.",
      metrics: [{label: "Wait delay", value: "0s", percent: 5, tone: "warn"}]
    },
    {
      id: "r1",
      time: "Exit #2",
      title: "Immediate crash again -> CrashLoopBackOff (10s wait)",
      badge: "restartCount: 2",
      tone: "danger",
      description: "STATUS changes to CrashLoopBackOff while kubelet waits 10s before attempting the next restart.",
      metrics: [{label: "Wait delay", value: "10s", percent: 15, tone: "danger"}]
    },
    {
      id: "r2",
      time: "Exit #3–#5",
      title: "Repeated failures double backoff: 20s -> 40s -> 80s -> 160s",
      badge: "Backing off",
      tone: "danger",
      description: "Prevents crashing containers from burning 100% node CPU in tight restart loops; read logs with kubectl logs --previous.",
      metrics: [{label: "Wait delay", value: "20s–160s", percent: 55, tone: "danger"}]
    },
    {
      id: "r3",
      time: "Cap (5m)",
      title: "Backoff caps at 300s (5 minutes) until fixed or deleted",
      badge: "Max 300s",
      tone: "control",
      description: "Once a container stays Running past the stability window, the backoff timer resets.",
      metrics: [{label: "Wait delay", value: "300s cap", percent: 100, tone: "control"}]
    }
  ]}
/>

A restart replaces **only the container process**, not the Pod object:

| Artifact | Survives container restart? | Notes |
|---|---|---|
| `metadata.name`, `metadata.uid`, `status.podIP` | **Yes** | Pod object and `pause` sandbox remain intact |
| Pod-scoped volumes (`emptyDir`) | **Yes** | Mounted directory belongs to the Pod lifecycle |
| Container writable rootfs layer (`/www/index.html`) | **No** | Recreated fresh from image layers and startup command |
| Process memory and PIDs | **No** | New process starts inside a fresh container instance |
| Previous container stdout/stderr | **Yes (1 prior copy)** | Readable via `kubectl logs <pod> --previous` |

## Why a deleted bare Pod never returns

<ComparisonView
  title="What Happens When a Bare Pod vs. Controller-Owned Pod Is Deleted"
  subtitle="kubelet only restarts containers inside existing Pods—recreating a deleted Pod requires metadata.ownerReferences."
  left={{
    title: "Bare Pod (apollo-shell)",
    badge: "ownerReferences: none",
    tone: "danger",
    summary: "Deleted from etcd permanently—stays NotFound until you manually reapply.",
    points: [
      {label: "Who watches it?", value: "No controller watches bare Pods"},
      {label: "After kubectl delete pod", value: "Removed from etcd; stays NotFound forever"},
      {label: "Recovery", value: "Manual kubectl apply (new Pod UID)"}
    ],
    verdict: "Never use bare Pods for services that must survive eviction or deletion"
  }}
  right={{
    title: "Controller-Owned Pod (ReplicaSet / Deployment)",
    badge: "ownerReferences: ReplicaSet",
    tone: "data",
    summary: "ReplicaSet controller detects observed < desired and immediately creates a replacement Pod.",
    points: [
      {label: "Who watches it?", value: "ReplicaSet controller in kube-controller-manager"},
      {label: "After kubectl delete pod", value: "New Pod created automatically (new name, UID, IP)"},
      {label: "Traffic continuity", value: "Service EndpointSlice routes to the new Ready IP"}
    ],
    verdict: "Standard pattern for all Apollo11 Stage 1+ workloads"
  }}
/>

`kubelet` only reconciles containers inside Pods that currently exist in `kube-apiserver` and have `spec.nodeName` equal to that node.

| What `kubelet` does | What `kubelet` does NOT do |
|---|---|
| Restarts crashed containers inside an existing Pod per `restartPolicy` | Does **not** recreate a Pod after `kubectl delete pod` removes it from `etcd` |
| Executes `livenessProbe` and `readinessProbe` | Does **not** reschedule a Pod onto another node when its current node dies |
| Mounts Pod volumes and reports `status` to `kube-apiserver` | Does **not** preserve the container's writable filesystem across restarts |
| Tears down containers via `SIGTERM` → `SIGKILL` | Does **not** repair broken image tags or application bugs |

## Lab: Inspect, crash in place, trigger `ImagePullBackOff`, and delete a bare Pod

<LabCard
  title="Four-Path Bare Pod Lab on kind-apollo11"
  badge="IGNITION LAB"
  directory="Apollo11"
  command="kubectl apply -f stages/ignition/pod.yaml && kubectl wait --for=condition=Ready pod/apollo-shell --timeout=90s"
  environment="kind-apollo11"
  duration="15–20 min"
  verify="In-place crash keeps UID (restarts=1), while deleting bare Pod leaves it NotFound."
  walkthroughTo="/docs/ignition"
  walkthroughLabel="Open Ignition walkthrough →"
/>

Execute all four paths against `stages/ignition/pod.yaml` on `kind-apollo11`.

### Path A: Apply and climb the 5-rung evidence ladder

<TerminalOutput
  title="Apply apollo-shell and confirm Ready"
  command={`kubectl apply -f stages/ignition/pod.yaml
kubectl wait --for=condition=Ready pod/apollo-shell --timeout=90s
kubectl get pod apollo-shell -o wide`}
  output={`pod/apollo-shell created
pod/apollo-shell condition met
NAME           READY   STATUS    RESTARTS   AGE   IP           NODE              NOMINATED NODE   READINESS GATES
apollo-shell   1/1     Running   0          6s    10.244.1.9   apollo11-worker   <none>           <none>`}
/>

Inspect events, `containerd` on the assigned worker, and live HTTP behavior:

```bash
kubectl get events --field-selector involvedObject.name=apollo-shell --sort-by=.lastTimestamp
kubectl logs apollo-shell
docker exec apollo11-worker crictl ps --name shell
kubectl port-forward pod/apollo-shell 18080:8080 >/tmp/pf-shell.log 2>&1 &
PF_PID=$!
sleep 2
curl --fail http://127.0.0.1:18080/
kill "${PF_PID}"
```

Output (excerpt):

```text
LAST SEEN   TYPE     REASON      OBJECT             MESSAGE
6s          Normal   Scheduled   pod/apollo-shell   Successfully assigned default/apollo-shell to apollo11-worker
5s          Normal   Pulling     pod/apollo-shell   Pulling image "busybox:1.36.1"
4s          Normal   Pulled      pod/apollo-shell   Successfully pulled image "busybox:1.36.1" in 1.12s
4s          Normal   Created     pod/apollo-shell   Created container: shell
4s          Normal   Started     pod/apollo-shell   Started container: shell

ignition HTTP server started

CONTAINER       IMAGE               CREATED         STATE     NAME    ATTEMPT   POD ID          POD
3f8b2a19d04e2   busybox:1.36.1      10 seconds ago  Running   shell   0         91a7c4d2e01f3   apollo-shell

Apollo11 Ignition ready
```

### Path B: Kill the HTTP process inside the Pod (container restart, same UID)

Record the current `metadata.uid`, kill `httpd` inside the `shell` container, and inspect what changed:

```bash
ORIG_UID=$(kubectl get pod apollo-shell -o jsonpath='{.metadata.uid}')
echo "Original UID: ${ORIG_UID}"
kubectl exec apollo-shell -- sh -c 'kill "$(pidof httpd)"' || true
kubectl wait --for=condition=Ready pod/apollo-shell --timeout=60s
kubectl get pod apollo-shell -o jsonpath='uid={.metadata.uid} ip={.status.podIP} restarts={.status.containerStatuses[0].restartCount}{"\n"}'
kubectl logs apollo-shell --previous
kubectl exec apollo-shell -- wget -qO- http://127.0.0.1:8080/
```

Output (excerpt — exact UID and IP vary per run):

```text
Original UID: 6f4a8d12-9c31-4e7b-a102-1c8e54f20b91
pod/apollo-shell condition met
uid=6f4a8d12-9c31-4e7b-a102-1c8e54f20b91 ip=10.244.1.9 restarts=1
ignition HTTP server started
Apollo11 Ignition ready
```

The UID and IP stayed identical while `restarts` incremented from `0` to `1` and `--previous` preserved the prior container's log output.

### Path C: Trigger `ImagePullBackOff` on a broken tag

```bash
kubectl run apollo-shell-bad --image=busybox:1.36.1-does-not-exist --restart=Always
sleep 12
kubectl get pod apollo-shell-bad
kubectl describe pod apollo-shell-bad | tail -n 10
kubectl delete pod apollo-shell-bad
```

Output (excerpt):

```text
pod/apollo-shell-bad created
NAME               READY   STATUS             RESTARTS   AGE
apollo-shell-bad   0/1     ImagePullBackOff   0          12s

Events:
  Type     Reason     Age                From               Message
  ----     ------     ----               ----               -------
  Normal   Scheduled  12s                default-scheduler  Successfully assigned default/apollo-shell-bad to apollo11-worker2
  Normal   Pulling    11s                kubelet            Pulling image "busybox:1.36.1-does-not-exist"
  Warning  Failed     9s                 kubelet            Failed to pull image "busybox:1.36.1-does-not-exist": ... not found
  Warning  Failed     9s                 kubelet            Error: ErrImagePull
  Normal   BackOff    7s                 kubelet            Back-off pulling image "busybox:1.36.1-does-not-exist"
```

Notice that `default-scheduler` placed the Pod successfully (`Scheduled`); only `kubelet` / `containerd` failed during image pull.

### Path D: Delete the bare Pod (stays absent until reapplied)

```bash
kubectl delete pod apollo-shell --wait=true
kubectl get pod apollo-shell
```

Output:

```text
pod "apollo-shell" deleted
Error from server (NotFound): pods "apollo-shell" not found
```

Wait 10 seconds—no controller exists to recreate it. Reapply `stages/ignition/pod.yaml` and verify a **new** UID and working HTTP response:

```bash
kubectl apply -f stages/ignition/pod.yaml
kubectl wait --for=condition=Ready pod/apollo-shell --timeout=90s
kubectl get pod apollo-shell -o jsonpath='new_uid={.metadata.uid} ip={.status.podIP}{"\n"}'
kubectl exec apollo-shell -- wget -qO- http://127.0.0.1:8080/
kubectl delete -f stages/ignition/pod.yaml
```

Output (excerpt — new UID differs from `ORIG_UID`):

```text
pod/apollo-shell created
pod/apollo-shell condition met
new_uid=c219b740-3a8e-4c11-9d44-8b2f10e67a32 ip=10.244.2.14
Apollo11 Ignition ready
pod "apollo-shell" deleted
```

## Common misconceptions

- **"A Pod is just a synonym for one container."** A Pod can contain multiple containers sharing one network IP, IPC/UTS namespaces, and declared volumes; the Pod is what `kube-scheduler` places.
- **"Always bundle an app and its database in the same Pod."** Co-located containers scale, restart, and deploy together. Keep `booking` and `booking-db` in separate Pods connected via a `Service`.
- **"`STATUS: Running` means the application is healthy."** A Pod's `phase` is `Running` even while a container loops in `CrashLoopBackOff` or fails `readinessProbe`. Check `READY` (`1/1`) and test the HTTP endpoint.
- **"`kubelet` recreates Pods after `kubectl delete pod`."** `kubelet` restarts exited containers inside an *existing* Pod. Recreating deleted Pods requires a controller.

## Check yourself

<KnowledgeCheck
  title="Check your understanding: Pods and sandboxes"
  questions={[
    {
      question: "Two containers in the same Pod need to communicate. What address do they use, and what port rule applies?",
      options: [
        "They use 127.0.0.1 (localhost) and cannot bind the same TCP/UDP port simultaneously.",
        "They must use a ClusterIP Service and can share port 8080.",
        "They talk over a Unix socket only."
      ],
      answer: 0,
      explanation: "Containers in one Pod join the same pause network namespace, sharing localhost and a single port space."
    },
    {
      question: "kubectl get pod apollo-shell shows RESTARTS: 2 with an unchanged metadata.uid. How do you read the crashed run's logs?",
      options: [
        "kubectl logs apollo-shell --previous",
        "kubectl describe scheduler",
        "kubectl get events --all-containers"
      ],
      answer: 0,
      explanation: "kubelet restarted the container inside the same Pod sandbox; --previous retrieves stdout/stderr from the prior container instance."
    },
    {
      question: "A Pod fails with ImagePullBackOff. Did kube-scheduler fail?",
      options: [
        "Yes—scheduler could not find a node.",
        "No—scheduler already assigned a node; kubelet/containerd failed to pull the image.",
        "No—etcd rejected the Pod YAML."
      ],
      answer: 1,
      explanation: "Look at Events: Scheduled succeeded before kubelet reported ErrImagePull / ImagePullBackOff."
    }
  ]}
/>

## Where this leads

Keeping a Pod alive after deletion, eviction, or node failure requires an API controller that compares desired replicas against live Pods continuously. [The controller loop](./controller-loop) explains how Kubernetes builds self-healing out of level-triggered reconciliation loops.
