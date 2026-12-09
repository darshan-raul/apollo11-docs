---
title: "The controller loop"
description: "Understand the Observe -> Diff -> Act reconciliation loop, spec vs status, and prove level-triggered recovery by pausing kube-controller-manager on kind-apollo11."
---

# The controller loop

*Ignition*

:::info[What you will build and learn]
- Trace the `Observe → Diff → Act` loop that powers `ReplicaSet`, `Deployment`, `Job`, and `EndpointSlice` controllers.
- Read `spec` (desired) vs. `status` (observed) and `generation` vs. `observedGeneration`.
- Pause `kube-controller-manager` on `kind-apollo11`, delete a Pod while it is down, and watch it recover the missed event the second it comes back.
:::

Whether you are scaling a `Deployment`, healing a deleted Pod, or updating `Service` endpoints, Kubernetes runs on one repeating pattern: **continuous closed-loop reconciliation**.

## Observe → Diff → Act

<FlowStepper
  title="The Kubernetes Reconciliation Control Loop"
  subtitle="Controllers never SSH into nodes—they watch kube-apiserver, compare desired vs. observed state, and write updates back through the API."
  viewBox="0 0 900 320"
  zones={[
    {id: "api", label: "API State & Store", x: 18, y: 18, width: 250, height: 280, tone: "control"},
    {id: "ctrl", label: "Controller Loop (e.g. ReplicaSet)", x: 300, y: 18, width: 320, height: 280, tone: "worker"},
    {id: "nodes", label: "Cluster Runtime", x: 650, y: 18, width: 232, height: 280, tone: "data"}
  ]}
  nodes={[
    {id: "spec", label: "Desired spec", sublabel: "replicas: 2 in etcd", x: 42, y: 66, width: 202, height: 56, tone: "control"},
    {id: "obs", label: "Observed status", sublabel: "1 Ready Pod in cluster", x: 42, y: 204, width: 202, height: 56, tone: "workload"},
    {id: "cmp", label: "Diff: spec vs. status", sublabel: "Delta = +1 Pod needed", x: 344, y: 66, width: 232, height: 56, tone: "warn"},
    {id: "act", label: "Act via kube-apiserver", sublabel: "POST new Pod (or patch)", x: 344, y: 204, width: 232, height: 56, tone: "control"},
    {id: "world", label: "Scheduler + kubelet", sublabel: "Place & start Pod", x: 676, y: 135, width: 180, height: 58, tone: "data"}
  ]}
  edges={[
    {id: "e1", from: "spec", to: "cmp", label: "Informer Watch"},
    {id: "e2", from: "obs", to: "cmp", label: "Observed state"},
    {id: "e3", from: "cmp", to: "act", label: "Drift detected"},
    {id: "e4", from: "act", to: "world", label: "New Pod bound"},
    {id: "e5", from: "world", to: "obs", label: "Status patched", dashed: true}
  ]}
  steps={[
    {
      badge: "Step 1 · Watch",
      title: "Controller reads desired spec and live observed state",
      description: "Controllers watch kube-apiserver so they always see both desired spec (e.g., replicas: 2) and current matching Pods.",
      activeNodes: ["spec", "obs", "cmp"],
      activeEdges: ["e1", "e2"]
    },
    {
      badge: "Step 2 · Diff",
      title: "Diff detects a gap (1 < 2)",
      description: "Rather than relying only on the last notification event, the controller compares total desired vs. actual state and sees 1 Pod missing.",
      activeNodes: ["cmp"],
      activeEdges: ["e3"]
    },
    {
      badge: "Step 3 · Act",
      title: "Controller creates one Pod via kube-apiserver",
      description: "A controller never contacts worker nodes or containerd directly. It writes one new Pod object back to kube-apiserver.",
      activeNodes: ["cmp", "act"],
      activeEdges: ["e3"]
    },
    {
      badge: "Step 4 · Converge",
      title: "Scheduler and kubelet bring up the replacement Pod",
      description: "kube-scheduler picks a node and kubelet starts the container, then reports Pod status back to kube-apiserver.",
      activeNodes: ["act", "world", "obs"],
      activeEdges: ["e4", "e5"]
    },
    {
      badge: "Step 5 · Steady State",
      title: "Observed matches desired—loop keeps watching",
      description: "Reaching 2/2 never ends the loop; it keeps watching for as long as the object exists.",
      activeNodes: ["spec", "obs", "cmp"],
      activeEdges: ["e1", "e2"]
    }
  ]}
/>

## `spec` vs. `status` (and `generation` vs. `observedGeneration`)

Every controller-managed object pairs your intent with controller telemetry:

```yaml
metadata:
  name: booking-7f8d9c6b4d
  generation: 1                # bumped by kube-apiserver whenever spec changes
spec:                          # desired state (written by you or parent Deployment)
  replicas: 2
status:                        # observed state (written only by the controller)
  observedGeneration: 1        # latest spec generation the controller processed
  replicas: 2
  readyReplicas: 1
```

This gives you an instant diagnostic split:
- If `observedGeneration < generation`, the controller has not processed your latest `spec` edit yet.
- If `observedGeneration == generation` and `readyReplicas < spec.replicas`, the controller **did** process your `spec` and created the Pods—something downstream (scheduling, image pull, or `/readyz`) is blocking readiness.

## Hands-on lab: pause `kube-controller-manager` and prove recovery

Prove that reconciliation is driven by comparing desired vs. current state—even if a delete event happens while the controller is offline.

1. **Start a 2-replica test Deployment:**

```bash
kubectl create deployment loop-demo --image=busybox:1.36.1 --replicas=2 -- sleep 3600
kubectl rollout status deployment/loop-demo
```

2. **Temporarily pause `kube-controller-manager` on `apollo11-control-plane`:**

Moving its static Pod manifest out of `/etc/kubernetes/manifests/` tells the control-plane `kubelet` to stop it:

```bash
docker exec apollo11-control-plane mv /etc/kubernetes/manifests/kube-controller-manager.yaml /tmp/
kubectl wait --for=delete pod/kube-controller-manager-apollo11-control-plane -n kube-system --timeout=60s
```

3. **Delete one `loop-demo` Pod while the controller is down:**

```bash
VICTIM=$(kubectl get pods -l app=loop-demo -o jsonpath='{.items[0].metadata.name}')
kubectl delete pod "$VICTIM"
sleep 5
kubectl get deployment loop-demo
kubectl get pods -l app=loop-demo
```

Compare the two outputs:

```text
NAME        READY   UP-TO-DATE   AVAILABLE   AGE
loop-demo   2/2     2            2           2m      <- stale: nobody updates Deployment status
NAME                         READY   STATUS    RESTARTS   AGE
loop-demo-6f9c7d5b8d-q2xv7   1/1     Running   0          2m      <- the truth: one Pod
```

:::caution[Unverified]
This expected output was derived from which controller writes `Deployment.status`. It has not been captured from a live run.
:::

- **Only one Pod exists.** `kube-apiserver`, the scheduler and the kubelets keep running, but the ReplicaSet controller that would replace the missing Pod lives inside `kube-controller-manager`.
- **The Deployment still says `2/2`.** Its `status` is written by the Deployment controller, which is also in `kube-controller-manager`. With the controller down, `status` is a stale snapshot. This is the `spec`/`status` split from above: `status` is only as fresh as the controller that writes it.
- **Lesson for debugging:** when a controller is unhealthy, trust the objects it would create (`get pods`), not the summary it maintains (`get deploy`).

4. **Restore `kube-controller-manager` and watch it catch up:**

```bash
docker exec apollo11-control-plane mv /tmp/kube-controller-manager.yaml /etc/kubernetes/manifests/
kubectl rollout status deployment/loop-demo --timeout=90s
kubectl get deployment loop-demo
```

As soon as `kube-controller-manager` starts, the ReplicaSet controller lists the Pods, counts `1` against `spec.replicas: 2`, and creates a replacement, which the scheduler then places. The Deployment controller also refreshes `status`. Neither controller saw the `kubectl delete pod` event: they compare current state, not event history.

## Under the hood (optional)

<details>
<summary>Under the hood (optional): level-triggered Informers, Workqueues, and Lease locks</summary>

1. **Level-triggered vs. edge-triggered:** An *edge-triggered* system reacts only to discrete events ("Pod deleted") and breaks if an event is missed during a restart. Kubernetes controllers are *level-triggered*: on startup they run a `List` + `Watch` (via Informers and local caches), push dirty keys into a deduplicating **Workqueue**, and periodically resync—so they always converge from current state.
2. **Leader election (`Lease`):** In multi-control-plane production clusters, multiple copies of `kube-controller-manager` run for high availability, while a `Lease` object in `kube-system` ensures only **one** active leader reconciles at a time so two controllers never fight over Pod counts.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: the controller loop"
  questions={[
    {
      question: "You pause kube-controller-manager and delete a Pod from loop-demo. What happens to the other running Pod and to replica recovery?",
      options: [
        "All running Pods crash immediately.",
        "The remaining Pod keeps running normally, but no replacement is created until kube-controller-manager returns (and the Deployment's status keeps showing the stale 2/2).",
        "kubelet on the worker node replaces the deleted Pod itself."
      ],
      answer: 1,
      explanation: "Existing Pods keep running without the controller manager, but no controller watches for missing replicas until kube-controller-manager restarts."
    },
    {
      question: "When kube-controller-manager restarts after being offline during a Pod deletion, how does it know a Pod is missing?",
      options: [
        "It compares current matching Pods against spec.replicas (level-triggered diff) after listing/watching from kube-apiserver.",
        "kubectl replays your shell history to it.",
        "containerd emails a crash report."
      ],
      answer: 0,
      explanation: "Level-triggered reconciliation checks desired vs. observed state directly—making recovery resilient to missed events or restarts."
    },
    {
      question: "A ReplicaSet shows metadata.generation: 3 and status.observedGeneration: 3, yet readyReplicas is 1 of 2. What does that tell you?",
      options: [
        "The ReplicaSet controller has not read your edit yet.",
        "The controller processed your spec edit and created the Pods; something downstream (scheduling, image pull, or /readyz) is keeping the second Pod unready.",
        "etcd rejected your manifest."
      ],
      answer: 1,
      explanation: "Matching generation means the controller already acted on your latest spec; inspect the unready Pod with kubectl describe and logs."
    }
  ]}
/>

## Clean up & where this leads

```bash
kubectl delete deployment loop-demo
```

Next, put all of Ignition together in the [Ignition walkthrough](../../ignition) (`stages/ignition/scripts/verify.sh`), and then deploy all 10 Apollo Airlines services onto Kubernetes in [Stage 1 · Liftoff](../../missions/liftoff).
