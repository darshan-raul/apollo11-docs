---
title: "LoadBalancer Services and MetalLB"
description: "Deploy Stage 2 Substage 4 (MetalLB), understand why LoadBalancer stays <pending> without a controller, and reach Traefik on standard ports 80 and 443."
---

# LoadBalancer Services and MetalLB

*Stage 2 · Guidance*

:::info[What you will build and learn]
- Upgrade Traefik's Service to **`type: LoadBalancer`** in Substage 4 using **MetalLB**.
- Understand why `type: LoadBalancer` stays `<pending>` forever on a plain `kind` cluster until a controller answers it.
- Reach `identity.apollo.local` on standard port `80` and `443` via MetalLB's allocated IP (`172.18.0.50`).
:::

In Substage 3, Traefik routed by `Host` header—but you still had to dial high `NodePort`s (`30080` / `30443`). A **`type: LoadBalancer`** `Service` asks the environment for a dedicated external IP on ports `80` and `443`.

In AWS or GCP, the cloud provider spins up a cloud load balancer. In `kind`, there is no cloud—so `EXTERNAL-IP` stays `<pending>` unless you run a local controller like **MetalLB**.

## Step 1: Deploy Substage 4 and hit standard ports `80` and `443`

Apply Substage 4 from the `Apollo11` repo root:

```bash
bash stages/stage2/scripts/apply.sh --substage 4 --skip-build
kubectl get svc traefik -n kube-system
LB_IP=$(kubectl get svc traefik -n kube-system -o jsonpath='{.status.loadBalancer.ingress[0].ip}')
echo "Traefik EXTERNAL-IP=$LB_IP"
```

On Linux (where the `kind` Docker network `172.18.0.0/16` is directly routable), test port `80` and `443` directly:

```bash
curl -s -H "Host: identity.apollo.local" http://$LB_IP/healthz
curl -k -s --resolve identity.apollo.local:443:$LB_IP https://identity.apollo.local/healthz
```

*(On macOS/Windows Docker Desktop, your host cannot route directly to `172.18.0.50`, so run the same command from a cluster node: `docker exec apollo11-control-plane curl -s -H "Host: identity.apollo.local" http://$LB_IP/healthz`, or see [Local Gateway and browser access](../../labs/local-access).)*

## How MetalLB fulfills `type: LoadBalancer` on `kind`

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

## What MetalLB L2 does NOT do

- **No Layer 7 routing or TLS:** `type: LoadBalancer` only delivers TCP packets on an IP—you still need Traefik or Envoy Gateway for hostnames and HTTPS.
- **One leader node per IP in L2 mode:** One elected `speaker` node receives all ARP traffic for `172.18.0.50` (failing over via gratuitous ARP if that node dies). Multi-node bandwidth spreading requires BGP mode or a cloud load balancer.
- **No free IP = `<pending>`:** If you delete or exhaust `IPAddressPool`, new `LoadBalancer` Services stay `<pending>` indefinitely.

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
