---
title: "Pod networks and CNI"
description: "One IP per Pod, what a CNI plugin does, and why Pod routing is not Service routing."
---

# Pod networks and CNI

*Stage 2 · Guidance*

:::info[What you will learn]
- Why Kubernetes mandates a flat, NAT-free Pod network across nodes and how that differs from single-host Docker networking.
- How Linux network namespaces, `veth` pairs, per-node Pod CIDRs, and host routing tables implement Pod-to-Pod connectivity under `kindnet`.
- What the Container Network Interface (CNI) specification delegates to plugins during Pod sandbox creation, and what CNI plugins deliberately do not provide.
- How to inspect Pod IPs, node PodCIDR allocations, and live kernel routing tables in Apollo Airlines, and how to prove that `kindnet` does not enforce `NetworkPolicy`.
:::

## Why containers need a flat, NAT-free Pod network

In Launchpad (Docker Compose), all 10 Apollo Airlines containers ran on one host attached to a single Docker bridge network. Every container reached every other container through a local Linux bridge inside one kernel.

In Kubernetes (`apollo11`, a 3-node `kind` cluster), the scheduler places Pods across `apollo11-worker` and `apollo11-worker2`. When `booking` on `apollo11-worker` calls `flight` on `apollo11-worker2`, packets must cross from one node's kernel to another node's kernel without application code knowing which node hosts which replica—and without port-mapping collisions if two Pods on the same node both listen on port `8081`.

Kubernetes solves this by enforcing a **network model** rather than shipping a network implementation:

1. **Every Pod gets its own IP address** from the cluster's Pod CIDR (`10.244.0.0/16` in Apollo).
2. **All containers inside the same Pod share one Linux network namespace**—one IP address, one routing table, one loopback interface (`127.0.0.1`), and one port space.
3. **Every Pod can communicate with every other Pod on any node without Network Address Translation (NAT).** The source IP that `flight` sees on an incoming TCP connection from `booking` is `booking`'s actual Pod IP, not the node's IP.

Kubernetes does not wire these interfaces or routes itself. Instead, the container runtime (`containerd` in `kind`) invokes an external **CNI (Container Network Interface)** plugin whenever a Pod sandbox is created or torn down.

## Under the hood: how `kindnet` wires a Pod

When the kubelet on `apollo11-worker` receives a Pod assignment for `booking`, it asks `containerd` to create the Pod sandbox (the `pause` container). That sandbox owns the Pod's Linux network namespace (`netns`). `containerd` then executes the CNI binary configured in `/etc/cni/net.d/` with the `ADD` command.

In Apollo's `kind` cluster, the default CNI is **kindnet** (enabled because `stages/ignition/kind-config.yaml` sets `disableDefaultCNI: false`). `kindnet` delegates local plumbing to standard CNI plugins (`ptp` + `host-local` IPAM) and runs a `DaemonSet` (`kindnet` in `kube-system`) that synchronizes inter-node routes.

:::note[Why node networking agents use a DaemonSet instead of a Deployment]
A `Deployment` places replicas onto whichever worker nodes the scheduler chooses—leaving some nodes with zero copies and others with two. By contrast, a `DaemonSet` schedules **exactly one Pod per node** (including `apollo11-control-plane` when paired with a `control-plane` toleration). Node-level infrastructure agents such as `kindnet`, `kube-proxy`, Substage 3 `traefik`, Substage 4 MetalLB `speaker`, and Stage 6 Grafana `alloy` all use `DaemonSet` because each node needs one local instance touching that node's kernel routing table, `iptables` rules, host ports, or node-scoped telemetry.
:::

### Step-by-step packet path

1. **Per-node CIDR allocation (control plane):** `kube-controller-manager` carves the cluster `podSubnet` (`10.244.0.0/16`) into per-node `/24` blocks and writes each block to `node.spec.podCIDR` (for example, `10.244.1.0/24` on `apollo11-worker`, `10.244.2.0/24` on `apollo11-worker2`).
2. **IPAM (`host-local`):** When `booking` starts on `apollo11-worker`, the IPAM plugin allocates the next free address from `10.244.1.0/24` (say `10.244.1.5`) and records it on disk.
3. **Virtual Ethernet (`veth`) pair (`ptp`):** The CNI plugin creates a linked pair of virtual interfaces. One end is moved into the Pod's network namespace and renamed `eth0` (`10.244.1.5/24`, default route via the host side). The other end (`vethXXXXXXXX`) stays in the node's root network namespace.
4. **Same-node routing:** If `booking` (`10.244.1.5`) sends a packet to `flight` (`10.244.1.6`) on the same node, the packet leaves `booking`'s `eth0`, emerges on the node's root `netns` via its `veth`, hits the node's routing table (`10.244.1.6 dev vethYYYY`), and is forwarded directly into `flight`'s `veth`.
5. **Cross-node routing:** If `booking` (`10.244.1.5`) sends a packet to `search` (`10.244.2.4`) on `apollo11-worker2`, `apollo11-worker`'s kernel matches the route installed by the `kindnet` DaemonSet: `10.244.2.0/24 via 172.18.0.4 dev eth0`. The packet traverses the Docker bridge (`172.18.0.0/16`) to `apollo11-worker2` (`172.18.0.4`), where `apollo11-worker2`'s kernel delivers it into `search`'s `veth`.

<ArchitectureCanvas
  title="Cross-Node Pod-to-Pod Routing (No NAT)"
  subtitle="Every Pod has a unique IP in its Node's PodCIDR; CNI veth pairs and host route tables preserve original Pod source/destination IPs."
  flow={["booking netns (10.244.1.5)", "veth + route table", "Docker L2 172.18.0.0/16 (No NAT)", "veth-search", "search netns (10.244.2.4)"]}
  zones={[
    {
      id: "cni-w1",
      title: "apollo11-worker (Node 172.18.0.3)",
      subtitle: "PodCIDR: 10.244.1.0/24",
      tone: "worker",
      items: [
        {
          id: "w1-pod",
          name: "booking Pod netns",
          badge: "eth0: 10.244.1.5",
          sublabel: "Isolated Pod network namespace",
          tone: "workload",
          detail: "Packets leave eth0 with src=10.244.1.5, dst=10.244.2.4 directly — zero masquerading.",
          connectsTo: ["w1-veth"],
        },
        {
          id: "w1-veth",
          name: "veth + host route table",
          badge: "Root netns",
          sublabel: "10.244.2.0/24 via 172.18.0.4",
          tone: "control",
          detail: "Kernel route table sees dst 10.244.2.4 belongs to worker2 PodCIDR and forwards over Docker bridge via 172.18.0.4.",
          connectsTo: ["w2-route"],
        },
      ],
    },
    {
      id: "cni-w2",
      title: "apollo11-worker2 (Node 172.18.0.4)",
      subtitle: "PodCIDR: 10.244.2.0/24",
      tone: "data",
      items: [
        {
          id: "w2-route",
          name: "Host route + veth-search",
          badge: "Root netns",
          sublabel: "10.244.2.4 dev veth-search",
          tone: "control",
          detail: "Receives packet on 172.18.0.4 with original dst 10.244.2.4 and delivers it down the local veth pair.",
          connectsTo: ["w2-pod"],
        },
        {
          id: "w2-pod",
          name: "search Pod netns",
          badge: "eth0: 10.244.2.4",
          sublabel: "Sees real src 10.244.1.5",
          tone: "workload",
          detail: "search Pod observes booking Pod's true IP 10.244.1.5 — required for NetworkPolicy and per-Pod observability.",
        },
      ],
    },
  ]}
/>

:::note[Direct routing vs. overlay encapsulation]
`kindnet` works with plain L3 static routes because all `kind` nodes share a single L2 Docker bridge (`172.18.0.0/16`). In multi-subnet cloud or bare-metal clusters where underlying switches do not know about Pod CIDRs, CNI plugins such as Calico, Cilium, or Flannel either advertise Pod CIDRs via BGP, encapsulate packets in VXLAN/Geneve tunnels, or use native VPC routing (such as the AWS VPC CNI in Stage 9).
:::

## Cluster configuration in Apollo

*Source: `stages/ignition/kind-config.yaml`*

```yaml
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
name: apollo11
networking:
  apiServerAddress: "127.0.0.1"
  apiServerPort: 6443
  podSubnet: "10.244.0.0/16"      # Split into /24 PodCIDRs, one per node
  serviceSubnet: "10.96.0.0/16"   # Virtual ClusterIP pool (never assigned to interfaces)
  disableDefaultCNI: false        # Installs kindnet DaemonSet in kube-system
  kubeProxyMode: "iptables"       # kube-proxy programs Service NAT rules in iptables
```

| Field | Value in Apollo | Operational effect |
|---|---|---|
| `podSubnet` | `10.244.0.0/16` | Routable IP pool for Pods; split into `/24` slices per node (`node.spec.podCIDR`). |
| `serviceSubnet` | `10.96.0.0/16` | Virtual IP pool for `Service` ClusterIPs; handled by `kube-proxy`, not the CNI. |
| `disableDefaultCNI` | `false` | Deploys `kindnet`. Must be set to `true` before installing Calico or Cilium (Stage 8). |
| `kubeProxyMode` | `iptables` | `kube-proxy` translates Services and EndpointSlices into `iptables` DNAT chains. |

To inspect the schema fields governing node Pod CIDRs and host-network opt-outs directly from the cluster API:

```bash
kubectl explain node.spec.podCIDR
kubectl explain pod.spec.hostNetwork
```

When a system Pod such as `kindnet` or `kube-proxy` sets `hostNetwork: true`, it deliberately **opts out** of the Pod network model: `containerd` does not create an isolated Pod network namespace or invoke CNI `veth`/IPAM allocation. Instead, the Pod shares the node's root network namespace (`eth0` and `172.18.0.x`), which lets it program node routes—at the cost of sharing the node's port space, so two `hostNetwork: true` Pods on the same node cannot bind the same port.

## What the CNI plugin deliberately does not provide

The CNI layer gives every Pod an ephemeral, cluster-internal IP address. It stops there by design:

| Capability | Why CNI does not solve it | Layer that provides it |
|---|---|---|
| **Stable endpoints** | When a Deployment replaces a Pod, `host-local` IPAM assigns a new IP; callers cannot track Pod IPs. | `Service` + `EndpointSlice` + `kube-proxy` ([next chapter](./service-control-and-data-paths)) |
| **Name discovery** | Applications should not hard-code `10.244.x.y` or even ClusterIPs. | CoreDNS ([DNS and namespaces](./dns-and-namespaces)) |
| **External ingress** | `10.244.0.0/16` is private to the cluster; external hosts have no route to Pod IPs. | `NodePort`, `LoadBalancer`, Ingress, Gateway API ([NodePort](./nodeport) and [MetalLB LoadBalancer](./metallb-and-loadbalancer)) |
| **L3/L4 policy enforcement** | Kubernetes defines the `NetworkPolicy` API object, but enforcement is optional per CNI. | An enforcing CNI such as Calico or Cilium (**not** `kindnet`). |

:::warning[kindnet ignores NetworkPolicy objects — deferred to Stage 8]
The Kubernetes API server will happily accept and store a `NetworkPolicy` YAML on a `kindnet` cluster. `kindnet` does not watch `NetworkPolicy` resources and installs no filtering rules, so traffic continues to flow unrestricted. For that reason, `stages/stage2/` contains **no** `k8s/networkpolicies/` manifests—real `NetworkPolicy` enforcement labs are deferred to Stage 8, where `disableDefaultCNI: true` is paired with Calico.
:::

## Hands-on lab: inspect, break, recover

Ensure Stage 2 (substage 1 or higher) is running on your `apollo11` cluster.

### 1. Inspect: Pod CIDRs, Pod IPs, and kernel routes

Check each node's allocated PodCIDR and confirm which CNI pods are running:

```bash
kubectl get nodes -o custom-columns='NAME:.metadata.name,INTERNAL-IP:.status.addresses[0].address,POD-CIDR:.spec.podCIDR'
kubectl get pods -n kube-system -l app=kindnet -o wide
```

Expected output:

```text
NAME                     INTERNAL-IP   POD-CIDR
apollo11-control-plane   172.18.0.2    10.244.0.0/24
apollo11-worker          172.18.0.3    10.244.1.0/24
apollo11-worker2         172.18.0.4    10.244.2.0/24

NAME            READY   STATUS    RESTARTS   AGE   IP           NODE
kindnet-7x9lm   1/1     Running   0          12m   172.18.0.2   apollo11-control-plane
kindnet-k4p2q   1/1     Running   0          12m   172.18.0.3   apollo11-worker
kindnet-w8v5n   1/1     Running   0          12m   172.18.0.4   apollo11-worker2
```

Notice that `kindnet` runs with `hostNetwork: true`, so its Pod IPs equal the node IPs (`172.18.0.x`).

Now inspect the `booking` Pod IP and the live kernel routing table on `apollo11-worker`:

```bash
kubectl get pods -n apollo-airlines-apps -l app=booking -o wide
docker exec apollo11-worker ip route
```

Expected output:

```text
NAME                       READY   STATUS    RESTARTS   AGE   IP           NODE
booking-6d8f7b9c4d-xk2pl   1/1     Running   0          10m   10.244.1.9   apollo11-worker

default via 172.18.0.1 dev eth0
10.244.0.0/24 via 172.18.0.2 dev eth0
10.244.1.9 dev veth3a91c2b4 scope host
10.244.2.0/24 via 172.18.0.4 dev eth0
172.18.0.0/16 dev eth0 proto kernel scope link src 172.18.0.3
```

Look closely at those two lines:
- `10.244.1.9 dev veth3a91c2b4 scope host` routes traffic for the local `booking` Pod into its `veth`.
- `10.244.2.0/24 via 172.18.0.4 dev eth0` sends traffic for any Pod on `apollo11-worker2` across the Docker network without NAT.

Verify direct Pod-to-Pod reachability from `curl-client` in `apollo-airlines-ui` (bypassing Services and DNS completely):

```bash
BOOKING_IP=$(kubectl get pod -n apollo-airlines-apps -l app=booking -o jsonpath='{.items[0].status.podIP}')
kubectl exec -n apollo-airlines-ui curl-client -- curl -sS "http://${BOOKING_IP}:8082/healthz"
```

Expected output:

```text
{"status":"ok"}
```

### 2. Break: prove Pod IP ephemerality

Save the current `booking` Pod IP, delete the Pod, and try calling the saved IP again once the Replacement Pod is ready:

```bash
OLD_IP=$(kubectl get pod -n apollo-airlines-apps -l app=booking -o jsonpath='{.items[0].status.podIP}')
kubectl delete pod -n apollo-airlines-apps -l app=booking
kubectl wait --for=condition=Ready pod -n apollo-airlines-apps -l app=booking --timeout=60s
NEW_IP=$(kubectl get pod -n apollo-airlines-apps -l app=booking -o jsonpath='{.items[0].status.podIP}')
echo "OLD_IP=$OLD_IP  NEW_IP=$NEW_IP"
kubectl exec -n apollo-airlines-ui curl-client -- curl -sS --max-time 3 "http://${OLD_IP}:8082/healthz"
```

Expected output:

```text
OLD_IP=10.244.1.9  NEW_IP=10.244.2.11
curl: (28) Connection timed out after 3001 milliseconds
```

`OLD_IP` is dead (or worse, could later be reassigned by `host-local` IPAM to an unrelated Pod).

### 3. Recover: reach the replacement via the new IP (and understand why Services exist)

Verify the replacement Pod is healthy on `NEW_IP` and that the `booking` Service already tracks it:

```bash
kubectl exec -n apollo-airlines-ui curl-client -- curl -sS "http://${NEW_IP}:8082/healthz"
kubectl exec -n apollo-airlines-ui curl-client -- curl -sS "http://booking.apollo-airlines-apps:8082/healthz"
```

Both return `{"status":"ok"}`. The direct call required you to re-query the API server for `NEW_IP`; the Service call stayed constant.

## Troubleshooting and failure modes

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| Pod stuck in `ContainerCreating` with `networkPlugin cni failed to set up pod` | CNI DaemonSet not ready, missing `/etc/cni/net.d/` config, or `disableDefaultCNI: true` without installing a replacement CNI | `kubectl describe pod <pod> -n <ns>` and `kubectl get pods -n kube-system` | Install or repair the CNI DaemonSet; verify `/etc/cni/net.d/` exists on the node. |
| Same-node Pod-to-Pod works, cross-node times out | Missing inter-node route (`kindnet` pod crashed) or host firewall/security group blocking overlay/BGP ports | `docker exec apollo11-worker ip route` and `kubectl logs -n kube-system -l app=kindnet` | Restart unhealthy CNI pods; in cloud clusters, allow VXLAN/Geneve/BGP ports between nodes. |
| Two containers in the same Pod fail with `bind: address already in use` | Both containers share one network namespace and tried to bind the same port (for example, `:8080`) | `kubectl logs <pod> -c <container>` | Assign distinct container ports within a Pod; separate Pods can safely reuse the same port. |
| `NetworkPolicy` applied, but unauthorized Pod still reaches database | CNI plugin (`kindnet`) does not implement `NetworkPolicy` enforcement | `kubectl get pods -n kube-system -l 'app in (kindnet),k8s-app in (calico-node,cilium)'` | Switch to an enforcing CNI (Calico or Cilium) before relying on `NetworkPolicy`. |

## Common misconceptions

- **"Pods on the same node share an IP address."** False. Each Pod gets its own Linux network namespace and its own IP from the node's `podCIDR`. Only containers *inside the same Pod* share an IP and `localhost`.
- **"Namespaces isolate Pod networks."** False. By default, a Pod in `apollo-airlines-ui` can reach any Pod IP in `apollo-airlines-apps` directly. Namespaces scope API objects and DNS search paths, not L3 reachability, unless an enforcing CNI applies a `NetworkPolicy`.
- **"CNI handles Service ClusterIP load balancing."** In Apollo's `kind` setup, `kindnet` handles Pod-to-Pod L3 routing while `kube-proxy` handles Service ClusterIP DNAT in `iptables`. (Some advanced CNIs like Cilium can replace `kube-proxy` with eBPF, but that is an explicit replacement, not the default CNI contract.)

## Check your understanding

<details>
<summary>1. Two containers in the same Pod both expose HTTP servers. Container A listens on port 8081. Can Container B also listen on port 8081, and how does Container A call Container B?</summary>

No—Container B will fail with `EADDRINUSE` because all containers in a Pod share a single Linux network namespace and port space. If Container B listens on a different port (say `9090`), Container A reaches it over `127.0.0.1:9090` (`localhost`) without leaving the Pod's network namespace.
</details>

<details>
<summary>2. You run <code>docker exec apollo11-worker ip route</code> and see <code>10.244.1.9 dev veth3a91c2b4</code>, but no route for <code>10.244.2.0/24</code>. Which Pods can <code>booking</code> on <code>apollo11-worker</code> still reach, and which will fail?</summary>

`booking` can still reach Pods scheduled on `apollo11-worker` (`10.244.1.0/24`) because their local `veth` routes exist. Any packet to a Pod on `apollo11-worker2` (`10.244.2.0/24`) will fall through to the default gateway (`172.18.0.1`), which has no route back to `10.244.2.0/24`, causing cross-node connections to time out.
</details>

<details>
<summary>3. An engineer applies a default-deny <code>NetworkPolicy</code> to <code>apollo-airlines-apps</code> on the Stage 2 <code>kind</code> cluster and verifies <code>kubectl get netpol -n apollo-airlines-apps</code> shows it present. Is <code>booking-db</code> now protected from <code>apollo-airlines-ui</code>?</summary>

No. `kubectl get netpol` only proves the API server stored the object in `etcd`. Because `kindnet` does not implement `NetworkPolicy` enforcement, no firewall rules are programmed on the nodes, and `curl-client` in `apollo-airlines-ui` can still connect directly to `booking-db`'s Pod IP.
</details>

<details>
<summary>4. Why does `kind-config.yaml` allocate separate CIDRs for `podSubnet` (<code>10.244.0.0/16</code>) and `serviceSubnet` (<code>10.96.0.0/16</code>)?</summary>

Pod IPs are real addresses assigned to Pod `eth0` interfaces and routed between nodes by the CNI. Service ClusterIPs are virtual addresses that are never assigned to any network interface; `kube-proxy` intercepts them in `iptables` and rewrites them to Pod IPs. Overlapping the two ranges would cause routing and NAT ambiguity.
</details>

Pod IPs provide flat, NAT-free reachability across nodes, but they change every time a Pod is rescheduled. Continue to [Service control path and packet path](./service-control-and-data-paths) to trace how Kubernetes separates stable virtual Service addresses from ephemeral Pod IPs without any packets ever traversing an `EndpointSlice`.

## References

- [Kubernetes Documentation: Cluster Networking](https://kubernetes.io/docs/concepts/cluster-administration/networking/)
- [Kubernetes Documentation: Network Plugins (CNI)](https://kubernetes.io/docs/concepts/extend-kubernetes/compute-storage-infrastructure/network-plugins/)
- [Container Network Interface (CNI) Specification](https://github.com/containernetworking/cni/blob/main/SPEC.md)
