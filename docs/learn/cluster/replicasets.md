---
title: "ReplicaSets: keeping N Pods alive"
description: "Create a 3-Pod ReplicaSet on kind-apollo11, watch it heal deleted Pods, quarantine a broken Pod by label, and see why ReplicaSets can't roll out new versions."
---

# ReplicaSets: keeping N Pods alive

*Ignition*

:::info[What you will build and learn]
- Launch a 3-replica `ReplicaSet` (`apollo-shell-rs`) across your worker nodes.
- Prove how a ReplicaSet heals a deleted Pod (new name, UID, and IP) vs. a container crash.
- Relabel a live Pod to **quarantine** it for debugging without dropping capacity.
- See firsthand why editing a `ReplicaSet`'s template does not update running Pods—motivating `Deployment`s.
:::

In [Pods](./pods), deleting `apollo-shell` left it gone forever because nothing owned it. A **ReplicaSet** adds one simple promise: *"Keep `N` healthy Pods matching this label selector running at all times."*

## Step 1: Build and launch a 3-Pod ReplicaSet

Apply this `ReplicaSet` directly onto your running `kind-apollo11` cluster (`-f - <<'YAML'` feeds an inline YAML heredoc from stdin into `kubectl apply` without creating a file):

```bash
kubectl apply -f - <<'YAML'
apiVersion: apps/v1
kind: ReplicaSet
metadata:
  name: apollo-shell-rs
spec:
  replicas: 3
  selector:
    matchLabels:
      app: shell
      tier: practice
  template:
    metadata:
      labels:
        app: shell
        tier: practice
    spec:
      containers:
        - name: shell
          image: busybox:1.36.1
          imagePullPolicy: IfNotPresent
          command: ["sh", "-c", "mkdir -p /www && printf 'v1\n' > /www/index.html && exec httpd -f -p 8080 -h /www"]
          ports:
            - containerPort: 8080
YAML
```

Watch the three Pods spread across `apollo11-worker` and `apollo11-worker2` (`-l` filters by label selector, and `rs,pods` queries multiple resource types at once using `rs` as the shortname for `replicasets`):

```bash
kubectl wait --for=condition=Ready pod -l app=shell,tier=practice --timeout=60s
kubectl get rs,pods -l app=shell,tier=practice -o wide
```

Notice the three parts of `spec`:
- `replicas: 3`: the target count.
- `selector.matchLabels`: how the ReplicaSet counts which Pods belong to it.
- `template`: the Pod blueprint stamped out whenever the live count is below `3`.

## Step 2: Three quick experiments

### Experiment A — Delete one Pod and watch self-healing

Pick one Pod name and delete it:

```bash
VICTIM=$(kubectl get pods -l app=shell,tier=practice -o jsonpath='{.items[0].metadata.name}')
kubectl delete pod "$VICTIM"
kubectl get pods -l app=shell,tier=practice -o wide
```

Before `delete` even finishes, a brand-new `apollo-shell-rs-xxxxx` Pod appears with a **new name, new UID, and new IP**.

| Event | Who acts? | What happens to Pod name, UID, and IP? |
|---|---|---|
| Container inside Pod crashes | `kubelet` on that node | **Same** Pod name, UID, and IP (`RESTARTS` increments) |
| Pod is deleted or node vanishes | `ReplicaSet` controller | **New** Pod name, UID, and IP (replacement Pod created) |

### Experiment B — Relabel a Pod to quarantine it for debugging

Suppose one Pod is misbehaving and you want to inspect it without dropping below 3 healthy Pods. Change its `tier` label:

```bash
TARGET=$(kubectl get pods -l app=shell,tier=practice -o jsonpath='{.items[0].metadata.name}')
kubectl label pod "$TARGET" tier=quarantine --overwrite
kubectl get pods -l app=shell -o wide --show-labels
```

Look closely: **4 Pods** are now running! Because `$TARGET` no longer matches `tier=practice`, the ReplicaSet only counts 2 matching Pods and immediately launches a 3rd replacement—while leaving your quarantined Pod untouched so you can `kubectl exec` or inspect its logs.

<FlowStepper
  title="ReplicaSet Selection & Label Quarantine"
  subtitle="ReplicaSets count Pods matching spec.selector—changing a Pod's label removes it from the count without deleting it."
  viewBox="0 0 940 265"
  zones={[
    {id: "rs", label: "ReplicaSet Controller", x: 18, y: 18, width: 270, height: 234, tone: "control"},
    {id: "cluster", label: "Cluster Pods (Labels Decide Membership)", x: 326, y: 18, width: 596, height: 234, tone: "worker"}
  ]}
  nodes={[
    {id: "ctrl", label: "apollo-shell-rs", sublabel: "selector: tier=practice (want 3)", x: 34, y: 98, width: 238, height: 60, tone: "control"},
    {id: "healthy", label: "Matched Pods (tier=practice)", sublabel: "2 healthy Pods remain", x: 344, y: 46, width: 254, height: 58, tone: "workload"},
    {id: "quarantine", label: "Quarantined Pod", sublabel: "Relabeled: tier=quarantine", x: 700, y: 46, width: 204, height: 58, tone: "warn"},
    {id: "replaced", label: "Replacement Pod", sublabel: "New name, UID & IP (3/3)", x: 520, y: 174, width: 220, height: 58, tone: "data"}
  ]}
  edges={[
    {id: "e1", from: "ctrl", to: "healthy", label: "Counts 2 < 3"},
    {id: "e2", from: "healthy", to: "quarantine", label: "Relabeled"},
    {id: "e3", from: "ctrl", to: "replaced", label: "Spawns 3rd Pod"},
    {id: "e4", from: "replaced", to: "healthy", label: "Matches selector", dashed: true}
  ]}
  steps={[
    {
      badge: "Step 1 · Steady",
      title: "3 Pods match app=shell,tier=practice",
      description: "apollo-shell-rs watches kube-apiserver and counts 3 matching Pods, so desired (3) equals observed (3).",
      activeNodes: ["ctrl", "healthy"],
      activeEdges: ["e1"]
    },
    {
      badge: "Step 2 · Quarantine",
      title: "Operator relabels one Pod to tier=quarantine",
      description: "kubectl label pod --overwrite removes tier=practice from that Pod. It stays running on its node, untouched for debugging.",
      activeNodes: ["healthy", "quarantine"],
      activeEdges: ["e2"]
    },
    {
      badge: "Step 3 · Reconcile",
      title: "ReplicaSet sees 2 matching Pods (< 3) and creates a replacement",
      description: "Because only 2 Pods match selector tier=practice, apollo-shell-rs immediately creates a 3rd Pod with a new name, UID, and IP.",
      activeNodes: ["ctrl", "replaced"],
      activeEdges: ["e3"]
    },
    {
      badge: "Step 4 · 4 Running",
      title: "3 matched Pods serve traffic while 1 quarantined Pod stays alive",
      description: "Cluster now runs 4 Pods total: 3 owned and counted by the ReplicaSet plus your isolated Pod ready for exec/logs inspection.",
      activeNodes: ["healthy", "replaced", "quarantine"],
      activeEdges: ["e4"]
    }
  ]}
/>

### Experiment C — Why a ReplicaSet cannot roll out a new version

Try updating the ReplicaSet's `template` from `v1` to `v2` (`--type='json'` sends an RFC 6902 JSON Patch targeting a specific YAML path—handy for quick live tests, whereas normal updates edit a manifest file and re-run `kubectl apply`):

```bash
kubectl patch rs apollo-shell-rs --type='json' \
  -p='[{"op":"replace","path":"/spec/template/spec/containers/0/command/2","value":"mkdir -p /www && printf \"v2\\n\" > /www/index.html && exec httpd -f -p 8080 -h /www"}]'
```

Now check one of the existing Pods:

```bash
ALIVE=$(kubectl get pods -l app=shell,tier=practice -o jsonpath='{.items[0].metadata.name}')
kubectl exec "$ALIVE" -- cat /www/index.html
```

```text
v1
```

It still serves `v1`! A ReplicaSet only looks at `spec.template` when **creating missing Pods**—it never replaces healthy Pods just because the template changed.

## Ownership vs. selection

Keep two distinct mechanisms straight:
- **Selection (`labels` + `selector`):** Decides which Pods count toward `replicas: 3` (and which Pods a `Service` sends traffic to). All keys in `matchLabels` must match (`AND` logic).
- **Ownership (`metadata.ownerReferences`):** Links each created Pod back to `apollo-shell-rs` so deleting the ReplicaSet automatically garbage-collects all of its Pods.

## Under the hood (optional)

<details>
<summary>Under the hood (optional): matchExpressions, orphan deletion, and Stage 1 Deployments</summary>

1. **Set-based selectors (`matchExpressions`):** In addition to exact `matchLabels`, `spec.selector` supports `In`, `NotIn`, `Exists`, and `DoesNotExist` rules. `kube-apiserver` checks at admission time that `spec.template.metadata.labels` satisfies `spec.selector` so a ReplicaSet cannot spawn Pods it doesn't count.
2. **Keeping Pods when deleting a ReplicaSet:** Passing `kubectl delete rs apollo-shell-rs --cascade=orphan` deletes the controller while leaving its Pods running.
3. **In Stage 1 (`apollo-airlines`):** You rarely write a `ReplicaSet` directly. `Deployment/booking` (`stages/stage1/k8s/apps/booking/booking-dep.yaml`) creates and owns ReplicaSets automatically so version updates work cleanly.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: ReplicaSets"
  questions={[
    {
      question: "A ReplicaSet has replicas: 3 and you delete one of its Pods. What happens?",
      options: [
        "kubelet restarts the deleted Pod with its old UID and IP.",
        "The ReplicaSet controller notices only 2 matching Pods remain and creates a replacement Pod with a new name, UID, and IP.",
        "Nothing happens until you run kubectl apply again."
      ],
      answer: 1,
      explanation: "Pods are disposable: the ReplicaSet controller creates a brand-new Pod whenever the live matching count drops below spec.replicas."
    },
    {
      question: "You relabel one Pod of apollo-shell-rs from tier=practice to tier=quarantine. What happens?",
      options: [
        "Kubernetes immediately deletes the quarantined Pod.",
        "The ReplicaSet spawns a replacement Pod so 3 tier=practice Pods are running, while the quarantined Pod stays alive for inspection.",
        "The ReplicaSet updates its selector to tier=quarantine."
      ],
      answer: 1,
      explanation: "Because the quarantined Pod no longer matches the ReplicaSet's selector, the controller brings the matching count back to 3 without touching the isolated Pod."
    },
    {
      question: "Why did updating spec.template on apollo-shell-rs leave existing Pods serving v1?",
      options: [
        "ReplicaSets only read spec.template when creating new Pods; they do not orchestrate rolling updates across existing healthy Pods.",
        "BusyBox caches HTML in etcd.",
        "You forgot to restart kubelet."
      ],
      answer: 0,
      explanation: "Rolling updates and version history are the Deployment controller's job—covered in the next chapter."
    }
  ]}
/>

## Clean up & where this leads

Delete the ReplicaSet (and the quarantined Pod from Experiment B):

```bash
kubectl delete rs apollo-shell-rs
kubectl delete pod -l app=shell,tier=quarantine --ignore-not-found
```

Next, [Deployments](./deployments) solves Experiment C by managing one `ReplicaSet` per version so you can roll out updates and roll back safely.
