---
title: "NodePort and host port mapping"
description: "How NodePort builds on ClusterIP, how kind maps localhost:30080-30084 through control-plane extraPortMappings to kube-proxy, and why NodePort stops at Layer 4."
---

# NodePort and host port mapping

*Stage 2 · Guidance*

:::info[What you will learn]
- Why `ClusterIP` (`10.96.0.0/16`) and Pod IPs (`10.244.0.0/16`) cannot accept connections from outside the cluster, and how `type: NodePort` builds as a strict superset of `ClusterIP`.
- How a request to `localhost:30082` in Apollo's `kind` cluster traverses two separate forwarding layers: Docker `extraPortMappings` on `apollo11-control-plane` and `kube-proxy` `KUBE-NODEPORTS` `iptables` chains.
- How `port`, `targetPort`, and `nodePort` map across internal callers, node interfaces, and container listeners, and how `externalTrafficPolicy: Cluster` differs from `Local`.
- How to inspect `service.spec` with `kubectl explain` and isolate Hop 1 (Docker boundary) vs. Hop 2 (`kube-proxy` / `targetPort` boundary) failures.
:::

## Why ClusterIP cannot accept external traffic

In Stage 2 Substage 1, every Apollo Airlines `Service` uses `type: ClusterIP` (see [Service control path and packet path](./service-control-and-data-paths) and [DNS and namespaces](./dns-and-namespaces)). Two network boundaries keep your laptop's browser and `curl` outside that setup:

- `ClusterIP` addresses (`10.96.0.0/16`) are virtual destination patterns inside `kube-proxy` `iptables` rules on the cluster nodes—no network interface holds them, and your host OS has no route to `10.96.0.0/16`.
- Pod IPs (`10.244.0.0/16`) are routed only between cluster nodes by `kindnet` across the `kind` Docker bridge (`172.18.0.0/16`).

Stage 2 Substage 2 (`stages/stage2/k8s/substages/02-nodeport/`) introduces `type: NodePort` as the first mechanism for external reachability. Rather than replacing `ClusterIP`, a `NodePort` Service creates everything a `ClusterIP` Service creates and adds one port from the cluster's NodePort range (`30000`–`32767` by default) on **every node** in the cluster (`apollo11-control-plane`, `apollo11-worker`, and `apollo11-worker2`).

## The two-hop kind path: Docker extraPortMappings and KUBE-NODEPORTS

In `kind`, Kubernetes nodes are Docker containers attached to the `kind` bridge network (`172.18.0.0/16`). Reaching `booking` from your laptop via `http://localhost:30082/healthz` therefore crosses **two independent forwarding layers**:

1. **Hop 1 — Docker port publishing (`extraPortMappings`):** `stages/ignition/kind-config.yaml` binds ports `30080`–`30084` and `30443` on your host interface to the same ports on the `apollo11-control-plane` container only (`apollo11-worker` and `apollo11-worker2` publish no host ports). If a port is missing from `extraPortMappings`, `localhost:<nodePort>` refuses connections immediately at the Docker layer.
2. **Hop 2 — `kube-proxy` (`KUBE-NODEPORTS`):** When Docker delivers the packet to `apollo11-control-plane:30082`, Linux `netfilter` sends it through `KUBE-NODEPORTS` → `KUBE-SVC-*` → `KUBE-SEP-*`. `kube-proxy` selects a ready `booking` Pod IP from the `EndpointSlice` and rewrites the destination to `<PodIP>:8082` across the `172.18.0.0/16` Docker bridge—even when `booking` runs on `apollo11-worker` or `apollo11-worker2`.

<FlowStepper
  title="NodePort Two-Hop Path on kind: Laptop -> Control Plane -> Worker Pod"
  subtitle="kind forwards localhost:30082 only into apollo11-control-plane, where kube-proxy iptables SNATs and DNATs traffic to a worker Pod."
  viewBox="0 0 760 210"
  nodes={[
    {id: "laptop", label: "Laptop curl / browser", sublabel: "localhost:30082", x: 105, y: 105, width: 165, height: 64, tone: "edge"},
    {id: "cp", label: "apollo11-control-plane", sublabel: ":30082 KUBE-NODEPORTS", x: 380, y: 105, width: 190, height: 68, tone: "control"},
    {id: "worker", label: "apollo11-worker / worker2", sublabel: "booking Pod (10.244.1.9:8082)", x: 650, y: 105, width: 175, height: 64, tone: "workload"},
  ]}
  edges={[
    {id: "e-hop1", from: "laptop", to: "cp", label: "Hop 1: extraPortMappings", tone: "edge"},
    {id: "e-hop2", from: "cp", to: "worker", label: "Hop 2: SNAT + DNAT (172.18.0.0/16)", tone: "control"},
  ]}
  steps={[
    {
      title: "1. Request leaves laptop to localhost:30082",
      badge: "Host listener",
      description: "Docker binds localhost:30082 on your machine via extraPortMappings in kind-config.yaml.",
      activeNodes: ["laptop"],
      activeEdges: [],
    },
    {
      title: "2. Hop 1 lands on apollo11-control-plane:30082",
      badge: "KUBE-NODEPORTS",
      description: "Control-plane receives the packet even though zero booking Pods run on control-plane; kube-proxy's KUBE-NODEPORTS -> KUBE-SVC-* chain picks a worker Pod.",
      activeNodes: ["laptop", "cp"],
      activeEdges: ["e-hop1"],
    },
    {
      title: "3. Hop 2 crosses Docker bridge with SNAT + DNAT to Pod",
      badge: "SNAT + DNAT",
      description: "iptables SNATs (masquerades) the source to control-plane so the reply returns asymmetrically cleanly, and DNATs dst to booking Pod 10.244.1.9:8082 on worker/worker2.",
      activeNodes: ["cp", "worker"],
      activeEdges: ["e-hop2"],
    },
  ]}
/>

Every `NodePort` Service declares three distinct port numbers:

| Field | Example (`booking`) | Scope and role |
|---|---|---|
| `nodePort` | `30082` | TCP/UDP port opened by `kube-proxy` on every cluster node (`30000`–`32767`). |
| `port` | `8082` | Port exposed on the internal `ClusterIP` (`booking.apollo-airlines-apps.svc.cluster.local:8082`). |
| `targetPort` | `8082` | Port the application process actually binds (`listen()`) inside the Pod's container. |

### `externalTrafficPolicy: Cluster` vs. `Local`

`service.spec.externalTrafficPolicy` controls how `kube-proxy` handles packets arriving on a node's `nodePort`:

- **`Cluster` (default):** Any node receiving traffic on `30082` can forward it to a ready `booking` Pod on any other node. To force the reply packet back through the entry node (`apollo11-control-plane`) so `conntrack` can un-DNAT it for the laptop, `kube-proxy` applies **SNAT (`MASQUERADE`)**, replacing the client's IP with the entry node's IP (`172.18.0.2`). Application logs lose the original client IP.
- **`Local`:** `kube-proxy` only routes `nodePort` traffic to ready Pods running on **that same node** and skips SNAT, preserving the client IP. On `kind`, where `extraPortMappings` lands exclusively on `apollo11-control-plane` (which carries a `NoSchedule` taint so app Pods schedule on workers), setting `externalTrafficPolicy: Local` on an app Service causes `localhost:30082` to drop connections.

### What NodePort does NOT do

`NodePort` is a raw Layer 4 port-forwarding primitive. Do not expect it to solve Layer 7 or edge-IP concerns:

| Capability | What NodePort does NOT do | Layer that handles it |
|---|---|---|
| **Standard web ports (`80`/`443`)** | Does not bind ports below `30000` (default range `30000`–`32767`). | `LoadBalancer` ([MetalLB](./metallb-and-loadbalancer)) |
| **Host or URL path routing** | Does not inspect HTTP `Host` headers or `/api/...` paths; forwards raw TCP/UDP bytes. | [Ingress and TLS](./ingress-and-tls) or [Gateway API](./gateway-api) |
| **TLS termination** | Does not hold X.509 certificates or decrypt HTTPS traffic. | Edge proxy (`Traefik` / `Envoy Gateway`) |
| **Host port publishing in `kind`** | Does not open ports on `localhost` by itself; Docker `extraPortMappings` controls host exposure. | `stages/ignition/kind-config.yaml` |
| **Dedicated per-Service IP** | Does not allocate a separate external IP per Service; shares node IPs. | `type: LoadBalancer` (MetalLB / cloud NLB) |

## Reading kind-config.yaml and nodeport-services.yaml

In `kind`, host port forwarding is fixed at cluster creation time in `stages/ignition/kind-config.yaml:19-38`:

```yaml
# stages/ignition/kind-config.yaml (lines 19-38)
    extraPortMappings:
      - containerPort: 30080
        hostPort: 30080
        protocol: TCP
      - containerPort: 30081
        hostPort: 30081
        protocol: TCP
      - containerPort: 30082
        hostPort: 30082
        protocol: TCP
      - containerPort: 30083
        hostPort: 30083
        protocol: TCP
      - containerPort: 30084
        hostPort: 30084
        protocol: TCP
      # Stage 2 (Traefik) NodePort — used by sets 2 and 3.
      - containerPort: 30443
        hostPort: 30443
        protocol: TCP
```

Substage 2 applies `stages/stage2/k8s/substages/02-nodeport/nodeport-services.yaml`, which upgrades five `ClusterIP` Services (`frontend` in `apollo-airlines-ui`, and `flight`, `booking`, `identity`, `search` in `apollo-airlines-apps`) to `type: NodePort` matching those five `30080`–`30084` mappings:

```yaml
# stages/stage2/k8s/substages/02-nodeport/nodeport-services.yaml
apiVersion: v1
kind: Service
metadata:
  name: frontend
  namespace: apollo-airlines-ui
spec:
  type: NodePort
  selector:
    app: frontend
  ports:
    - port: 3000
      targetPort: 3000
      nodePort: 30080
---
apiVersion: v1
kind: Service
metadata:
  name: flight
  namespace: apollo-airlines-apps
spec:
  type: NodePort
  selector:
    app: flight
  ports:
    - port: 8081
      targetPort: 8081
      nodePort: 30081
---
apiVersion: v1
kind: Service
metadata:
  name: booking
  namespace: apollo-airlines-apps
spec:
  type: NodePort
  selector:
    app: booking
  ports:
    - port: 8082
      targetPort: 8082
      nodePort: 30082
---
apiVersion: v1
kind: Service
metadata:
  name: identity
  namespace: apollo-airlines-apps
spec:
  type: NodePort
  selector:
    app: identity
  ports:
    - port: 8080
      targetPort: 8080
      nodePort: 30083
---
apiVersion: v1
kind: Service
metadata:
  name: search
  namespace: apollo-airlines-apps
spec:
  type: NodePort
  selector:
    app: search
  ports:
    - port: 8083
      targetPort: 8083
      nodePort: 30084
```

Notice `notification` (`8084`) stays `ClusterIP`—no `extraPortMappings` entry exists for it, and only the control-plane/worker nodes talk to it internally. To inspect the authoritative field constraints directly from your cluster's OpenAPI schema:

```bash
kubectl explain service.spec
kubectl explain service.spec.ports
kubectl explain service.spec.externalTrafficPolicy
```

`kubectl explain service.spec.ports` confirms that `nodePort` is optional on `type: NodePort` (if omitted, `kube-apiserver` allocates a free port from `30000`–`32767` automatically), whereas `port` is required and `targetPort` defaults to `port` if omitted.

## Lab: expose an unmapped NodePort and break targetPort

Deploy Stage 2 Substage 2 (or run `./stages/stage2/scripts/apply.sh --substage 2 --skip-build` if images are already built with `--scheme http`):

```bash
./stages/stage2/scripts/apply.sh --substage 2 --skip-build
```

### 1. Inspect Docker host bindings and NodePort rules

Inspect Hop 1 (Docker container port bindings), Hop 2 (`Service` objects + `KUBE-NODEPORTS` `iptables` rules), and live HTTP reachability:

```bash
docker ps --filter name=apollo11 --format 'table {{.Names}}\t{{.Ports}}'
kubectl get svc -n apollo-airlines-apps
kubectl get svc -n apollo-airlines-ui
docker exec apollo11-control-plane iptables-save -t nat | grep KUBE-NODEPORTS
curl -s http://localhost:30082/healthz
```

Expected output (ClusterIPs and `KUBE-SVC-*` hashes vary per cluster):

```text
NAMES                    PORTS
apollo11-control-plane   127.0.0.1:6443->6443/tcp, 0.0.0.0:30080-30084->30080-30084/tcp, 0.0.0.0:30443->30443/tcp
apollo11-worker
apollo11-worker2

NAME           TYPE        CLUSTER-IP      EXTERNAL-IP   PORT(S)          AGE
booking        NodePort    10.96.142.19    <none>        8082:30082/TCP   4m
booking-db     ClusterIP   10.96.88.14     <none>        5432/TCP         4m
flight         NodePort    10.96.191.77    <none>        8081:30081/TCP   4m
flight-db      ClusterIP   10.96.12.203    <none>        5432/TCP         4m
identity       NodePort    10.96.204.51    <none>        8080:30083/TCP   4m
identity-db    ClusterIP   10.96.71.95     <none>        5432/TCP         4m
notification   ClusterIP   10.96.33.118    <none>        8084/TCP         4m
redis          ClusterIP   10.96.59.102    <none>        6379/TCP         4m
search         NodePort    10.96.215.14    <none>        8083:30084/TCP   4m

NAME       TYPE       CLUSTER-IP     EXTERNAL-IP   PORT(S)          AGE
frontend   NodePort   10.96.64.210   <none>        3000:30080/TCP   4m

:KUBE-NODEPORTS - [0:0]
-A KUBE-NODEPORTS -p tcp -m comment --comment "apollo-airlines-ui/frontend" -m tcp --dport 30080 -j KUBE-SVC-4Q8M2R7P9W1Z5N3X
-A KUBE-NODEPORTS -p tcp -m comment --comment "apollo-airlines-apps/flight" -m tcp --dport 30081 -j KUBE-SVC-7B4M2Q9X3K5P1R8T
-A KUBE-NODEPORTS -p tcp -m comment --comment "apollo-airlines-apps/booking" -m tcp --dport 30082 -j KUBE-SVC-9K3L6V2C8M4D1F7Y
-A KUBE-NODEPORTS -p tcp -m comment --comment "apollo-airlines-apps/identity" -m tcp --dport 30083 -j KUBE-SVC-2R5T8W1P4N6X9Z3Q
-A KUBE-NODEPORTS -p tcp -m comment --comment "apollo-airlines-apps/search" -m tcp --dport 30084 -j KUBE-SVC-6H1J4K7M2P5Q8S9V

{"status":"ok"}
```

Notice that `apollo11-worker` and `apollo11-worker2` show empty `PORTS` in `docker ps`, while `apollo11-control-plane` carries `KUBE-NODEPORTS` rules for all five NodePorts even though the application Pods run on the workers.

### 2. Break A: unmapped NodePort `30099` (Hop 1 Docker boundary)

Create a temporary `NodePort` Service targeting `booking` on port `30099`—valid in Kubernetes (`30000`–`32767`), but absent from `kind-config.yaml`:

```bash
kubectl apply -f - <<'EOF'
apiVersion: v1
kind: Service
metadata:
  name: booking-unmapped-test
  namespace: apollo-airlines-apps
spec:
  type: NodePort
  selector:
    app: booking
  ports:
    - port: 8082
      targetPort: 8082
      nodePort: 30099
EOF

curl -sS --max-time 3 http://localhost:30099/healthz
docker exec apollo11-control-plane curl -sS http://127.0.0.1:30099/healthz
```

Expected output:

```text
curl: (7) Failed to connect to localhost port 30099 after 1 ms: Couldn't connect to server

{"status":"ok"}
```

Hop 2 (`kube-proxy` on `apollo11-control-plane`) opened `30099` and routed to `booking` on a worker node, while Hop 1 (Docker `extraPortMappings`) refused `localhost:30099`. Clean up the test Service:

```bash
kubectl delete svc booking-unmapped-test -n apollo-airlines-apps
```

### 3. Break B: `targetPort` mismatch on `identity:30083` (Hop 2 `kube-proxy` boundary)

*Source: `stages/stage2/k8s/substages/02-nodeport/README.md`*

Patch `identity` so its `targetPort` points to an unopened container port (`9999`), leaving `nodePort: 30083` and the running `identity` Pods untouched:

```bash
kubectl patch svc identity -n apollo-airlines-apps --type='json' \
  -p='[{"op": "replace", "path": "/spec/ports/0/targetPort", "value": 9999}]'

curl -sS --connect-timeout 2 http://localhost:30083/healthz
kubectl get endpointslices -n apollo-airlines-apps -l kubernetes.io/service-name=identity
```

Expected output:

```text
curl: (7) Failed to connect to localhost port 30083 after 2 ms: Couldn't connect to server
NAME             ADDRESSTYPE   PORTS   ENDPOINTS               AGE
identity-7p4x2   IPv4          9999    10.244.1.14,10.244.2.9  6m
```

Hop 1 delivered the packet to `apollo11-control-plane:30083`, and `kube-proxy` DNATed it to `<PodIP>:9999` (as shown in the `EndpointSlice` `PORTS` column), where the `identity` process (`uvicorn` on `8080`) is not listening—producing a TCP `RST` (`Connection refused`).

### 4. Recover and prove both ports respond

Restore `targetPort` to `8080` and verify both `identity` (`30083`) and `booking` (`30082`) respond with HTTP 200:

```bash
kubectl patch svc identity -n apollo-airlines-apps --type='json' \
  -p='[{"op": "replace", "path": "/spec/ports/0/targetPort", "value": 8080}]'

curl -s http://localhost:30083/healthz
curl -s http://localhost:30082/healthz
```

Expected output:

```text
{"status":"ok"}
{"status":"ok"}
```

:::note[Why the browser UI still does not work in Substage 2]
`stages/stage2/scripts/build-images.sh` bakes `http://identity.apollo.local`, `http://flight.apollo.local`, `http://booking.apollo.local`, and `http://search.apollo.local` (portless standard HTTP URLs) into the `frontend` NGINX bundle. Until an L7 proxy on port 80/443 routes those hostnames (Substages 3–5), test Substage 2 endpoints via `curl` against `localhost:30080`–`30084`.
:::

## Diagnosing NodePort failures

| Symptom | Layer | Diagnostic command | Fix |
|---|---|---|---|
| `localhost:<port>` returns `Connection refused`, while `docker exec apollo11-control-plane curl 127.0.0.1:<port>` succeeds | Hop 1 (Docker `extraPortMappings`) | `docker ps --filter name=apollo11 --format '{{.Names}} {{.Ports}}'` | Use a mapped port (`30080`–`30084`, `30443`) or recreate the `kind` cluster with the new port mapping. |
| Both `localhost:<port>` and node-local `curl 127.0.0.1:<port>` return `Connection refused` | Hop 2 (`targetPort` mismatch or 0 ready endpoints) | `kubectl get endpointslice -n <ns> -l kubernetes.io/service-name=<svc>` and `kubectl get svc <svc> -n <ns> -o yaml` | Align `spec.ports[].targetPort` with the container's listening port, or fix Pod `/readyz` readiness. |
| `kubectl apply` rejects Service with `provided port is already allocated` | API validation conflict | `kubectl get svc -A -o custom-columns='NS:.metadata.namespace,SVC:.metadata.name,NODEPORT:.spec.ports[*].nodePort'` | Pick an unused port in `30000`–`32767` (Stage 2 `apply.sh` clears Substage 2 NodePorts automatically when moving to Substage 3+). |
| `externalTrafficPolicy: Local` drops all `localhost:<port>` traffic in `kind` | Node placement vs. CP-only `extraPortMappings` | `kubectl get pods -n <ns> -o wide` | Use `externalTrafficPolicy: Cluster` on `kind` when traffic enters only via `control-plane`, or run the ingress proxy on `control-plane` (Substage 3). |

## Common misconceptions

- **"Creating a `NodePort` Service automatically opens that port on my laptop."** False in `kind`. `NodePort` instructs `kube-proxy` to open the port on the cluster node containers; Docker `extraPortMappings` determines which ports are published to `localhost`.
- **"Adding a new `NodePort` Service on `30085` works without touching the cluster."** False in `kind`. `extraPortMappings` is applied only when `kind create cluster` starts the Docker container; exposing a new host port requires recreating the cluster or moving to an L7 proxy on an already-mapped port (`30080`/`30443`) or MetalLB (`LoadBalancer`).
- **"`port` and `targetPort` must be the same number."** False. `port` is the virtual `ClusterIP` port, `targetPort` is the container's listening port, and `nodePort` is the external node port. For example, Substage 3's Traefik Service maps `port: 443` → `targetPort: 8443` → `nodePort: 30443`.
- **"`NodePort` gives each service a dedicated external IP or hostname routing."** False. `NodePort` binds a TCP/UDP port on all node IPs and cannot route by HTTP `Host` header or terminate TLS.

## Check your understanding

<details>
<summary>1. In Apollo's <code>kind</code> cluster, <code>booking</code> runs on <code>apollo11-worker2</code>, yet <code>curl http://localhost:30082/healthz</code> enters <code>apollo11-control-plane</code> first and still succeeds. Why?</summary>

`kube-proxy` writes `KUBE-NODEPORTS` `iptables` rules on **every** node, including `apollo11-control-plane`. When Docker delivers `localhost:30082` to `apollo11-control-plane:30082`, the control-plane's `netfilter` rules apply SNAT (`MASQUERADE`) and DNAT across the `172.18.0.0/16` Docker bridge to the ready `booking` Pod IP on `apollo11-worker2`.
</details>

<details>
<summary>2. You patch <code>identity</code>'s <code>targetPort</code> to <code>9999</code> while <code>identity</code> Pods stay <code>1/1 Running</code>. What does <code>kubectl get endpointslice</code> show, and why does <code>curl</code> fail immediately instead of timing out?</summary>

The `EndpointSlice` still lists the Pod IPs as `ready: true`, but with port `9999`. `kube-proxy` DNATs incoming traffic to `<PodIP>:9999`, where the Pod's kernel TCP stack sees no listening socket and immediately returns a TCP `RST` (`Connection refused`), rather than timing out.
</details>

<details>
<summary>3. Why does <code>stages/stage2/scripts/apply.sh</code> remove <code>nodePort: 30080</code> from <code>frontend</code> before applying Substage 3 (Traefik)?</summary>

In Substage 3, Traefik's `NodePort` Service claims `nodePort: 30080` for plain HTTP (`web`) and `30443` for HTTPS (`websecure`). If `frontend` still held `30080`, `kube-apiserver` would reject Traefik's Service with a port-allocation conflict.
</details>

For single-entry hostname routing and TLS termination on top of `NodePort`, continue to [Ingress and TLS](./ingress-and-tls) (Substage 3) or [LoadBalancer Services and MetalLB](./metallb-and-loadbalancer) (Substage 4).

## References

- [Kubernetes Documentation: Service (`type: NodePort`)](https://kubernetes.io/docs/concepts/services-networking/service/#type-nodeport)
- [Kubernetes Documentation: Source IP for Services (`externalTrafficPolicy`)](https://kubernetes.io/docs/tutorials/services/source-ip/#source-ip-for-services-with-type-nodeport)
- [kind Documentation: Extra Port Mappings](https://kind.sigs.k8s.io/docs/user/configuration/#extra-port-mappings)
- [Stage 2 Walkthrough](../../stage-2)
