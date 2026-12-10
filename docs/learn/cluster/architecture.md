---
title: "Architecture and the basic flow"
description: "Boot your 3-node kind cluster right away, inspect control-plane and worker components live, and map Pod failures to the component that owns them."
---

# Architecture and the basic flow

*Ignition*

:::info[What you will build and learn]
- Stand up Apollo11's 3-node `kind` cluster (`kind-apollo11`) so every Ignition chapter runs live.
- Inspect the running control-plane and node components in `kube-system`.
- Learn what each component owns—and what it does **not** do.
- Map common Pod failure symptoms (`422`, `Pending`, `ImagePullBackOff`, `CrashLoopBackOff`) straight to the responsible component.
:::

Docker Compose ran everything through one daemon on one machine. Kubernetes splits that work into two node roles: a **control plane** (stores desired state and makes decisions) and **worker nodes** (actually run your containers).

## Step 1: Boot your 3-node `kind` cluster right now

First, if Launchpad is still running, stop it so its Docker containers do not share host ports or eat extra RAM:

```bash
cd stages/launchpad && docker compose down && cd ../..
```

Now create the `kind-apollo11` cluster. Run this from the `Apollo11` repo root, like every Ignition command; it skips creation if the cluster already exists:

```bash
kind get clusters | grep -qx apollo11 || kind create cluster --config stages/ignition/kind-config.yaml
kubectl get nodes -o wide
```

- **Why the guard:** `kind create cluster` is not idempotent. A second run fails with `node(s) already exist for a cluster with the name "apollo11"`. The [Ignition walkthrough](../../ignition) uses the same guarded command, so you can run both pages in either order.

*(Low on RAM? You can use `stages/ignition/kind-config-single.yaml` for a 1-node `kind-apollo11-dev` cluster instead—just never run both at once, and note that Stages 4 and 7 assume 2 workers.)*

You should see 3 nodes—one control plane and two workers—all `Ready`:

```text
NAME                     STATUS   ROLES           AGE   VERSION
apollo11-control-plane   Ready    control-plane   45s   v1.3x.x
apollo11-worker          Ready    <none>          25s   v1.3x.x
apollo11-worker2         Ready    <none>          25s   v1.3x.x
```

Look inside the `kube-system` **namespace** (think of a namespace as a logical folder inside a cluster that groups and isolates resources; `kube-system` holds the cluster's own internal components). Notice too that `kind create cluster` automatically saved cluster credentials in `~/.kube/config` (`kubeconfig`) and switched your active **context** to `kind-apollo11`, so `kubectl` already knows which cluster to talk to:

```bash
kubectl get pods -n kube-system -o wide
```

You will see `kube-apiserver-apollo11-control-plane`, `etcd-apollo11-control-plane`, `kube-scheduler-apollo11-control-plane`, `kube-controller-manager-apollo11-control-plane`, plus `kindnet-*` (the **CNI**—Container Network Interface plugin that assigns every Pod an IP address) and `kube-proxy-*` on every node.

## Step 2: Meet the parts you just saw

<ArchitectureCanvas
  title="Apollo11 3-Node kind Cluster Topology"
  subtitle="Control-plane coordination runs on apollo11-control-plane; application Pods run on the two worker nodes."
  flow={["kubectl (:6443)", "Control Plane (API + etcd + Scheduler + Controllers)", "Watch Streams", "Worker Nodes (kubelet + containerd + kube-proxy + kindnet)"]}
  zones={[
    {
      id: "cp",
      title: "apollo11-control-plane",
      subtitle: "Control plane (tainted—a repel rule that keeps app Pods off it)",
      tone: "control",
      items: [
        {
          id: "api",
          name: "kube-apiserver",
          badge: ":6443",
          sublabel: "REST gateway + Watch hub",
          tone: "control",
          connectsTo: ["etcd", "sched", "cm", "worker1", "worker2"],
          detail: "The front door to cluster state. Validates YAML, enforces permissions, and streams updates to all watchers."
        },
        {
          id: "etcd",
          name: "etcd",
          badge: "Store",
          sublabel: "Key-value database",
          tone: "data",
          detail: "Stores every Kubernetes object. Only talks to kube-apiserver—never directly to kubectl, kubelet, or schedulers."
        },
        {
          id: "sched",
          name: "kube-scheduler",
          badge: "Placement",
          sublabel: "Picks a worker node",
          tone: "control",
          connectsTo: ["api"],
          detail: "Watches unscheduled Pods and writes which worker node should run them."
        },
        {
          id: "cm",
          name: "kube-controller-manager",
          badge: "Loops",
          sublabel: "Reconciles desired counts",
          tone: "control",
          connectsTo: ["api"],
          detail: "Runs controller loops (Deployments, ReplicaSets, Jobs, Endpoints) comparing desired vs. actual state."
        }
      ]
    },
    {
      id: "w1",
      title: "apollo11-worker",
      subtitle: "Worker node 1",
      tone: "worker",
      items: [
        {
          id: "worker1",
          name: "kubelet + containerd + CNI",
          badge: "10.244.1.x",
          sublabel: "kube-proxy + kindnet",
          tone: "workload",
          connectsTo: ["api"],
          detail: "Runs Pods assigned to worker 1, executes health probes, and reports Pod status."
        }
      ]
    },
    {
      id: "w2",
      title: "apollo11-worker2",
      subtitle: "Worker node 2",
      tone: "worker",
      items: [
        {
          id: "worker2",
          name: "kubelet + containerd + CNI",
          badge: "10.244.2.x",
          sublabel: "kube-proxy + kindnet",
          tone: "workload",
          connectsTo: ["api"],
          detail: "Second worker node so replicas can spread across separate machines."
        }
      ]
    }
  ]}
/>

### Who owns what (and what they do NOT do)

Every Kubernetes component watches `kube-apiserver` (a **pull model**) rather than calling each other directly over SSH or RPC. Because nothing talks directly to workers, `kubectl apply` exits `0` the instant `etcd` saves your YAML—scheduling, image pulling, and container startup happen asynchronously over the next few seconds.

| Component | What it owns | What it does NOT do |
|---|---|---|
| **`kube-apiserver`** | HTTPS API (`:6443`), auth, schema checks, Watch streams, reading/writing `etcd` | Does **not** pick nodes, pull images, or run containers |
| **`etcd`** | Durable cluster object database | Makes **no** scheduling or restart decisions; never talks directly to `kubectl` or nodes |
| **`kube-scheduler`** | Picking a healthy worker node for unscheduled Pods (`Pending` → assigned) | Does **not** pull images, start containers, or replace deleted Pods |
| **`kube-controller-manager`** | Running reconciliation loops (`Deployment`, `ReplicaSet`, `Job`, `EndpointSlice`) | Does **not** pick worker nodes or invoke `containerd` directly |
| **`kubelet`** (on each node) | Watches Pods assigned to its node, drives `containerd`, runs probes, restarts crashed containers | Does **not** run inside a Pod, pick nodes, or recreate deleted Pods |
| **`containerd`** (on each node) | Pulls images and runs container processes with namespaces + cgroups | Does **not** read Kubernetes YAML or assign cluster Pod IPs |
| **`kindnet`** (CNI) | Assigns Pod IPs (`10.244.0.0/16`) and routes Pod-to-Pod traffic across nodes | Is **not** where Apollo enforces policy. Recent kind releases (v0.24+) ship kindnet with NetworkPolicy support; older ones ignore policies — check `kind version`. Apollo's policies arrive in Stage 8 |
| **`kube-proxy`** (on each node) | Programs kernel NAT rules so `Service` IPs forward to Ready Pod IPs | Does **not** run a userspace proxy per packet in `iptables` mode |

## Step 3: Which component broke?

Because every step goes through `kube-apiserver`, you can pinpoint where a Pod stopped just from its status and events:

<DiagnosticTree
  title="Mapping Pod Failure Symptoms to the Responsible Kubernetes Component"
  subtitle="Follow the pipeline in order—from API validation through scheduling, runtime pull, and readiness."
  branches={[
    {
      id: "apply-fail",
      symptom: "kubectl apply Rejected Immediately",
      badge: "401 / 403 / 422",
      tone: "danger",
      owner: "kube-apiserver",
      command: "kubectl apply --dry-run=server -f stages/ignition/pod.yaml",
      lookFor: "Auth error (401/403) or YAML schema validation error (422).",
      fix: "Fix the invalid YAML field or permissions before expecting any Pod to appear."
    },
    {
      id: "pending-fail",
      symptom: "Pod Stuck Pending (No Node Assigned)",
      badge: "FailedScheduling",
      tone: "warn",
      owner: "kube-scheduler",
      command: "kubectl describe pod <pod> && kubectl get pods -n kube-system -l component=kube-scheduler",
      lookFor: "FailedScheduling events (taints, insufficient CPU/RAM, nodeSelector).",
      fix: "Fix resource requests, node labels, or scheduler health."
    },
    {
      id: "pull-fail",
      symptom: "ImagePullBackOff / ContainerCreating",
      badge: "kubelet / CRI",
      tone: "control",
      owner: "kubelet + containerd / CNI",
      command: "kubectl describe pod <pod> | grep -A 8 Events:",
      lookFor: "Failed image pull (missing kind load or bad tag) or CNI/volume wait.",
      fix: "Fix the image tag, load local image into kind, or check CNI/PVC."
    },
    {
      id: "crash-fail",
      symptom: "CrashLoopBackOff",
      badge: "App PID 1",
      tone: "danger",
      owner: "Application container",
      command: "kubectl logs <pod> --previous",
      lookFor: "Startup crash, missing env var, or exit code 137 (OOMKilled).",
      fix: "Fix the app command, missing config, or memory limit."
    },
    {
      id: "ready-fail",
      symptom: "Running (0/1 Ready) or Service Unreachable",
      badge: "Readiness / Service",
      tone: "edge",
      owner: "readinessProbe / Service / EndpointSlice",
      command: "kubectl get endpointslices -l kubernetes.io/service-name=<svc> && kubectl describe pod <pod>",
      lookFor: "Failing readinessProbe, empty EndpointSlice, or wrong port.",
      fix: "Restore downstream DBs or fix Service selector and targetPort."
    }
  ]}
/>

## Under the hood (optional)

<details>
<summary>Under the hood (optional): static control-plane Pods, cloud-controller-manager, and Watch resilience</summary>

1. **Why control-plane Pods run without controllers:** `kube-apiserver`, `etcd`, `kube-scheduler`, and `kube-controller-manager` are **static Pods** managed directly by the control-plane node's `kubelet` reading YAML files in `/etc/kubernetes/manifests/`. Look for them with `docker exec apollo11-control-plane ls /etc/kubernetes/manifests/`.
2. **Cloud clusters (Stage 9 / EKS):** Managed cloud clusters add a fifth control-plane component—`cloud-controller-manager`—to provision cloud load balancers and sync node lifecycle with AWS/cloud APIs. Local `kind` clusters omit it.
3. **Why Watch streams survive disconnects:** When any controller or `kubelet` restarts, it re-lists current objects from `kube-apiserver` and resumes watching from the latest `etcd` `resourceVersion`—so missed push notifications never leave cluster state stuck.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: cluster architecture"
  questions={[
    {
      question: "A Pod is stuck in Pending with a FailedScheduling event. Which component wrote that event, and has containerd pulled the image yet?",
      options: [
        "kubelet wrote it after containerd failed to pull the image.",
        "kube-scheduler wrote it because no node passed its filters; containerd has not pulled anything yet because no node was assigned.",
        "etcd rejected the Pod manifest."
      ],
      answer: 1,
      explanation: "Until kube-scheduler binds a node (`spec.nodeName`), no worker kubelet watches the Pod and containerd never starts."
    },
    {
      question: "When `kubectl apply -f pod.yaml` exits 0, is the container guaranteed to be running?",
      options: [
        "Yes—kubectl waits until the container passes /readyz.",
        "No—exit 0 only means kube-apiserver accepted and stored the desired object in etcd; scheduling and startup happen asynchronously.",
        "Yes—kubectl talks directly to containerd on the worker node."
      ],
      answer: 1,
      explanation: "kubectl is a REST client for kube-apiserver. Once etcd saves the object, kubectl returns while scheduler and kubelet converge asynchronously."
    },
    {
      question: "A Pod is stuck in ImagePullBackOff on apollo11-worker. Which component is retrying and reporting the error?",
      options: [
        "kube-scheduler",
        "kubelet on apollo11-worker (via containerd)",
        "kube-controller-manager"
      ],
      answer: 1,
      explanation: "Scheduling already succeeded; kubelet on the assigned worker node drives containerd to pull the image and records the backoff events."
    }
  ]}
/>

Next: keep `kind-apollo11` running and inspect Kubernetes object anatomy and API validation in [Objects and the API server](./objects-and-api).
