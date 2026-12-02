---
title: Service control path and packet path
description: "Service and EndpointSlice objects are configuration; kernel rules move the packets."
---

# Service control path and packet path

*Stage 2 · Guidance*

:::info[What you will learn]
- Why a Kubernetes `Service` is not a running proxy process and why packets never traverse `EndpointSlice` objects.
- How the control plane (`Service`, Pod labels, kubelet readiness, `EndpointSlice` controller, and `kube-proxy`) continuously reconciles routing metadata into node kernel rules.
- How the Linux kernel (`netfilter`/`iptables` + `conntrack`) performs Destination NAT (DNAT) and return-path un-DNAT on the data plane in Apollo's `kind` cluster.
- How to trace a `flight` Service request across `EndpointSlice` objects and live `iptables` chains, break endpoint population safely, and verify recovery.
:::

## Separating virtual Service IPs from ephemeral Pod IPs

In Apollo Airlines, `booking` must call `flight` (`http://flight:8081`) while `flight` runs with `replicas: 2` across worker nodes. Pods are replaced during rollouts, node drains, or crashes, receiving a new IP from `10.244.0.0/16` each time.

If `booking` had to query the Kubernetes API for `flight` Pod IPs, every microservice would need RBAC credentials, watch loops, health filtering, and client-side load balancing. Instead, Kubernetes introduces a **Service**: a stable virtual IP (`ClusterIP` from `10.96.0.0/16`) that front-ends a dynamic set of ready Pods.

The most common debugging mistake in Kubernetes networking is treating a `Service` as a running process or assuming packets hop through `EndpointSlice` objects. When traffic fails, engineers look for a "Service pod" to restart. None exists. To debug Service routing accurately, you must separate the **control path** (asynchronous configuration reconciliation) from the **data path** (synchronous kernel packet forwarding).

## Under the hood: control path vs. data path

### Control path (asynchronous configuration)

1. **Service allocation:** When you apply `flight-svc.yaml`, `kube-apiserver` assigns a stable virtual `ClusterIP` from `serviceSubnet` (`10.96.0.0/16`) and persists the `Service` object in `etcd`. No network interface on any node is configured with this IP, and no process calls `bind()` on it.
2. **Readiness evaluation:** On each worker node, the `kubelet` runs `flight`'s HTTP `readinessProbe` (`GET /readyz` on port `8081` every 5 seconds) and updates the Pod's `Ready` status condition in the API server.
3. **EndpointSlice reconciliation:** The `EndpointSlice` controller (inside `kube-controller-manager`) watches `Service` and `Pod` objects. For every Pod whose labels match `flight`'s selector (`app: flight`) in the same namespace (`apollo-airlines-apps`), the controller writes the Pod's IP, port, and readiness state (`conditions.ready: true|false`) into an `EndpointSlice` object. (Kubernetes replaced the legacy monolithic `Endpoints` object with `EndpointSlice` so large Services split endpoints into chunks of at most 100 entries, reducing API watch traffic.)
4. **Kernel rule programming:** `kube-proxy` runs as a `DaemonSet` on every node. It opens a watch against the API server for `Service` and `EndpointSlice` changes. Whenever an `EndpointSlice` changes, `kube-proxy` rewrites the node's `iptables` NAT table (in Apollo, `kind-config.yaml` sets `kubeProxyMode: "iptables"`).

### Data path (synchronous kernel packet flow)

1. `booking` (`10.244.1.9`) opens a TCP connection to `flight`'s `ClusterIP` (`10.96.42.17:8081`).
2. The SYN packet leaves `booking`'s `eth0`, enters the root network namespace on `booking`'s node via its `veth`, and traverses Linux `netfilter` `PREROUTING` → `KUBE-SERVICES`.
3. A rule in `KUBE-SERVICES` matches destination `10.96.42.17/32 tcp dpt:8081` and jumps to a service-specific chain (`KUBE-SVC-XXXX`).
4. `KUBE-SVC-XXXX` distributes new connections across ready endpoints using `iptables` `statistic --mode random` rules (for 2 ready `flight` Pods, the first rule matches with `--probability 0.50000000000` and jumps to `KUBE-SEP-AAAA`; the remaining traffic falls through to `KUBE-SEP-BBBB`).
5. The selected `KUBE-SEP-*` chain applies **DNAT**, rewriting the destination IP from `10.96.42.17:8081` to the chosen `flight` Pod IP (`10.244.2.14:8081`).
6. Linux `conntrack` records the translation tuple in the connection tracking table. All subsequent packets in that TCP flow bypass random selection and follow the same Pod IP. When `flight` replies to `10.244.1.9`, `conntrack` on the source node automatically reverses the NAT so `booking` sees the reply coming from `10.96.42.17:8081`.

```mermaid
flowchart TB
  subgraph CP["Control Path (API Server + Controllers — No App Packets)"]
    SVC["Service: flight<br/>ClusterIP 10.96.42.17<br/>selector: app=flight"] --> ESC["EndpointSlice Controller"]
    POD["flight Pods (replicas: 2)<br/>labels + kubelet /readyz"] --> ESC
    ESC -->|"writes ready Pod IPs"| ES["EndpointSlice<br/>(routing metadata in etcd)"]
    ES -->|"API watch"| KP["kube-proxy (DaemonSet on every node)"]
    KP -->|"programs NAT chains"| IPT["Linux Kernel: iptables + conntrack<br/>(KUBE-SERVICES → KUBE-SVC → KUBE-SEP)"]
  end

  subgraph DP["Data Path (Kernel Packet Forwarding)"]
    C["booking Pod<br/>src 10.244.1.9 → dst 10.96.42.17:8081"] --> IPT
    IPT -->|"DNAT dst → 10.244.2.14:8081"| P1["flight Pod A (10.244.2.14:8081)"]
    IPT -.->|"50% probability DNAT"| P2["flight Pod B (10.244.1.12:8081)"]
  end
```

:::info[iptables vs. IPVS vs. eBPF]
Apollo's `kind` cluster uses `kube-proxy` in `iptables` mode, which evaluates Service chains sequentially (`O(n)` lookup cost per new connection—fine for dozens or hundreds of Services, slower at 5,000+ Services). Production clusters at scale often switch `kube-proxy` to **IPVS** (kernel hash tables, `O(1)` lookup, multiple scheduling algorithms) or replace `kube-proxy` entirely with **Cilium eBPF** (socket-level load balancing that skips `netfilter` chains altogether). In every mode, the core principle holds: `EndpointSlice` is control-plane data, and the kernel moves the packets.
:::

## Annotated manifest walkthrough

*Sources: `stages/stage2/k8s/apps/flight/flight-svc.yaml` and `stages/stage2/k8s/apps/flight/flight-dep.yaml`*

```yaml
# stages/stage2/k8s/apps/flight/flight-svc.yaml
apiVersion: v1
kind: Service
metadata:
  name: flight
  namespace: apollo-airlines-apps    # Selectors only match Pods in this exact namespace
spec:
  type: ClusterIP                    # Allocates a virtual IP from 10.96.0.0/16
  selector:
    app: flight                      # Must match Pod template metadata.labels
  ports:
    - port: 8081                     # Port clients dial on the ClusterIP
      targetPort: 8081               # Port the flight container listens on
```

And the matching Pod template fields in `flight-dep.yaml` that feed the `EndpointSlice` controller:

```yaml
# stages/stage2/k8s/apps/flight/flight-dep.yaml (trimmed)
spec:
  replicas: 2
  template:
    metadata:
      labels:
        app: flight                  # Matched by Service.spec.selector
    spec:
      containers:
        - name: flight
          ports:
            - containerPort: 8081    # Informational; must match Service targetPort
          readinessProbe:
            httpGet:
              path: /readyz          # Only Pods returning HTTP 200 become ready endpoints
              port: 8081
            initialDelaySeconds: 5
            periodSeconds: 5
```

| Mechanism | Owner | Where to inspect it |
|---|---|---|
| Label matching (`app=flight`) | `EndpointSlice` controller | `kubectl get endpointslice -n apollo-airlines-apps -l kubernetes.io/service-name=flight` |
| Readiness gating (`/readyz`) | `kubelet` → Pod `Ready` condition → `EndpointSlice` | `endpoints[*].conditions.ready` in the `EndpointSlice` |
| Virtual IP to Pod IP mapping | `kube-proxy` → `iptables` | `docker exec apollo11-worker iptables-save -t nat` |
| TCP flow stickiness & return un-DNAT | Linux kernel `conntrack` | Return traffic arrives at `booking` with source = `ClusterIP` |

Inspect the authoritative field contracts for `Service` ports, selectors, and `EndpointSlice` entries directly from the cluster's OpenAPI schema:

```bash
kubectl explain service.spec
kubectl explain service.spec.ports
kubectl explain endpointslice.endpoints
```

### What a `Service` does NOT do

Understanding a `Service`'s negative boundaries prevents looking in the wrong layer during outages:

| Capability | What a `Service` does NOT do | Layer that handles it |
|---|---|---|
| **Run a user-space proxy daemon** | A `ClusterIP` Service starts no Pod or listening socket; `kube-proxy` programs kernel `iptables` NAT rules on each node. | `kube-proxy` + Linux `netfilter` |
| **Route by HTTP `Host` or URL path** | Operates at Layer 4 (TCP/UDP); does not parse HTTP headers, cookies, or TLS handshakes. | [Ingress and TLS](./ingress-and-tls) / [Gateway API](./gateway-api) |
| **Balance per HTTP/2 or gRPC request** | `iptables` + `conntrack` pins an entire TCP connection to one Pod; persistent connections stay on that Pod until closed. | L7 proxy (`Envoy Gateway` or service mesh) |
| **Select Pods in another namespace** | `spec.selector` only matches Pods in the `Service`'s own namespace (`apollo-airlines-apps`). | Qualified DNS (`<svc>.<ns>`) or cross-namespace `HTTPRoute` + `ReferenceGrant` |
| **Enforce L3/L4 access control** | Creating a `Service` does not block unauthorized Pods from reaching its `ClusterIP` or backend Pod IPs. | `NetworkPolicy` + enforcing CNI (Stage 8 Calico) |

## Hands-on lab: inspect, break, recover

### 1. Inspect: control-plane records vs. kernel NAT rules

Inspect the `flight` Service and its `EndpointSlice`:

```bash
kubectl get svc flight -n apollo-airlines-apps
kubectl get endpointslice -n apollo-airlines-apps -l kubernetes.io/service-name=flight \
  -o custom-columns='SLICE:.metadata.name,ENDPOINTS:.endpoints[*].addresses[0],READY:.endpoints[*].conditions.ready'
```

Expected output:

```text
NAME     TYPE        CLUSTER-IP     EXTERNAL-IP   PORT(S)    AGE
flight   ClusterIP   10.96.42.17    <none>        8081/TCP   18m

SLICE          ENDPOINTS               READY
flight-9k2px   10.244.1.12,10.244.2.14 true,true
```

Now inspect the actual `iptables` rules `kube-proxy` installed on `apollo11-worker` for `flight`:

```bash
docker exec apollo11-worker iptables-save -t nat | grep -E 'apollo-airlines-apps/flight'
```

Expected output (chain hashes vary per cluster):

```text
-A KUBE-SERVICES -d 10.96.42.17/32 -p tcp -m comment --comment "apollo-airlines-apps/flight cluster IP" -m tcp --dport 8081 -j KUBE-SVC-7B4M2Q9X3K5P1R8T
-A KUBE-SVC-7B4M2Q9X3K5P1R8T -m comment --comment "apollo-airlines-apps/flight -> 10.244.1.12:8081" -m statistic --mode random --probability 0.50000000000 -j KUBE-SEP-2A8F9C1E4D7B6H3J
-A KUBE-SVC-7B4M2Q9X3K5P1R8T -m comment --comment "apollo-airlines-apps/flight -> 10.244.2.14:8081" -j KUBE-SEP-8N5L1W4Y9Z2V7M6K
-A KUBE-SEP-2A8F9C1E4D7B6H3J -p tcp -m comment --comment "apollo-airlines-apps/flight" -m tcp -j DNAT --to-destination 10.244.1.12:8081
-A KUBE-SEP-8N5L1W4Y9Z2V7M6K -p tcp -m comment --comment "apollo-airlines-apps/flight" -m tcp -j DNAT --to-destination 10.244.2.14:8081
```

Every line in that output maps directly to the data path: `KUBE-SERVICES` catches `10.96.42.17:8081`, `KUBE-SVC-*` splits traffic 50/50, and `KUBE-SEP-*` rewrites the destination to one of the two ready `flight` Pod IPs.

### 2. Break: remove all ready endpoints while keeping the Service intact

Scale `flight` down to `0` replicas and inspect the `Service`, `EndpointSlice`, and client behavior:

```bash
kubectl scale deploy/flight -n apollo-airlines-apps --replicas=0
kubectl get svc flight -n apollo-airlines-apps
kubectl get endpointslice -n apollo-airlines-apps -l kubernetes.io/service-name=flight -o yaml | grep -A4 'endpoints:'
kubectl exec -n apollo-airlines-ui curl-client -- curl -sS --max-time 3 http://flight.apollo-airlines-apps:8081/healthz
```

Expected output:

```text
NAME     TYPE        CLUSTER-IP     EXTERNAL-IP   PORT(S)    AGE
flight   ClusterIP   10.96.42.17    <none>        8081/TCP   20m

endpoints: []

curl: (7) Failed to connect to flight.apollo-airlines-apps port 8081 after 2 ms: Couldn't connect to server
```

Notice what happened:
- The `Service` object and its `ClusterIP` (`10.96.42.17`) still exist.
- DNS still resolves `flight.apollo-airlines-apps` to `10.96.42.17`.
- Because `endpoints: []`, `kube-proxy` replaced the `KUBE-SVC-*` DNAT targets with a `REJECT` rule (`KUBE-MARK-DROP` / TCP RST), causing immediate `Connection refused` (`curl: (7)`).

### 3. Recover: restore replicas and verify endpoint repopulation

Scale `flight` back to `2` replicas, wait for readiness, and confirm both the `EndpointSlice` and live HTTP traffic recover:

```bash
kubectl scale deploy/flight -n apollo-airlines-apps --replicas=2
kubectl rollout status deploy/flight -n apollo-airlines-apps --timeout=60s
kubectl get endpointslice -n apollo-airlines-apps -l kubernetes.io/service-name=flight \
  -o custom-columns='SLICE:.metadata.name,ENDPOINTS:.endpoints[*].addresses[0],READY:.endpoints[*].conditions.ready'
kubectl exec -n apollo-airlines-ui curl-client -- curl -sS http://flight.apollo-airlines-apps:8081/healthz
```

Expected output:

```text
deployment "flight" successfully rolled out
SLICE          ENDPOINTS               READY
flight-9k2px   10.244.1.18,10.244.2.19 true,true
{"status":"ok"}
```

## Troubleshooting and failure modes

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| `curl: (7) Failed to connect` immediately against a ClusterIP | `EndpointSlice` has 0 ready endpoints (selector typo, wrong namespace, or failing `readinessProbe`) | `kubectl describe svc <name> -n <ns>` and `kubectl get endpointslice -n <ns> -l kubernetes.io/service-name=<name>` | Align `Service.spec.selector` with Pod labels; fix failing `/readyz` probe. |
| `EndpointSlice` lists Pod IP, but `curl` gets `Connection refused` | `Service.spec.targetPort` does not match the port the application process actually binds inside the container | `kubectl get svc <name> -o yaml` and `kubectl exec <pod> -- ss -tlnp` | Set `targetPort` to the container's listening port (for example, `8081` for `flight`). |
| Intermittent 502/connection reset during rolling updates | Asynchronous convergence: Pod received `SIGTERM` before every node's `kube-proxy` removed its `KUBE-SEP-*` rule | Check rollout events and `preStop` lifecycle hook (Stage 4) | Add a short `preStop` sleep so `kube-proxy` finishes removing the Pod before the process closes its socket. |
| `EndpointSlice` is populated, but one specific node cannot reach the Service | `kube-proxy` pod on that node is crashed or stuck failing to sync `iptables` | `kubectl get pods -n kube-system -l k8s-app=kube-proxy -o wide` and `kubectl logs -n kube-system <kube-proxy-pod>` | Restart or fix `kube-proxy` on the affected node. |

## Common misconceptions

- **"Packets travel from client → Service → EndpointSlice → Pod."** False. `Service` and `EndpointSlice` are API objects in `etcd`. `kube-proxy` consumes them to write kernel rules; packets go directly from the client Pod's node kernel (after DNAT) to the destination Pod IP.
- **"A Service is a load-balancer process you can restart."** False. There is no per-Service daemon. The closest running component is the node-level `kube-proxy` DaemonSet, and even `kube-proxy` is not in the packet path in `iptables` or `IPVS` mode.
- **"HTTP/2 or gRPC traffic is balanced per request by a ClusterIP Service."** False. `iptables` DNAT operates at Layer 4 (per TCP connection) and `conntrack` pins all packets of an established TCP connection to one Pod. Long-lived HTTP/2 or gRPC connections stay pinned to a single backend unless you add an L7 proxy (Envoy Gateway or a service mesh).
- **"EndpointSlice updates take effect instantaneously across all nodes."** False. Control-plane propagation (`kubelet` → `apiserver` → `EndpointSlice` controller → `kube-proxy` watch → `iptables-restore`) is asynchronous and takes hundreds of milliseconds to a few seconds.

## Check your understanding

<details>
<summary>1. A <code>flight</code> Pod is <code>Running</code> (<code>0/1</code> Ready) because <code>flight-db</code> is unreachable and <code>/readyz</code> returns HTTP 503. Will <code>kube-proxy</code> route new requests to that Pod?</summary>

No. The `EndpointSlice` controller still records the Pod's IP in the `EndpointSlice`, but with `conditions.ready: false`. `kube-proxy` only programs `KUBE-SEP-*` DNAT rules for endpoints where `ready` is `true`, so new connections are routed only to healthy replicas.
</details>

<details>
<summary>2. You run <code>ip addr</code> inside <code>apollo11-worker</code> and cannot find <code>flight</code>'s ClusterIP (<code>10.96.42.17</code>) on any interface. Is the cluster broken?</summary>

No. A `ClusterIP` is a virtual address that is never assigned to a network interface in `iptables` mode. It exists solely as a destination-match pattern (`-d 10.96.42.17/32`) in the `KUBE-SERVICES` `iptables` chain. (That is also why `ping 10.96.42.17` fails: `iptables` rules only match the declared TCP/UDP port, not ICMP echo requests.)
</details>

<details>
<summary>3. <code>booking</code> opens a persistent TCP connection to <code>flight</code>'s ClusterIP when <code>flight</code> has 1 replica. You scale <code>flight</code> up to 4 replicas. Why do all requests on that existing connection still hit the original Pod?</summary>

`iptables` Service load balancing happens only when a new connection enters `KUBE-SVC-*`. Once DNAT selects a Pod IP, Linux `conntrack` caches the translation for the lifetime of that TCP connection. New TCP connections will distribute across all 4 replicas; existing keep-alive connections remain pinned until closed.
</details>

<details>
<summary>4. You delete a <code>Service</code>'s Pods' labels by mistake, removing <code>app=flight</code>. What happens to the <code>Service</code> ClusterIP, the <code>EndpointSlice</code>, and the running <code>flight</code> Pods?</summary>

The running `flight` Pods keep running (though the Deployment controller immediately creates replacements because its selector also expects `app=flight`). The `Service` keeps its `ClusterIP`, but any Pod lacking `app=flight` is immediately dropped from the `EndpointSlice` and removed from `iptables` `KUBE-SVC-*` rules.
</details>

Now that you know how a `ClusterIP` maps to ready Pods in the kernel, the remaining internal question is how `booking` discovers `flight`'s `ClusterIP` by name—and why short names like `identity` stop working when Apollo splits into `apollo-airlines-apps` and `apollo-airlines-ui`. Continue to [DNS and namespaces](./dns-and-namespaces).

## References

- [Kubernetes Documentation: Service](https://kubernetes.io/docs/concepts/services-networking/service/)
- [Kubernetes Documentation: EndpointSlices](https://kubernetes.io/docs/concepts/services-networking/endpoint-slices/)
- [Kubernetes Documentation: Virtual IPs and Service Proxies](https://kubernetes.io/docs/reference/networking/virtual-ips/)
