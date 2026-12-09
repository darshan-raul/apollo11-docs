---
title: "Pod networks and CNI"
description: "Under the hood of Stage 2: how kindnet gives every Pod a routable IP in 10.244.0.0/16 across nodes without NAT, and why NetworkPolicy waits for Stage 8."
---

# Pod networks and CNI

*Stage 2 · Guidance (Under the hood)*

:::info[What you will learn]
- How Kubernetes' flat, NAT-free Pod network (`10.244.0.0/16`) connects `booking` on worker 1 to `flight` on worker 2.
- Why node-level agents (`kindnet`, `kube-proxy`, MetalLB `speaker`) run as **`DaemonSet`**s (one Pod per node) instead of Deployments.
- Inspect live node `podCIDR` slices and kernel routes on `kind-apollo11`.
- Know why Stage 2 relies on no `NetworkPolicy`, and why enforcement on kind depends on the kind release.
:::

Now that you have routed external traffic through Envoy Gateway down to Apollo Services, look one layer deeper: how does `booking` on `apollo11-worker` actually send an IP packet to `flight` on `apollo11-worker2`?

Kubernetes requires three rules from whatever **CNI (Container Network Interface)** plugin is installed (`kindnet` in `kind`):
1. Every Pod gets its own IP from the cluster Pod CIDR (`10.244.0.0/16`).
2. All containers inside one Pod share one IP and `localhost`.
3. Every Pod can reach every other Pod across nodes **without NAT** (so `flight` sees `booking`'s real Pod IP).

<ArchitectureCanvas
  title="Cross-Node Pod-to-Pod Routing (No NAT)"
  subtitle="Each worker owns a /24 slice of 10.244.0.0/16; kindnet updates node route tables so packets cross directly."
  flow={["booking (10.244.1.5)", "worker1 route table", "kind bridge 172.18.0.0/16 (No NAT)", "worker2 route table", "search (10.244.2.4)"]}
  zones={[
    {
      id: "cni-w1",
      title: "apollo11-worker (172.18.0.3)",
      subtitle: "PodCIDR: 10.244.1.0/24",
      tone: "worker",
      items: [
        {
          id: "w1-pod",
          name: "booking Pod",
          badge: "eth0: 10.244.1.5",
          sublabel: "Pod network namespace",
          tone: "workload",
          detail: "Packets leave with src=10.244.1.5, dst=10.244.2.4—no NAT.",
          connectsTo: ["w1-veth"],
        },
        {
          id: "w1-veth",
          name: "Host route table",
          badge: "Root netns",
          sublabel: "10.244.2.0/24 via 172.18.0.4",
          tone: "control",
          detail: "kindnet DaemonSet installs routes to peer worker PodCIDRs.",
          connectsTo: ["w2-route"],
        },
      ],
    },
    {
      id: "cni-w2",
      title: "apollo11-worker2 (172.18.0.4)",
      subtitle: "PodCIDR: 10.244.2.0/24",
      tone: "data",
      items: [
        {
          id: "w2-route",
          name: "Host route + veth",
          badge: "Root netns",
          sublabel: "10.244.2.4 dev veth-search",
          tone: "control",
          detail: "Delivers packet down search's virtual Ethernet pair.",
          connectsTo: ["w2-pod"],
        },
        {
          id: "w2-pod",
          name: "search Pod",
          badge: "eth0: 10.244.2.4",
          sublabel: "Sees real src 10.244.1.5",
          tone: "workload",
          detail: "Sees booking's real Pod IP.",
        },
      ],
    },
  ]}
/>

**Why `kindnet` and `kube-proxy` use a `DaemonSet`:** Unlike a `Deployment` (which might put two Pods on one worker and zero on another), a `DaemonSet` guarantees **exactly one Pod per node**—needed whenever an agent programs that specific node's routing table or `iptables` rules.

## How the CNI plugin lifecycle wires a Pod

Before any `ip route` or `ip link` entry exists on a node, `kubelet` and the container runtime drive a strict CNI setup and teardown lifecycle:

1. **Pod creation (`RunPodSandbox` → `CNI_COMMAND=ADD`):** `kubelet` calls the Container Runtime Interface (CRI) `RunPodSandbox` RPC on `containerd`. `containerd` creates an isolated network namespace for the Pod, reads the network config in `/etc/cni/net.d/*.conf` (or `.conflist`), and invokes the CNI binaries in `/opt/cni/bin/*` with `CNI_COMMAND=ADD`.
2. **Namespace, `veth` pair, and `host-local` IPAM:** The CNI plugin (`ptp` in `kind`) creates a virtual Ethernet (`veth`) pair—placing one end inside the Pod's network namespace as `eth0` and attaching the other end to the node's root network namespace—and calls `host-local` IPAM to allocate a free IP from that node's `podCIDR` slice (e.g., `10.244.1.5`).
3. **Pod teardown (`StopPodSandbox` → `CNI_COMMAND=DEL`):** When the Pod terminates, `kubelet` calls CRI `StopPodSandbox`, which invokes the CNI plugin with `CNI_COMMAND=DEL` to delete the `veth` pair and return the Pod's IP to `host-local` IPAM so future Pods can reuse it.

## Inspect Pod CIDRs and node routes live

```bash
kubectl get nodes -o custom-columns='NODE:.metadata.name,PODCIDR:.spec.podCIDR'
kubectl get ds,pods -n kube-system -l app=kindnet -o wide
kubectl logs -n kube-system -l app=kindnet --tail=30
kubectl get pods -n apollo-airlines-apps -o wide
docker exec apollo11-worker ls /etc/cni/net.d/
docker exec apollo11-worker ip route | grep 10.244
docker exec apollo11-worker ip link | grep -E 'veth|eth0'
```

You will see each node holds its own `/24` slice (`10.244.1.0/24`, `10.244.2.0/24`), Pod IPs match their assigned node's slice, `ip route` points the peer worker's `/24` straight over the `kind` bridge (`172.18.0.x`), and `ip link` lists one host-side `veth*` interface per running Pod on that node.

If a Pod sticks in `ContainerCreating` with `FailedCreatePodSandBox` events, check CNI health before debugging the app:

```bash
kubectl describe pod <pod> -n <namespace> | grep -A5 Events
kubectl logs -n kube-system -l app=kindnet --tail=50
docker exec apollo11-worker ls -la /etc/cni/net.d/
```

Missing `/etc/cni/net.d/` config, a crashing `kindnet` Pod on that node, or an exhausted node `podCIDR` block sandbox creation.

## NetworkPolicy on kind

- A `NetworkPolicy` is only an API object. The **CNI** (or a policy agent beside it) decides whether it is enforced. The API server accepts the YAML either way.
- Older kind releases did not enforce `NetworkPolicy`. Since **kind v0.24.0**, kind ships "out-of-the-box support for network policy via `sigs.k8s.io/kube-network-policies`" (kind release notes). On a current kind cluster, a deny-all policy **may block traffic**.
- Stage 2 has no `k8s/networkpolicies/` folder, so nothing is restricted here. Apollo's verified policy path is Stage 8, which installs Calico.

:::caution[Unverified]
The course has not recorded whether `kind-apollo11` on its tested kind version enforces a deny-all policy. Check yours with `kind version`. Do not leave test policies in the Apollo namespaces.
:::

## Under the hood (optional)

<details>
<summary>Under the hood (optional): veth pairs, hostNetwork, and CNI alternatives</summary>

1. **CNI binary chaining in `kind`:** `/etc/cni/net.d/10-kindnet.conflist` chains the `ptp` (point-to-point `veth`) and `portmap` plugins, using `host-local` IPAM state stored on the node under `/var/lib/cni/networks/` to track allocated Pod IPs across `ADD` and `DEL`.
2. **`hostNetwork: true`:** System Pods like `kindnet` and `kube-proxy` set `hostNetwork: true` to opt out of Pod isolation and share the node's root network interfaces and ports.
3. **Cloud / multi-subnet CNIs:** `kindnet` uses simple static L3 routes because `kind` nodes share one L2 bridge. Multi-subnet clusters use VXLAN/Geneve overlays (Flannel, Calico, Cilium) or native VPC ENIs (AWS VPC CNI in Stage 9).

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: Pod networks and CNI"
  questions={[
    {
      question: "Why do kindnet and kube-proxy run as DaemonSets instead of Deployments?",
      options: [
        "DaemonSets run faster Go binaries.",
        "A DaemonSet places one Pod on every cluster node so each node's routing table and iptables stay updated.",
        "Deployments cannot run in kube-system."
      ],
      answer: 1,
      explanation: "Node-level networking agents must run once per node rather than being packed onto whichever worker has free CPU."
    },
    {
      question: "Who decides whether a NetworkPolicy you apply on kind is actually enforced?",
      options: [
        "kube-apiserver, when it validates the YAML.",
        "The network-policy agent on each node. kind v0.24.0 and later ship one (kube-network-policies); older releases did not enforce policy.",
        "CoreDNS, by refusing to resolve blocked Services."
      ],
      answer: 1,
      explanation: "The API server only stores the object. Enforcement depends on the node agent: kube-network-policies in recent kind releases, Calico in Apollo's Stage 8."
    },
    {
      question: "When booking (10.244.1.5) connects to flight (10.244.2.4) on another worker node, what source IP does flight see?",
      options: [
        "booking's actual Pod IP (10.244.1.5), because Pod-to-Pod traffic uses no NAT.",
        "The control-plane node's IP.",
        "127.0.0.1."
      ],
      answer: 0,
      explanation: "Kubernetes' flat Pod network model mandates direct Pod-to-Pod routing without source NAT."
    }
  ]}
/>

Next: [Service control path vs. packet path](./service-control-and-data-paths) shows how `kube-proxy` turns `EndpointSlice` lists into live `iptables` NAT rules in the Linux kernel.
