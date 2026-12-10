---
title: Topology, scaling, and upgrades
description: "Multi-AZ storage pinning, HPA + Cluster Autoscaler, and a runnable kind node-drain drill."
---

# Topology, scaling, and upgrades

*Lunar Orbit · Planned*

:::warning[Planned module — design reference + runnable `kind` drain drill]
Stage 9 cloud manifests are planned (see [EKS boundary](../../eks)), **but you can run the control-plane inspection and `cordon → drain → uncordon` drill below right now on your local `kind-apollo11` cluster**.
:::

On a single laptop, all three `kind` nodes share one disk and power supply. In a multi-AZ cloud cluster (for example `us-east-1a` and `us-east-1b`), three real-world constraints appear immediately:

1. **Zonal storage pinning:** EBS volumes belong to **one** Availability Zone. `WaitForFirstConsumer` ensures `booking-db-0` and its new EBS volume land in the same AZ initially—but if that AZ fails later, `booking-db-0` cannot mount that volume on a node in another AZ.
2. **HPA stops at node capacity:** HPA adds Pods; **Cluster Autoscaler** watches `Pending` (`Unschedulable`) Pods and adds EC2 worker nodes when current nodes are full.
3. **Upgrades honor drains and PDBs:** Upgrading Kubernetes rolls worker nodes via `cordon` + `drain` (`Eviction API`), which blocks if a `PodDisruptionBudget` (`ALLOWED DISRUPTIONS: 0`) leaves zero headroom.

## Kubernetes upgrade sequence, skew & node autoscaling

- **Strict upgrade order:** Always upgrade **1) Control plane** (`1.33 → 1.34`, never skipping minor versions) → **2) Core add-ons** (`vpc-cni`, `coredns`, `kube-proxy`, `ebs-csi`) → **3) Worker node groups** via cordon + drain (rolling in-place or blue/green node group replacement).
- **Version skew rule:** `kubelet` on worker nodes may lag behind `kube-apiserver` by up to **3 minor versions**, and must **never** be newer than `kube-apiserver`.
- **Why upgrades stall:** Managed node-group drains respect `PodDisruptionBudget`s and `topologySpreadConstraints` (`maxSkew: 1` without enough headroom or `ALLOWED DISRUPTIONS: 0` blocks node replacement indefinitely).
- **Cluster Autoscaler vs. Karpenter:** Stage 9's cloud prototype uses **Cluster Autoscaler** (which adjusts fixed cloud ASG sizes). Production EKS teams frequently adopt **Karpenter** to provision exact-fit Spot/On-Demand EC2 instances directly from `Pending` Pod requirements and actively consolidate underutilized nodes.

## Hands-on on `kind`: Inspect static control-plane Pods and drain a worker

### Part A — Inspect `kube-system` control-plane static Pods

In `kind`, `etcd`, `kube-apiserver`, `kube-controller-manager`, and `kube-scheduler` run as **static Pods** managed directly by `kubelet` from `/etc/kubernetes/manifests/` on `apollo11-control-plane` (on managed EKS, AWS moves those behind the managed API endpoint):

```bash
export KUBE_CONTEXT=kind-apollo11
kubectl --context "$KUBE_CONTEXT" get pods -n kube-system -l tier=control-plane -o wide
kubectl --context "$KUBE_CONTEXT" describe pod kube-apiserver-apollo11-control-plane -n kube-system | grep -E "Controlled By|config.source"
docker exec apollo11-control-plane ls -l /etc/kubernetes/manifests/
```

### Part B — Reversible `cordon → drain → uncordon` on `apollo11-worker`

:::note[Prerequisite for PDB eviction behavior]
Ensure you deployed default or `prod` Helm values (or Stage 4 manifests) where `booking` has `2` replicas and `booking-pdb` is active; `values-dev.yaml` sets `replicas: 1` and `pdb.enabled: false`.
:::

```bash
# 1. Inspect PDB headroom, Pod placement, and PV node affinity
kubectl --context "$KUBE_CONTEXT" get pdb -A
kubectl --context "$KUBE_CONTEXT" get pods -n apollo-airlines-apps -o wide

# 2. Cordon (block new scheduling) and drain apollo11-worker
kubectl --context "$KUBE_CONTEXT" cordon apollo11-worker
kubectl --context "$KUBE_CONTEXT" drain apollo11-worker --ignore-daemonsets --delete-emptydir-data
kubectl --context "$KUBE_CONTEXT" get pods -n apollo-airlines-apps -o wide

# 3. Uncordon and verify full recovery
kubectl --context "$KUBE_CONTEXT" uncordon apollo11-worker
kubectl --context "$KUBE_CONTEXT" wait --for=condition=Ready pod/booking-db-0 -n apollo-airlines-apps --timeout=90s
```

Expected `drain` output (excerpt; Pod names and DaemonSet list vary with what is deployed):

```text
node/apollo11-worker cordoned
Warning: ignoring DaemonSet-managed Pods: kube-system/kindnet-xxxxx, kube-system/kube-proxy-xxxxx, ...
evicting pod apollo-airlines-apps/booking-xxxxx-yyyyy
evicting pod apollo-airlines-apps/booking-db-0
pod/booking-xxxxx-yyyyy evicted
pod/booking-db-0 evicted
node/apollo11-worker drained
```

If you see `error when evicting pods/"booking-..." (will retry after 5s): Cannot evict pod as it would violate the pod's disruption budget.`, the PDB has no headroom (`ALLOWED DISRUPTIONS: 0`). `drain` keeps retrying until another replica is Ready elsewhere or you press `Ctrl+C`.

Observe three real behaviors during the drain:
- **DaemonSets stay.** `--ignore-daemonsets` skips every DaemonSet Pod, for example `kindnet` and `kube-proxy`, plus any observability agents you deployed.
- **`booking` moves safely** (when `ALLOWED DISRUPTIONS: 1`, `booking-pdb` allows evicting one replica onto `apollo11-worker2`; draining a second node simultaneously would be rejected by the Eviction API).
- **Pinned local PVs stall `StatefulSet`s:** If `booking-db-0`'s `local-path` PV is pinned to `apollo11-worker`, its replacement Pod stays `Pending` until `apollo11-worker` uncordons—the exact local equivalent of an EBS volume locked to `us-east-1a`.

### Part C — See the signal Cluster Autoscaler reacts to (`kind`)

kind has no node groups, so nothing adds a node. You can still produce the exact trigger Cluster Autoscaler watches for: an **unschedulable** Pod.

```bash
kubectl --context "$KUBE_CONTEXT" create namespace capacity-lab
kubectl --context "$KUBE_CONTEXT" -n capacity-lab run too-big --image=busybox:1.37.0 \
  --overrides='{"spec":{"containers":[{"name":"too-big","image":"busybox:1.37.0","command":["sleep","3600"],"resources":{"requests":{"cpu":"64"}}}]}}'
kubectl --context "$KUBE_CONTEXT" -n capacity-lab get pod too-big
kubectl --context "$KUBE_CONTEXT" -n capacity-lab get events --field-selector reason=FailedScheduling -o custom-columns=MSG:.message
kubectl --context "$KUBE_CONTEXT" delete namespace capacity-lab
```

Expected output (excerpt):

```text
too-big   0/1   Pending   0   5s
0/3 nodes are available: 1 node(s) had untolerated taint {node-role.kubernetes.io/control-plane: }, 2 Insufficient cpu. preemption: 0/3 nodes are available: ...
```

- **What it proves:** the scheduler cannot place the Pod anywhere for lack of CPU.
- **On EKS:** Cluster Autoscaler reads the same `Pending` + `Insufficient cpu` condition, simulates whether a new node from some node group would fit the Pod, and raises that Auto Scaling Group's desired count. A request larger than any instance type (64 CPUs here) would instead produce `NotTriggerScaleUp`.

### Inspecting Cluster Autoscaler on cloud nodes (planned)

When HPA adds replicas beyond current EC2 capacity and Pods sit `Pending`, Stage 9 inspects Cluster Autoscaler's status ConfigMap and scale-up block events:

```bash
# Planned / Illustrative — not yet in Apollo11 (requires Cluster Autoscaler on EKS)
kubectl -n kube-system get configmap cluster-autoscaler-status -o yaml
kubectl -n apollo-airlines-apps get events --field-selector reason=NotTriggerScaleUp
```

`NotTriggerScaleUp` events explain why a `Pending` Pod did not trigger a new node (for example node-group max size reached, PodDisruptionBudget/topology constraints, or missing node group match).

<KnowledgeCheck
  title="Check your understanding"
  questions={[
    {
      question: "How do HPA and Cluster Autoscaler divide scaling work on managed cloud Kubernetes?",
      options: [
        "HPA provisions EC2 instances; Cluster Autoscaler scales Deployment replicas.",
        "HPA scales Pod replicas; Cluster Autoscaler scales worker nodes when Pods sit Pending due to insufficient node capacity.",
        "Both do the exact same thing."
      ],
      answer: 1,
      explanation: "Pod scaling and node provisioning are two separate loops connected via Pending unschedulable Pods."
    },
    {
      question: "Why does booking-db-0 stay Pending when its AZ-pinned volume's node/zone is unavailable?",
      options: [
        "EBS volumes are single-AZ and cannot attach to worker nodes in a different Availability Zone.",
        "PostgreSQL only runs on control-plane nodes.",
        "WaitForFirstConsumer disables StatefulSets."
      ],
      answer: 0,
      explanation: "Persistent block storage ties Pod scheduling to the zone holding the disk."
    },
    {
      question: "What stops kubectl drain during a node upgrade if only 1 of 2 booking Pods is Ready under booking-pdb (minAvailable: 1)?",
      options: [
        "CoreDNS refuses DNS lookups.",
        "The Eviction API rejects the eviction because ALLOWED DISRUPTIONS is 0.",
        "Metrics-server pauses upgrades."
      ],
      answer: 1,
      explanation: "PodDisruptionBudgets guard voluntary drains via the Eviction API (see Stage 4)."
    }
  ]}
/>

**Next chapter:** [Backup, restore, and teardown](./backup-restore-and-teardown)
