---
title: "Stage 4 — Flight Control: Reliability, Lifecycle & Governance"
description: "Give every Apollo workload a clear contract with Kubernetes: three probes, a graceful shutdown, resource requests and limits, priority, spreading and disruption budgets, and understand what each one improves over Stage 3."
sidebar_label: "Stage 4: Flight Control (Reliability)"
---

# Stage 4: Flight Control

:::info[Page type · stage walkthrough]
- Repo folder: [`stages/stage4`](https://github.com/darshan-raul/Apollo11/tree/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage4) at the [pinned commit](./labs/setup#prepare-the-verified-workspace). Run commands from the repo root.
- Builds on: [Stage 3](./stage-3) (StatefulSets, PVCs, Envoy Gateway on MetalLB). Namespaces: `apollo-airlines-apps` and `apollo-airlines-ui`.
- Concepts behind this stage: [Probes](./learn/reliability/probes) · [Termination and draining](./learn/reliability/termination-and-draining) · [Requests, limits and pressure](./learn/reliability/requests-limits-and-pressure) · [Scheduling and placement](./learn/reliability/scheduling) · [Priority and spreading](./learn/reliability/priority-and-spreading) · [Disruption budgets](./learn/reliability/disruption-budgets) · [Debugging distroless containers](./learn/reliability/distroless-debugging)
:::

## Where we left off

- **Stage 3** gave the databases stable names and volumes that survive Pod restarts. Apollo now keeps its data.
- But the cluster still knows very little about how each workload behaves, places, or shares namespace capacity. Four gaps remain:
  - **Probes are basic.** Liveness hits `/healthz`, which always answers 200. Readiness hits `/readyz`. For booking, `/readyz` checks its database **and** identity, flight and notification. If notification has a blip, every booking Pod is marked unready, even though bookings would still work.
  - **No requests, limits, or namespace governance.** No container says how much CPU or memory it needs, and nothing caps namespace usage (`LimitRange` / `ResourceQuota`). The scheduler places Pods as if they cost nothing, and every Pod is `BestEffort`: first in line to be evicted when a node runs short.
  - **Shutdown is abrupt.** The Go services call `r.Run()` and never handle SIGTERM. A Pod being replaced stops at once, and requests still in flight fail. Routing may also still send new requests to it for a moment.
  - **Nothing protects planned maintenance or workload placement.** A `kubectl drain` can evict both booking Pods at the same time, and nothing separates `search` scheduling preferences from regular apps.

Stage 4 changes no features. It changes how every workload is described to Kubernetes, so the kubelet, scheduler, and admission controller stop guessing.

## What changes in this stage

| Concern | Stage 3 | Stage 4 | Why it's better |
|---|---|---|---|
| "Is it still starting?" | Nothing; liveness waits a fixed `initialDelaySeconds: 10` | **`startupProbe`** `/healthz/startup`, 6 × 5 s = 30 s budget | Liveness and readiness wait until start-up is done, however long it takes within the budget |
| "Is the process stuck?" | Liveness `/healthz` | **`livenessProbe`** `/healthz/live`, 3 failures | Restarts only a container that has stopped answering |
| "Can it serve traffic?" | Readiness `/readyz` (booking: DB + 3 services) | **`readinessProbe`** `/healthz/ready` (own DB or Redis only) | A neighbour's outage no longer removes healthy Pods from the Service |
| Shutdown | SIGTERM kills the process | **`preStop: sleep 5`**, then the app drains (`srv.Shutdown` / `LoggingServer`, 30 s); `terminationGracePeriodSeconds` 30 (apps) / 60 (data) | Routing has time to forget the Pod before it stops accepting requests |
| CPU and memory | Not set; `BestEffort` | **`requests == limits`** on all 10 workloads; `Guaranteed` | The scheduler places Pods on real numbers; Apollo Pods are last to be evicted |
| Namespace governance | No defaults or caps | **`LimitRange` & `ResourceQuota`** (`apollo-airlines-limits`/`quota`, `apollo-ui-limits`/`quota`) | Admission rejects oversized Pods, defaults unrequested containers (like seed Jobs), and caps namespace totals |
| Importance | All equal | **PriorityClasses**: booking and search critical, notification low | When room is short, the scheduler knows what to keep |
| Placement | Wherever the scheduler likes | **`topologySpreadConstraints`** (`booking` `ScheduleAnyway`; `search` adds toleration, soft `nodeAffinity`, and `DoNotSchedule` with `nodeTaintsPolicy: Honor`) | Replicas spread across worker nodes without untolerated control-plane taints blocking scheduling |
| Planned maintenance | Unprotected | **PodDisruptionBudgets** `booking-pdb`, `frontend-pdb` (`minAvailable: 1`) | A drain can never evict the last ready booking or frontend Pod |

## What's in the folder

| Path | What it is | New or replaces |
|---|---|---|
| `k8s/apps/<service>/<service>-dep.yaml` | Six Deployments with three probes, `preStop`, grace period, resources, spread, priority (`search` also adds toleration + `nodeAffinity`) | Replaces Stage 3's versions of the same files |
| `k8s/apps/<db>/<db>-sts.yaml` | Four StatefulSets, now with resources and a 60 s grace period | Replaces Stage 3's versions |
| `k8s/config/priorityclass.yaml` | `apollo-airlines-app-critical` (1000000) and `apollo-airlines-app-low` (-100000) | New, cluster-scoped |
| `k8s/config/limitrange.yaml`, `resourcequota.yaml` | Per-namespace container min/max/default bounds and total Pod/CPU/memory quotas | New, namespace-scoped |
| `k8s/pdb/booking-pdb.yaml`, `frontend-pdb.yaml` | `minAvailable: 1` for booking and frontend | New |
| `code/<service>/` | Same apps, plus `/healthz/{startup,live,ready}` and SIGTERM handling | Replaces Stage 3 code; old `/healthz` and `/readyz` still answer |
| `k8s/gateway/`, `k8s/metallb/`, `k8s/jobs/`, `k8s/config/` (rest) | Envoy Gateway, MetalLB, 6 files in `k8s/jobs/` (seed Jobs + ConfigMaps), namespaces, ConfigMap, Secret, 13 ServiceAccounts (55 YAML files total under `k8s/`) | Carried over from Stage 3 (`pg-backup-cronjob.yaml` and the `pg-backup` ServiceAccount are removed in Stage 4) |
| `scripts/apply.sh` | 8 phases: build, config + PriorityClasses + governance, workloads + PDBs, waits, Jobs, MetalLB, Gateway | Replaces Stage 3's script |
| `scripts/verify.sh`, `fault-drill.sh`, `teardown.sh` | Full verification (probes, QoS, OOM/CPU-throttle, zero-drop rollout, eviction, placement); 5 blind drills; clean removal | — |
| `../../learner-work/stage4/` | Author-Before-Bootstrap `booking` reliability & `booking-pdb` lab | Offline authoring practice before bootstrapping |

## Walkthrough

### Practice before bootstrapping (`learner-work/stage4/`)

Before bootstrapping all 55 manifests, practice upgrading `booking`'s Deployment with three probes, `Guaranteed` QoS, `preStop` drain, and `booking-pdb.yaml` in [`learner-work/stage4/`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/learner-work/stage4/README.md):

```bash
cp -r learner-work/stage4/starter learner-work/stage4/work
# Update work/booking-dep.yaml and create work/booking-pdb.yaml
bash learner-work/stage4/check.sh
bash learner-work/stage4/check.sh --solution   # compare against the reference solution
```

### Step 1: Apply

```bash
kubectl config current-context        # must be kind-apollo11
bash stages/stage4/scripts/apply.sh   # add --skip-build to reuse loaded images
```

- **What happens:** the script rebuilds the six images (the code changed), applies config, PriorityClasses, `LimitRange`, and `ResourceQuota`, then workloads and PDBs, waits for the StatefulSets and Deployments, runs the seed Jobs, and finally sets up MetalLB and Envoy Gateway. It prints the Gateway IP at the end.
- **Object names are the same as Stage 3.** On a running Stage 3 the apply becomes a rolling update, except Stage 3's `pg-backup-cronjob.yaml` (`CronJob/pg-backup`, `pvc/pg-backups`) and `pg-backup` ServiceAccount are **removed** in Stage 4 (13 ServiceAccounts, 6 files in `k8s/jobs/`). For a clean start, run `bash stages/stage3/scripts/teardown.sh` first.
- **No scheduled backups from here on:** Stage 4's folder has no `CronJob/pg-backup`, so after a clean start Stages 4–7 take no database dumps. Applied over a running Stage 3, the old CronJob stays, because `kubectl apply` does not delete objects that are missing from the folder. To keep backups after a clean start, re-apply `stages/stage3/k8s/config/serviceaccounts.yaml` (adds the `pg-backup` ServiceAccount) and `stages/stage3/k8s/jobs/pg-backup-cronjob.yaml`. The `LimitRange` gives the backup container default requests and limits.
- **Why PriorityClasses go first:** a Pod that names a PriorityClass that doesn't exist is rejected. Config always comes before the things that refer to it, as in Stage 1.

### Step 2: Read the three probes on booking

Open [`k8s/apps/booking/booking-dep.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage4/k8s/apps/booking/booking-dep.yaml):

```yaml
# booking-dep.yaml (container, trimmed)
startupProbe:
  httpGet: {path: /healthz/startup, port: 8082}
  periodSeconds: 5
  failureThreshold: 6          # 6 × 5 s = up to 30 s to start
livenessProbe:
  httpGet: {path: /healthz/live, port: 8082}
  initialDelaySeconds: 15
  periodSeconds: 10
  failureThreshold: 3          # 3 misses in a row → kubelet restarts the container
readinessProbe:
  httpGet: {path: /healthz/ready, port: 8082}
  periodSeconds: 5
  failureThreshold: 3          # 3 misses → removed from the Service, not restarted
```

And the handler behind readiness, in [`code/booking/main.go`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage4/code/booking/main.go):

```go
r.GET("/healthz/ready", func(c *gin.Context) {
    if err := db.Ping(); err != nil {          // only booking's own database
        c.JSON(http.StatusServiceUnavailable, gin.H{"status": "error", "detail": "DB not reachable"})
        return
    }
    c.JSON(http.StatusOK, gin.H{"status": "ready"})
})
```

- **A probe** is a check the kubelet runs against a container on a timer. Each of the three asks a different question and gets a different reaction:
  - **Startup:** "has it finished starting?" Until it passes, the other two probes don't run. If the 30 s budget runs out, the container is restarted.
  - **Liveness:** "is the process still answering?" `/healthz/live` always returns 200 if the server can respond at all. Fail it and the kubelet **restarts** the container.
  - **Readiness:** "should it get traffic right now?" Fail it and the Pod is **removed from the Service's endpoints**. Nothing restarts.
- **Why readiness checks only the database:** in Stage 3, booking's `/readyz` also called identity, flight and notification. One slow neighbour made every booking Pod unready, and the outage spread. Now each service checks only what it needs to answer at all: flight, identity and booking their database, notification its Redis. Search and frontend have nothing to check and always answer ready.
- **Compared with Stage 3:** liveness used to wait a fixed 10 s and then start counting. A slow start meant restarts that fixed nothing. The startup probe replaces that guess with a budget.
- **Databases are different:** the StatefulSets keep their `pg_isready` and `redis-cli ping` exec probes, with no startup probe. This is simple, but it has two limits:
  - **Readiness can pass during first-time initialization.** While it runs `/docker-entrypoint-initdb.d`, the Postgres image starts a temporary server that listens only on the Unix socket. `pg_isready -U postgres -d <db>` without `-h` uses that socket, so it can report ready before the TCP server is up. The seed Jobs and `wait-for-booking-db` retry over TCP, which hides this. Adding `-h 127.0.0.1` to the probe would make it test the real listener.
  - **Liveness can kill a slow recovery.** With `initialDelaySeconds: 10`, `periodSeconds: 10` and the default `failureThreshold: 3`, a Postgres that needs more than about 40 s for crash recovery on a large `PGDATA` is restarted mid-recovery. A `startupProbe` with a generous budget (for example `failureThreshold: 30`, `periodSeconds: 10`) would protect that window. Apollo's 1Gi demo databases start in seconds, so the manifests leave it out.

### Step 3: See readiness and liveness do different things

Stop booking's database (the PVC is kept), then look at booking:

```bash
NS=apollo-airlines-apps
GW=$(kubectl get gateway apollo-gateway -n $NS -o jsonpath='{.status.addresses[0].value}')

kubectl scale sts/booking-db -n $NS --replicas=0
sleep 20
kubectl get pods -n $NS -l app=booking                              # 0/1 Running, RESTARTS 0
kubectl exec -n $NS deploy/booking -- wget -qO- http://127.0.0.1:8082/healthz/live    # alive
curl -s -o /dev/null -w '%{http_code}\n' -H "Host: booking.apollo.local" http://$GW/healthz/ready   # 503

kubectl scale sts/booking-db -n $NS --replicas=1
kubectl wait --for=condition=Ready pod/booking-db-0 -n $NS --timeout=120s
kubectl get pods -n $NS -l app=booking -w                           # back to 1/1, still RESTARTS 0
```

- **What you see:** booking is alive but not ready. It is taken out of the Service, so the Gateway has nowhere to send the request and returns `503`. It is not restarted, because restarting booking would not bring its database back.
- **When the database returns,** readiness passes again and the Pods rejoin the Service on their own. The earlier bookings are still there: that is Stage 3's PVC.
- **How to read this pattern:** live OK + ready failing + `RESTARTS 0` means the process is fine and a dependency is not. Restarts climbing means liveness or start-up is failing: look at the process itself.

### Step 4: See the graceful shutdown

```yaml
# booking-dep.yaml (trimmed)
terminationGracePeriodSeconds: 30     # hard deadline: SIGKILL after 30 s
containers:
  - lifecycle:
      preStop:
        exec: {command: ["/bin/sh", "-c", "sleep 5"]}   # runs before SIGTERM is sent
```

```go
// code/booking/main.go (trimmed): the app now handles SIGTERM
signal.Notify(quit, syscall.SIGTERM, syscall.SIGINT)
<-quit
logJSON("INFO", "booking-service", "Received SIGTERM, shutting down gracefully", "", "", nil)
shutdownCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
srv.Shutdown(shutdownCtx)          // stop accepting, finish in-flight requests
db.Close()
```

Watch it happen:

```bash
NS=apollo-airlines-apps
P=$(kubectl get pod -n $NS -l app=booking -o jsonpath='{.items[0].metadata.name}')
kubectl logs -n $NS "$P" -f --timestamps &
LOG_PID=$!
kubectl delete pod -n $NS "$P" --wait=false
sleep 12
kill "$LOG_PID" 2>/dev/null || true
```

- **What happens, in order:** the Pod is marked `Terminating`. Two things then start at the same time: the endpoint controller removes it from the Service, and the kubelet runs `preStop`. After the 5 s sleep the app gets SIGTERM, logs `Received SIGTERM, shutting down gracefully`, finishes open requests and closes its database connection.
- **Why the 5 s sleep:** removing a Pod from the Service has to reach kube-proxy and Envoy on every node. That takes a moment. Without the sleep the app could stop listening while traffic is still being routed to it. The sleep gives routing a head start. It narrows the gap; it can't prove zero failures.
- **Why the grace period:** if the app ignores SIGTERM, the kubelet waits the whole grace period and then kills it (exit code 137). The 30 s grace period starts when `preStop` starts, so after the 5 s sleep the app has about 25 s left. Its own drain timeout is 30 s, which means a drain still running at 25 s is cut off by SIGKILL. Keep the app's timeout at or below grace period minus `preStop` (25 s), or raise `terminationGracePeriodSeconds` to 35. Postgres and Redis get 60 s to checkpoint and flush to disk.
- **Compared with Stage 3:** SIGTERM ended the process at once, and nothing delayed it. Each rolling update and each drain could drop a few requests.
- **How `identity` (Python) handles `SIGTERM`:** `stages/stage4/code/identity/Dockerfile` runs `CMD ["python", "main.py"]`, and [`code/identity/main.py`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage4/code/identity/main.py#L470-L482) subclasses `uvicorn.Server` (`LoggingServer.handle_exit`) to emit the `"Received SIGTERM, shutting down gracefully"` JSON log and then call `super().handle_exit(sig, frame)` with `timeout_graceful_shutdown=30`. Replacing `signal.signal()` directly would swallow uvicorn's own signal handler and prevent a clean exit.

### Step 5: See requests, limits and QoS

```yaml
# booking-dep.yaml
resources:
  requests: {cpu: 200m, memory: 256Mi}   # what the scheduler reserves on a node
  limits:   {cpu: 200m, memory: 256Mi}   # the most the container may use
```

| Tier | Workloads | CPU | Memory |
|---|---|---|---|
| Default | identity, flight, search | 100m | 128Mi |
| Flagship | booking | 200m | 256Mi |
| Low | notification | 50m | 64Mi |
| UI | frontend | 50m | 64Mi |
| Postgres | identity-db, flight-db, booking-db | 200m | 256Mi |
| Redis | redis | 100m | 128Mi |

```bash
kubectl get pods -n apollo-airlines-apps -o custom-columns=NAME:.metadata.name,QOS:.status.qosClass
kubectl describe node apollo11-worker | sed -n '/Allocated resources/,/Events/p'
```

- **Requests** are a reservation. The scheduler only puts a Pod on a node whose unreserved capacity covers its requests. It looks at requests, not at what the Pod actually uses.
- **Limits** are a ceiling. Going over the CPU limit slows the container down. Going over the memory limit kills it (`OOMKilled`).
- **QoS class** (quality of service) is a label Kubernetes derives from those numbers. `requests == limits` for CPU and memory gives `Guaranteed`. Requests lower than limits gives `Burstable`. Nothing set gives `BestEffort`. When a node runs short of memory, the kubelet evicts `BestEffort` first and `Guaranteed` last.
- **Compared with Stage 3:** every Pod was `BestEffort`, and the "Allocated resources" section of a node showed almost nothing requested. Now it shows what Apollo has reserved.
- **Why booking gets double:** it calls flight, identity and notification on every request, so it is the busiest service.
- **The trade-off:** `Guaranteed` means a Pod can't borrow idle CPU above its limit. Stage 7 measures real usage before changing these numbers. Note that `kubectl top nodes` and `kubectl top pods` require `metrics-server` (installed in [Stage 7](./stage-7)) and fail in Stage 4 with `error: Metrics API not available`.

**Observe OOMKill (`ExitCode 137`) and CPU throttling (`cpu.stat`) directly:**

```bash
# 1) Memory limit enforcement -> OOMKilled (ExitCode 137)
kubectl apply -f - <<'EOF'
apiVersion: v1
kind: Pod
metadata:
  name: stage4-oom-probe
  namespace: apollo-airlines-apps
spec:
  restartPolicy: Never
  priorityClassName: apollo-airlines-app-low
  containers:
    - name: oom
      image: apollo11/identity:latest
      imagePullPolicy: IfNotPresent
      command: ["python3", "-c", "a = bytearray(64 * 1024 * 1024)"]
      resources:
        requests: {cpu: 20m, memory: 16Mi}
        limits:   {cpu: 20m, memory: 16Mi}
EOF
sleep 6
kubectl get pod stage4-oom-probe -n apollo-airlines-apps \
  -o jsonpath='{.status.containerStatuses[0].state.terminated.reason} {.status.containerStatuses[0].state.terminated.exitCode}{"\n"}'
# Expected: OOMKilled 137
kubectl delete pod stage4-oom-probe -n apollo-airlines-apps

# 2) CPU quota enforcement -> throttling counters in /sys/fs/cgroup/cpu.stat
kubectl apply -f - <<'EOF'
apiVersion: v1
kind: Pod
metadata:
  name: stage4-cpu-probe
  namespace: apollo-airlines-apps
spec:
  restartPolicy: Never
  priorityClassName: apollo-airlines-app-low
  containers:
    - name: burn
      image: apollo11/identity:latest
      imagePullPolicy: IfNotPresent
      command:
        - python3
        - -c
        - |
          import time; end=time.time()+3.0; x=0
          while time.time()<end: x+=1
          print(open('/sys/fs/cgroup/cpu.stat').read())
      resources:
        requests: {cpu: 10m, memory: 32Mi}
        limits:   {cpu: 10m, memory: 32Mi}
EOF
sleep 8
kubectl logs -n apollo-airlines-apps stage4-cpu-probe   # nr_throttled > 0 and throttled_usec > 0
kubectl delete pod stage4-cpu-probe -n apollo-airlines-apps
```

### Step 5b: Namespace governance with `LimitRange` and `ResourceQuota`

[`limitrange.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage4/k8s/config/limitrange.yaml) and [`resourcequota.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage4/k8s/config/resourcequota.yaml) guard each namespace at `kube-apiserver` admission time:

```yaml
# limitrange.yaml (trimmed: apollo-airlines-apps)
kind: LimitRange
metadata: {name: apollo-airlines-limits, namespace: apollo-airlines-apps}
spec:
  limits:
    - type: Container
      min:            {cpu: 10m, memory: 16Mi}
      max:            {cpu: "2", memory: 2Gi}
      defaultRequest: {cpu: 50m, memory: 64Mi}
      default:        {cpu: 100m, memory: 128Mi}
---
# resourcequota.yaml (trimmed: apollo-airlines-apps; apollo-ui-quota caps pods: "10", cpu: "1", memory: 1Gi)
kind: ResourceQuota
metadata: {name: apollo-airlines-quota, namespace: apollo-airlines-apps}
spec:
  hard: {pods: "30", requests.cpu: "4", limits.cpu: "4", requests.memory: 4Gi, limits.memory: 4Gi}
```

```bash
kubectl explain limitrange.spec.limits
kubectl describe limitrange,resourcequota -n apollo-airlines-apps

# Test ResourceQuota admission rejection (exceeds apollo-airlines-quota limits.memory=4Gi)
kubectl run quota-test -n apollo-airlines-apps --image=busybox:1.36 --restart=Never \
  --overrides='{"spec":{"containers":[{"name":"quota-test","image":"busybox:1.36","resources":{"requests":{"cpu":"100m","memory":"2Gi"},"limits":{"cpu":"100m","memory":"2Gi"}}}]}}' \
  -- sleep 10
# Error from server (Forbidden): pods "quota-test" is forbidden: exceeded quota: apollo-airlines-quota, requested: limits.memory=2Gi,requests.memory=2Gi, used: limits.memory=...,requests.memory=..., limited: limits.memory=4Gi,requests.memory=4Gi
```

- **Negative boundary:** `LimitRange` and `ResourceQuota` operate strictly at `kube-apiserver` **admission time**—they inject defaults into Pods that omit `resources` (such as seed Jobs) and reject Pods that breach container or namespace totals. They do not throttle or kill already-running containers; runtime cgroup throttling and OOMKills are enforced on the node by `containerd` and the Linux kernel from each container's `resources.limits`.

### Step 6: See priority, placement, and spreading

```yaml
# booking-dep.yaml (Pod spec, trimmed)
priorityClassName: apollo-airlines-app-critical   # value 1000000
topologySpreadConstraints:
  - maxSkew: 1                          # replica counts per node may differ by at most 1
    topologyKey: kubernetes.io/hostname # "one node" is the unit
    whenUnsatisfiable: ScheduleAnyway   # a preference, not a hard rule
    labelSelector: {matchLabels: {app: booking}}
```

[`search-dep.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage4/k8s/apps/search/search-dep.yaml) goes further and introduces Apollo's scheduling policy (`tolerations`, soft `nodeAffinity`, and hard `DoNotSchedule` spread with `nodeTaintsPolicy: Honor`)—which Stage 7 later inherits into its Helm chart for HPA scale-out:

```yaml
# search-dep.yaml (Pod spec, trimmed)
tolerations:
  - {key: workload, operator: Equal, value: search, effect: NoSchedule}
affinity:
  nodeAffinity:
    preferredDuringSchedulingIgnoredDuringExecution:
      - weight: 100
        preference:
          matchExpressions:
            - {key: apollo11.io/search-pool, operator: In, values: [dedicated]}
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: kubernetes.io/hostname
    whenUnsatisfiable: DoNotSchedule
    nodeTaintsPolicy: Honor             # exclude untolerated tainted nodes (control-plane) from skew math
    labelSelector: {matchLabels: {app: search}}
```

```bash
kubectl explain pod.spec.topologySpreadConstraints
kubectl get priorityclass
kubectl get pods -n apollo-airlines-apps -l app=booking \
  -o custom-columns=NAME:.metadata.name,PRIORITY:.spec.priority,CLASS:.spec.priorityClassName,NODE:.spec.nodeName
```

- **Priority:** booking and search use `apollo-airlines-app-critical`; notification uses `apollo-airlines-app-low` (-100000). The others use the default (0). If a critical Pod can't fit anywhere, the scheduler may evict lower-priority Pods to make room. Losing a notification is better than losing booking.
- **Spreading (`booking` vs `search`):** `booking` uses `ScheduleAnyway`, so if one worker is full the second replica can co-locate rather than staying `Pending`. `search` uses `DoNotSchedule` with `nodeTaintsPolicy: Honor`: without `Honor`, the untolerated control-plane node (`0` search Pods) would count as an empty topology domain and block a third replica (`maxSkew: 1`) from scheduling on the two workers.
- **Compared with Stage 3:** both booking Pods could end up on the same node, and nothing ranked one workload above another or tolerated dedicated node taints.
- More in [Scheduling and placement](./learn/reliability/scheduling) and [Priority and spreading](./learn/reliability/priority-and-spreading).

### Step 7: See what a PodDisruptionBudget allows

```yaml
# k8s/pdb/booking-pdb.yaml
kind: PodDisruptionBudget
spec:
  minAvailable: 1                       # keep at least one ready booking Pod
  selector: {matchLabels: {app: booking}}
```

```bash
kubectl explain poddisruptionbudget.spec
NS=apollo-airlines-apps
kubectl get pdb -A                      # booking-pdb and frontend-pdb, ALLOWED DISRUPTIONS 1
evict() { kubectl create --raw "/api/v1/namespaces/$NS/pods/$1/eviction" -f - <<JSON
{"apiVersion":"policy/v1","kind":"Eviction","metadata":{"name":"$1","namespace":"$NS"}}
JSON
}
PODS=($(kubectl get pod -n $NS -l app=booking -o jsonpath='{.items[*].metadata.name}'))
evict ${PODS[0]}     # allowed
evict ${PODS[1]}     # refused: "Cannot evict pod as it would violate the pod's disruption budget."
kubectl rollout status deploy/booking -n $NS
kubectl get pdb booking-pdb -n $NS      # ALLOWED DISRUPTIONS back to 1

# Hands-on PDB drain drill on the worker node not running booking-db-0 (multi-worker kind-apollo11):
DB_NODE=$(kubectl get pod booking-db-0 -n apollo-airlines-apps -o jsonpath='{.spec.nodeName}')
NODE=$(kubectl get nodes -l '!node-role.kubernetes.io/control-plane' -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' | grep -vx "$DB_NODE" | head -n1)
kubectl drain "$NODE" --ignore-daemonsets --delete-emptydir-data --dry-run=server   # preview only
kubectl drain "$NODE" --ignore-daemonsets --delete-emptydir-data --timeout=180s
# Watches Eviction API respect booking-pdb/frontend-pdb (HTTP 429 retries until replacement is Ready)
kubectl get pods -n apollo-airlines-apps -o wide | grep -E 'Pending|db-|redis'   # any DB that lived on $NODE is Pending until uncordon
kubectl uncordon "$NODE"
kubectl get nodes                       # Ready again; replacement/DB Pods can schedule back
```

- **A voluntary disruption** is a Pod removal someone planned: `kubectl drain`, a cluster upgrade, an autoscaler removing a node. These go through the **Eviction API**, and the Eviction API checks PDBs.
- **What you see:** the first eviction succeeds. The second is refused (HTTP 429) until the replacement is Ready. Traffic through the Gateway keeps flowing, because one booking Pod is always ready.
- **What a PDB does not stop:** `kubectl delete pod`, scaling down, a node crash, an OOM kill. None of these use the Eviction API. A PDB is a rule for planned maintenance, not a promise of uptime.
- **Why only booking and frontend:** they are the services passengers notice first. Stage 5 makes PDBs a per-environment choice.
- **What the drain does to the databases:** choosing the node without `booking-db-0` protects booking's data path only; `identity-db-0`, `flight-db-0` or `redis-0` may still be on `$NODE`. They have no PDB, so they are evicted at once, and their `local-path` volumes pin them to `$NODE`, so they stay `Pending` (`volume node affinity conflict`) and their services report not ready until `kubectl uncordon`. Check with `kubectl get pods -n apollo-airlines-apps -l tier=data -o wide` before you drain.
- **Watch it live:** in [k9s](./flight-deck/k9s), `:pods` with `o` (Show Node) shows Pods leaving the node, and `:nodes` shows the cordoned node as `SchedulingDisabled`.
- **Why `--timeout`:** a drain blocked by a PDB retries forever. With a timeout it exits non-zero and leaves the node cordoned, so a script or a human notices.
- **Practising failures:** a drain that hangs on a PDB, a database stranded by a drain, and a startup-probe failure are worked through in [Operate drains, disruptions and probe failures](./operate/drains-and-disruptions.md).

### Step 8: Blind troubleshooting (`fault-drill.sh`)

Once Stage 4 is healthy, practice diagnosing live probe, config, taint, and OOM failures without spoilers using [`fault-drill.sh`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage4/scripts/fault-drill.sh):

```bash
bash stages/stage4/scripts/fault-drill.sh --list
bash stages/stage4/scripts/fault-drill.sh --inject --context kind-apollo11
mkdir -p learner-work/stage4/work
cp learner-work/EVIDENCE_TEMPLATE.md learner-work/stage4/work/fault-drill.md
# Diagnose via Status -> Events -> Detail -> Logs -> Behavior in learner-work/stage4/work/fault-drill.md
# Fix manually and prove recovery, then validate:
bash stages/stage4/scripts/fault-drill.sh --verify --context kind-apollo11
# Or reset cleanly:
bash stages/stage4/scripts/fault-drill.sh --restore --context kind-apollo11
```

Available drill IDs (`--inject-id <name>`): `bad-readiness-path`, `bad-liveness-path`, `missing-redis-url`, `taint-block`, and `oom-limit`.

## When something looks wrong

| You see | Likely cause | First command |
|---|---|---|
| `0/1 Running`, `RESTARTS 0` | Readiness failing: its own DB or Redis is unreachable | `kubectl exec -n apollo-airlines-apps deploy/<svc> -- sh -c 'wget -qO- http://127.0.0.1:<port>/healthz/ready 2>/dev/null \|\| python3 -c "import urllib.request; print(urllib.request.urlopen(\"http://127.0.0.1:<port>/healthz/ready\").read().decode())"'` (use `-n apollo-airlines-ui` for `frontend`; `identity` is `python:3.12-slim` without `wget`) |
| Restarts climbing, `Liveness probe failed` events | Process hung, or liveness too strict | `kubectl describe pod <pod>` → Events; `kubectl logs <pod> --previous` |
| Restarts during start-up, `Startup probe failed` | Start-up took longer than 30 s | `kubectl describe pod <pod>`; compare with `periodSeconds × failureThreshold` |
| `Pending`, `FailedScheduling … Insufficient cpu/memory` | Requests don't fit on any node | `kubectl describe node <node>` → Allocated resources |
| `OOMKilled`, exit code 137 | Container used more than its memory limit | `kubectl get pod <pod> -n apollo-airlines-apps -o jsonpath='{.status.containerStatuses[0].lastState.terminated.reason}'` (use `.state.terminated.reason` for `restartPolicy: Never` Pods) |
| Pod takes exactly its grace period to stop | App ignores SIGTERM, killed by SIGKILL | `kubectl logs <pod>` for the SIGTERM line |
| `kubectl drain` hangs | A PDB allows 0 disruptions (too few ready replicas) | `kubectl get pdb -A`; `kubectl describe pdb <name> -n <ns>` (Current vs Desired healthy; [runbook](./operate/drains-and-disruptions.md#task-3-debug-a-drain-blocked-by-a-poddisruptionbudget)) |
| A database Pod `Pending` after a drain, `volume node affinity conflict` | Its `local-path` PV is pinned to the cordoned node | `kubectl uncordon <node>` |
| Node still `SchedulingDisabled` after maintenance | Drain timed out or `uncordon` was skipped | `kubectl get nodes`; `kubectl uncordon <node>` |
| `Preempted` event, a `notification` Pod gone | A critical Pod needed its room | `kubectl get events -A --field-selector reason=Preempted` |
| Pod rejected: PriorityClass not found | `config/` not applied first | `kubectl get priorityclass` |

The [troubleshooting page](./troubleshooting) has more. To practise these controls beyond the walkthrough (wedging and unwedging a drain, rewriting a PDB, triggering preemption, breaking and repairing `search`'s spread rule, measuring `preStop`), use [Operate drains, disruptions and probe failures](./operate/drains-and-disruptions.md).

## What this stage does not solve yet

| Limitation you can see now | Why it hurts | Fixed in |
|---|---|---|
| 55 YAML files applied by a script; tiers and probe settings copied into every file | One change means editing many files; no environments; no release history or rollback | [Stage 5](./stage-5): Helm, Kustomize, Argo CD |
| Probes say "up or down", nothing more | No latency, error rate or traces; you only find out when readiness fails | [Stage 6](./stage-6): metrics, logs, traces |
| Requests and limits are educated guesses; replica counts are fixed | Too low throttles, too high wastes; traffic peaks get the same two Pods | [Stage 7](./stage-7): measurement, HPA, VPA |
| Secret still base64 in Git; no RBAC, no security context | Anyone with repo access has the password | [Stage 8](./stage-8) (planned): Vault, RBAC, policy |
| Databases have one replica and node-local storage | A drain of that node leaves the DB `Pending`; a PDB can't make storage portable | [Stage 9](./stage-9) (planned): EKS with dynamic cloud storage |

## The journey so far

| Concern | Launchpad | Ignition | Stage 1 | Stage 2 | Stage 3 | **Stage 4** |
|---|---|---|---|---|---|---|
| Runs on | One Docker host | Three-node kind cluster | Same cluster | Same cluster | Same cluster | Same cluster |
| Unit of deployment | Compose service | Bare Pod | Deployment | Deployment | Deployment (apps) + StatefulSet (data) | Same |
| Recovery | `restart:` on one host | None | ReplicaSet replaces Pods | Same | + StatefulSet keeps name and volume | **+ liveness restarts hung containers; PDBs limit planned evictions** |
| Service discovery | Docker DNS | Pod IP only | Service + cluster DNS | Same, across two namespaces | + headless Services for the databases | Same |
| Entry point | `ports:` | `kubectl port-forward` | `ClusterIP` + `port-forward` | Envoy Gateway on a MetalLB IP, hostnames, TLS | Same | Same |
| Config / secrets | `environment:` | Inline in `pod.yaml` | ConfigMap / Secret | Same | Same | Same |
| Data | Named volume | — | `emptyDir` (ephemeral) | `emptyDir` | PVC per database (local-path) | Same, **+ 60 s for a clean shutdown** |
| Health checks | Compose `healthcheck:` | None | `/healthz` + `/readyz` | Same | Same | **Startup, liveness, readiness on separate paths** |
| Resources | Not set | Not set | Not set | Not set | Not set | **`requests == limits`, `Guaranteed`; priority; spreading** |
| Shutdown | Container stop | — | Immediate | Immediate | Immediate | **`preStop` + SIGTERM drain** |
| How it's deployed | `docker compose up` | `kubectl apply -f pod.yaml` | `apply.sh` | `apply.sh --substage N` | `apply.sh` | `apply.sh` |

The teardown now also audits and removes owned Gateway API, Envoy Gateway and MetalLB cluster resources. If custom resources outside this stage still use those CRDs, it retains the shared definitions and exits with a list of those resources. Inspect that list before continuing; namespace deletion alone is not proof of a clean teardown.

## Clean up

```bash
bash stages/stage4/scripts/verify.sh      # optional: checks probes, QoS, LimitRange/Quota, scheduling, eviction, OOM/CPU cgroups & zero-drop rollout; expect 0 failures
bash stages/stage4/scripts/teardown.sh
kubectl get ns apollo-airlines-apps apollo-airlines-ui   # NotFound
kubectl get priorityclass | grep apollo || echo "PriorityClasses removed"
```

- Teardown deletes the namespaces (including the PVCs, so the data goes too), the Gateway, MetalLB and the PriorityClasses. The kind cluster stays for Stage 5.

## You should now be able to explain

- What the kubelet does when each of the three probes fails, and why only one of them restarts the container.
- Why booking's readiness now checks only its own database, and what went wrong when it checked its neighbours too.
- Why a Pod being replaced needs both a `preStop` delay and SIGTERM handling in the app (including `LoggingServer.handle_exit` in Python `identity`).
- How requests drive scheduling, how limits are enforced by cgroups (`OOMKilled` vs CPU throttling), what makes a Pod `Guaranteed`, and how admission-time `LimitRange`/`ResourceQuota` differ from runtime limits.
- How `PriorityClass`, `tolerations`, `nodeAffinity`, and `topologySpreadConstraints` (`nodeTaintsPolicy: Honor`) place `booking` and `search`.
- Which disruptions a PDB blocks, and which it never sees.

**Next:** [Stage 5: Payload Integration briefing](./missions/payload-integration) replaces 55 hand-applied YAML files with a versioned Helm chart, environment overlays and GitOps.
