---
title: "Pods: more than a container"
description: "Run your first Pod on kind-apollo11, watch kubelet restart a crashed container in place, prove bare Pods don't self-heal on deletion, and understand Pod vs container."
---

# Pods: more than a container

*Ignition*

:::info[What you will build and learn]
- Run `apollo-shell` on `kind-apollo11` and verify a real HTTP response from it.
- Prove in two 1-minute experiments what happens when a **container crashes** (restarted in place, same Pod UID/IP) vs. when a **Pod is deleted** (stays gone).
- Understand why Kubernetes wraps containers in a Pod—and why apps and databases belong in *separate* Pods.
- Read common Pod states (`Pending`, `ImagePullBackOff`, `CrashLoopBackOff`, `Running`) and avoid the `:latest` `imagePullPolicy` trap in `kind`.
:::

Kubernetes never schedules a bare container directly. The smallest unit `kube-scheduler` places onto a node is a **Pod**: a tiny shared sandbox holding one IP address and `localhost`, around one or more co-located containers.

## Step 1: Run your first Pod (`apollo-shell`)

Make sure you are in the `Apollo11` repo root with `kind-apollo11` running (from [Architecture and the basic flow](./architecture)). Here is `stages/ignition/pod.yaml`:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: apollo-shell
  labels:
    app: shell
    stage: ignition
spec:
  restartPolicy: Always
  containers:
    - name: shell
      image: busybox:1.36.1
      imagePullPolicy: IfNotPresent
      command:
        - sh
        - -c
        - |
          mkdir -p /www
          printf 'Apollo11 Ignition ready\n' > /www/index.html
          echo 'ignition HTTP server started'
          httpd -f -p 8080 -h /www &
          server_pid=$!
          wait "${server_pid}"
      ports:
        - name: http
          containerPort: 8080
          protocol: TCP
```

Apply it and check that it landed on one of your worker nodes (`apollo11-worker` or `apollo11-worker2`):

- **Why `httpd ... &` then `wait "${server_pid}"`:** A container stays alive only while its main process (`PID 1`) keeps running. Starting `httpd` in the background and calling `wait` ties the shell's exit directly to `httpd`: if `httpd` is killed in Experiment A, the container exits and `kubelet` reacts immediately.

```bash
kubectl apply -f stages/ignition/pod.yaml
kubectl wait --for=condition=Ready pod/apollo-shell --timeout=60s
kubectl get pod apollo-shell -o wide
```

- **`kubectl wait --for=condition=Ready`:** Blocks your terminal until the Pod reports `Ready=True` (or fails after `--timeout=60s`), instead of returning immediately like `kubectl apply`.

Now forward port `8080` from your laptop to `apollo-shell` and hit it with `curl` (run `port-forward` in one terminal or background it for 5 seconds):

```bash
kubectl port-forward pod/apollo-shell 8080:8080 &
PF_PID=$!
sleep 2
curl -i http://localhost:8080
kill $PF_PID
```

```text
HTTP/1.1 200 OK
...
Apollo11 Ignition ready
```

## Step 2: Two 1-minute experiments

### Experiment A — Kill the process inside (`kubelet` restarts it in place)

Record `apollo-shell`'s current Pod UID and Pod IP (`-o jsonpath='...'` extracts specific fields directly from the API JSON instead of printing a whole table), then kill `httpd` inside the container:

```bash
kubectl get pod apollo-shell -o jsonpath='UID={.metadata.uid} IP={.status.podIP}{"\n"}'
kubectl exec apollo-shell -- pkill httpd
sleep 4
kubectl get pod apollo-shell -o wide
kubectl get pod apollo-shell -o jsonpath='UID={.metadata.uid} IP={.status.podIP}{"\n"}'
```

Look at what happened: `RESTARTS` bumped to `1`, **and the Pod UID and IP stayed identical**. Because the Pod itself still exists, `kubelet` restarted the `shell` container in place inside the same sandbox.

### Experiment B — Delete the Pod object (bare Pods stay gone)

Now delete the Pod itself:

```bash
kubectl delete pod apollo-shell
kubectl get pod apollo-shell
```

```text
Error from server (NotFound): pods "apollo-shell" not found
```

Nothing recreates it. `kubelet` only restarts crashed containers inside an existing Pod; without a higher-level controller (a `ReplicaSet` or `Deployment`), deleting a Pod removes it forever.

<ComparisonView
  title="Experiment A (Container Crash) vs. Experiment B (Pod Deletion)"
  subtitle="kubelet repairs containers inside an existing Pod sandbox—only a higher-level controller replaces a deleted Pod."
  left={{
    title: "Experiment A: Process Killed Inside Pod",
    badge: "kubectl exec ... pkill httpd",
    tone: "workload",
    summary: "The shell container exits, but the Pod object and pause network sandbox stay alive on the worker node.",
    points: [
      {label: "Who acts", value: "kubelet on the assigned worker node"},
      {label: "Pod UID & IP", value: "Identical (same Pod object & pause sandbox)"},
      {label: "RESTARTS", value: "Increments from 0 to 1"}
    ],
    verdict: "In-place container recovery via restartPolicy: Always"
  }}
  right={{
    title: "Experiment B: Pod Object Deleted",
    badge: "kubectl delete pod apollo-shell",
    tone: "danger",
    summary: "The Pod object is removed from etcd; kubelet tears down the sandbox and nothing watches for a missing bare Pod.",
    points: [
      {label: "Who acts", value: "Nobody—bare Pods have empty ownerReferences"},
      {label: "Pod UID & IP", value: "Gone (NotFound); re-applying creates a new UID/IP"},
      {label: "RESTARTS", value: "N/A—Pod ceases to exist"}
    ],
    verdict: "No self-healing without a ReplicaSet or Deployment"
  }}
/>

## Step 3: Author your own Pod manifest

Before moving on to controllers, practise scaffolding and editing a manifest yourself rather than only applying existing files (you will do this in `learner-work/` from Stage 1 onward):

```bash
kubectl run my-check --image=busybox:1.36.1 --port=8080 --dry-run=client -o yaml -- sleep 300 > /tmp/my-pod.yaml
```

Open `/tmp/my-pod.yaml` and make two edits:
1. Under `metadata.labels`, add `owner: learner`.
2. Under the container in `spec.containers[0]`, add `imagePullPolicy: IfNotPresent`.

Validate against `kube-apiserver`, apply it, verify your label is present, and clean up:

```bash
kubectl apply --dry-run=server -f /tmp/my-pod.yaml
kubectl apply -f /tmp/my-pod.yaml
kubectl wait --for=condition=Ready pod/my-check --timeout=60s
kubectl get pod my-check --show-labels
kubectl delete pod my-check && rm -f /tmp/my-pod.yaml
```

## Why a Pod wraps a container (and when to split Pods)

Every container inside the same Pod shares one IP address and `localhost` network space—while keeping its own filesystem and CPU/memory limits:

| Pattern | Same Pod or Separate Pods? | Why |
|---|---|---|
| **App + tight 1:1 helper** (init script or local sidecar) | **Same Pod** | Must run on the exact same node, share `localhost`, and scale 1-to-1 |
| **App + database** (`booking` + `booking-db`) | **Separate Pods** | You need to scale `booking` (`replicas: 2`) and roll out updates without restarting Postgres |

Always keep independent services and databases in separate Pods—which is how Stage 1 deploys all 10 Apollo components.

## Reading Pod status and the `imagePullPolicy` trap

| Status you see | What is happening | Next command |
|---|---|---|
| `Pending` | `kube-scheduler` has not assigned a node yet (taints, CPU/RAM, or missing PVC) | `kubectl describe pod <name>` |
| `ContainerCreating` | Assigned to a node; `containerd` is pulling the image or waiting on network/volumes | `kubectl describe pod <name>` |
| `ImagePullBackOff` | `kubelet` cannot pull the image (typo, private registry, or missing `kind load`) | `kubectl describe pod <name>` |
| `CrashLoopBackOff` | Container started and kept exiting (app error, missing env, or `Exit 137` OOM) | `kubectl logs <name> --previous` |
| `Running` (`0/1 Ready`) | Process is alive, but `readinessProbe` is failing | `kubectl describe pod <name>` |

To practise telling these apart on faults you were not told about, use [Debug broken workloads](../../operate/debugging-workloads.md) after Stage 1.

**The `kind` `imagePullPolicy` trap:** When an image tag is `:latest` (like `apollo11/booking:latest` in Stage 1), Kubernetes defaults `imagePullPolicy` to `Always`—causing `kubelet` to try pulling local-only images from Docker Hub and fail with `ImagePullBackOff`. Pinning an explicit tag (`busybox:1.36.1`) or setting `imagePullPolicy: IfNotPresent` tells `kubelet` to use images already loaded in `kind`.

## Under the hood (optional)

<details>
<summary>Under the hood (optional): the pause sandbox, Pod conditions, and kubectl scaffolding</summary>

1. **The `pause` container:** Before starting your `shell` container, `containerd` launches a tiny `pause` container that holds open the Pod's **network (`net`)**, **IPC**, and **hostname (`uts`)** namespaces. Because `pause` stays alive if `shell` crashes, the Pod keeps its IP across container restarts. Each container still gets its own root filesystem (`mnt`), process tree (`pid`), and cgroup limits.
2. **Pod conditions:** `kubectl describe pod` shows four ordered boolean conditions: `PodScheduled` → `Initialized` (init containers finished) → `ContainersReady` → `Ready` (the Pod can receive Service traffic).
3. **Scaffolding a Pod quickly:** You don't have to memorize YAML—run `kubectl run apollo-shell --image=busybox:1.36.1 --port=8080 --dry-run=client -o yaml` to generate a starter Pod manifest locally.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: Pods"
  questions={[
    {
      question: "You run kubectl exec apollo-shell -- pkill httpd. What happens to the Pod's UID, IP, and RESTARTS count?",
      options: [
        "A brand-new Pod is created with a new UID and IP.",
        "The Pod stays gone until you run kubectl apply again.",
        "kubelet restarts the shell container in place: RESTARTS becomes 1 while the Pod UID and IP stay the same."
      ],
      answer: 2,
      explanation: "Because restartPolicy is Always and the Pod sandbox remains intact, kubelet restarts the crashed container inside the same Pod."
    },
    {
      question: "Now you run kubectl delete pod apollo-shell. Why doesn't Kubernetes recreate it?",
      options: [
        "apollo-shell is a bare Pod with no ReplicaSet or Deployment controller watching it.",
        "kubectl delete permanently bans that Pod name.",
        "kubelet only recreates Pods on control-plane nodes."
      ],
      answer: 0,
      explanation: "kubelet restarts containers inside an existing Pod, not deleted Pods. Self-healing a deleted Pod requires a controller such as a ReplicaSet or Deployment."
    },
    {
      question: "Why do Stage 1 manifests using locally loaded apollo11/booking:latest images set imagePullPolicy: IfNotPresent?",
      options: [
        "Images tagged :latest default to imagePullPolicy: Always, which causes kubelet to try pulling local-only images from Docker Hub.",
        "kind refuses to run containers without IfNotPresent.",
        "IfNotPresent makes containers skip readiness checks."
      ],
      answer: 0,
      explanation: "Setting IfNotPresent tells kubelet to use the image already loaded into the kind node rather than failing trying to fetch :latest remotely."
    }
  ]}
/>

Next: give your Pods self-healing so deleting one brings a replacement right back in [ReplicaSets](./replicasets).
