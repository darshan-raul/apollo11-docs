---
title: "Architecture and the basic flow"
description: "The control plane and the nodes, what each Kubernetes component does, and how a workload travels from kubectl to a running container."
---

# Architecture and the basic flow

*Ignition*

:::info[What you will learn]
- Map the control-plane and worker-node components inside Apollo11's 3-node `kind` cluster (`stages/ignition/kind-config.yaml`).
- State the exact responsibilities and negative boundaries (*"what it does NOT do"*) of `kube-apiserver`, `etcd`, `kube-scheduler`, `kube-controller-manager`, `kubelet`, `containerd`, `kindnet`, and `kube-proxy`.
- Trace how `stages/ignition/pod.yaml` (`apollo-shell`) travels asynchronously from `kubectl apply` to a running container with a Pod IP in `10.244.0.0/16`.
- Inspect live static Pods, DaemonSets, and CRI containers in `kube-system`, and map Pod failure symptoms to the responsible component.
:::

Docker Compose ran all orchestration, container lifecycle, and local DNS through a single daemon on one host. Kubernetes splits those responsibilities across independent processes distributed over two node roles: **control-plane** nodes that persist desired state and coordinate decisions, and **worker** nodes that run containers and report status.

Because these processes never call each other directly—every component reads and writes state through `kube-apiserver`—knowing which process owns each step turns cluster debugging into a systematic check rather than guesswork.

## Two node roles: control plane and workers

Apollo11's default Ignition cluster (`stages/ignition/kind-config.yaml`) provisions three Docker containers acting as Kubernetes nodes:

<ArchitectureCanvas
  title="Apollo11 3-Node kind Cluster Topology"
  subtitle="Control-plane coordination lives on apollo11-control-plane; application Pods run on the two labeled worker nodes."
  flow={["kubectl (:6443)", "Control Plane (API + etcd + Scheduler + Controllers)", "HTTPS Watch Streams", "Worker Nodes (kubelet + containerd + kube-proxy + kindnet)"]}
  zones={[
    {
      id: "cp",
      title: "apollo11-control-plane",
      subtitle: "node-role=control-plane (tainted)",
      tone: "control",
      items: [
        {
          id: "api",
          name: "kube-apiserver",
          badge: ":6443",
          sublabel: "REST gateway + auth/admission",
          tone: "control",
          connectsTo: ["etcd", "sched", "cm", "w1", "w2"],
          detail: "Exposes the HTTPS API, enforces RBAC/admission, and serves Watch streams to all controllers and worker kubelets."
        },
        {
          id: "etcd",
          name: "etcd",
          badge: "Store",
          sublabel: "MVCC key-value store",
          tone: "data",
          detail: "Only component connected to kube-apiserver for durable cluster object persistence and resourceVersion counters."
        },
        {
          id: "sched",
          name: "kube-scheduler",
          badge: "Filter/Score",
          sublabel: "Assigns spec.nodeName",
          tone: "control",
          detail: "Watches unscheduled Pods and binds them to eligible worker nodes."
        },
        {
          id: "cm",
          name: "kube-controller-manager",
          badge: "Loops",
          sublabel: "Deployment · ReplicaSet · EndpointSlice",
          tone: "control",
          detail: "Runs all built-in reconciliation loops continuously against kube-apiserver."
        }
      ]
    },
    {
      id: "w1",
      title: "apollo11-worker",
      subtitle: "node-role=worker · workload=app",
      tone: "worker",
      items: [
        {
          id: "w1",
          name: "kubelet + containerd + CNI",
          badge: "10.244.1.x",
          sublabel: "kube-proxy (iptables) + kindnet",
          tone: "workload",
          detail: "Runs Pods assigned to worker1, executes health probes, programs node iptables NAT rules, and reports Pod.status."
        }
      ]
    },
    {
      id: "w2",
      title: "apollo11-worker2",
      subtitle: "node-role=worker · workload=app",
      tone: "worker",
      items: [
        {
          id: "w2",
          name: "kubelet + containerd + CNI",
          badge: "10.244.2.x",
          sublabel: "kube-proxy (iptables) + kindnet",
          tone: "workload",
          detail: "Provides the second failure/spread domain required for Stage 4 topologySpreadConstraints and Stage 7 HPA scale-out."
        }
      ]
    }
  ]}
/>

- **Control-plane node (`apollo11-control-plane`):** Runs the API server, cluster store, scheduler, and controller loops. It carries a control-plane taint so ordinary application Pods are placed on workers unless they explicitly tolerate it.
- **Worker nodes (`apollo11-worker`, `apollo11-worker2`):** Labeled `node-role: worker` and `workload: app` in `stages/ignition/kind-config.yaml`. They run the node agent, container runtime, CNI plugin, and Service proxy, and host Apollo11 workloads.

## Control-plane components: responsibilities and boundaries

| Component | Core responsibility | What it does NOT do |
|---|---|---|
| **`kube-apiserver`** | Exposes the HTTP/REST Kubernetes API (`6443`), authenticates callers, enforces RBAC and admission/schema checks, serves Watch streams, and persists objects to `etcd`. | Does **not** schedule Pods, pull images, start containers, or reconcile replica counts. |
| **`etcd`** | Distributed consistent key-value store holding all cluster objects and monotonic `resourceVersion` counters used for Watch streams. | Makes **no** scheduling, scaling, or health decisions; never accepts connections from `kubectl`, `kubelet`, or controllers directly. |
| **`kube-scheduler`** | Watches unscheduled Pods (`spec.nodeName == ""`), runs **Filter** predicates (resources, taints, node selectors) and **Score** plugins, and writes `spec.nodeName` via the `pods/binding` subresource. | Does **not** contact nodes, pull images, start containers, or recreate deleted Pods. |
| **`kube-controller-manager`** | Bundles built-in reconciliation controllers (ReplicaSet, Deployment, Job, EndpointSlice, Node lifecycle, Garbage Collector) using Informers and Workqueues, coordinated by a `Lease` lock in `kube-system`. | Does **not** talk directly to `etcd`, does not choose specific nodes for Pods, and never invokes `containerd` on a worker. |

*(On managed cloud clusters such as Amazon EKS in Stage 9, a fifth control-plane binary—**`cloud-controller-manager`**—syncs cloud load balancers, node lifecycle, and routes with AWS APIs. Local `kind` clusters have no cloud provider, so `cloud-controller-manager` does not run here.)*

## Worker node components: turning API state into Linux processes

Every node in the cluster—including `apollo11-control-plane`—runs the node-level stack:

| Component | Core responsibility | What it does NOT do |
|---|---|---|
| **`kubelet`** | Node agent running as a `systemd` service. Watches `kube-apiserver` for Pods bound to its node (`spec.nodeName`), orchestrates CRI/CNI/CSI calls, executes probes, restarts crashed containers per `restartPolicy`, and writes `Pod.status`. | Does **not** run inside a Pod, does not pick which node gets a Pod, and never recreates a Pod deleted from the API. |
| **`containerd` (CRI)** | Container Runtime Interface daemon that pulls OCI images, creates the Pod sandbox (`pause`) container, and launches/isolates container processes using Linux namespaces and cgroups (see [Process, image, container](../containers/process-image-container)). | Does **not** read Kubernetes YAML, assign cluster-wide Pod CIDRs, or manage `Service` virtual IPs. |
| **`kindnet` (CNI)** | Container Network Interface plugin deployed by `kind` across `podSubnet: 10.244.0.0/16`. Assigns Pod IPs, creates `veth` pairs, and routes Pod-to-Pod packets across nodes. | Does **not** enforce `NetworkPolicy` objects (`disableDefaultCNI: false` in `kind-config.yaml` uses `kindnet`, so NetworkPolicy enforcement waits until Stage 8). |
| **`kube-proxy`** | Watches `Service` and `EndpointSlice` objects and programs Linux kernel `iptables` NAT rules (`kubeProxyMode: "iptables"` in `kind-config.yaml`) so packets to `10.96.0.0/16` ClusterIPs reach ready Pod IPs. | In `iptables` mode, does **not** sit in the data path as a userspace proxy per packet; the Linux kernel forwards packets directly after rules are programmed. |

## Why every component watches the API server (the pull model)

No control-plane component opens an SSH or RPC push connection to a worker node to launch a workload. Instead, `kube-apiserver` acts as the single state hub:

<ArchitectureCanvas
  title="Hub-and-Spoke Pull Model Around kube-apiserver"
  subtitle="Every Kubernetes component opens Watch connections to kube-apiserver instead of calling each other directly."
  zones={[
    {
      id: "hub",
      title: "Central API Hub & Backing Store",
      subtitle: "Single source of truth",
      tone: "control",
      items: [
        {
          id: "api",
          name: "kube-apiserver",
          badge: "Hub",
          sublabel: "HTTPS REST + Watch streams",
          tone: "control",
          connectsTo: ["etcd", "kubectl", "sched", "cm", "kubelet", "kp"],
          detail: "Every read, write, and Watch passes through kube-apiserver—making every transition auditable via resourceVersion and Events."
        },
        {
          id: "etcd",
          name: "etcd",
          badge: "gRPC",
          sublabel: "Only talks to kube-apiserver",
          tone: "data",
          detail: "Stores cluster state consistently; never accepts direct connections from kubectl, kubelet, or controllers."
        }
      ]
    },
    {
      id: "clients",
      title: "Watchers & Writers (Pull Model)",
      subtitle: "Resilient to temporary disconnects",
      tone: "worker",
      items: [
        {
          id: "kubectl",
          name: "kubectl",
          badge: "REST",
          sublabel: "Applies desired YAML",
          tone: "edge",
          detail: "Submits objects and reads status/events."
        },
        {
          id: "sched",
          name: "kube-scheduler",
          badge: "Watch",
          sublabel: "Unscheduled Pods -> pods/binding",
          tone: "control",
          detail: "Watches spec.nodeName == '' and writes node bindings."
        },
        {
          id: "cm",
          name: "kube-controller-manager",
          badge: "Watch",
          sublabel: "Desired vs. observed loops",
          tone: "control",
          detail: "Reconciles Deployments, ReplicaSets, Jobs, and EndpointSlices."
        },
        {
          id: "kubelet",
          name: "kubelet (per node)",
          badge: "Watch",
          sublabel: "Pods on self -> Pod.status",
          tone: "workload",
          detail: "Watches only Pods bound to its own node name and reports status/Events."
        },
        {
          id: "kp",
          name: "kube-proxy (per node)",
          badge: "Watch",
          sublabel: "Services & EndpointSlices",
          tone: "warn",
          detail: "Programs local kernel iptables NAT chains from EndpointSlice updates."
        }
      ]
    }
  ]}
/>

This pull architecture produces three operational properties:

1. **Asynchronous state transitions:** `kubectl apply` returns as soon as `kube-apiserver` commits the object to `etcd`. Scheduling, image pulling, and container startup happen asynchronously over the following seconds.
2. **Event and field auditability:** Every stage leaves observable evidence on the object (`spec.nodeName`, `status.phase`, `status.conditions`, and `Event` records).
3. **Resilience to temporary disconnects:** When a component restarts or reconnects, it re-lists and resumes watching from `kube-apiserver` rather than relying on lost push RPCs.

## Tracing one Pod from `kubectl apply` to a listening socket

Follow `apollo-shell` from `stages/ignition/pod.yaml` (`busybox:1.36.1` serving HTTP on port `8080`) through the cluster:

<FlowStepper
  title="Pod Startup Flow: From kubectl apply to Running"
  subtitle="Step through how apollo-shell (stages/ignition/pod.yaml) moves across Kubernetes components without direct component-to-component RPCs."
  viewBox="0 0 900 340"
  zones={[
    {id: "cp", label: "Control Plane (apollo11-control-plane)", x: 205, y: 16, width: 675, height: 146, tone: "control"},
    {id: "worker", label: "Worker Node (apollo11-worker)", x: 205, y: 178, width: 675, height: 142, tone: "worker"}
  ]}
  nodes={[
    {id: "cli", label: "kubectl", sublabel: "apply -f pod.yaml", x: 20, y: 66, width: 148, height: 56, tone: "edge"},
    {id: "api", label: "kube-apiserver", sublabel: ":6443 REST + Watch", x: 230, y: 66, width: 176, height: 56, tone: "control"},
    {id: "etcd", label: "etcd", sublabel: "MVCC key-value store", x: 468, y: 34, width: 170, height: 52, tone: "data"},
    {id: "sched", label: "kube-scheduler", sublabel: "Filter + Score", x: 684, y: 84, width: 174, height: 56, tone: "control"},
    {id: "kubelet", label: "kubelet", sublabel: "Node agent", x: 230, y: 224, width: 176, height: 56, tone: "workload"},
    {id: "cri", label: "containerd + kindnet", sublabel: "CRI + 10.244.0.0/16", x: 468, y: 224, width: 176, height: 56, tone: "edge"},
    {id: "pod", label: "apollo-shell Pod", sublabel: "httpd :8080 Ready", x: 694, y: 224, width: 164, height: 56, tone: "data"}
  ]}
  edges={[
    {id: "e1", from: "cli", to: "api", label: "POST Pod"},
    {id: "e2", from: "api", to: "etcd", label: "Persist Pending"},
    {id: "e3", from: "api", to: "sched", label: "Watch / Bind node"},
    {id: "e4", from: "api", to: "kubelet", label: "Watch spec.nodeName"},
    {id: "e5", from: "kubelet", to: "cri", label: "Sandbox + Pull"},
    {id: "e6", from: "cri", to: "pod", label: "Start container"},
    {id: "e7", from: "kubelet", to: "api", label: "PATCH Ready", dashed: true}
  ]}
  steps={[
    {
      badge: "Step 1 · Submit",
      title: "kubectl sends Pod YAML to kube-apiserver",
      description: "kubectl posts stages/ignition/pod.yaml to kube-apiserver on :6443. The API server authenticates, validates schema, and leaves spec.nodeName empty.",
      activeNodes: ["cli", "api"],
      activeEdges: ["e1"]
    },
    {
      badge: "Step 2 · Persist",
      title: "kube-apiserver writes Pending Pod to etcd",
      description: "etcd persists the object and bumps resourceVersion. kubectl apply exits 0 immediately—even though no container exists yet.",
      activeNodes: ["api", "etcd"],
      activeEdges: ["e2"]
    },
    {
      badge: "Step 3 · Schedule",
      title: "kube-scheduler binds Pod to apollo11-worker",
      description: "Watching unscheduled Pods, kube-scheduler filters out the tainted control-plane node, scores workers, and writes spec.nodeName=apollo11-worker via pods/binding.",
      activeNodes: ["api", "sched"],
      activeEdges: ["e3"]
    },
    {
      badge: "Step 4 · Watch",
      title: "kubelet picks up the newly bound Pod",
      description: "Only the kubelet on apollo11-worker sees spec.nodeName match its own node name over its HTTPS Watch stream.",
      activeNodes: ["api", "kubelet"],
      activeEdges: ["e4"]
    },
    {
      badge: "Step 5 · Runtime & CNI",
      title: "containerd creates sandbox and kindnet allocates Pod IP",
      description: "kubelet instructs containerd to start the pause sandbox container, kindnet assigns a 10.244.1.x IP, and busybox:1.36.1 is pulled if absent.",
      activeNodes: ["kubelet", "cri", "pod"],
      activeEdges: ["e5", "e6"]
    },
    {
      badge: "Step 6 · Status",
      title: "kubelet reports Phase: Running and Ready: True",
      description: "Once httpd -p 8080 is running inside the Pod, kubelet patches Pod.status back to kube-apiserver with the Pod IP and Ready condition.",
      activeNodes: ["pod", "kubelet", "api"],
      activeEdges: ["e7"]
    }
  ]}
/>

Notice the clean handoff:

1. `kube-apiserver` persists the Pod with `spec.nodeName` unset.
2. `kube-scheduler` binds `spec.nodeName: apollo11-worker` and records a `Scheduled` event.
3. Only `apollo11-worker`'s `kubelet` reacts, requesting a network namespace from `kindnet` and container execution from `containerd`, emitting `Pulling`, `Pulled`, `Created`, and `Started` events.
4. When a Deployment is used instead of a bare Pod ([ReplicaSets](./replicasets) and [Deployments](./deployments)), `kube-controller-manager` runs first to generate the Pod record from a template.

## Static Pods, DaemonSets, and CoreDNS in `kube-system`

Listing `kube-system` on a fresh `kind` cluster exposes three distinct ways Kubernetes runs its own infrastructure:

- **Static Pods (`etcd`, `kube-apiserver`, `kube-scheduler`, `kube-controller-manager`):** How does `kube-apiserver` start before `kube-apiserver` exists? The `kubelet` on `apollo11-control-plane` watches a local directory—`/etc/kubernetes/manifests`—and launches those four manifests directly via `containerd`. Once `kube-apiserver` is up, the `kubelet` registers read-only **mirror Pods** suffixed with `-apollo11-control-plane` (`Controlled By: Node/apollo11-control-plane`, annotation `kubernetes.io/config.source: file`) so you can inspect them with `kubectl`.
- **DaemonSets (`kindnet`, `kube-proxy`):** A DaemonSet ensures one Pod runs on *every* node (control plane and workers alike) so every host has Pod networking and Service `iptables` rules.
- **Deployment (`coredns`):** CoreDNS runs as normal scheduled Pods (two replicas) managed by a Deployment, answering internal DNS queries once Services exist in Stage 1.

## What stops when a control-plane or node component fails

Running containers are regular Linux processes supervised by `containerd` and `kubelet`. If the control plane stops, **existing Pods keep running**—what stops is scheduling, self-healing, scaling, and API mutations.

| Failed component | What continues working | What fails | Observable symptom |
|---|---|---|---|
| **`kube-apiserver`** | Running containers and existing `iptables` Service forwarding | All `kubectl` commands, watches, and state changes | `The connection to the server 127.0.0.1:6443 was refused` |
| **`etcd`** | Running containers | `kube-apiserver` reads/writes; total `etcd` loss loses all cluster state | `kube-apiserver` returns 5xx/timeout errors; static Pod restarts |
| **`kube-scheduler`** | Running Pods and existing Deployments' running replicas | Any new `Pending` Pod remains unplaced | `Pending` Pod with **zero `Scheduled` or `FailedScheduling` events** |
| **`kube-controller-manager`** | Running Pods and manual bare-Pod creation | Replica replacement, rollout progression, `EndpointSlice` updates | Deleting a Deployment Pod leaves replica count short; no new Pod appears |
| **`kubelet` (on one worker)** | Running containers on that node until they exit | Container restarts, probe updates, node heartbeats | Node transitions to `NotReady`; `node-lifecycle` controller evicts Pods after ~5 min |
| **`kindnet` (CNI)** | Existing Pods that already hold an IP | New Pods cannot receive network interfaces or Pod IPs | New Pods stall in `ContainerCreating` with CNI events |

Follow the component pipeline in order when a Pod fails to start:

<DiagnosticTree
  title="Mapping Pod Failure Symptoms to the Responsible Kubernetes Component"
  subtitle="Walk the evidence ladder in order—from API admission through scheduling, node runtime, and Service readiness."
  branches={[
    {
      id: "apply-fail",
      symptom: "kubectl apply Rejected Immediately",
      badge: "401 / 403 / 422",
      tone: "danger",
      owner: "kube-apiserver",
      command: "kubectl apply --dry-run=server -f stages/ignition/pod.yaml",
      lookFor: "Authentication (401), RBAC Forbidden (403), or OpenAPI schema validation error (422).",
      fix: "Fix the YAML field type/schema error or grant RBAC permissions before expecting any scheduling."
    },
    {
      id: "pending-fail",
      symptom: "Pod Stuck Pending (No spec.nodeName)",
      badge: "FailedScheduling",
      tone: "warn",
      owner: "kube-scheduler",
      command: "kubectl describe pod <pod> && kubectl get pods -n kube-system -l component=kube-scheduler",
      lookFor: "FailedScheduling events (taints, insufficient CPU/RAM, nodeSelector) or missing scheduler Pod in kube-system.",
      fix: "Fix resource requests, tolerations, or scheduler health on the control-plane node."
    },
    {
      id: "pull-fail",
      symptom: "ImagePullBackOff / ContainerCreating",
      badge: "kubelet / CRI",
      tone: "control",
      owner: "kubelet + containerd / CNI",
      command: "kubectl describe pod <pod> | grep -A 8 Events:",
      lookFor: "Failed image pull (missing kind load or registry typo) or CNI/volume mount wait.",
      fix: "Load local images into kind or correct image tag / pull secret / PVC."
    },
    {
      id: "crash-fail",
      symptom: "CrashLoopBackOff",
      badge: "App PID 1",
      tone: "danger",
      owner: "Application container",
      command: "kubectl logs <pod> --previous",
      lookFor: "Application exit error, missing env var, or panics inside the crashed container instance.",
      fix: "Fix application startup command, configuration, or container memory limit."
    },
    {
      id: "ready-fail",
      symptom: "Running (0/1 Ready) or Endpoint Unreachable",
      badge: "Readiness / Service",
      tone: "edge",
      owner: "readinessProbe / Service / EndpointSlice",
      command: "kubectl get endpointslices -l kubernetes.io/service-name=<svc> && kubectl describe pod <pod>",
      lookFor: "Unhealthy readinessProbe events, empty EndpointSlice, or mismatched Service targetPort.",
      fix: "Restore downstream dependencies or align Service selector and targetPort."
    }
  ]}
/>

## Lab: inspect Ignition's live control plane and worker runtime

Run these inspection commands against the `kind-apollo11` cluster created in Step 1 of the [Ignition walkthrough](../../ignition).

1. **List `kube-system` Pods across all three nodes:**

```bash
kubectl -n kube-system get pods -o wide
```

Output (excerpt — Pod suffixes, IPs, and ages vary per run):

```text
NAME                                             READY   STATUS    RESTARTS   AGE   IP           NODE                     NOMINATED NODE   READINESS GATES
coredns-668d6bf9bc-7m9kp                         1/1     Running   0          15m   10.244.0.2   apollo11-control-plane   <none>           <none>
coredns-668d6bf9bc-v4x2q                         1/1     Running   0          15m   10.244.0.3   apollo11-control-plane   <none>           <none>
etcd-apollo11-control-plane                      1/1     Running   0          15m   172.18.0.2   apollo11-control-plane   <none>           <none>
kindnet-8p4zl                                    1/1     Running   0          15m   172.18.0.3   apollo11-worker          <none>           <none>
kindnet-9v2wt                                    1/1     Running   0          15m   172.18.0.4   apollo11-worker2         <none>           <none>
kindnet-f6k8m                                    1/1     Running   0          15m   172.18.0.2   apollo11-control-plane   <none>           <none>
kube-apiserver-apollo11-control-plane            1/1     Running   0          15m   172.18.0.2   apollo11-control-plane   <none>           <none>
kube-controller-manager-apollo11-control-plane   1/1     Running   0          15m   172.18.0.2   apollo11-control-plane   <none>           <none>
kube-proxy-4n7rq                                 1/1     Running   0          15m   172.18.0.2   apollo11-control-plane   <none>           <none>
kube-proxy-d8k3j                                 1/1     Running   0          15m   172.18.0.3   apollo11-worker          <none>           <none>
kube-proxy-w9s5m                                 1/1     Running   0          15m   172.18.0.4   apollo11-worker2         <none>           <none>
kube-scheduler-apollo11-control-plane            1/1     Running   0          15m   172.18.0.2   apollo11-control-plane   <none>           <none>
```

Notice three structural facts in that single output:
- `etcd`, `kube-apiserver`, `kube-controller-manager`, and `kube-scheduler` end in `-apollo11-control-plane` and share the host network IP `172.18.0.2`.
- `kindnet` and `kube-proxy` have exactly one Pod per node (3 total each), also using host IPs (`172.18.0.2`–`172.18.0.4`).
- `coredns` has Pod CIDR IPs (`10.244.0.2`, `10.244.0.3`) allocated by `kindnet`.

2. **Prove static-Pod ownership on `kube-scheduler`:**

```bash
kubectl -n kube-system describe pod kube-scheduler-apollo11-control-plane | head -n 22
```

Output (excerpt):

```text
Name:                 kube-scheduler-apollo11-control-plane
Namespace:            kube-system
Priority:             2000001000
Priority Class Name:  system-node-critical
Node:                 apollo11-control-plane/172.18.0.2
Start Time:           Fri, 27 Nov 2026 03:00:12 +0000
Labels:               component=kube-scheduler
                      tier=control-plane
Annotations:          kubernetes.io/config.source: file
Status:               Running
SeccompProfile:       RuntimeDefault
IP:                   172.18.0.2
Controlled By:        Node/apollo11-control-plane
```

`Controlled By: Node/apollo11-control-plane` and `kubernetes.io/config.source: file` confirm no scheduler or controller created it. Verify the source manifests on disk and inspect the node `systemd` services and `containerd` runtime directly:

```bash
docker exec apollo11-control-plane ls /etc/kubernetes/manifests
docker exec apollo11-worker systemctl is-active kubelet containerd
docker exec apollo11-worker crictl ps
```

Output (excerpt — container IDs and ages vary per run):

```text
etcd.yaml
kube-apiserver.yaml
kube-controller-manager.yaml
kube-scheduler.yaml
active
active
CONTAINER           IMAGE               CREATED              STATE               NAME                ATTEMPT             POD ID              POD
8c3a9f10b2e4d       ...                 15 minutes ago       Running             kube-proxy          0                   21e4a7c901f8b       kube-proxy-d8k3j
4f1d2e88a901c       ...                 15 minutes ago       Running             kindnet-cni         0                   7c9012f3a4b5d       kindnet-8p4zl
```

3. **Observe component handoffs on a newly applied Pod (`stages/ignition/pod.yaml`):**

```bash
kubectl apply -f stages/ignition/pod.yaml
kubectl get events --field-selector involvedObject.name=apollo-shell --sort-by=.lastTimestamp
```

Output (excerpt — timestamps and worker node name vary per run):

```text
LAST SEEN   TYPE     REASON      OBJECT             MESSAGE
8s          Normal   Scheduled   pod/apollo-shell   Successfully assigned default/apollo-shell to apollo11-worker
7s          Normal   Pulling     pod/apollo-shell   Pulling image "busybox:1.36.1"
5s          Normal   Pulled      pod/apollo-shell   Successfully pulled image "busybox:1.36.1" in 1.842s
5s          Normal   Created     pod/apollo-shell   Created container: shell
5s          Normal   Started     pod/apollo-shell   Started container: shell
```

Two distinct components emitted those five lines: `default-scheduler` wrote `Scheduled`, and `kubelet` on `apollo11-worker` wrote `Pulling`, `Pulled`, `Created`, and `Started`.

4. **Prove HTTP behavior, break `httpd`, and observe `kubelet`-only recovery:**

Wait for `Ready`, capture the initial Pod UID and restart count, and verify HTTP `200`:

```bash
kubectl wait --for=condition=Ready pod/apollo-shell --timeout=90s
kubectl get pod apollo-shell \
  -o custom-columns='NAME:.metadata.name,UID:.metadata.uid,RESTARTS:.status.containerStatuses[0].restartCount'
kubectl port-forward pod/apollo-shell 18080:8080 >/tmp/pf-arch.log 2>&1 &
PF_PID=$!
sleep 2
curl --fail http://127.0.0.1:18080/
kill "${PF_PID}"
```

Output (excerpt — UID varies per run):

```text
pod/apollo-shell condition met
NAME           UID                                    RESTARTS
apollo-shell   6f4a8d12-9c31-4e7b-a102-1c8e54f20b91   0
Apollo11 Ignition ready
```

Now **break** the running server process by killing `httpd` inside the container (matching `stages/ignition/scripts/verify.sh`), then watch which component recovers it:

```bash
kubectl exec apollo-shell -- sh -c 'kill "$(pidof httpd)"' || true
kubectl wait --for=condition=Ready pod/apollo-shell --timeout=60s
kubectl get pod apollo-shell \
  -o custom-columns='NAME:.metadata.name,UID:.metadata.uid,RESTARTS:.status.containerStatuses[0].restartCount'
kubectl get events --field-selector involvedObject.name=apollo-shell --sort-by=.lastTimestamp
kubectl exec apollo-shell -- wget -qO- http://127.0.0.1:8080/
```

Output (excerpt — timestamps and worker node vary per run):

```text
NAME           UID                                    RESTARTS
apollo-shell   6f4a8d12-9c31-4e7b-a102-1c8e54f20b91   1

LAST SEEN   TYPE     REASON      OBJECT             MESSAGE
45s         Normal   Scheduled   pod/apollo-shell   Successfully assigned default/apollo-shell to apollo11-worker
44s         Normal   Pulling     pod/apollo-shell   Pulling image "busybox:1.36.1"
42s         Normal   Pulled      pod/apollo-shell   Successfully pulled image "busybox:1.36.1" in 1.842s
42s         Normal   Created     pod/apollo-shell   Created container: shell
42s         Normal   Started     pod/apollo-shell   Started container: shell
6s          Normal   Pulled      pod/apollo-shell   Container image "busybox:1.36.1" already present on machine
6s          Normal   Created     pod/apollo-shell   Created container: shell
5s          Normal   Started     pod/apollo-shell   Started container: shell

Apollo11 Ignition ready
```

Notice what did **not** happen: `kube-scheduler` emitted no second `Scheduled` event, and the Pod UID stayed identical (`6f4a8d12-...`). Because `apollo-shell` remained in `etcd` with `spec.nodeName` already bound, only the worker's `kubelet` reacted—honoring `restartPolicy: Always` locally and restoring `"Apollo11 Ignition ready"`.

5. **Prove `kubelet` does NOT recreate a deleted bare Pod (`Break 2` → `Recover` → clean up):**

```bash
kubectl delete -f stages/ignition/pod.yaml --wait=true
kubectl get pod apollo-shell || true
kubectl apply -f stages/ignition/pod.yaml
kubectl wait --for=condition=Ready pod/apollo-shell --timeout=90s
kubectl exec apollo-shell -- wget -qO- http://127.0.0.1:8080/
kubectl delete -f stages/ignition/pod.yaml
```

Deleting the Pod removes it from `etcd`, so `kubelet` tears down the container and leaves it `NotFound`. Reapplying `stages/ignition/pod.yaml` runs the full `kube-apiserver` → `kube-scheduler` → `kubelet` pipeline again, assigns a new UID, and restores `"Apollo11 Ignition ready"` before cleanup.

## Check yourself

<details>
<summary>A Pod stays <code>Pending</code> with zero events in <code>kubectl describe pod</code>. Which component should you check first?</summary>

Check `kube-scheduler` (`kubectl -n kube-system get pods`). If the scheduler itself is stopped or crashing, no `Scheduled` or `FailedScheduling` event is ever written.
</details>

<details>
<summary>Why are <code>kubelet</code> and <code>containerd</code> absent from <code>kubectl -n kube-system get pods</code>?</summary>

They are OS-level `systemd` services running directly on each host (verified via `systemctl is-active kubelet containerd`). The `kubelet` cannot be scheduled as a regular Pod because it is the process responsible for bootstrapping static Pods and starting containers.
</details>

<details>
<summary>Which component talks directly to <code>etcd</code>, and how do other components see updates?</summary>

Only `kube-apiserver` connects to `etcd`. All other components (`kube-scheduler`, `kube-controller-manager`, `kubelet`, `kube-proxy`, `kubectl`) communicate with `kube-apiserver` over HTTPS REST and long-lived Watch streams.
</details>

## Where this leads

Every component in this architecture reads and writes versioned API objects through `kube-apiserver`. Before authoring or debugging workloads—starting with [Pods: more than a container](./pods) and continuing through [ReplicaSets](./replicasets) and [Deployments](./deployments)—read [Objects and the API server](./objects-and-api) to inspect the schema structure, admission pipeline, and cluster-native validation tools (`kubectl api-resources`, `kubectl explain`, `--dry-run=server`) shared by every Kubernetes resource. When you are ready to run the full cluster lab hands-on, continue to the [Ignition walkthrough](../../ignition).
