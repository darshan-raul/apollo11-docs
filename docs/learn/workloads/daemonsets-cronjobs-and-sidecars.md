---
title: "DaemonSets, CronJobs, and native sidecars"
description: "Run one Pod per node with DaemonSets, schedule recurring work safely with CronJobs, and replace hanging helper containers with Kubernetes native sidecars."
---

# DaemonSets, CronJobs, and native sidecars

*Stage 1 · Liftoff*

:::info[What you will build and learn]
- Know when a workload belongs in a **`DaemonSet`** rather than a `Deployment` (and why DaemonSets tolerate control-plane taints selectively).
- Configure a **`CronJob`** with safe `concurrencyPolicy`, `startingDeadlineSeconds`, and history limits—connecting directly to Apollo's Stage 3 `pg-backup` pattern.
- Contrast classic **`initContainers`**, legacy multi-container sidecars (which hang `Job`s forever), and **Kubernetes native sidecars** (`initContainers` with `restartPolicy: Always`).
:::

In [Jobs and initialization](./jobs-and-initialization), you saw why one-shot database seeding belongs in a `Job` instead of a `Deployment`. Real platforms also need three workload shapes that neither a `Deployment` nor a single `Job` covers:

1. **One agent on every node** (log shippers, node metrics exporters, CNI plugins, eBPF security sensors).
2. **Work that runs on a clock** (nightly database backups, certificate checks, stale-session cleanups).
3. **Helper containers inside a Pod** (run-once setup gates before startup, or proxies/log tailers that must live alongside the main container without blocking `Job` completion).

## DaemonSets: one Pod per node

A `Deployment` places `replicas: N` Pods wherever `kube-scheduler` finds room—three replicas might land on one node while another node runs zero. A **`DaemonSet`** (`apps/v1`) guarantees **exactly one Pod per matching node**. When a new node joins the cluster, the DaemonSet controller automatically schedules a Pod onto it; when a node is removed, the Pod is garbage-collected.

Apollo relies on DaemonSets across its platform layers:
- **`kindnet` (CNI)** runs one Pod per node to wire Pod networking across `apollo11-control-plane`, `apollo11-worker`, and `apollo11-worker2`.
- **`kube-proxy`** runs one Pod per node to program Service virtual IP rules on each host.
- **Stage 6 Grafana Alloy** collects container logs from `/var/log/pods` on every node.
- **Stage 10 Falco** watches Linux syscalls on every host kernel.

| Feature | `Deployment` | `DaemonSet` |
|---|---|---|
| Scaling model | Fixed count (`spec.replicas`) or HPA | Automatic: 1 Pod per matching node |
| Node join / scale-out | No new Pods unless HPA scales | Automatically places 1 Pod on the new node |
| Control-plane nodes | Blocked by `node-role.kubernetes.io/control-plane:NoSchedule` taint by default | Often adds `tolerations:` so agents also monitor the control plane |
| Update strategy | `RollingUpdate` (`maxSurge`, `maxUnavailable`) or `Recreate` | `RollingUpdate` (`maxUnavailable: 1`, `maxSurge`) or `OnDelete` |

Inspect the real DaemonSets already running in your cluster:

```bash
kubectl get daemonsets -A -o wide
```

:::tip[Don't use `OnDelete` by mistake]
`RollingUpdate` is the default `updateStrategy` for DaemonSets. Setting `OnDelete` stops Kubernetes from updating existing node Pods automatically when you change the image—each old Pod stays on the old version until you manually delete it.
:::

## CronJobs: Jobs on a schedule

A **`CronJob`** (`batch/v1`) creates a new `Job` object on a standard 5-field cron schedule (for example `0 2 * * *` for 02:00 UTC daily). Stage 3 uses a `CronJob` (`pg-backup`) to run periodic `pg_dump` backups of Apollo's PostgreSQL databases.

Three fields prevent silent production outages when a scheduled run takes longer than expected or the controller falls behind:

| Field | Options / Value | What it prevents |
|---|---|---|
| `spec.concurrencyPolicy` | `Allow` (default), `Forbid`, `Replace` | Using **`Forbid`** prevents two overlapping `pg_dump` Jobs from saturating database I/O if one backup runs past the next tick. **`Replace`** cancels the slow previous Job and starts a fresh one. |
| `spec.startingDeadlineSeconds` | e.g., `300` | If the controller misses a schedule (due to cluster downtime), it still starts the Job if less than 300s late—instead of skipping silently or firing dozens of catch-up Jobs. |
| `spec.successfulJobsHistoryLimit` / `failedJobsHistoryLimit` | Defaults: `3` / `1` | Keeps old completed/failed `Job` and `Pod` objects from piling up in `etcd` and cluttering `kubectl get pods`. |

```yaml
# Illustrative pattern (preview of Stage 3's scheduled backup CronJob; not yet deployed in Stage 1)
apiVersion: batch/v1
kind: CronJob
metadata:
  name: apollo-db-backup
  namespace: apollo-airlines
spec:
  schedule: "0 2 * * *"
  concurrencyPolicy: Forbid        # skip next run if previous backup is still running
  startingDeadlineSeconds: 300
  successfulJobsHistoryLimit: 3
  failedJobsHistoryLimit: 2
  jobTemplate:
    spec:
      backoffLimit: 2
      template:
        spec:
          restartPolicy: OnFailure
          containers:
            - name: backup
              image: postgres:15-alpine
              command: ["sh", "-c", "pg_dump ..."]
```

You can trigger a `CronJob` immediately during testing without waiting for the clock (this illustrative command previews Stage 3's `apollo-db-backup`, which is not deployed in Stage 1; practice on a live `CronJob` in [Write and change workloads with kubectl, Task 3](../../operate/kubectl-from-blank.md#task-3-a-job-and-a-cronjob-from-scratch)):

```bash
# Illustrative (Stage 3) — apollo-db-backup is not deployed in Stage 1
kubectl create job --from=cronjob/apollo-db-backup manual-backup-1 -n apollo-airlines
```

## InitContainers vs. Native Sidecars

When a Pod needs helper logic alongside your application container, Kubernetes distinguishes two very different patterns:

1. **Classic `initContainers` (run to completion before the app starts):** Every init container runs **sequentially** and must exit `0` before `kubelet` starts `spec.containers`. Classic use case: waiting for `booking-db` TCP readiness or fetching configuration into an `emptyDir` shared volume before `booking` boots.
2. **Native Sidecars (`initContainers` with `restartPolicy: Always`; beta and on by default since Kubernetes 1.29, GA in 1.33; the course cluster runs 1.37):** Adding `restartPolicy: Always` to an `initContainer` turns it into a **sidecar**:
   - `kubelet` starts it **before** the main app containers (and waits for its `startupProbe`/`readinessProbe` if set), ensuring a service-mesh proxy, Vault agent, or OTel collector is listening before the app makes its first network call.
   - It **stays running** for the full life of the Pod and restarts independently if it crashes.
   - **Crucially for `Job`s:** once all regular `spec.containers` exit `0`, `kubelet` automatically sends `SIGTERM` to native sidecars so the `Job` marks `Complete`. (Previously, putting a proxy in `spec.containers` kept the Pod `NotReady`/`Running` forever after the main Job script finished.)

<FlowStepper
  title="Pod Startup & Shutdown: Init vs. Native Sidecar vs. Main App"
  subtitle="Init containers finish before anything else starts; native sidecars start early, stay up alongside the app, and shut down cleanly after the main container exits."
  viewBox="0 0 920 305"
  nodes={[
    {id: "init", label: "1. Classic InitContainer", sublabel: "Runs once, exits 0", x: 30, y: 96, width: 190, height: 64, tone: "warn"},
    {id: "sidecar", label: "2. Native Sidecar", sublabel: "initContainer + restartPolicy: Always", x: 280, y: 96, width: 240, height: 64, tone: "edge"},
    {id: "app", label: "3. Main App Container", sublabel: "spec.containers[]", x: 585, y: 96, width: 195, height: 64, tone: "workload"},
    {id: "stop", label: "4. kubelet stops sidecar", sublabel: "SIGTERM after main exits", x: 280, y: 230, width: 240, height: 54, tone: "control"},
    {id: "done", label: "5. Pod Succeeded → Job Complete", sublabel: "all containers finished", x: 585, y: 230, width: 240, height: 54, tone: "data"}
  ]}
  edges={[
    {id: "e1", from: "init", to: "sidecar", label: "Exit 0", tone: "warn"},
    {id: "e2", from: "sidecar", to: "app", label: "Started / Ready", tone: "edge"},
    {id: "e3", from: "app", to: "stop", label: "Main exits 0", tone: "data"},
    {id: "e4", from: "stop", to: "sidecar", label: "SIGTERM", dashed: true, tone: "control"},
    {id: "e5", from: "stop", to: "done", label: "Sidecar exits", tone: "data"}
  ]}
  steps={[
    {
      title: "1. Sequential initContainers run first",
      badge: "Startup gate",
      description: "Each regular initContainer executes in order and must exit 0 before sidecars or app containers start.",
      activeNodes: ["init"],
      activeEdges: ["e1"]
    },
    {
      title: "2. Native sidecar boots before the app",
      badge: "restartPolicy: Always",
      description: "A sidecar declared under initContainers with restartPolicy: Always starts next and remains alive in the background.",
      activeNodes: ["sidecar"],
      activeEdges: ["e2"]
    },
    {
      title: "3. Main application serves traffic or runs batch work",
      badge: "spec.containers",
      description: "Once the sidecar passes startup, the main app container runs with the sidecar already listening on localhost.",
      activeNodes: ["sidecar", "app"],
      activeEdges: []
    },
    {
      title: "4. Main container exits 0: kubelet stops the sidecar",
      badge: "No hanging Jobs",
      description: "Once every regular container has finished, kubelet sends SIGTERM to native sidecars (in reverse start order). The sidecar is not waited on forever.",
      activeNodes: ["app", "stop", "sidecar"],
      activeEdges: ["e3", "e4"]
    },
    {
      title: "5. All containers done: Pod Succeeded, Job Complete",
      badge: "Complete",
      description: "With the sidecar gone, the Pod phase becomes Succeeded and the Job controller counts the completion. Cause runs left to right: main exits → sidecar stopped → Job Complete.",
      activeNodes: ["stop", "done"],
      activeEdges: ["e5"]
    }
  ]}
/>

### Try it: Native sidecar in a finite Job (throwaway check)

Standalone mechanism check on `kind-apollo11`. It uses `busybox:1.36.1`, already cached by Ignition; delete the Job afterwards.

```bash
kubectl apply -f - <<'YAML'
apiVersion: batch/v1
kind: Job
metadata:
  name: sidecar-demo
  namespace: apollo-airlines
spec:
  template:
    spec:
      restartPolicy: Never
      initContainers:
        - name: log-tailer
          image: busybox:1.36.1
          restartPolicy: Always     # makes this a native sidecar
          # trap: exit cleanly on SIGTERM (a shell running as PID 1 ignores it otherwise)
          command: ["sh", "-c", "trap 'echo sidecar-stopping; exit 0' TERM; while true; do echo sidecar-alive; sleep 1; done"]
      containers:
        - name: worker
          image: busybox:1.36.1
          command: ["sh", "-c", "echo worker-running; sleep 4; echo worker-done"]
YAML

kubectl wait --for=condition=Complete job/sidecar-demo -n apollo-airlines --timeout=30s
kubectl logs job/sidecar-demo -n apollo-airlines -c log-tailer
kubectl delete job sidecar-demo -n apollo-airlines
```

Even though `log-tailer` runs an infinite loop, `job/sidecar-demo` completes a few seconds after `worker` exits, because `restartPolicy: Always` inside `initContainers` tells the kubelet to stop the sidecar once every regular container has finished. The last log line is `sidecar-stopping`.

Recorded on `kind-apollo11` (Kubernetes v1.37.0) on 2026-12-11: the Job reached `Complete` in about 7.5 seconds. Without the `trap`, the same Job took more than 30 seconds: `sh` running as PID 1 ignores `SIGTERM`, so the kubelet waits out the default `terminationGracePeriodSeconds: 30` and then kills the sidecar. A real sidecar must handle `SIGTERM`, or every Job that uses it gets 30 seconds slower.

<KnowledgeCheck
  title="Check your understanding"
  questions={[
    {
      question: "Why do cluster log collectors like Grafana Alloy or Falco deploy as a DaemonSet instead of a Deployment?",
      options: [
        "Deployments cannot mount hostPath volumes.",
        "A DaemonSet automatically schedules exactly one Pod onto every matching node (including newly added nodes).",
        "DaemonSets bypass RBAC checks."
      ],
      answer: 1,
      explanation: "A Deployment places a fixed replica count that can cluster onto a subset of nodes; a DaemonSet ensures 1 Pod per node automatically."
    },
    {
      question: "A nightly CronJob database dump takes 70 minutes on a 60-minute schedule. Which setting prevents two dumps from overlapping?",
      options: [
        "concurrencyPolicy: Forbid",
        "successfulJobsHistoryLimit: 1",
        "restartPolicy: Always"
      ],
      answer: 0,
      explanation: "concurrencyPolicy: Forbid skips the new scheduled run if the previous Job from that CronJob is still active."
    },
    {
      question: "What problem does a native sidecar (initContainer with restartPolicy: Always) solve for Kubernetes Jobs?",
      options: [
        "It lets the Job bypass PodDisruptionBudgets.",
        "It starts before the main container and is automatically terminated by kubelet once the main container exits 0, so the Job doesn't hang.",
        "It forces the Pod onto control-plane nodes."
      ],
      answer: 1,
      explanation: "Placing a long-running helper in spec.containers prevents a Job from ever completing; marking it as a native sidecar under initContainers lets kubelet shut it down cleanly after the main container finishes."
    }
  ]}
/>

**Next chapter:** [Rollouts and rollback](./rollouts-and-rollback)
