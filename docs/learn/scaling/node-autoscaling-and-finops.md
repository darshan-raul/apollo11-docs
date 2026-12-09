---
title: "Node autoscaling and Kubernetes FinOps"
description: "Connect Pod autoscaling (HPA/VPA) to node provisioning (Cluster Autoscaler and Karpenter), measure request-driven cloud waste, and align progressive rollouts with database migrations."
---

# Node autoscaling and Kubernetes FinOps

*Stage 7 · Orbital Maneuvering*

:::info[What you will build and learn]
- Know why **HPA stalls at `Pending`** unless a **node autoscaler** (**Cluster Autoscaler** or **Karpenter**) provisions compute capacity underneath it.
- Compare Cluster Autoscaler (ASG/node-group scaling) with Karpenter (direct pod-driven provisioning and bin-packing consolidation).
- Measure real cluster cost waste (**requests vs. actual usage**) using Prometheus queries and enforce multi-tenant guardrails (`ResourceQuota` + `LimitRange` + `ValidatingAdmissionPolicy`).
- Pair zero-downtime canary/blue-green rollouts with backward-compatible (**expand-and-contract**) database migrations.
:::

In [Horizontal Pod Autoscaling](./hpa) and [VPA and capacity planning](./vpa-and-capacity), you scaled `search` replicas on `kind-apollo11` and inspected right-sizing advice. On a real cloud cluster, Pod autoscaling hits a hard wall as soon as your worker nodes fill up: HPA adds `ReplicaSet` replicas, `kube-scheduler` leaves the new Pods **`Pending` (`0/3 nodes are available: Insufficient cpu`)**, and traffic still drops.

Production capacity needs **two coupled loops**: Pod scaling (HPA/VPA) and **Node scaling**.

## Two layers of scaling: Pods vs. Nodes

| Layer | Controllers | Signal it watches | What it scales |
|---|---|---|---|
| **Pod layer** | **HPA**, **VPA**, **KEDA** | CPU/memory %, custom Prometheus metrics, queue depth | Number of Pod replicas or container `requests` |
| **Node layer** | **Cluster Autoscaler** or **Karpenter** | **`Pending` Pods** failing scheduling (`Insufficient cpu/memory`, zone/taint constraints) and **underutilized nodes** | Cloud VMs (EC2 instances / Managed Node Groups) |

<FlowStepper
  title="How HPA and Node Autoscaling Work Together"
  subtitle="HPA never provisions servers; it creates Pending Pods that trigger Karpenter or Cluster Autoscaler to add nodes, then consolidates idle nodes once traffic drops."
  viewBox="0 0 880 250"
  nodes={[
    {id: "load", label: "1. Traffic Spike", sublabel: "k6 / passenger surge", x: 25, y: 92, width: 165, height: 60, tone: "warn"},
    {id: "hpa", label: "2. HPA Scales Out", sublabel: "replicas 2 -> 6", x: 245, y: 92, width: 175, height: 60, tone: "control"},
    {id: "pending", label: "3. Pods Pending", sublabel: "Insufficient cpu", x: 475, y: 36, width: 175, height: 58, tone: "danger"},
    {id: "node", label: "4. Node Added", sublabel: "Karpenter / CA", x: 475, y: 156, width: 175, height: 58, tone: "edge"},
    {id: "ready", label: "5. Scheduled & Ready", sublabel: "Consolidates later", x: 705, y: 92, width: 155, height: 60, tone: "data"}
  ]}
  edges={[
    {id: "e1", from: "load", to: "hpa", label: "CPU > 70%", tone: "warn"},
    {id: "e2", from: "hpa", to: "pending", label: "Cluster full", tone: "danger"},
    {id: "e3", from: "pending", to: "node", label: "Provisions VM", tone: "edge"},
    {id: "e4", from: "node", to: "ready", label: "kubelet joins", tone: "data"}
  ]}
  steps={[
    {
      title: "1. Traffic pushes search above its HPA CPU target",
      badge: "Pod layer",
      description: "HPA calculates desired replicas from actual usage divided by requests.cpu and increases the Deployment replica count.",
      activeNodes: ["load", "hpa"],
      activeEdges: ["e1"]
    },
    {
      title: "2. New Pods stick in Pending when existing nodes are full",
      badge: "Capacity boundary",
      description: "kube-scheduler cannot fit the new Pod requests onto current worker nodes and emits FailedScheduling events.",
      activeNodes: ["hpa", "pending"],
      activeEdges: ["e2"]
    },
    {
      title: "3. Node autoscaler provisions right-sized cloud capacity",
      badge: "Node layer",
      description: "Cluster Autoscaler scales an ASG/node group, or Karpenter launches an exact-fit EC2 instance (matching the Pod's zone, arch, and GPU/CPU needs) in ~45–60s.",
      activeNodes: ["pending", "node"],
      activeEdges: ["e3"]
    },
    {
      title: "4. Pods bind, serve traffic, and nodes consolidate after scale-in",
      badge: "Scale down",
      description: "Once HPA removes replicas after the spike, Karpenter/CA cordons and drains underutilized nodes (honoring PodDisruptionBudgets) to stop cloud billing.",
      activeNodes: ["node", "ready"],
      activeEdges: ["e4"]
    }
  ]}
/>

### Cluster Autoscaler vs. Karpenter

| Dimension | Cluster Autoscaler (CA) | Karpenter |
|---|---|---|
| **How it scales** | Modifies fixed cloud **Node Groups / ASGs** | Calls cloud instance APIs directly (`NodePool` / `EC2NodeClass`) |
| **Instance diversity** | Needs one separate ASG per instance family/zone | Picks from dozens of instance types and Spot/On-Demand dynamically per Pending Pod batch |
| **Scale-down / bin packing** | Removes empty or low-utilization nodes slowly | **Consolidation** actively replaces two half-empty nodes with one cheaper node or smaller instance |
| **Common trap** | `PodDisruptionBudget` with `minAvailable: 1` and `replicas: 1` blocks node drain forever | Ignoring `topologySpreadConstraints` or `do-not-disrupt` annotations on stateful/batch Pods |

## Kubernetes FinOps: requests drive the bill

In Kubernetes, **you pay for `requests`, not `usage` and not `limits`**. If a `booking` Pod requests `500m` CPU (`0.5 vCPU`) and `1Gi` RAM while actually consuming `40m` CPU and `120Mi` RAM, `kube-scheduler` still reserves the full `500m`/`1Gi` slice—forcing the node autoscaler to launch more VMs for empty air.

Use a production Prometheus stack running `kube-state-metrics` + `cAdvisor` to measure **slack** (requested minus actually used). *(Note: Stage 6/7's minimal Apollo Prometheus omits `kube-state-metrics` and `cAdvisor` scraping by default, so treat these as production reference queries—or add those targets first using the optional add-on in [Operate Prometheus](../../operate/prometheus.md#this-stack-compared-with-kube-prometheus-stack-and-cluster-metrics).)*

```promql
# CPU slack per namespace (cores requested minus cores actually used)
sum by (namespace) (kube_pod_container_resource_requests{resource="cpu"})
-
sum by (namespace) (rate(container_cpu_usage_seconds_total{container!=""}[5m]))
```

```promql
# Memory slack per namespace (bytes requested minus working set used)
sum by (namespace) (kube_pod_container_resource_requests{resource="memory"})
-
sum by (namespace) (container_memory_working_set_bytes{container!=""})
```

### Multi-tenant cost & safety guardrails

To keep one runaway team or misconfigured chart from exhausting cluster budget, combine four native primitives per tenant namespace:

1. **`LimitRange`:** sets default `requests`/`limits` and min/max bounds per container so an omitted `resources:` block doesn't break HPA or allow a single Pod to claim a whole node.
2. **`ResourceQuota`:** caps total CPU, memory, PVC count, and `LoadBalancer` Services per namespace.
3. **`PriorityClass` + `PodDisruptionBudget`:** protects customer-facing `booking` Pods from preemption by batch jobs while allowing safe node consolidation.
4. **`ValidatingAdmissionPolicy` + `ValidatingAdmissionPolicyBinding` (built-in CEL admission, GA in K8s 1.30):** rejects Deployments without `requests`, unpinned `:latest` tags, or disallowed instance/cost labels directly inside `kube-apiserver` without running an external webhook server (note that a policy stays inactive until paired with a binding):

```yaml
# Built-in CEL admission check (no external webhook needed)
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata:
  name: require-cpu-memory-requests
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
      - apiGroups: ["apps"]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        resources: ["deployments"]
  validations:
    - expression: >
        object.spec.template.spec.containers.all(c,
          has(c.resources.requests) &&
          'cpu' in c.resources.requests &&
          'memory' in c.resources.requests)
      message: "Every container must declare cpu and memory requests for HPA and FinOps visibility."
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata:
  name: require-cpu-memory-requests-binding
spec:
  policyName: require-cpu-memory-requests
  validationActions: [Deny]
  matchResources:
    namespaceSelector:
      matchLabels:
        kubernetes.io/metadata.name: apollo-airlines-apps
```

## Progressive delivery and zero-downtime DB migrations

Even with perfect autoscaling, shipping a new Apollo version using canary or blue-green rollouts (Stage 10 Argo Rollouts, extending the release practices from Stage 5's [Promotion and rollback](../delivery/promotion-and-rollback)) fails if the application release and database schema change are coupled tightly:

- **Never run destructive migrations in the same rollout step as app code:** If `v2` drops a column `v1` still reads, rolling back `v2` during a canary failure leaves `v1` crashing against the new schema.
- **Use expand-and-contract across two releases:**
  1. **Expand:** Run an idempotent `Job` (or pre-sync hook) that adds the new column/table as nullable while `v1` keeps running untouched.
  2. **Ship `v2`:** Deploy `v2` (canary 10% → 50% → 100%) reading/writing both or backfilling safely; rollback to `v1` stays 100% compatible.
  3. **Contract:** Only after `v2` is stable across all replicas, remove the deprecated column in a later release.

<KnowledgeCheck
  title="Check your understanding"
  questions={[
    {
      question: "During a traffic spike, `search-hpa` raises desired replicas from 2 to 6, but 4 new Pods stay Pending (`Insufficient cpu`). What is missing?",
      options: [
        "Increase HPA `maxReplicas` to 12.",
        "A node-level autoscaler (Cluster Autoscaler or Karpenter) to provision more worker capacity when Pods go Pending.",
        "Switch the Service type from ClusterIP to NodePort."
      ],
      answer: 1,
      explanation: "HPA only adjusts Pod replica counts; when existing nodes run out of allocatable CPU/memory, a node autoscaler must add worker nodes before those Pending Pods can schedule."
    },
    {
      question: "Why does over-estimating `resources.requests` inflate Kubernetes cloud bills even when actual CPU usage is low?",
      options: [
        "kube-scheduler reserves requested CPU/memory exclusively for that Pod when packing nodes, triggering earlier node scale-out.",
        "Cloud providers charge per line of YAML in Deployment manifests.",
        "Prometheus bills per metric label."
      ],
      answer: 0,
      explanation: "Scheduling and node autoscaling are driven by Pod requests, not live utilization—inflated requests reserve empty capacity on nodes and block tighter bin-packing."
    },
    {
      question: "Why should database schema changes use expand-and-contract across separate deployments when doing canary or rolling updates?",
      options: [
        "So both the old (`v1`) and new (`v2`) Pod versions can run side-by-side and roll back cleanly without breaking on missing columns.",
        "Because PostgreSQL rejects ALTER TABLE inside Kubernetes.",
        "To let HPA scale StatefulSet replicas automatically."
      ],
      answer: 0,
      explanation: "During a canary or rolling update—and during any rollback—v1 and v2 Pods talk to the same database simultaneously, so the schema must stay backward-compatible until v1 is completely gone."
    }
  ]}
/>

**Next:** [Stage 7 walkthrough](../../stage-7)
