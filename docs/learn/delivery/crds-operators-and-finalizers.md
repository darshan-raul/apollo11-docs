---
title: "CRDs, operators, and finalizers"
description: "Understand how CustomResourceDefinitions extend the Kubernetes API, how operators reconcile custom resources, and why finalizers can leave namespaces stuck in Terminating."
---

# CRDs, operators, and finalizers

*Stage 5 · Payload Integration*

:::info[What you will build and learn]
- Separate a **`CustomResourceDefinition` (`CRD`)** (API schema stored in `etcd`) from an **Operator / Controller** (active reconciliation loop).
- Recognize the CRDs Apollo already uses (`HTTPRoute`, `Application`, `ServiceMonitor`, `CloudNativePG Cluster`).
- Understand **`ownerReferences`** for cascading garbage collection and **`finalizers`** for safe pre-delete cleanup—and diagnose a namespace stuck in `Terminating` without blindly corrupting cluster state.
:::

Throughout Apollo11, you apply Kubernetes objects that do not ship with upstream Kubernetes: `HTTPRoute` (Envoy Gateway), `Application` (Argo CD), `ServiceMonitor` (Prometheus Operator), and `Cluster` (CloudNativePG). None of those require recompiling `kube-apiserver`. Kubernetes lets any platform team add new API types at runtime using **CustomResourceDefinitions** and **Operators**.

## CRD vs. Custom Resource vs. Operator

Applying a `CRD` only teaches `kube-apiserver` a new noun—it does **not** run any business logic by itself. Three pieces work together:

| Piece | What it is | What happens if it is missing |
|---|---|---|
| **`CustomResourceDefinition` (`CRD`)** | Registers Group/Version/Kind (GVK), plural/singular names, OpenAPI v3 validation schema, and `/status` subresource in `kube-apiserver`. | Applying a Custom Resource fails immediately with `no matches for kind "..."`. |
| **Custom Resource (`CR`)** | A YAML instance of that CRD (e.g., `kind: Application` named `apollo11-dev`) stored in `etcd`. | Nothing reconciles—the CRD sits idle with zero instances. |
| **Operator / Controller** | A normal `Deployment` running an **Informer + Workqueue** loop with RBAC permissions to watch CRs, manage owned `Deployment`/`Service`/`Secret` children, and update `.status`. | CRs apply and persist in `etcd` cleanly, **but nothing happens**—no child Pods appear and `.status` stays empty. |

<FlowStepper
  title="How a CRD, Operator, and Finalizer Work Together"
  subtitle="kube-apiserver validates and stores the Custom Resource; the Operator reconciles owned children and removes its finalizer only after cleanup completes."
  viewBox="0 0 880 260"
  nodes={[
    {id: "crd", label: "CRD Schema", sublabel: "Registers GVK in API", x: 30, y: 40, width: 175, height: 58, tone: "control"},
    {id: "api", label: "kube-apiserver + etcd", sublabel: "Stores CR + finalizers", x: 265, y: 96, width: 205, height: 64, tone: "data"},
    {id: "op", label: "Operator Deployment", sublabel: "Informer + Workqueue", x: 540, y: 40, width: 215, height: 58, tone: "workload"},
    {id: "child", label: "Owned Children", sublabel: "ownerReferences -> Pods", x: 540, y: 168, width: 215, height: 58, tone: "edge"},
    {id: "del", label: "Finalizer Cleanup", sublabel: "Clears external state", x: 30, y: 168, width: 185, height: 58, tone: "danger"}
  ]}
  edges={[
    {id: "e1", from: "crd", to: "api", label: "Registers type", tone: "control"},
    {id: "e2", from: "api", to: "op", label: "Watch event", tone: "workload"},
    {id: "e3", from: "op", to: "child", label: "Reconciles spec", tone: "edge"},
    {id: "e4", from: "op", to: "api", label: "Patches .status", dashed: true, tone: "data"},
    {id: "e5", from: "op", to: "del", label: "deletionTimestamp set", dashed: true, tone: "danger"}
  ]}
  steps={[
    {
      title: "1. CRD teaches kube-apiserver a new API type",
      badge: "Schema gate",
      description: "Applying the CRD registers the OpenAPI schema so kube-apiserver validates and stores Custom Resources in etcd.",
      activeNodes: ["crd", "api"],
      activeEdges: ["e1"]
    },
    {
      title: "2. Operator watches CRs via an Informer",
      badge: "Reconcile loop",
      description: "The controller receives watch events for new or updated CRs and queues a reconcile run.",
      activeNodes: ["api", "op"],
      activeEdges: ["e2"]
    },
    {
      title: "3. Operator creates child objects and writes .status",
      badge: "ownerReferences",
      description: "The controller creates Deployments, Services, or cloud resources stamped with ownerReferences and reports observed state in .status.",
      activeNodes: ["op", "child", "api"],
      activeEdges: ["e3", "e4"]
    },
    {
      title: "4. Finalizer blocks deletion until external cleanup finishes",
      badge: "deletionTimestamp",
      description: "Deleting a CR sets metadata.deletionTimestamp instead of erasing it; the Operator cleans external/child dependencies, then removes its finalizer so etcd can purge the object.",
      activeNodes: ["api", "op", "del"],
      activeEdges: ["e5"]
    }
  ]}
/>

Inspect the CRDs currently installed in your `kind-apollo11` cluster and use `kubectl explain` to read their live schemas straight from `kube-apiserver`:

```bash
kubectl get crds
kubectl explain httproute.spec.rules --api-version=gateway.networking.k8s.io/v1
```

### Production Operator & CRD internals

- **CRD versioning (`served` vs. `storage`) & conversion webhooks:** One CRD can serve multiple API versions (`v1alpha1` and `v1` both `served: true`), while persisting exactly one **`storage: true`** version in `etcd`. Moving from `v1alpha1` to `v1` requires a conversion webhook (or multi-step storage version migration) so existing CRs stay readable.
- **`/status` subresource & `observedGeneration`:** Separating `/status` lets controllers report readiness without triggering `spec` conflicts. Well-behaved Operators copy `metadata.generation` into `status.observedGeneration`—when `observedGeneration == generation`, you know the controller actually reconciled your latest `spec` change.
- **Level-triggered Informer + Workqueue:** Controllers maintain an in-memory cache via `List` + `Watch` (Informer) and enqueue keys into a deduplicating Workqueue, making reconciliation idempotent even after controller restarts or missed events.
- **CRD deletion blast radius:** Running `kubectl delete crd <name>` immediately cascade-deletes **every Custom Resource of that kind cluster-wide** (plus all child objects owned via `ownerReferences`). Always drain or back up CRs before uninstalling CRDs.

## OwnerReferences and garbage collection

When an Operator (or a built-in controller like `Deployment` → `ReplicaSet` → `Pod`) creates child objects, it sets `metadata.ownerReferences` on each child pointing to the parent's `uid`. When you delete the parent, Kubernetes' garbage collector cleans up all owned children automatically using one of three propagation policies:

- **`Background` (default for `kubectl delete`):** deletes the parent object immediately and removes children asynchronously.
- **`Foreground`:** adds a `foregroundDeletion` finalizer to the parent, deletes all children first, and deletes the parent last.
- **`Orphan` (`--cascade=orphan`):** removes `ownerReferences` and leaves the child Pods/Services running even after deleting the parent.

## Finalizers and stuck `Terminating` namespaces

`ownerReferences` only clean up **objects inside the same cluster**. If an Argo CD `Application` manages resources across namespaces, or a cloud controller provisions an AWS Network Load Balancer, Kubernetes cannot delete the parent first without leaking external state.

That is what **`metadata.finalizers`** solves:

1. A controller adds a string such as `resources-finalizer.argocd.argoproj.io` to `metadata.finalizers`.
2. When you run `kubectl delete`, `kube-apiserver` does **not** remove the object from `etcd`. Instead, it stamps `metadata.deletionTimestamp` and moves the object to `Terminating`.
3. The controller sees `deletionTimestamp`, cleans up the managed children or cloud load balancer, and patches `metadata.finalizers` to remove its entry.
4. Only when `metadata.finalizers` becomes empty (`[]`) does `kube-apiserver` finally delete the object.

### Why `argocd` (or other namespaces) get stuck in `Terminating`

As noted in [Mission status](../../status), deleting the Argo CD controller **before** deleting its `Application` CRs guarantees a deadlock:

1. You run `kubectl delete namespace argocd`.
2. Namespace deletion tries to delete every object inside `argocd`, stamping `deletionTimestamp` on both the controller Deployment **and** the `Application` CRs.
3. The Argo CD controller Pod is terminated first—so **nothing is left running** to process the `Application` finalizer!
4. The `Application` waits forever, and the `argocd` Namespace stays stuck in `Terminating`.

### How to diagnose a stuck `Terminating` namespace safely

Never blindly force-remove finalizers on every object without inspecting what is holding the namespace open—doing so can orphan real cloud load balancers or volumes. Always list what remains first:

```bash
# 1. Check the Namespace's status.conditions for the exact blocking resource kind
kubectl get namespace argocd -o jsonpath='{.status.conditions}{"\n"}'

# 2. List every namespaced resource type that still has instances inside the stuck namespace
kubectl api-resources --verbs=list --namespaced -o name | \
  xargs -n 1 kubectl get --show-kind --ignore-not-found -n argocd
```

If the blocking resource is a CR whose controller was already uninstalled (and you confirmed no external cloud resource needs cleanup), only then remove the stale finalizer from that specific CR—never on the `Namespace` object itself unless all other paths are exhausted:

```bash
kubectl patch application <name> -n argocd --type=merge -p '{"metadata":{"finalizers":null}}'
```

#### Try it safely: watch a finalizer block deletion in a scratch namespace

```bash
kubectl create ns fin-drill
kubectl create cm fin-demo -n fin-drill --from-literal=k=v
kubectl patch cm fin-demo -n fin-drill --type=merge -p '{"metadata":{"finalizers":["example.com/hold"]}}'
kubectl delete cm fin-demo -n fin-drill --wait=false
kubectl get cm fin-demo -n fin-drill -o jsonpath='{.metadata.deletionTimestamp}{"\n"}'   # non-empty!
kubectl patch cm fin-demo -n fin-drill --type=merge -p '{"metadata":{"finalizers":null}}'  # disappears at once
kubectl delete ns fin-drill
```

<KnowledgeCheck
  title="Check your understanding"
  questions={[
    {
      question: "You apply a valid CustomResourceDefinition and a matching Custom Resource, but no child Pods or Services appear. What is most likely missing?",
      options: [
        "You must restart kube-apiserver after applying a CRD.",
        "The Operator / Controller Deployment watching that CRD is not running (or lacks RBAC permissions).",
        "Custom Resources only work in the kube-system namespace."
      ],
      answer: 1,
      explanation: "A CRD only registers the API schema in kube-apiserver; an active controller/operator is required to reconcile Custom Resources into runtime objects."
    },
    {
      question: "Why does deleting the Argo CD controller Deployment before deleting Application CRs often leave the argocd namespace stuck in Terminating?",
      options: [
        "Application CRs carry a finalizer that only the Argo CD controller removes after cleanup; with the controller gone, the finalizer is never cleared.",
        "Kubernetes forbids deleting namespaces that contain CRDs.",
        "Helm locks the namespace with a ConfigMap."
      ],
      answer: 0,
      explanation: "When deletionTimestamp is set, kube-apiserver waits until metadata.finalizers is empty. If the controller responsible for clearing the finalizer is terminated first, the CR and its namespace hang."
    },
    {
      question: "What is the safest first step when a namespace stays stuck in Terminating?",
      options: [
        "Force-patch the Namespace's spec.finalizers immediately.",
        "Inspect status.conditions and list all remaining namespaced objects so you know which resource and finalizer are blocking deletion.",
        "Delete the CRD immediately before checking any CRs."
      ],
      answer: 1,
      explanation: "Checking status.conditions and listing remaining namespaced resources reveals the exact blocking object so you avoid leaking external cloud resources or orphaning workloads."
    }
  ]}
/>

**Next chapter:** [Promotion and rollback](./promotion-and-rollback)
