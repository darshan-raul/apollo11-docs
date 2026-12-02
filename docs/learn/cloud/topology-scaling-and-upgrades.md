---
title: Topology, scaling, and upgrades
description: "Zones and volumes, Pod vs node scaling, and upgrades as compatibility checks."
---

# Topology, scaling, and upgrades

:::note[Conceptual chapter · Stage 9 planned]
Stage 9 (*Lunar Orbit*) is **planned** in [`ROADMAP.md`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/ROADMAP.md). The multi-AZ VPC, node-group tags, and `ebs-gp3` `StorageClass` excerpts below come from the structurally reviewed `stages/eks/` prototype (see the [EKS boundary](../../eks)), which has not yet been verified through a live AWS lifecycle.
:::

:::info[What you will learn]
By the end of this chapter, you will be able to:
- Explain how Availability Zone (AZ) topology constrains EBS-backed StatefulSets (`identity-db`, `flight-db`, `booking-db`) and why `WaitForFirstConsumer` solves *initial* placement but not *zone loss*.
- Trace an end-to-end scale-out across two coupled loops: **HPA** (adding Pods) and **Cluster Autoscaler** (adding EC2 worker nodes for `Unschedulable` Pods).
- Inspect static control-plane Pods and run a reversible `cordon → drain → uncordon` drill on `kind-apollo11` to observe PDB and local-PV pinning mechanics directly.
- Treat a managed Kubernetes upgrade as an ordered compatibility and behavioral-verification sequence rather than a one-click control-plane bump.
:::

## Three multi-AZ failures kind hides: zonal EBS, Pending scale-outs, and stalled drains

In `kind`, all worker containers share one host, one disk, and zero network partitions between nodes. Moving Apollo Airlines to a multi-AZ AWS region (`us-east-1a` and `us-east-1b` in the `stages/eks/` prototype) immediately exposes three coupled operational failures:

1. **Zonal storage pinning:** `booking-db-0` writes to a 1Gi `gp3` EBS volume in `us-east-1a`. If the node in `us-east-1a` is terminated or `us-east-1a` loses capacity, `booking-db-0` stays `Pending`—even if `us-east-1b` has 80% free CPU—because an EBS volume cannot attach across AZ boundaries.
2. **Half-finished autoscaling:** Under a k6 traffic spike (Stage 7), `search-hpa` scales `Deployment/search` desired replicas from 2 toward 8 (up to `maxReplicas: 10`). Five Pods schedule onto the two `t3.small` nodes, and the remaining three sit `Pending` (`Insufficient cpu`) because HPA only creates Pod objects—it cannot provision EC2 instances.
3. **Upgrade disruption:** Upgrading the EKS control plane from `1.30` to `1.31` succeeds in the AWS console, but draining worker nodes stalls on a misconfigured PDB, or an outdated `vpc-cni` / `aws-load-balancer-controller` add-on breaks new Pod networking after nodes roll.

## How AZ topology, CSI binding, HPA, and Cluster Autoscaler interact

### 1. How `WaitForFirstConsumer` prevents initial cross-AZ deadlocks

Every EC2 worker node receives a standard topology label from the cloud controller: `topology.kubernetes.io/zone=us-east-1a` (or `us-east-1b`). Every dynamically provisioned EBS PersistentVolume receives a matching `nodeAffinity` constraint (`topology.ebs.csi.aws.com/zone=us-east-1a`).

- If a `StorageClass` uses `volumeBindingMode: Immediate`, the EBS CSI driver creates the volume in an arbitrary AZ *before* `kube-scheduler` chooses a node for `booking-db-0`. If the Pod has other constraints (or resources are only available in `us-east-1b`), the Pod and PV land in opposite AZs and deadlock.
- With `volumeBindingMode: WaitForFirstConsumer` (configured in `stages/eks/terraform/storage/storageclass.tf`), the PVC remains `Pending` until `kube-scheduler` selects a node with sufficient CPU/memory (say, `node-1a` in `us-east-1a`). The scheduler annotates the PVC with `volume.kubernetes.io/selected-node`, and only then does `aws-ebs-csi-driver` call `ec2:CreateVolume` in `us-east-1a`.

<ComparisonView
  title="Single-AZ EBS Lockout: WaitForFirstConsumer Creation vs. AZ Outage"
  subtitle="EBS volumes cannot span Availability Zones — a StatefulSet pinned to a zone-locked PVC stays Pending even when another AZ has idle worker nodes."
  left={{
    title: "Initial Scheduling (Healthy Cluster)",
    badge: "WaitForFirstConsumer",
    tone: "workload",
    summary: "booking-db-0 and unbound PVC pg-data-booking-db-0 are evaluated together by kube-scheduler.",
    points: [
      {label: "Scheduler choice", value: "Selects Worker Node in us-east-1a"},
      {label: "Volume provisioning", value: "EBS CSI creates gp3 volume in us-east-1a with matching nodeAffinity"},
      {label: "Normal operation", value: "EBS attaches cleanly and booking-db-0 runs Ready"},
    ],
    verdict: "WaitForFirstConsumer aligns Pod AZ and EBS AZ cleanly on day one.",
  }}
  right={{
    title: "AZ Failure (us-east-1a Unavailable)",
    badge: "Stuck Pending!",
    tone: "danger",
    summary: "Replacement booking-db-0 cannot move to healthy us-east-1b because its PVC enforces nodeAffinity: us-east-1a.",
    points: [
      {label: "Healthy Node in us-east-1b", value: "Rejected immediately by VolumeNodeAffinity predicate"},
      {label: "Pod state", value: "booking-db-0 remains Pending until us-east-1a returns or DB HA restores in another AZ"},
      {label: "Mitigation", value: "Use multi-AZ replication (primary + standby or managed RDS) + tested off-AZ backups"},
    ],
    verdict: "Single-AZ block volumes provide local persistence — NOT cross-AZ high availability.",
  }}
/>

:::warning[`WaitForFirstConsumer` does not make EBS multi-zone]
Once the EBS volume is created in `us-east-1a`, its `PersistentVolume.spec.nodeAffinity` permanently pins `booking-db-0` to `us-east-1a`. Surviving an entire AZ outage for a database requires **application-level replication** across AZs (for example, CloudNativePG primary in `1a` + streaming replica in `1b`, or Amazon RDS Multi-AZ) or a **snapshot restore** into `1b`—not just `WaitForFirstConsumer`.
:::

### 2. Stateless spread vs. stateful pinning

Stateless Apollo services (`identity`, `flight`, `booking`, `search`, `notification`, `frontend`) have no PVCs. Combining Stage 4's `topologySpreadConstraints` (`topologyKey: topology.kubernetes.io/zone`) with a `PodDisruptionBudget` (`minAvailable: 1`) spreads replicas across `us-east-1a` and `us-east-1b` so losing one node or one AZ leaves at least one healthy Pod serving requests through Envoy Gateway.

### 3. Pod scaling (HPA) vs. node scaling (Cluster Autoscaler)

Pod autoscaling and node autoscaling are two separate controllers watching different signals:

| Controller | Input Signal | Action Taken | What It Cannot Solve |
|---|---|---|---|
| **HPA** (Stage 7) | CPU/memory utilization or custom metrics | Adjusts `Deployment.spec.replicas` | Exhausted cluster node capacity; downstream DB bottleneck |
| **Cluster Autoscaler** (Stage 9) | Pods in `Pending` state with condition `PodScheduled=False` (`Reason: Unschedulable`) | Calls AWS Auto Scaling Group (ASG) `SetDesiredCapacity` to add EC2 nodes | Missing `metrics-server`; impossible `nodeAffinity`; `ResourceQuota` limits; EBS zone mismatch if ASG has no subnet in that AZ |

<FlowStepper
  title="Two-Tier Cloud Autoscaling: HPA + Cluster Autoscaler"
  subtitle="HPA scales Pods inside existing node capacity; when Pods go unschedulable, Cluster Autoscaler grows the EC2 Auto Scaling Group so kube-scheduler can finish placement."
  viewBox="0 0 780 230"
  nodes={[
    {id: "hpa", label: "HPA (search-hpa)", sublabel: "CPU > 70% -> 2 -> 6 Pods", x: 95, y: 115, width: 165, height: 64, tone: "workload"},
    {id: "sched", label: "kube-scheduler", sublabel: "2 fit · 2 Pending (Unschedulable)", x: 315, y: 115, width: 185, height: 68, tone: "control"},
    {id: "ca", label: "Cluster Autoscaler", sublabel: "Watches FailedScheduling Pods", x: 540, y: 55, width: 170, height: 60, tone: "warn"},
    {id: "asg", label: "AWS Auto Scaling Group", sublabel: "Nodes 2 -> 3 · Ready in EKS", x: 540, y: 175, width: 175, height: 60, tone: "data"},
  ]}
  edges={[
    {id: "e1", from: "hpa", to: "sched", label: "Scale 2 -> 6 Pods", tone: "workload"},
    {id: "e2", from: "sched", to: "ca", label: "2 Pending (Insufficient cpu)", dashed: true, tone: "warn"},
    {id: "e3", from: "ca", to: "asg", label: "Increase ASG 2 -> 3", tone: "data"},
    {id: "e4", from: "asg", to: "sched", label: "New Node Ready -> Bind 2", tone: "control"},
  ]}
  steps={[
    {
      title: "1. k6 / passenger surge pushes CPU > 70% -> HPA scales 2 -> 6 Pods",
      badge: "Pod tier",
      description: "search-hpa detects sustained CPU > 70% target and raises search Deployment replicas from 2 to 6.",
      activeNodes: ["hpa", "sched"],
      activeEdges: ["e1"],
    },
    {
      title: "2. kube-scheduler binds 2 new Pods; remaining 2 stay Pending",
      badge: "Insufficient cpu",
      description: "Existing nodes only have room for 2 of the 4 added Pods. The final 2 Pods stay Pending with FailedScheduling.",
      activeNodes: ["sched"],
      activeEdges: ["e2"],
    },
    {
      title: "3. Cluster Autoscaler detects unschedulable Pods and expands ASG 2 -> 3",
      badge: "Node tier",
      description: "Cluster Autoscaler matches a compatible Node Group and increases desired EC2 ASG capacity from 2 to 3 nodes.",
      activeNodes: ["ca", "asg"],
      activeEdges: ["e3"],
    },
    {
      title: "4. New EC2 node joins EKS & turns Ready",
      badge: "Node Ready",
      description: "EC2 boots, kubelet registers with EKS, VPC CNI / DaemonSets initialize, and node condition flips to Ready.",
      activeNodes: ["asg", "sched"],
      activeEdges: ["e4"],
    },
    {
      title: "5. Remaining 2 Pods bind, pass /healthz/ready, and serve traffic",
      badge: "6/6 Ready",
      description: "Scheduler binds the remaining 2 Pods onto the fresh EC2 worker; EndpointSlice adds them once /healthz/ready passes.",
      activeNodes: ["sched", "hpa"],
      activeEdges: [],
    },
  ]}
/>

Notice why **scale-up latency compounds**: HPA evaluation interval + Pod creation + Cluster Autoscaler scan + EC2 instance boot + containerd image pull from ECR + `/healthz/ready` probe success. In a cloud cluster, a cold node scale-out takes **2–4 minutes**, not seconds.

### What topology, scaling, and upgrade controls do NOT do

| Mechanism | What It Does | What It Does NOT Do |
|---|---|---|
| `WaitForFirstConsumer` | Picks a matching AZ on first PVC bind | Does **not** move or replicate an existing EBS PV across AZs |
| `search-hpa` | Adjusts `Deployment/search` `spec.replicas` | Does **not** provision EC2 worker nodes when CPU is exhausted |
| `Cluster Autoscaler` | Scales ASG capacity for `Unschedulable` Pods | Does **not** override `ResourceQuota` or cross-AZ PV `nodeAffinity` (unless per-AZ ASGs exist) |
| `PodDisruptionBudget` (`booking-pdb`, `frontend-pdb`) | Blocks voluntary evictions via the Eviction API (`kubectl drain`) | Does **not** prevent involuntary node crashes, OOMKills, or `kubectl delete pod --force` |
| EKS control-plane upgrade | Upgrades `kube-apiserver`, `etcd`, `kube-scheduler`, and `kube-controller-manager` | Does **not** upgrade worker AMIs, `kubelet`, `vpc-cni`, or `aws-load-balancer-controller` |

## Prototype node-group scaling configuration and AZ constraints

In `stages/eks/terraform/cluster/node-groups.tf`, the prototype prepares the Managed Node Group for multi-AZ placement and Cluster Autoscaler discovery:

```hcl
# Prototype reference from stages/eks/terraform/cluster/node-groups.tf
# (Not yet verified by a live AWS lifecycle)
locals {
  node_groups = {
    dev-nodes = {
      name          = "${var.cluster_name}-dev-nodes"
      instance_type = var.node_instance_type   # e.g. t3.small
      capacity_type = var.node_capacity_type   # SPOT or ON_DEMAND

      desired_size = var.node_group_desired_size # 2
      min_size     = var.node_group_min_size     # 2
      max_size     = var.node_group_max_size     # 3

      # Span both private subnets (us-east-1a + us-east-1b) for multi-AZ scheduling
      subnet_ids = module.vpc.private_subnets
      ami_type   = "AL2023_x86_64_STANDARD"

      # Auto-discovery tags required by Cluster Autoscaler to manage this ASG
      tags = merge(local.common_tags, {
        "k8s.io/cluster-autoscaler/enabled"             = "true"
        "k8s.io/cluster-autoscaler/${var.cluster_name}" = "owned"
      })
    }
  }
}
```

:::tip[Multi-AZ node groups + EBS: one single-AZ node group/ASG per AZ for stateful workloads]
If a single Auto Scaling Group spans both `us-east-1a` and `us-east-1b`, Cluster Autoscaler cannot guarantee *which* AZ AWS will pick when incrementing `desired_size` by 1. If `booking-db-0` is stuck `Pending` needing a node in `us-east-1a`, AWS might launch the new node in `us-east-1b` instead. Production stateful clusters running **Cluster Autoscaler** solve this by creating **one single-AZ node group/ASG per AZ** (`us-east-1a` and `us-east-1b`), so Cluster Autoscaler targets the exact ASG whose subnet matches the Pod's EBS `nodeAffinity`.
:::

## Upgrades as an ordered compatibility pipeline

A Kubernetes minor upgrade (for example, `1.30 → 1.31`) is governed by the [Kubernetes Version Skew Policy](https://kubernetes.io/releases/version-skew-policy/) and touches five distinct layers. Never treat it as a single button click:

1. **Pre-flight audit:** Check removed/deprecated Kubernetes APIs across Helm charts and CRDs (Gateway API, Envoy Gateway, Prometheus Operator), verify EKS add-on version compatibility matrices, and confirm `PodDisruptionBudget`s do not have `minAvailable == replicas` (which blocks drains permanently).
2. **Control-plane upgrade:** Upgrade the EKS control plane first (`kube-apiserver` leads `kubelet` by at most 3 minor versions in Kubernetes 1.28+, and EKS requires minor-by-minor steps).
3. **Add-on upgrades:** Update `vpc-cni`, `coredns`, `kube-proxy`, `aws-ebs-csi-driver`, and `aws-load-balancer-controller` to versions validated for the new minor release.
4. **Worker node rolling replacement:** Update the Managed Node Group AMI/version. EKS cordons a node, evicts Pods honoring PDBs and `preStop` / `terminationGracePeriodSeconds` (Stage 4), terminates the old EC2 instance, and brings up a replacement.
5. **Behavioral verification:** Run real passenger checks (`POST /api/bookings`, login round-trip, DB row counts, NLB target health) *during* and *after* the drain—not just `kubectl get nodes`.

## Hands-on on kind: static control-plane Pods and reversible node drains

You do not need a live EKS cluster to observe how node taints, `PodDisruptionBudget` eviction blocks, local PV node affinity, and control-plane Pods actually behave. First inspect the API schema fields on your local `kind-apollo11` cluster:

```bash
kubectl --context kind-apollo11 api-resources | grep -E 'node|poddisruptionbudget|horizontalpodautoscaler'
kubectl --context kind-apollo11 explain node.spec.taints
kubectl --context kind-apollo11 explain pdb.spec
kubectl --context kind-apollo11 explain pod.spec.topologySpreadConstraints
kubectl --context kind-apollo11 explain hpa.spec.behavior
```

### Part A — Inspect `kube-system` control-plane static Pods

In `kind` (3-node `apollo11` cluster), control-plane components run as **static Pods** managed directly by the `kubelet` on `apollo11-control-plane`—not scheduled by `kube-scheduler`:

```bash
kubectl --context kind-apollo11 get pods -n kube-system -l tier=control-plane -o wide
```

```text
NAME                                           READY   STATUS    RESTARTS   AGE   IP           NODE
etcd-apollo11-control-plane                    1/1     Running   0          45m   172.18.0.2   apollo11-control-plane
kube-apiserver-apollo11-control-plane          1/1     Running   0          45m   172.18.0.2   apollo11-control-plane
kube-controller-manager-apollo11-control-plane 1/1     Running   0          45m   172.18.0.2   apollo11-control-plane
kube-scheduler-apollo11-control-plane          1/1     Running   0          45m   172.18.0.2   apollo11-control-plane
```

```bash
kubectl --context kind-apollo11 describe pod kube-apiserver-apollo11-control-plane -n kube-system | grep -E "Controlled By|config.source"
```

```text
Controlled By:  Node/apollo11-control-plane
Annotations:    kubernetes.io/config.source: file
```

```bash
kubectl --context kind-apollo11 get pods -n kube-system -l component=etcd -o wide
docker exec apollo11-control-plane ls -l /etc/kubernetes/manifests/
```

Because `Controlled By: Node/apollo11-control-plane` and `kubernetes.io/config.source: file` point to manifests on disk (`/etc/kubernetes/manifests/`), the control-plane `kubelet` boots them before the scheduler even exists and mirrors them as read-only Pods in `kube-apiserver`. On Amazon EKS, AWS moves those control-plane Pods and `etcd` behind the managed API endpoint—you inspect API health via `kubectl get --raw /readyz`, while your `kubectl drain` commands only touch worker nodes.

### Part B — Reversible `cordon` → `drain` → `uncordon` on `apollo11-worker`

:::note[Lab prerequisites]
This drill assumes Stage 4 raw manifests or Stage 5–7 default Helm/prod values (`replicas: 2` with `booking-pdb` and `frontend-pdb` active). If you deployed `stages/stage7/helm/apollo11/values-dev.yaml`, `pdb.enabled` is `false` and `replicas` is `1`, so no PDB eviction block occurs until you use default/prod values or Stage 4.
:::

**1. Inspect pre-drain PDB headroom, Pod placement, and PV node affinity:**

```bash
kubectl --context kind-apollo11 get pdb -A
kubectl --context kind-apollo11 get pods -n apollo-airlines-apps -o wide
kubectl --context kind-apollo11 get pv -o custom-columns=NAME:.metadata.name,CLAIM:.spec.claimRef.name,NODE:.spec.nodeAffinity.required.nodeSelectorTerms[0].matchExpressions[0].values[0]
```

Identify which worker hosts `booking-db-0` (for example, `apollo11-worker`) and confirm `booking` has two replicas spread across `apollo11-worker` and `apollo11-worker2`, giving `booking-pdb` `ALLOWED DISRUPTIONS: 1`.

**2. Cordon `apollo11-worker` (block new scheduling without evicting existing Pods):**

```bash
kubectl --context kind-apollo11 cordon apollo11-worker
kubectl --context kind-apollo11 get node apollo11-worker
# STATUS: Ready,SchedulingDisabled
kubectl --context kind-apollo11 describe node apollo11-worker | grep -A 3 Taints
# Taints: node.kubernetes.io/unschedulable:NoSchedule
```

**3. Drain `apollo11-worker` and observe DaemonSet skips, PDBs, and PV pinning:**

```bash
kubectl --context kind-apollo11 drain apollo11-worker --ignore-daemonsets --delete-emptydir-data
kubectl --context kind-apollo11 get pods -n apollo-airlines-apps -o wide
```

Observe three behaviors directly:
- **DaemonSets stay:** `kindnet` and `kube-proxy` remain on `apollo11-worker` because `--ignore-daemonsets` skips node-scoped DaemonSet Pods.
- **PDB permits one eviction:** The `booking` Pod on `apollo11-worker` is evicted via the Eviction API (allowed because `booking-pdb` has `ALLOWED DISRUPTIONS: 1`), executes `preStop: sleep 5`, and reschedules onto `apollo11-worker2`. If you now tried to drain `apollo11-worker2` while only 1 `booking` Pod is Ready (`ALLOWED DISRUPTIONS: 0`), the Eviction API would refuse with `Cannot evict pod as it would violate the pod's disruption budget`.
- **PV node affinity pins StatefulSets:** If `booking-db-0`'s `standard` (`rancher.io/local-path`) PV is pinned to `apollo11-worker`, its replacement Pod stays `Pending` (`FailedScheduling: ... volume node affinity conflict` / `unschedulable`)—the exact local equivalent of an EBS volume locked to `us-east-1a`.

**4. Uncordon `apollo11-worker` and prove behavioral recovery:**

```bash
kubectl --context kind-apollo11 uncordon apollo11-worker
kubectl --context kind-apollo11 get nodes
kubectl --context kind-apollo11 wait --for=condition=Ready pod/booking-db-0 -n apollo-airlines-apps --timeout=90s
curl -sk https://flight.apollo.local/api/flights | head -c 200
```

### Conceptual EKS multi-AZ diagnostics

On a cloud cluster, always separate **desired**, **created**, **scheduled**, and **ready** Pods when debugging topology or scaling:

```bash
# 1. Inspect node AZ distribution and capacity
kubectl get nodes -L topology.kubernetes.io/zone,node.kubernetes.io/instance-type
```

```text
NAME                         STATUS   ROLES    AGE   VERSION               ZONE         INSTANCE-TYPE
ip-10-0-17-10.ec2.internal   Ready    <none>   40m   v1.31.2-eks-a737599   us-east-1a   t3.small
ip-10-0-21-88.ec2.internal   Ready    <none>   40m   v1.31.2-eks-a737599   us-east-1b   t3.small
```

```bash
# 2. Check why a Pod is Pending (CPU shortage vs. volume zone affinity)
kubectl describe pod booking-db-0 -n apollo-airlines-apps | grep -A 6 "^Events:"
```

```text
Events:
  Type     Reason            Age   From               Message
  ----     ------            ----  ----               -------
  Warning  FailedScheduling  18s   default-scheduler  0/2 nodes are available: 1 node(s) had volume node affinity conflict, 1 node(s) were unschedulable.
```

```bash
# 3. Inspect PV nodeAffinity to see which AZ owns the EBS volume
kubectl get pv -o custom-columns=NAME:.metadata.name,CLAIM:.spec.claimRef.name,ZONE:.spec.nodeAffinity.required.nodeSelectorTerms[0].matchExpressions[0].values[0]
```

```text
NAME                                       CLAIM                     ZONE
pvc-8f3c1a2e-9b4d-4e7a-a123-456789abcdef   pg-data-booking-db-0      us-east-1a
```

```bash
# 4. Check PDB disruption headroom across namespaces before draining a node
kubectl get pdb -A
```

```text
NAMESPACE              NAME           MIN AVAILABLE   MAX UNAVAILABLE   ALLOWED DISRUPTIONS   AGE
apollo-airlines-apps   booking-pdb    1               N/A               1                     40m
apollo-airlines-ui     frontend-pdb   1               N/A               1                     40m
```

If `ALLOWED DISRUPTIONS` is `0`, `kubectl drain` (and EKS Managed Node Group upgrades) will block until another replica becomes Ready or the PDB is adjusted.

## Topology, scaling, and upgrade failure modes

| Symptom | Root Cause | Diagnostic Command | Fix |
|---|---|---|---|
| `booking-db-0` stays `Pending` with `volume node affinity conflict` | Bound EBS PV is in `us-east-1a`, but only `us-east-1b` has a schedulable node | `kubectl get pv -o yaml` + `kubectl get nodes -L topology.kubernetes.io/zone` | Restore node capacity in `us-east-1a` via a per-AZ node group (or restore DB snapshot into a new PV in `us-east-1b`) |
| `search-hpa` reports `DESIRED=8`, `CURRENT=8`, but 3 Pods stay `Pending` (`Insufficient cpu`) | Node group at `max_size`, or Cluster Autoscaler missing / lacks ASG tags | `kubectl logs -n kube-system -l app=cluster-autoscaler --tail=50` | Raise node group `max_size` (for example above `3`), verify ASG discovery tags, and ensure per-AZ ASGs exist if stateful affinity applies |
| EKS node group upgrade hangs during node drain | PDB has `ALLOWED DISRUPTIONS = 0` (e.g., `replicas: 1` with `minAvailable: 1`) | `kubectl get pdb -A` + `kubectl get events -A --field-selector reason=EvictionBlocked` | Scale stateless Deployment ≥2 replicas before drain, or configure `maxUnavailable: 1` where appropriate |
| New Pods fail to get IPs during scale-out (`FailedCreatePodSandBox`) | `t3.small` ENI/IP limit reached or VPC subnet IP exhaustion | `kubectl describe pod <pod>` + `aws ec2 describe-subnets` | Enable VPC CNI `ENABLE_PREFIX_DELEGATION=true` (already in prototype `addons.tf`) or use larger instance types |

## Multi-AZ and upgrade misconceptions

- **"Running across two AZs automatically makes Apollo Airlines resilient to an AZ outage."** Stateless Deployments survive if spread across zones, but single-instance StatefulSets backed by zonal EBS volumes (`booking-db-0`) cannot follow to the surviving AZ without replication or restore.
- **"HPA adds compute capacity to the cluster."** HPA only changes `spec.replicas`. Actual compute capacity is added by a node autoscaler (**Cluster Autoscaler**) provisioning new EC2 nodes via ASGs.
- **"Upgrading the EKS control plane upgrades my cluster."** The control plane is only step 1; worker node AMIs, `kubelet`, `vpc-cni`, `aws-ebs-csi-driver`, `aws-load-balancer-controller`, and Envoy Gateway must all be upgraded in a compatible order.

## Check your understanding

<details>
<summary>1. Under a k6 spike, <code>search-hpa</code> sets <code>Deployment/search</code> desired replicas to 8, but only 5 Pods are <code>Running</code> and 3 remain <code>Pending</code>. What is the exact sequence of checks you run to find the bottleneck?</summary>

1. Run `kubectl describe pod` on one `Pending` Pod to read the `FailedScheduling` reason (`Insufficient cpu/memory`, `TopologySpreadConstraint`, or `ResourceQuota`).
2. Check node capacity (`kubectl describe nodes`) and node group limits (`max_size`).
3. Check Cluster Autoscaler logs (`kube-system`) to confirm whether it detected the `Unschedulable` Pods, matched the ASG tags, and succeeded in calling AWS Auto Scaling—or hit a `max_size` / IAM / spot-capacity cap.
</details>

<details>
<summary>2. <code>identity-db-0</code> uses a <code>StorageClass</code> with <code>WaitForFirstConsumer</code>. Its node in <code>us-east-1a</code> is terminated and AWS has no spare capacity in <code>us-east-1a</code>, while <code>us-east-1b</code> has two idle nodes. Will <code>WaitForFirstConsumer</code> move <code>identity-db-0</code> to <code>us-east-1b</code>?</summary>

**No.** `WaitForFirstConsumer` only delays volume creation until the *first* scheduling decision. Once the EBS volume was provisioned in `us-east-1a`, its PV `nodeAffinity` permanently binds it to `us-east-1a`. Moving `identity-db-0` to `us-east-1b` requires either restoring a backup/snapshot to a new volume in `us-east-1b` or running a replicated multi-AZ database architecture.
</details>

<details>
<summary>3. During an EKS node group upgrade, the drain of <code>node-1a</code> stalls indefinitely. You run <code>kubectl get pdb -n apollo-airlines-apps</code> and see <code>booking-pdb</code> has <code>MIN AVAILABLE: 1</code>, <code>ALLOWED DISRUPTIONS: 0</code>, and <code>booking</code> has <code>replicas: 1</code>. Why is the drain blocked, and what is the safe fix?</summary>

The Kubernetes eviction API refuses to evict the sole `booking` Pod because doing so would drop available Pods below `minAvailable: 1`. The safe fix is to ensure `replicas >= 2` (so `ALLOWED DISRUPTIONS >= 1`) for any Deployment protected by a `minAvailable: 1` PDB before initiating a node drain.
</details>

<details>
<summary>4. Why does the prototype <code>addons.tf</code> enable <code>ENABLE_PREFIX_DELEGATION = "true"</code> on <code>vpc-cni</code> for <code>t3.small</code> worker nodes?</summary>

A `t3.small` EC2 instance supports at most 3 ENIs with 4 IPv4 addresses per ENI, capping standard VPC CNI density at only ~11 Pods per node (far fewer than Apollo's 10+ components plus system DaemonSets). Prefix delegation assigns `/28` CIDR blocks (16 IPs per prefix) to each ENI, dramatically raising the Pod-per-node limit on small instances.
</details>

## Where this leads

Topology and autoscaling handle routine load and single-node loss, but they cannot undo logical data corruption or guarantee zero AWS spend after a lab ends. Continue to [Backup, restore, and teardown](./backup-restore-and-teardown).

## References

- [Kubernetes Documentation: Version Skew Policy](https://kubernetes.io/releases/version-skew-policy/)
- [Kubernetes Documentation: Pod Topology Spread Constraints](https://kubernetes.io/docs/concepts/scheduling-eviction/topology-spread-constraints/)
- [Amazon EKS User Guide: Updating an Amazon EKS Cluster](https://docs.aws.amazon.com/eks/latest/userguide/update-cluster.html)
- [AWS VPC CNI: Prefix Delegation for Higher Pod Density](https://docs.aws.amazon.com/eks/latest/userguide/cni-increase-ip-addresses.html)
