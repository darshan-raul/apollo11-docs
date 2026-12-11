---
title: "LoadBalancer Services and MetalLB"
description: "Deploy Stage 2 Substage 4 (MetalLB), understand why LoadBalancer stays <pending> without a controller, and reach Traefik on standard ports 80 and 443."
---

# LoadBalancer Services and MetalLB

*Stage 2 · Guidance*

:::info[What you will build and learn]
- Understand how MetalLB fulfills `type: LoadBalancer` in bare-metal/local clusters, and compare **L2 mode** (single-leader ARP/NDP) against **BGP mode** (ECMP multi-node routing).
- Upgrade Traefik's Service to **`type: LoadBalancer`** in Substage 4 using **MetalLB**.
- Understand why `type: LoadBalancer` stays `<pending>` forever on a plain `kind` cluster until a controller answers it.
- Reach `identity.apollo.local` on standard port `80` and `443` via MetalLB's allocated IP (`172.18.0.50`).
:::

In Substage 3, Traefik routed by `Host` header—but you still had to dial high `NodePort`s (`30080` / `30443`). A **`type: LoadBalancer`** `Service` asks the environment for a dedicated external IP on ports `80` and `443`.

In AWS or GCP, the cloud provider spins up a cloud load balancer. In `kind`, there is no cloud—so `EXTERNAL-IP` stays `<pending>` unless you run a local controller like **MetalLB**.

## How MetalLB works: L2 leader election vs. BGP ECMP

MetalLB splits IP allocation from network advertisement across two components in `metallb-system`:
- **`controller` (`Deployment`):** Watches `type: LoadBalancer` Services, allocates an unused IP from an `IPAddressPool`, and writes it to `status.loadBalancer.ingress`.
- **`speaker` (`DaemonSet`):** Runs on every node and advertises assigned Service IPs onto the network in either **L2 mode** (used in `kind`) or **BGP mode**.

<ArchitectureCanvas
  title="MetalLB Control Plane & L2 ARP Data Path (kind Docker Bridge)"
  subtitle="MetalLB controller allocates 172.18.0.50 in Service status; an elected speaker DaemonSet answers L2 ARP for that IP."
  flow={["IPAddressPool", "status.loadBalancer.ingress", "L2 ARP Speaker", "kube-proxy", "Traefik / Envoy Pod"]}
  zones={[
    {
      id: "mlb-control",
      title: "MetalLB Control Plane (metallb-system)",
      subtitle: "Allocates IPs from 172.18.0.50–100",
      tone: "control",
      items: [
        {
          id: "mlb-svc",
          name: "Service: traefik / Envoy",
          badge: "type: LoadBalancer",
          sublabel: "Requests external IP",
          tone: "control",
          detail: "Starts with EXTERNAL-IP: <pending> until MetalLB assigns an IP.",
          connectsTo: ["mlb-ctrl"],
        },
        {
          id: "mlb-ctrl",
          name: "MetalLB Controller",
          badge: "Deployment",
          sublabel: "Reads IPAddressPool",
          tone: "control",
          detail: "Picks an unused IP from apollo-pool and writes it to Service status.",
          connectsTo: ["mlb-ip"],
        },
        {
          id: "mlb-ip",
          name: "EXTERNAL-IP: 172.18.0.50",
          badge: "Assigned",
          sublabel: "status.loadBalancer.ingress",
          tone: "workload",
          detail: "Published in kubectl get svc and advertised on the Docker bridge.",
          connectsTo: ["mlb-spk"],
        },
      ],
    },
    {
      id: "mlb-data",
      title: "L2 ARP Data Path (172.18.0.0/16)",
      subtitle: "Elected node MAC -> kube-proxy -> Proxy Pod",
      tone: "worker",
      items: [
        {
          id: "mlb-cli",
          name: "Client -> 172.18.0.50:80 / :443",
          badge: "ARP broadcast",
          sublabel: "Who has 172.18.0.50?",
          tone: "edge",
          detail: "Client resolves the MAC address for 172.18.0.50 on the kind bridge.",
          connectsTo: ["mlb-spk"],
        },
        {
          id: "mlb-spk",
          name: "MetalLB Speaker",
          badge: "DaemonSet",
          sublabel: "Elected leader node replies",
          tone: "data",
          detail: "One elected node answers ARP with its own MAC so traffic lands on that node.",
          connectsTo: ["mlb-pod"],
        },
        {
          id: "mlb-pod",
          name: "Traefik (Substage 4) or Envoy (Substage 5)",
          badge: "Edge Proxy",
          sublabel: "Terminates TLS & routes HTTP",
          tone: "workload",
          detail: "Receives packets on :80/:443 and forwards to ready backend Pods.",
        },
      ],
    },
  ]}
/>

<ComparisonView
  title="MetalLB Speaker Modes: L2 (ARP/NDP) vs. BGP (ECMP)"
  subtitle="MetalLB's controller allocates VIPs the same way in both modes, but speaker advertises them very differently."
  left={{
    title: "L2 Mode (L2Advertisement)",
    badge: "Used on kind",
    tone: "edge",
    summary: "Speaker Pods use memberlist gossip to elect one leader node that answers ARP/NDP with its own MAC.",
    points: [
      {label: "Network requirement", value: "Works on any L2 LAN / Docker bridge with zero router setup"},
      {label: "Traffic entry", value: "Single-node bottleneck — all external flows enter one leader NIC"},
      {label: "Failover", value: "Wait for gossip election + gratuitous ARP refresh"},
      {label: "Stage 2 pool", value: "172.18.0.50-172.18.0.100 (apollo-pool)"}
    ],
    verdict: "Simplest setup for local labs and small clusters without BGP routers."
  }}
  right={{
    title: "BGP Mode (BGPAdvertisement)",
    badge: "Production bare-metal",
    tone: "control",
    summary: "Each speaker peers with upstream routers via BGP and advertises the VIP (/32) simultaneously.",
    points: [
      {label: "Network requirement", value: "Requires BGP-capable top-of-rack or edge routers"},
      {label: "Traffic entry", value: "True ECMP multi-node load balancing across all nodes"},
      {label: "Failover", value: "Fast BGP hold-timer or BFD withdrawal of dead paths"},
      {label: "Bandwidth scaling", value: "Scales horizontally with cluster node count"}
    ],
    verdict: "Preferred for production bare-metal clusters needing multi-node ingress."
  }}
/>

| Mode | How `speaker` advertises the VIP | Traffic distribution | Failover behavior |
|---|---|---|---|
| **L2 mode** (`L2Advertisement`, used on `kind`) | `speaker` Pods form a **`memberlist` gossip ring** and elect **one single leader `speaker`** per Service IP to answer ARP (IPv4) / **NDP** (Neighbor Discovery Protocol, IPv6) with its own node MAC address. | **Single-node ingress bottleneck:** all external traffic for that VIP enters through that one leader node's NIC before `kube-proxy` spreads it across backend Pods. | **Failover delay:** if the leader node dies, traffic stalls until `memberlist` gossip detects the loss, elects a new leader, sends gratuitous ARP, and client/switch ARP caches expire or refresh. |
| **BGP mode** (`BGPAdvertisement`) | Every `speaker` (or selected nodes) opens a BGP session with upstream top-of-rack/edge routers and advertises the Service VIP (`/32`) simultaneously. | **ECMP multi-node load balancing:** upstream routers hash flows across all advertising nodes concurrently, removing the single-node bottleneck. | **Fast router convergence:** BGP hold-timers or BFD withdraw dead paths without waiting on L2 ARP cache expiry. |

## Step 1: Deploy Substage 4 and hit standard ports `80` and `443`

Apply Substage 4 from the `Apollo11` repo root:

```bash
bash stages/stage2/scripts/apply.sh --substage 4 --skip-build
kubectl get pods -n metallb-system
kubectl get ipaddresspool,l2advertisement -n metallb-system
kubectl get validatingwebhookconfiguration | grep metallb
kubectl get svc traefik -n kube-system
LB_IP=$(kubectl get svc traefik -n kube-system -o jsonpath='{.status.loadBalancer.ingress[0].ip}')
echo "Traefik EXTERNAL-IP=$LB_IP"
```

Inspect MetalLB controller/speaker logs and Service allocation events:

```bash
kubectl logs -n metallb-system -l component=controller --tail=30
kubectl logs -n metallb-system -l component=speaker --tail=30
kubectl describe svc traefik -n kube-system | tail -n 12
```

```text
Events:
  Type    Reason       Age   From                Message
  ----    ------       ----  ----                -------
  Normal  IPAllocated  1m    metallb-controller  Assigned IP ["172.18.0.50"]
```

When an IP cannot be assigned (for example, after deleting `apollo-pool`, or requesting an address outside it with the `metallb.universe.tf/loadBalancerIPs` annotation), `kubectl describe svc` reports `AllocationFailed` and `EXTERNAL-IP` stays `<pending>`.

On Linux (where the `kind` Docker network `172.18.0.0/16` is directly routable), test port `80` and `443` directly:

```bash
curl -s -H "Host: identity.apollo.local" http://$LB_IP/healthz
curl -k -s --resolve identity.apollo.local:443:$LB_IP https://identity.apollo.local/healthz
```

*(On macOS/Windows Docker Desktop, your host cannot route directly to `172.18.0.50`, so run the same command from a cluster node: `docker exec apollo11-control-plane curl -s -H "Host: identity.apollo.local" http://$LB_IP/healthz`, or see [Local Gateway and browser access](../../labs/local-access).)*

## Configure `IPAddressPool` and `L2Advertisement`

Look at `stages/stage2/k8s/substages/04-metallb/01-ip-pool.yaml`:

```yaml
apiVersion: metallb.io/v1beta1
kind: IPAddressPool
metadata:
  name: apollo-pool
  namespace: metallb-system
spec:
  addresses:
    - 172.18.0.50-172.18.0.100
---
apiVersion: metallb.io/v1beta1
kind: L2Advertisement
metadata:
  name: apollo-l2
  namespace: metallb-system
spec:
  ipAddressPools:
    - apollo-pool
```

*(Note: this assumes `kind`'s Docker network is `172.18.0.0/16`. If `docker network inspect kind` differs on your machine, update `01-ip-pool.yaml`.)*

### `IPAddressPool` and `L2Advertisement` options (and break/recover check)

| Field | Resource | Purpose |
|---|---|---|
| `spec.addresses` (CIDR or range) | `IPAddressPool` | Accepts ranges (`172.18.0.50-172.18.0.100`) or CIDR notation (`172.18.0.64/27`) |
| `spec.autoAssign: false` | `IPAddressPool` | Reserves a pool so only Services that ask for it explicitly can claim it: by address (`metallb.universe.tf/loadBalancerIPs: 172.18.0.60` annotation) or by pool (`metallb.universe.tf/address-pool: <pool>`). `Service.spec.loadBalancerIP` still works in MetalLB v0.14 but is deprecated in Kubernetes |
| `spec.nodeSelectors` | `L2Advertisement` | Restricts which nodes can answer L2 ARP for that pool |

Verify what happens when no pool exists, then restore `apollo-pool`:

```bash
kubectl delete ipaddresspool apollo-pool -n metallb-system
kubectl delete svc traefik -n kube-system && kubectl apply -f stages/stage2/k8s/substages/04-metallb/traefik-loadbalancer-svc.yaml
kubectl get svc traefik -n kube-system                                 # EXTERNAL-IP stays <pending>
kubectl apply -f stages/stage2/k8s/substages/04-metallb/01-ip-pool.yaml
kubectl get svc traefik -n kube-system                                 # EXTERNAL-IP returns (172.18.0.50)
```

### Which node is answering for the IP?

The controller's `IPAllocated` event says *which address*; the speaker that won the L2 election adds a `nodeAssigned` event saying *which node* answers ARP for it:

```bash
kubectl get events -n kube-system --field-selector involvedObject.name=traefik
```

```text
Normal  IPAllocated   Assigned IP ["172.18.0.50"]
Normal  nodeAssigned  announcing from node "apollo11-worker" with protocol "layer2"
```

- All traffic for the IP enters through that node; if it fails, another speaker takes over and the event moves.
- An address can be **assigned but unreachable**: MetalLB does not check that the pool belongs to the kind subnet. Compare the pool with `docker network inspect kind -f '{{(index .IPAM.Config 0).Subnet}}'`.
- `kubectl apply --dry-run=server -f 01-ip-pool.yaml` runs MetalLB's validating webhook, so a malformed or overlapping pool is rejected before anything changes.

Pinning a Service to a chosen address, checking ARP from a node, MetalLB upgrade/uninstall, and a missing-`L2Advertisement` drill are in [Operate MetalLB, CoreDNS and Services](../../operate/load-balancer-dns-and-services.md#task-2-pool-exhaustion-and-requesting-a-specific-ip). *(Event wording follows MetalLB v0.14 upstream; unverified on the lab.)*

## What MetalLB L2 does NOT do

- **No Layer 7 routing or TLS:** `type: LoadBalancer` only delivers TCP packets on an IP—you still need Traefik or Envoy Gateway for hostnames and HTTPS.
- **One leader node per IP in L2 mode:** One elected `speaker` node receives all ARP traffic for `172.18.0.50` (failing over via gratuitous ARP if that node dies). Multi-node bandwidth spreading requires BGP mode or a cloud load balancer.
- **No free IP = `<pending>`:** If you delete or exhaust `IPAddressPool`, new `LoadBalancer` Services stay `<pending>` indefinitely.
- **An assigned IP is not proof of reachability:** the controller writes the IP even when no `L2Advertisement` covers the pool. Then no speaker answers ARP, and clients **time out**. Practise both cases in [Operate MetalLB, CoreDNS and Services](../../operate/load-balancer-dns-and-services#task-1-ip-assigned-but-unreachable-missing-l2advertisement).

## Under the hood (optional)

<details>
<summary>Under the hood (optional): webhook ordering, memberlist gossip, and externalTrafficPolicy: Local</summary>

1. **Why `apply.sh` waits for MetalLB's controller before applying `01-ip-pool.yaml`:** MetalLB registers a `ValidatingWebhookConfiguration` for `IPAddressPool` and `L2Advertisement`. Applying `01-ip-pool.yaml` before the `controller` Pod is Ready fails immediately.
2. **Speaker election & `externalTrafficPolicy: Local`:** `speaker` Pods use a `memberlist` gossip ring to elect one owner per IP. With `externalTrafficPolicy: Local`, MetalLB restricts ARP election only to nodes hosting at least one Ready backend Pod (preserving client source IP, but dropping traffic if zero nodes have Ready Pods).

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: LoadBalancer and MetalLB"
  questions={[
    {
      question: "You create a Service with type: LoadBalancer on a plain kind cluster with no MetalLB or cloud provider. What happens?",
      options: [
        "Kubernetes rejects it.",
        "ClusterIP and NodePort are allocated, while EXTERNAL-IP stays <pending> indefinitely.",
        "kind automatically exposes port 80 on localhost."
      ],
      answer: 1,
      explanation: "Kubernetes core has no built-in LoadBalancer IP allocator; an external controller like MetalLB or a cloud CCM must fulfill it."
    },
    {
      question: "What are the two MetalLB components in metallb-system?",
      options: [
        "controller (Deployment) assigns IPs from IPAddressPool into Service status; speaker (DaemonSet) answers ARP for that IP on the network.",
        "controller runs Envoy; speaker runs CoreDNS.",
        "Both only manage Pod-to-Pod DNS."
      ],
      answer: 0,
      explanation: "controller handles IPAM (control plane) while speaker handles L2 ARP/NDP network announcements (data plane)."
    },
    {
      question: "What happens if IPAddressPool apollo-pool runs out of addresses or is deleted?",
      options: [
        "MetalLB falls back to 10.96.0.0/16.",
        "New type: LoadBalancer Services remain at EXTERNAL-IP <pending>.",
        "kube-apiserver deletes the Services."
      ],
      answer: 1,
      explanation: "Without a free address in an IPAddressPool, MetalLB cannot assign an external IP."
    }
  ]}
/>

**The wall Substage 4 hits:** Traefik now has a clean external IP on `80`/`443`—but `Ingress` still jams platform TLS/ports and app routing into one object with controller-specific annotations and poor status reporting.

Next: [Gateway API](./gateway-api) introduces Substage 5 (**Envoy Gateway**), the canonical edge carried forward through Stages 3–7.
