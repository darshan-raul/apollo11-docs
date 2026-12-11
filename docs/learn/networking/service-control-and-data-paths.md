---
title: Service control path and packet path
description: "Under the hood of Stage 2: separate Service/EndpointSlice reconciliation (control path) from kernel iptables DNAT forwarding (data path), and inspect live NAT rules."
---

# Service control path and packet path

*Stage 2 · Guidance (Under the hood)*

:::info[What you will learn]
- Separate the **control path** (`Service` + `EndpointSlice` + `kube-proxy` watch) from the **data path** (Linux `iptables` DNAT + `conntrack`).
- Understand `conntrack` 5-tuple tracking, reverse NAT, stale UDP blackholes, and `nf_conntrack_max` exhaustion—plus how eBPF bypasses `iptables`/`kube-proxy`.
- Why a `Service` has no proxy Pod and why you cannot `ping` a virtual `ClusterIP`.
- Inspect live `KUBE-SERVICES` / `KUBE-SVC-*` / `KUBE-SEP-*` `iptables` rules on `apollo11-worker`.
:::

The biggest debugging trap in Kubernetes networking is looking for a "Service process" to restart. **No process listens on a `ClusterIP`.** A `Service` is pure routing metadata (`EndpointSlice`), and the Linux kernel moves the packets directly.

<FlowStepper
  title="Kubernetes Service: Control Path vs. Data Path"
  subtitle="Follow how EndpointSlice metadata becomes iptables DNAT rules—and why packets never hop through Service objects."
  viewBox="0 0 880 350"
  zones={[
    {id: "cp", label: "Control Path — Asynchronous Setup (No App Packets)", x: 14, y: 16, width: 840, height: 152, tone: "control"},
    {id: "dp", label: "Data Path — Synchronous Kernel Forwarding", x: 14, y: 184, width: 840, height: 148, tone: "data"}
  ]}
  nodes={[
    {id: "svc", label: "Service: flight", sublabel: "ClusterIP 10.96.42.17", x: 30, y: 42, width: 160, height: 52, tone: "edge"},
    {id: "pods", label: "flight Pods (2)", sublabel: "app=flight + /readyz", x: 30, y: 104, width: 160, height: 50, tone: "workload"},
    {id: "esc", label: "EndpointSlice Ctrl", sublabel: "Selector + Ready", x: 255, y: 72, width: 165, height: 56, tone: "control"},
    {id: "es", label: "EndpointSlice", sublabel: "Ready Pod IPs", x: 485, y: 72, width: 155, height: 56, tone: "data"},
    {id: "kp", label: "kube-proxy", sublabel: "Node DaemonSet", x: 705, y: 72, width: 155, height: 56, tone: "warn"},
    {id: "booking", label: "booking Pod", sublabel: "dst 10.96.42.17:8081", x: 30, y: 232, width: 175, height: 56, tone: "workload"},
    {id: "ipt", label: "iptables + conntrack", sublabel: "KUBE-SERVICES -> DNAT", x: 330, y: 232, width: 195, height: 56, tone: "warn"},
    {id: "p1", label: "flight Pod A", sublabel: "10.244.2.14:8081", x: 645, y: 204, width: 190, height: 50, tone: "data"},
    {id: "p2", label: "flight Pod B", sublabel: "10.244.1.12:8081", x: 645, y: 268, width: 190, height: 50, tone: "data"}
  ]}
  edges={[
    {id: "c1", from: "svc", to: "esc", label: "selector"},
    {id: "c2", from: "pods", to: "esc", label: "Ready"},
    {id: "c3", from: "esc", to: "es", label: "IPs"},
    {id: "c4", from: "es", to: "kp", label: "Watch"},
    {id: "c5", from: "kp", to: "ipt", label: "NAT rules"},
    {id: "d1", from: "booking", to: "ipt", label: "TCP SYN"},
    {id: "d2", from: "ipt", to: "p1", label: "DNAT 50%"},
    {id: "d3", from: "ipt", to: "p2", label: "DNAT 50%", dashed: true}
  ]}
  steps={[
    {
      badge: "Control · Step 1",
      title: "EndpointSlice controller matches Ready flight Pods",
      description: "Service flight holds virtual ClusterIP 10.96.42.17. The EndpointSlice controller watches Pod labels (app=flight) and /readyz status.",
      activeNodes: ["svc", "pods", "esc"],
      activeEdges: ["c1", "c2"]
    },
    {
      badge: "Control · Step 2",
      title: "Ready Pod IPs are written into EndpointSlice",
      description: "Only Pods matching the selector AND passing readiness appear as ready endpoints.",
      activeNodes: ["esc", "es"],
      activeEdges: ["c3"]
    },
    {
      badge: "Control · Step 3",
      title: "kube-proxy watches EndpointSlices and programs iptables",
      description: "Every node's kube-proxy DaemonSet translates EndpointSlice entries into KUBE-SERVICES / KUBE-SVC / KUBE-SEP NAT rules in the kernel.",
      activeNodes: ["es", "kp", "ipt"],
      activeEdges: ["c4", "c5"]
    },
    {
      badge: "Data · Step 4",
      title: "booking sends TCP SYN to virtual ClusterIP 10.96.42.17:8081",
      description: "The packet hits netfilter on booking's node—no userspace proxy or API server call happens per packet.",
      activeNodes: ["booking", "ipt"],
      activeEdges: ["d1"]
    },
    {
      badge: "Data · Step 5",
      title: "Kernel rewrites destination via DNAT to a Ready Pod IP",
      description: "iptables picks one ready endpoint (50/50) and conntrack keeps that TCP flow pinned for the return packets.",
      activeNodes: ["booking", "ipt", "p1", "p2"],
      activeEdges: ["d1", "d2", "d3"]
    }
  ]}
/>

## How `conntrack` tracks flows (and how it breaks)

`iptables` `DNAT` runs only on the **first packet** of a new flow (`NEW` state). From there, Linux **`conntrack`** keeps the flow consistent—and introduces two subtle failure modes:

| Mechanism / Failure mode | What happens in the kernel | Operational impact |
|---|---|---|
| **5-tuple tracking + reverse NAT** | `conntrack` stores the 5-tuple (`protocol, srcIP, srcPort, dstIP, dstPort`) plus the chosen Pod IP (`10.244.2.14`). Every subsequent packet bypasses `KUBE-SERVICES`, and reply packets automatically get reverse NAT (`src` rewritten back to `ClusterIP` `10.96.42.17:8081`). | Clients see responses from the `ClusterIP` they dialed, never the ephemeral Pod IP. |
| **Stale UDP `conntrack` entries** | Because UDP is connectionless (no `FIN`/`RST`), `conntrack` keeps UDP flow entries alive until an idle timeout expires. | If backend Pods rotate while a client reuses the same UDP source port (for example, DNS or stats), `conntrack` keeps routing packets to the **deleted Pod IP**—blackholing traffic until the entry times out or `kube-proxy` purges it. |
| **`nf_conntrack_max` exhaustion** | The kernel allocates a fixed-size connection-tracking table (`nf_conntrack_max`). | Under heavy short-lived connection churn, the table fills up and the kernel **silently drops new packets** (`nf_conntrack: table full, dropping packet`), even when node CPU and memory look idle. |

**How eBPF socket-level load balancing avoids both:** CNI data planes such as Cilium replace `kube-proxy` by attaching eBPF programs at the **cgroup socket layer** that hook `connect()` and `sendmsg()` syscalls directly, rewriting the destination to a ready Pod IP once at socket connect time so packets bypass `iptables` chains and per-packet `conntrack` NAT lookups altogether.

## Inspect live `EndpointSlice`s and `iptables` NAT rules

See the control path and data path side by side on `kind-apollo11` *(in `iptables`, `-t nat` selects the NAT table, `-L KUBE-SERVICES` lists that chain, `-n` skips slow DNS reverse lookups, and `-v` shows packet/byte counters)*:

```bash
kubectl get svc flight -n apollo-airlines-apps
kubectl get endpointslices -n apollo-airlines-apps -l kubernetes.io/service-name=flight
kubectl get cm kube-proxy -n kube-system -o yaml | grep -E 'mode:|clusterCIDR:'
kubectl logs -n kube-system -l k8s-app=kube-proxy --tail=30
docker exec apollo11-worker iptables -t nat -L KUBE-SERVICES -n -v | head -n 20
docker exec apollo11-worker iptables-save -t nat | grep "apollo-airlines-apps/flight"
docker exec apollo11-worker sh -c 'conntrack -L 2>/dev/null | head -n 10 || head -n 10 /proc/net/nf_conntrack'
```

You will see `kube-proxy` configured in `iptables` mode, `KUBE-SERVICES` dispatching ClusterIP packets into `KUBE-SVC-*` chains, `KUBE-SVC-*` splitting traffic evenly (`--probability 0.50000000000`) across `KUBE-SEP-*` chains whose `DNAT` target matches the exact Pod IPs shown in `EndpointSlice`, and active NAT flow entries in `conntrack`.

**Why `ping` fails on a `ClusterIP`:** `kube-proxy` only writes NAT rules for declared TCP/UDP `ports:` (`8081`), not ICMP `ping`. Always test Services with `curl` or `wget` on the declared port.

### Production traffic policies (`externalTrafficPolicy`, `internalTrafficPolicy`, Topology Aware Routing)

| Service field | Default | Production effect | Trade-off to watch |
|---|---|---|---|
| **`externalTrafficPolicy: Local`** | `Cluster` | Keeps traffic on the receiving node and **preserves client source IP** (via `healthCheckNodePort`); avoids the extra cross-node SNAT hop | Can skew traffic if a workload has uneven replicas across nodes |
| **`internalTrafficPolicy: Local`** | `Cluster` | Routes east-west Pod callers only to endpoints on the **same node** | Fails if a caller node has zero Ready replicas for that Service |
| **`trafficDistribution: PreferClose`** *(Topology Aware Routing)* | Cluster-wide | Prefers endpoints in the **same Availability Zone** to cut cross-AZ cloud transfer bills and latency | Falls back cross-zone only when local zone capacity drops |

## Under the hood (optional)

<details>
<summary>Under the hood (optional): iptables vs IPVS vs Cilium eBPF</summary>

Apollo's `kind` cluster runs `kube-proxy` in `iptables` mode (`O(n)` chain scan per new connection—plenty fast for dozens of Services). Very large clusters with thousands of Services often switch `kube-proxy` to `IPVS` (`O(1)` kernel hash tables) or replace `kube-proxy` with Cilium `eBPF` socket-level load balancing. In all three modes, `EndpointSlice` stays control-plane metadata and the kernel forwards packets directly.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: Service control path and packet path"
  questions={[
    {
      question: "Where does a ClusterIP (10.96.x.x) live when booking calls http://flight:8081?",
      options: [
        "On a central Service proxy Pod.",
        "In kernel iptables/IPVS/eBPF NAT rules programmed on every node by kube-proxy from EndpointSlice updates.",
        "Inside etcd as a TCP socket."
      ],
      answer: 1,
      explanation: "No Pod or interface owns a ClusterIP; kube-proxy programs kernel NAT rules on every node so packets go straight to a Ready Pod IP."
    },
    {
      question: "Why does ping <flight-cluster-ip> time out even when curl http://flight:8081/healthz returns 200 OK?",
      options: [
        "kube-proxy only creates NAT rules for the TCP/UDP ports listed in Service.spec.ports, not for ICMP ping.",
        "CoreDNS blocks ICMP.",
        "Containers cannot send ICMP packets."
      ],
      answer: 0,
      explanation: "A ClusterIP is a virtual L4 destination matched on IP + protocol + port; ICMP echo requests never match a TCP Service rule."
    },
    {
      question: "What removes a failing flight Pod from kube-proxy's load-balancing rotation?",
      options: [
        "Its readinessProbe fails, the EndpointSlice controller marks it unready, and kube-proxy updates the node's iptables rules.",
        "CoreDNS deletes the flight A record.",
        "booking polls kube-apiserver on every HTTP call."
      ],
      answer: 0,
      explanation: "Readiness gates EndpointSlice membership, which triggers kube-proxy to remove that Pod IP from kernel NAT chains."
    }
  ]}
/>

Now run the full [Stage 2 walkthrough](../../stage-2)—including `verify-tls.sh` and the 4-scenario blind troubleshooting capstone (`fault-drill.sh`)—then practice writing routes and breaking the edge in [Operate the edge](../../operate/ingress-and-gateway.md) and [Operate MetalLB, CoreDNS and Services](../../operate/load-balancer-dns-and-services.md) before moving to persistent storage in [Stage 3 · Mission Data](../../missions/mission-data).
