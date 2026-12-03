---
title: Service control path and packet path
description: "Under the hood of Stage 2: separate Service/EndpointSlice reconciliation (control path) from kernel iptables DNAT forwarding (data path), and inspect live NAT rules."
---

# Service control path and packet path

*Stage 2 · Guidance (Under the hood)*

:::info[What you will learn]
- Separate the **control path** (`Service` + `EndpointSlice` + `kube-proxy` watch) from the **data path** (Linux `iptables` DNAT + `conntrack`).
- Why a `Service` has no proxy Pod and why you cannot `ping` a virtual `ClusterIP`.
- Inspect live `KUBE-SERVICES` / `KUBE-SVC-*` / `KUBE-SEP-*` `iptables` rules on `apollo11-worker`.
:::

The biggest debugging trap in Kubernetes networking is looking for a "Service process" to restart. **No process listens on a `ClusterIP`.** A `Service` is pure routing metadata (`EndpointSlice`), and the Linux kernel moves the packets directly.

<FlowStepper
  title="Kubernetes Service: Control Path vs. Data Path"
  subtitle="Follow how EndpointSlice metadata becomes iptables DNAT rules—and why packets never hop through Service objects."
  viewBox="0 0 900 350"
  zones={[
    {id: "cp", label: "Control Path — Asynchronous Setup (No App Packets)", x: 16, y: 16, width: 868, height: 152, tone: "control"},
    {id: "dp", label: "Data Path — Synchronous Kernel Forwarding", x: 16, y: 184, width: 868, height: 148, tone: "data"}
  ]}
  nodes={[
    {id: "svc", label: "Service: flight", sublabel: "ClusterIP 10.96.42.17", x: 36, y: 42, width: 168, height: 52, tone: "edge"},
    {id: "pods", label: "flight Pods (2)", sublabel: "app=flight + /readyz", x: 36, y: 104, width: 168, height: 50, tone: "workload"},
    {id: "esc", label: "EndpointSlice Ctrl", sublabel: "Selector + Ready check", x: 262, y: 72, width: 172, height: 56, tone: "control"},
    {id: "es", label: "EndpointSlice", sublabel: "Ready Pod IPs in etcd", x: 488, y: 72, width: 164, height: 56, tone: "data"},
    {id: "kp", label: "kube-proxy", sublabel: "DaemonSet per node", x: 706, y: 72, width: 158, height: 56, tone: "warn"},
    {id: "booking", label: "booking Pod", sublabel: "dst 10.96.42.17:8081", x: 44, y: 232, width: 184, height: 56, tone: "workload"},
    {id: "ipt", label: "iptables + conntrack", sublabel: "KUBE-SERVICES -> DNAT", x: 334, y: 232, width: 204, height: 56, tone: "warn"},
    {id: "p1", label: "flight Pod A", sublabel: "10.244.2.14:8081 (50%)", x: 660, y: 204, width: 196, height: 50, tone: "data"},
    {id: "p2", label: "flight Pod B", sublabel: "10.244.1.12:8081 (50%)", x: 660, y: 268, width: 196, height: 50, tone: "data"}
  ]}
  edges={[
    {id: "c1", from: "svc", to: "esc", label: "selector"},
    {id: "c2", from: "pods", to: "esc", label: "Ready=True"},
    {id: "c3", from: "esc", to: "es", label: "writes IPs"},
    {id: "c4", from: "es", to: "kp", label: "Watch"},
    {id: "c5", from: "kp", to: "ipt", label: "programs NAT"},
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

## Inspect live `EndpointSlice`s and `iptables` NAT rules

See the control path and data path side by side on `kind-apollo11`:

```bash
kubectl get svc flight -n apollo-airlines-apps
kubectl get endpointslices -n apollo-airlines-apps -l kubernetes.io/service-name=flight
docker exec apollo11-worker iptables-save -t nat | grep "apollo-airlines-apps/flight"
```

You will see `KUBE-SVC-*` chains splitting traffic evenly (`--probability 0.50000000000`) across `KUBE-SEP-*` chains whose `DNAT` target matches the exact Pod IPs shown in `EndpointSlice`.

**Why `ping` fails on a `ClusterIP`:** `kube-proxy` only writes NAT rules for declared TCP/UDP `ports:` (`8081`), not ICMP `ping`. Always test Services with `curl` or `wget` on the declared port.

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

Now run the full [Stage 2 walkthrough](../../stage-2)—including `verify-tls.sh` and the 4-scenario blind troubleshooting capstone (`fault-drill.sh`)—before moving to persistent storage in [Stage 3 · Mission Data](../../missions/mission-data).
