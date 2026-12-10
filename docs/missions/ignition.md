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

<ArchitectureCanvas
  title="Ignition Cluster Model: 3-Node kind Architecture"
  subtitle="Every component reads and writes desired vs. observed state through kube-apiserver—never via direct node RPCs."
  flow={["kubectl apply", "kube-apiserver (:6443)", "etcd (store)", "kube-scheduler + controllers", "kubelet + containerd"]}
  zones={[
    {
      id: "cli",
      title: "Operator CLI",
      subtitle: "127.0.0.1:6443",
      tone: "edge",
      items: [
        {
          id: "kubectl",
          name: "kubectl",
          badge: "REST client",
          sublabel: "apply · get · describe · logs",
          tone: "edge",
          connectsTo: ["apiserver"],
          detail: "Submits stages/ignition/pod.yaml to kube-apiserver and exits 0 as soon as etcd persists the object—before scheduling or image pulling finishes."
        }
      ]
    },
    {
      id: "cp",
      title: "Control Plane",
      subtitle: "apollo11-control-plane",
      tone: "control",
      items: [
        {
          id: "apiserver",
          name: "kube-apiserver",
          badge: ":6443",
          sublabel: "Authn/Authz + Admission + Watch",
          tone: "control",
          connectsTo: ["etcd", "sched", "cm", "kubelet"],
          detail: "The sole gateway to cluster state. Validates schemas, serves Watch streams, and rejects bad manifests immediately with 401/403/422."
        },
        {
          id: "etcd",
          name: "etcd",
          badge: "Store",
          sublabel: "MVCC key-value store",
          tone: "data",
          detail: "Persists desired cluster objects and resourceVersion counters. Never talks to kubectl, kubelet, or schedulers directly."
        },
        {
          id: "sched",
          name: "kube-scheduler",
          badge: "Placement",
          sublabel: "Writes spec.nodeName",
          tone: "control",
          connectsTo: ["apiserver"],
          detail: "Watches unscheduled Pods, filters taints/resources, and assigns spec.nodeName. Pods stuck Pending show FailedScheduling events here."
        },
        {
          id: "cm",
          name: "kube-controller-manager",
          badge: "Loops",
          sublabel: "Deployment -> ReplicaSet -> Pod",
          tone: "control",
          connectsTo: ["apiserver"],
          detail: "Runs reconciliation loops comparing desired spec against observed status. Bare Pods without a controller are never replaced if deleted."
        }
      ]
    },
    {
      id: "workers",
      title: "Worker Nodes",
      subtitle: "apollo11-worker & worker2",
      tone: "worker",
      items: [
        {
          id: "kubelet",
          name: "kubelet + containerd",
          badge: "Node Agent",
          sublabel: "CRI + kindnet CNI (10.244.0.0/16)",
          tone: "workload",
          detail: "Pulls busybox:1.36.1, creates the pause sandbox, starts apollo-shell, restarts crashed containers in place (same UID), and reports ImagePullBackOff/CrashLoopBackOff."
        }
      ]
    }
  ]}
/>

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
| 1 | [Why Kubernetes?](../learn/cluster/why-orchestration) | Where single-host Compose stops and what Kubernetes reconciliation adds | 15 min |
| 2 | [Architecture and the basic flow](../learn/cluster/architecture) | Boot your 3-node `kind` cluster right away and meet the control-plane and node parts live | 20 min |
| 3 | [Objects and the API server](../learn/cluster/objects-and-api) | Master `api-resources`, `explain`, `--dry-run`, `diff`, Labels vs. Annotations, and the 5-rung evidence ladder | 20 min |
| 4 | [Pods](../learn/cluster/pods) | Run `apollo-shell`, watch in-place container restarts, and prove bare Pods aren't self-healing | 20 min |
| 5 | [ReplicaSets](../learn/cluster/replicasets) | Build a 3-replica set, watch replacement after delete, and quarantine a Pod by label | 20 min |
| 6 | [Deployments](../learn/cluster/deployments) | Roll out `v1` → `v2`, stall a broken image tag safely, and roll back with `rollout undo` | 20 min |
| 7 | [The controller loop](../learn/cluster/controller-loop) | Pause `kube-controller-manager` to prove how Kubernetes recovers from missed events | 20 min |

## Hands-on walkthrough & lab track

Follow the [Ignition walkthrough](../ignition) from `Apollo11/stages/ignition` once you finish the chapters (or alongside them—Chapter 2 starts the same `kind-apollo11` cluster).

<LabCard
  title="Ignition: Stand Up kind-apollo11 & Run First Pod Experiments"
  badge="14 CHECKS"
  directory="Apollo11 (repo root)"
  command="kind get clusters | grep -qx apollo11 || kind create cluster --config stages/ignition/kind-config.yaml && kubectl apply -f stages/ignition/pod.yaml && bash stages/ignition/scripts/verify.sh"
  environment="kind + kubectl (3-node cluster)"
  duration="25–30 min"
  verify="kind-apollo11 Ready, apollo-shell Pod Serving HTTP, and 14/14 checks pass."
  walkthroughTo="/docs/ignition"
  walkthroughLabel="Open Ignition walkthrough →"
/>

In the walkthrough you will:
- **Verify** your 3-node `kind` cluster (`kind-apollo11`: 1 control-plane + 2 workers via `stages/ignition/kind-config.yaml`) and run the declarative BusyBox HTTP Pod. (For low-RAM machines, `stages/ignition/kind-config-single.yaml` provides a single-node alternative, though Stages 4 and 7 assume 2 workers.)
- **Inspect** the troubleshooting ladder: `kubectl get`, `kubectl describe`, cluster events, container logs, and a real HTTP response.
- **Break & recover** both an in-place container crash and a bare Pod deletion, then pass `scripts/verify.sh` (14 checks).

Right after the walkthrough, [Operate kind clusters](../operate/kind-operations.md) has you write a kind config, export node logs, and run Break-and-Fix drills yourself (Tasks 1, 2, 4, 5, and Break-and-Fix all run in Ignition; only Task 3 uses Stage 1). After Stage 1, [Debug broken workloads](../operate/debugging-workloads.md) applies Ignition's one-column rule to faults you are not told about.

**Start reading:** [Why Kubernetes?](../learn/cluster/why-orchestration).
