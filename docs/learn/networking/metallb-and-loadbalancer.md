---
title: "LoadBalancer Services and MetalLB"
description: "Why type: LoadBalancer stays pending without an external controller, and how MetalLB controller IPAM and L2 speaker ARP election assign 172.18.0.50 in kind."
---

# LoadBalancer Services and MetalLB

*Stage 2 · Guidance*

:::info[What you will learn]
- Why `Service` `type: LoadBalancer` remains `<pending>` without an external controller (cloud CCM vs. bare-metal/`kind`), and how it builds as a superset of `ClusterIP` and `NodePort`.
- How MetalLB `v0.14.5` separates IPAM (`controller` Deployment watching `IPAddressPool`) from L2 ARP/NDP announcement (`speaker` DaemonSet using `memberlist` leader election).
- How `externalTrafficPolicy: Local` restricts which MetalLB `speaker` node wins ARP election for a Service IP.
- How to inspect `IPAddressPool` and `L2Advertisement` schemas with `kubectl explain` and reproduce/recover an `EXTERNAL-IP <pending>` failure.
:::

## Why type: LoadBalancer stays pending in kind

A Kubernetes `Service` with `type: LoadBalancer` is a declarative API request stored in `etcd`. `kube-apiserver` and `kube-controller-manager` allocate a `ClusterIP` and a `NodePort`, **and stop there**. Kubernetes core does not provision external IP addresses or load balancers by itself; an external controller must watch `type: LoadBalancer` Services, allocate an external IP, and write it into `service.status.loadBalancer.ingress`.

- **In AWS/GCP/Azure:** the cloud provider's Cloud Controller Manager (or AWS Load Balancer Controller, as in [Stage EKS](../../eks)) calls cloud APIs to provision an external load balancer (such as an AWS NLB) and populates `EXTERNAL-IP` with its DNS name or IP.
- **In `kind` or bare-metal clusters:** no cloud controller exists. If you apply `type: LoadBalancer` on a plain `kind` cluster, `kubectl get svc` reports `EXTERNAL-IP: <pending>` indefinitely.

Stage 2 Substage 4 (`stages/stage2/k8s/substages/04-metallb/`) installs **MetalLB `v0.14.5`** in Layer 2 (L2) mode so `LoadBalancer` Services receive real routable IPs (`172.18.0.50`–`172.18.0.100`) on standard ports `80` and `443`—eliminating `30080`/`30443` from `curl` and browser URLs.

## How MetalLB fulfills LoadBalancer in L2 mode

MetalLB deploys two distinct workloads into the `metallb-system` namespace:

1. **`controller` (`Deployment`):** Watches `Service` (`type: LoadBalancer`) and `IPAddressPool` objects. When a `LoadBalancer` Service has no `status.loadBalancer.ingress`, `controller` leases an unused IP from `apollo-pool` (`172.18.0.50-172.18.0.100`) and patches `service.status.loadBalancer.ingress`.
2. **`speaker` (`DaemonSet` on every node):** Configured by `L2Advertisement` (`apollo-l2`). Using a `memberlist` gossip ring across all cluster nodes, the speakers elect **one** leader node for `172.18.0.50`. When a client on the `172.18.0.0/16` Docker bridge sends an **ARP** broadcast (*"Who has `172.18.0.50`?"*), only the elected speaker replies with its node's MAC address.
3. **Kernel delivery and failover:** Packets for `172.18.0.50:80` or `:443` land on the elected node's interface, where `kube-proxy` (`KUBE-SERVICES` → `KUBE-SVC-*` → `KUBE-SEP-*`) DNATs them to a ready backend Pod (Traefik in Substage 4, or Envoy Gateway in Substage 5). If the leader node fails, another `speaker` takes ownership and broadcasts a **gratuitous ARP** frame to update neighbors' ARP caches.

<ArchitectureCanvas
  title="MetalLB Control Plane & L2 ARP Data Path (kind Docker Bridge)"
  subtitle="MetalLB controller allocates 172.18.0.50 in the Service status; an elected speaker DaemonSet answers L2 ARP for that IP."
  flow={["IPAddressPool", "status.loadBalancer.ingress", "L2 ARP Speaker", "kube-proxy DNAT", "Ingress / Gateway Pod"]}
  zones={[
    {
      id: "mlb-control",
      title: "MetalLB Control Plane (metallb-system)",
      subtitle: "Allocates external IPs from IPAddressPool 172.18.0.50-100",
      tone: "control",
      items: [
        {
          id: "mlb-svc",
          name: "Service: traefik / Envoy",
          badge: "type: LoadBalancer",
          sublabel: "Requests external IP",
          tone: "control",
          detail: "LoadBalancer Service starts with <pending> EXTERNAL-IP until MetalLB controller claims an address.",
          connectsTo: ["mlb-ctrl"],
        },
        {
          id: "mlb-ctrl",
          name: "MetalLB Controller",
          badge: "Deployment",
          sublabel: "Reads IPAddressPool 172.18.0.50-100",
          tone: "control",
          detail: "Picks a free address from the configured pool and patches Service status.loadBalancer.ingress.",
          connectsTo: ["mlb-ip"],
        },
        {
          id: "mlb-ip",
          name: "EXTERNAL-IP: 172.18.0.50",
          badge: "Assigned",
          sublabel: "status.loadBalancer.ingress",
          tone: "workload",
          detail: "Now visible in kubectl get svc and advertised by MetalLB speakers on the L2 bridge.",
          connectsTo: ["mlb-spk"],
        },
      ],
    },
    {
      id: "mlb-data",
      title: "L2 ARP Data Path (kind bridge 172.18.0.0/16)",
      subtitle: "Node MAC ownership -> kube-proxy NAT -> Pod",
      tone: "worker",
      items: [
        {
          id: "mlb-cli",
          name: "Client -> 172.18.0.50:80 / :443",
          badge: "ARP Who has 172.18.0.50?",
          sublabel: "L2 broadcast on Docker bridge",
          tone: "edge",
          detail: "Sender resolves 172.18.0.50 MAC address on 172.18.0.0/16 before sending TCP packets.",
          connectsTo: ["mlb-spk"],
        },
        {
          id: "mlb-spk",
          name: "MetalLB Speaker (Elected Node)",
          badge: "DaemonSet",
          sublabel: "Replies with leader node MAC",
          tone: "data",
          detail: "One elected speaker answers ARP with its own node MAC so traffic lands on node eth0.",
          connectsTo: ["mlb-ipt"],
        },
        {
          id: "mlb-ipt",
          name: "kube-proxy iptables",
          badge: "KUBE-SERVICES -> DNAT",
          sublabel: "Translates 172.18.0.50 -> Pod IP",
          tone: "control",
          detail: "Node netfilter DNATs incoming LoadBalancer traffic across Ready backend endpoints.",
          connectsTo: ["mlb-pod"],
        },
        {
          id: "mlb-pod",
          name: "Traefik (Substage 4) or Envoy Pod (Substage 5)",
          badge: "Gateway backend",
          sublabel: "Handles HTTP/HTTPS",
          tone: "workload",
          detail: "Terminates TLS and routes traffic by hostname/path inside apollo-airlines.",
        },
      ],
    },
  ]}
/>

### How `externalTrafficPolicy: Local` changes speaker election

By default (`externalTrafficPolicy: Cluster`), any node's `speaker` can win the ARP election for `172.18.0.50`, and `kube-proxy` SNATs cross-node hops to the backend Pod. When a `LoadBalancer` Service sets `externalTrafficPolicy: Local`, MetalLB restricts ARP leader election **only to nodes hosting at least one ready backend Pod** for that Service. That preserves the client's source IP and avoids an extra cross-node hop—and if no node has a ready Pod, no speaker advertises `172.18.0.50` at all.

### What LoadBalancer and MetalLB L2 do NOT do

| Capability | What LoadBalancer / MetalLB L2 does NOT do | Layer that handles it |
|---|---|---|
| **Multi-node ingress bandwidth scaling** | L2 mode elects **one** node per IP via ARP; it does not spread incoming packets across all nodes (BGP + ECMP is required for multi-node ingress). | MetalLB BGP mode or cloud NLB/ALB |
| **Layer 7 Host/path routing or TLS** | `type: LoadBalancer` operates at L4 (TCP/UDP); it does not read HTTP `Host` headers or terminate TLS. | [Ingress and TLS](./ingress-and-tls) / [Gateway API](./gateway-api) |
| **Bypass Docker Desktop VM isolation** | On macOS/Windows Docker Desktop, MetalLB assigns `172.18.0.50` inside the Linux VM bridge, which is not directly routable from the host OS. | [Local Gateway and browser access](../../labs/local-access) (`kubectl port-forward` or `docker exec`) |
| **Self-heal without an `IPAddressPool`** | MetalLB has no default pool; deleting or exhausting `IPAddressPool` leaves new `LoadBalancer` Services at `<pending>`. | `IPAddressPool` manifest (`01-ip-pool.yaml`) |

## Reading MetalLB and LoadBalancer manifests

`stages/stage2/scripts/apply.sh` installs MetalLB `v0.14.5` from `stages/stage2/k8s/substages/04-metallb/00-metallb-native.yaml` (1,935 lines) and explicitly waits for the `metallb-system` `controller` Pod to become `Ready` **before** applying `01-ip-pool.yaml`. That wait is mandatory: `00-metallb-native.yaml` registers a `ValidatingWebhookConfiguration` for `IPAddressPool` and `L2Advertisement`, and applying `01-ip-pool.yaml` before the controller serves the webhook fails with connection-refused errors. (If re-applying webhook-mutated manifests across upgrades, `kubectl apply --server-side --force-conflicts` cleanly resolves field-manager ownership.)

### IPAddressPool and L2Advertisement (`01-ip-pool.yaml`)

```yaml
# stages/stage2/k8s/substages/04-metallb/01-ip-pool.yaml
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

Why start at `.50`? On the default `kind` Docker bridge (`172.18.0.0/16`), Docker assigns `172.18.0.1` to the bridge gateway and `172.18.0.2`, `.3`, `.4` to the three `apollo11` node containers. Starting `apollo-pool` at `172.18.0.50` leaves a clean gap above the node IPs so MetalLB never hands out an IP already owned by a node container.

### Substage 4 Service (`traefik-loadbalancer-svc.yaml`) and Substage 5 preview (`00b-envoyproxy.yaml`)

In Substage 4, Traefik's Ingress rules stay identical to Substage 3; only its Service changes from `NodePort` (`30080`/`30443`) to `type: LoadBalancer` on standard ports `80` and `443`:

```yaml
# stages/stage2/k8s/substages/04-metallb/traefik-loadbalancer-svc.yaml
apiVersion: v1
kind: Service
metadata:
  name: traefik
  namespace: kube-system
spec:
  type: LoadBalancer
  selector:
    app: traefik
  ports:
    - name: web
      port: 80
      targetPort: 8000
    - name: websecure
      port: 443
      targetPort: 8443
```

In Substage 5 (Envoy Gateway), you do not author the proxy Service yourself—the `EnvoyProxy` extension resource tells Envoy Gateway's controller to create a `type: LoadBalancer` Service for MetalLB to fulfill:

```yaml
# stages/stage2/k8s/substages/05-envoy-gateway/00b-envoyproxy.yaml
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: EnvoyProxy
metadata:
  name: envoyproxy-lb-config
  namespace: apollo-airlines-apps
spec:
  provider:
    type: Kubernetes
    kubernetes:
      envoyService:
        type: LoadBalancer
```

Inspect the CRD and status schemas directly from the cluster:

```bash
kubectl explain service.status.loadBalancer
kubectl explain ipaddresspool.spec
kubectl explain l2advertisement.spec
```

## Lab: inspect MetalLB L2 election and break IPAddressPool

Deploy Stage 2 Substage 4 (Traefik + MetalLB):

```bash
./stages/stage2/scripts/apply.sh --substage 4 --skip-build
```

### 1. Inspect MetalLB pods, pool, and LoadBalancer IP

Verify the `controller` Deployment, three `speaker` DaemonSet Pods (one per node), `IPAddressPool`, `L2Advertisement`, Docker's `kind` subnet, and the assigned `EXTERNAL-IP`:

```bash
kubectl get pods,ipaddresspool,l2advertisement -n metallb-system
kubectl get svc traefik -n kube-system
docker network inspect kind -f '{{range .IPAM.Config}}{{.Subnet}}{{end}}'
LB_IP=$(kubectl get svc traefik -n kube-system -o jsonpath='{.status.loadBalancer.ingress[0].ip}')
curl -s -H "Host: identity.apollo.local" "http://${LB_IP}/healthz"
```

Expected output (Pod hashes and ages vary per run):

```text
NAME                              READY   STATUS    RESTARTS   AGE
pod/controller-5c9894b5cd-k8x2p   1/1     Running   0          6m
pod/speaker-4p9mn                 1/1     Running   0          6m
pod/speaker-8r2vx                 1/1     Running   0          6m
pod/speaker-9t5wq                 1/1     Running   0          6m

NAME                                  AUTO ASSIGN   AVOID BUGGY IPS   ADDRESSES
ipaddresspool.metallb.io/apollo-pool  true          false             ["172.18.0.50-172.18.0.100"]

NAME                                  IPADDRESSPOOLS    IPADDRESSPOOL SELECTORS   INTERFACES
l2advertisement.metallb.io/apollo-l2  ["apollo-pool"]

NAME      TYPE           CLUSTER-IP      EXTERNAL-IP   PORT(S)                      AGE
traefik   LoadBalancer   10.96.148.201   172.18.0.50   80:31402/TCP,443:32619/TCP   6m

172.18.0.0/16
{"status":"ok"}
```

Notice the `PORT(S)` column: `LoadBalancer` allocated internal NodePorts (`31402`, `32619`) automatically on top of `ClusterIP` (`10.96.148.201`) and `EXTERNAL-IP` (`172.18.0.50`), while exposing standard ports `80` and `443` externally.

:::note[macOS and Windows Docker Desktop fallback]
On Linux Docker Engine, your host routes directly to `172.18.0.0/16`, so `curl "http://${LB_IP}/healthz"` connects from your shell. On macOS and Windows (Docker Desktop), `172.18.0.0/16` lives inside the Docker Linux VM: run `docker exec apollo11-control-plane curl -s -H "Host: identity.apollo.local" "http://${LB_IP}/healthz"`, or follow [Local Gateway and browser access](../../labs/local-access) for `kubectl port-forward`.
:::

### 2. Break: delete `IPAddressPool` `apollo-pool` and recreate Service

*Source: `stages/stage2/k8s/substages/04-metallb/README.md`*

Delete the `IPAddressPool`, then delete and recreate the `traefik` `LoadBalancer` Service so MetalLB has no address range to lease from:

```bash
kubectl delete ipaddresspool apollo-pool -n metallb-system
kubectl delete svc traefik -n kube-system
kubectl apply -f stages/stage2/k8s/substages/04-metallb/traefik-loadbalancer-svc.yaml
kubectl get svc traefik -n kube-system
kubectl describe svc traefik -n kube-system | tail -n 8
```

Expected output:

```text
NAME      TYPE           CLUSTER-IP      EXTERNAL-IP   PORT(S)                      AGE
traefik   LoadBalancer   10.96.183.44    <pending>     80:31890/TCP,443:32104/TCP   4s

Events:
  Type     Reason            Age   From                Message
  ----     ------            ---   ----                -------
  Warning  AllocationFailed  3s    metallb-controller  Failed to allocate IP for "kube-system/traefik": no available IPs in pools
```

Notice that `traefik` still has a `ClusterIP` and auto-allocated `NodePort`s, while `EXTERNAL-IP` stays `<pending>` until an `IPAddressPool` supplies an address.

### 3. Recover: reapply `01-ip-pool.yaml` and verify HTTP 200 on port 80

Restore `apollo-pool` and `apollo-l2`, confirm MetalLB allocates `172.18.0.50` again, and verify standard port `80` traffic succeeds:

```bash
kubectl apply -f stages/stage2/k8s/substages/04-metallb/01-ip-pool.yaml
kubectl get svc traefik -n kube-system
LB_IP=$(kubectl get svc traefik -n kube-system -o jsonpath='{.status.loadBalancer.ingress[0].ip}')
curl -s -H "Host: identity.apollo.local" "http://${LB_IP}/healthz"
```

Expected output:

```text
NAME      TYPE           CLUSTER-IP      EXTERNAL-IP   PORT(S)                      AGE
traefik   LoadBalancer   10.96.183.44    172.18.0.50   80:31890/TCP,443:32104/TCP   48s
{"status":"ok"}
```

## Service types compared: ClusterIP, NodePort, LoadBalancer, and L7

| Layer / Type | Reachable from | Ports | Routing layer | Apollo Stage 2 usage |
|---|---|---|---|---|
| `ClusterIP` | Inside cluster only (`10.96.0.0/16`) | Any (`8080`–`8084`, `5432`) | L4 (TCP/UDP) | All backend APIs, databases, Redis |
| `NodePort` | `<NodeIP>:30000-32767` (+ `localhost` via `extraPortMappings`) | `30080`–`30084`, `30443` | L4 (TCP/UDP) | Substage 2 direct access; Substage 3 Traefik ([NodePort](./nodeport)) |
| `LoadBalancer` | Dedicated external IP (`172.18.0.50` in `kind`, AWS NLB in [Stage EKS](../../eks)) | Standard (`80`, `443`) | L4 (TCP/UDP) | Substage 4 Traefik; Substage 5 Envoy Gateway |
| Ingress / Gateway API | Behind `LoadBalancer` (or `NodePort`) | `80`, `443` | **L7 (HTTP Host/Path + TLS)** | Substages 3–4 ([Ingress and TLS](./ingress-and-tls)); Substage 5+ ([Gateway API](./gateway-api)) |

## Diagnosing LoadBalancer and MetalLB failures

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| `EXTERNAL-IP` stays `<pending>` | MetalLB not installed, `IPAddressPool` deleted/exhausted, or `controller` Pod unhealthy | `kubectl describe svc <name> -n <ns>` and `kubectl get pods,ipaddresspool -n metallb-system` | Ensure `metallb-system/controller` is `1/1` Ready and `apollo-pool` has free addresses. |
| Applying `01-ip-pool.yaml` fails with webhook connection refused | `01-ip-pool.yaml` applied before `metallb-system/controller` became `Ready` | `kubectl get pods -n metallb-system` | Wait with `kubectl wait --for=condition=ready pod -l app=metallb,component=controller -n metallb-system`, then reapply `01-ip-pool.yaml`. |
| IP assigned, but `curl http://$LB_IP` hangs from Linux host | `IPAddressPool` subnet doesn't match `kind` Docker network, or collides with node IPs `.2`–`.4` | `docker network inspect kind -f '{{range .IPAM.Config}}{{.Subnet}}{{end}}'` and `docker network inspect kind` | Adjust `01-ip-pool.yaml` to an unused slice of the actual `kind` subnet. |
| IP assigned (`172.18.0.50`), `curl` fails on macOS/Windows | Docker Desktop VM isolates `172.18.0.0/16` from the host OS | `docker exec apollo11-control-plane curl -s -H "Host: identity.apollo.local" "http://${LB_IP}/healthz"` | Use `docker exec` or `kubectl port-forward` per [Local Gateway and browser access](../../labs/local-access). |

## Common misconceptions

- **"`type: LoadBalancer` provisions a load balancer inside Kubernetes."** False. Kubernetes only stores the `Service` spec; an external controller (cloud provider or MetalLB) allocates and announces the external IP.
- **"`EXTERNAL-IP <pending>` means the application Pods are broken."** False. `<pending>` is an IP allocation state on the `LoadBalancer` controller; your `ClusterIP`, `EndpointSlice`, and Pods can all be healthy.
- **"MetalLB L2 mode load-balances across all nodes equally."** False. L2 ARP elects a **single** leader node per IP (`172.18.0.50`), so all external packets for that IP enter through one node before `kube-proxy` distributes them across backend Pods.
- **"`LoadBalancer` replaces `ClusterIP` and `NodePort`."** False. `LoadBalancer` is a strict superset that still allocates a `ClusterIP` and auto-assigned `NodePort`s underneath.

## Check your understanding

<details>
<summary>1. Why does <code>stages/stage2/scripts/apply.sh</code> wait for <code>metallb-system</code> <code>controller</code> readiness between applying <code>00-metallb-native.yaml</code> and <code>01-ip-pool.yaml</code>?</summary>

`00-metallb-native.yaml` installs a `ValidatingWebhookConfiguration` handled by the MetalLB `controller` Pod. If `01-ip-pool.yaml` is applied before `controller` is `1/1 Ready`, `kube-apiserver` cannot reach the webhook endpoint and rejects `IPAddressPool` creation.
</details>

<details>
<summary>2. Why does <code>01-ip-pool.yaml</code> allocate <code>172.18.0.50-172.18.0.100</code> instead of <code>172.18.0.1-172.18.0.100</code>?</summary>

Docker's `kind` bridge network (`172.18.0.0/16`) reserves `172.18.0.1` for the bridge gateway and assigns `172.18.0.2`, `.3`, `.4` to the `apollo11` node containers. Starting `apollo-pool` at `.50` prevents IP collisions and ARP conflicts with cluster nodes.
</details>

<details>
<summary>3. If a <code>LoadBalancer</code> Service has <code>externalTrafficPolicy: Local</code> and only <code>apollo11-worker</code> runs a ready Pod for it, which MetalLB <code>speaker</code> responds to ARP for <code>172.18.0.50</code>?</summary>

Only `apollo11-worker`'s `speaker` participates in leader election and replies to ARP for `172.18.0.50`. If that Pod becomes unready and no other node runs a ready replica, MetalLB withdraws the L2 advertisement until a ready Pod exists.
</details>

With MetalLB providing a real external IP on standard ports `80` and `443`, Substage 5 replaces Traefik Ingress with [Gateway API](./gateway-api) (`Envoy Gateway v1.5.0`) while keeping the same MetalLB `IPAddressPool` and `L2Advertisement`.

## References

- [Kubernetes Documentation: Service (`type: LoadBalancer`)](https://kubernetes.io/docs/concepts/services-networking/service/#loadbalancer)
- [MetalLB Documentation: Layer 2 Configuration](https://metallb.universe.tf/concepts/layer2/)
- [MetalLB Documentation: IPAddressPool & L2Advertisement](https://metallb.universe.tf/configuration/)
- [Stage 2 Walkthrough](../../stage-2)
