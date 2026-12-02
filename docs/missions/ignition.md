---
title: "Ignition — Ask the Cluster to Fly"
sidebar_label: "Mission briefing"
---

# Ignition: your first cluster

:::info[Module overview]
- **Status:** Runnable local lab (`Apollo11/stages/ignition`)
- **Prerequisites:** [Launchpad](./launchpad) (containers, images, bridge networking)
- **Estimated study time:** 3–4 hours (7 chapters + 3-node `kind` walkthrough)
- **Architectural shift:** Imperative containers on one Docker host → a 3-node Kubernetes cluster where declarative API objects are reconciled by control-plane controllers and node kubelets
:::

## The mission problem

Docker Compose works on a single machine, but it stops at the boundary of that host. If a container crashes, Docker can restart it locally; if the host dies, nothing reschedules the workload onto another machine. There is no cluster-wide desired-state store, no scheduler weighing node capacity, and no controller loop reconciling replica counts or rolling out new versions across nodes.

Ignition strips Apollo Airlines down to a single BusyBox HTTP Pod on a 3-node `kind` cluster so you can observe Kubernetes mechanics without multi-service noise. Before deploying ten workloads, you must know which component owns every step from `kubectl apply` to a listening socket—and which component's events tell you where a stuck Pod stopped.

## What changes in this module

```mermaid
flowchart LR
  U["kubectl apply"] --> API["kube-apiserver"]
  API <--> ETCD[("etcd<br/>desired state")]
  CTRL["kube-controller-manager<br/>Deployment -> ReplicaSet -> Pod"] <--> API
  SCHED["kube-scheduler<br/>binds Pod -> Node"] <--> API
  subgraph NODES["Worker Nodes (kind)"]
    K["kubelet + containerd<br/>pulls image & starts Pod"]
  end
  API <--> K
```

### Control-plane & node responsibilities

| Component | Owns | Observable symptom when it fails |
|---|---|---|
| **`kube-apiserver` + `etcd`** | Authn, authz, admission, schema validation, and persisting desired state | `kubectl apply` rejected immediately with `401`/`403`/`422` |
| **`kube-controller-manager`** | Reconciling `Deployment` → `ReplicaSet` → `Pod` counts | Desired replicas never create Pods or stop updating |
| **`kube-scheduler`** | Selecting a worker node and setting `spec.nodeName` | Pod stays `Pending` with `FailedScheduling` events |
| **`kubelet` + `containerd`** | Pulling images, creating sandboxes, starting and restarting containers | `ImagePullBackOff`, `ErrImagePull`, or `CrashLoopBackOff` |

## Chapter roadmap

| # | Chapter | Focus | Est. Time |
|---|---|---|---|
| 1 | [Why Kubernetes?](../learn/cluster/why-orchestration) | Single-host failure limits and what Kubernetes adds over Docker Compose | 20 min |
| 2 | [Architecture and the basic flow](../learn/cluster/architecture) | Control plane (`apiserver`, `etcd`, `scheduler`, `controller-manager`) vs node (`kubelet`, runtime) | 30 min |
| 3 | [Pods](../learn/cluster/pods) | Shared network/IPC namespace, why a Pod is not a container, and in-place container restarts | 25 min |
| 4 | [The controller loop](../learn/cluster/controller-loop) | Level-triggered watch loops: comparing desired state (`spec`) against observed state (`status`) | 25 min |
| 5 | [ReplicaSets](../learn/cluster/replicasets) | Maintaining N Pods via label selectors and `metadata.ownerReferences` | 25 min |
| 6 | [Deployments](../learn/cluster/deployments) | Managing ReplicaSet revisions for rolling updates and rollbacks | 25 min |
| 7 | [Objects and the API server](../learn/cluster/objects-and-api) | Authn, authz, admission controllers, validation, and etcd persistence before `kubectl` returns | 25 min |

## Hands-on walkthrough & lab track

Follow the [Ignition walkthrough](../ignition) from `Apollo11/stages/ignition`.

In the walkthrough you will:
- **Build** the primary 3-node `kind` cluster (`kind-apollo11`: 1 control-plane + 2 workers via `stages/ignition/kind-config.yaml`), launch an imperative BusyBox HTTP Pod, and then replace it with the committed declarative manifest. (For low-RAM machines, a single-node `kind-apollo11-dev` alternative exists in `stages/ignition/kind-config-single.yaml`; do not run both clusters simultaneously because host `extraPortMappings` `30080–30084` and `30443` overlap, and note that later Stage 4 placement and Stage 7 scaling labs assume 2 worker nodes.)
- **Inspect** the recurring troubleshooting ladder on every workload: `kubectl get`, `kubectl describe`, cluster events, container logs, and a real HTTP response.
- **Break (Experiment 1 — container crash):** Kill the supervised HTTP process inside the Pod and observe the kubelet restart the container in place while keeping the same Pod UID.
- **Break (Experiment 2 — bare Pod deletion):** Delete the unmanaged Pod and see that nothing recreates it until you reapply the manifest, which produces a brand-new Pod UID.
- **Recover & verify** with `scripts/verify.sh` (14 checks), proving recovery through an HTTP response rather than object existence alone.

## Readiness gate: before you move on

You are ready for Stage 1 when you can answer these without checking notes:

1. When you submit a Pod manifest, which component chooses the target node, and which component pulls the image and starts the container?
2. A container process crashes vs a bare Pod is deleted: which component reacts in each case, and what happens to the Pod's UID?
3. `kubectl apply -f pod.yaml` exits with status `0`. What has actually completed at that moment, and what has *not* happened yet?
4. A Pod is stuck in `Pending`. Which component's events do you inspect first?
5. A Pod is stuck in `ImagePullBackOff`. Which component is reporting the failure, and why is the scheduler not involved?
