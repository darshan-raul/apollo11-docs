---
title: "Services and readiness"
description: "How a stable Service name becomes a ready Pod: selector, EndpointSlice, readiness, port-forward access, and silent failure modes."
---

# Services and readiness

*Stage 1 · Liftoff*

:::info[What you will learn]
By the end of this chapter, you will be able to:
- Trace the separation between the **control path** (`Service` → `EndpointSlice` → `kube-proxy`) and the **data path** (caller → `ClusterIP` → kernel DNAT → Pod IP).
- Explain why `EndpointSlice` objects are routing data consumed by `kube-proxy`, not network hops that packets traverse.
- Distinguish **readiness probes** (traffic gating) from **liveness probes** (container restart) using Apollo's `booking` Deployment.
- Inspect `Service` and probe fields with `kubectl explain`, validate manifests with `--dry-run=server`, and reach Stage 1 `ClusterIP` Services from your workstation via `kubectl port-forward`.
- Diagnose and recover from silent Service failures: selector mismatches, mismatched `targetPort` values, and readiness outages.
:::

## Why Pod IPs break—and how Services decouple discovery from eligibility

In [ReplicaSets](../cluster/replicasets), you saw that Pods are disposable. When a `booking` Pod crashes, gets evicted, or is replaced during a rollout, the ReplicaSet creates a new Pod with a brand-new IP address.

In Apollo Airlines, `frontend` calls `booking` on port `8082`, `booking` calls `flight` on `8081`, `identity` on `8080`, `notification` on `8084`, and `booking-db` on `5432`. Hard-coding Pod IPs into `booking`'s environment variables fails the moment any Pod is replaced. Worse, even with a stable name, sending a passenger's reservation request to a newly started `booking` Pod before it finishes opening its PostgreSQL connection pool to `booking-db` returns `500` errors during every scale-up or deployment.

Kubernetes solves both problems by decoupling **service discovery** (`Service` + CoreDNS) from **traffic eligibility** (`readinessProbe` + `EndpointSlice`).

---

## Control path vs. data path: from readinessProbe to kernel DNAT

A Kubernetes `Service` is a declarative API object stored in etcd—not a proxy process, not a load-balancer daemon, and not a network hop. It holds three critical fields:

1. **`spec.selector`** — a label query (for example, `app: booking`) identifying which Pods belong to the backend pool.
2. **`spec.ports`** — the mapping from the virtual port callers dial (`port: 8082`) to the container listening port (`targetPort: 8082`).
3. **`spec.clusterIP`** — a stable virtual IP (VIP) allocated from the cluster's Service CIDR. No network interface or process actually binds to this IP.

Two completely separate pipelines turn that API object into working network traffic:

<ArchitectureCanvas
  title="Service Control Path vs. Data Path"
  subtitle="EndpointSlice + kube-proxy program kernel NAT rules asynchronously; every packet travels directly from caller to a Ready Pod IP."
  flow={["EndpointSlice Controller", "kube-proxy", "Kernel iptables/IPVS", "Direct Pod IP"]}
  zones={[
    {
      id: "svc-control",
      title: "Control Path (Kubernetes API & Nodes)",
      subtitle: "Populates Ready endpoints into node kernels",
      tone: "control",
      items: [
        {
          id: "ctl-svc",
          name: "Service: booking",
          badge: "ClusterIP 10.96.x.y",
          sublabel: "selector app=booking :8082",
          tone: "control",
          detail: "Stable virtual IP and selector definition stored in etcd.",
          connectsTo: ["ctl-esc"],
        },
        {
          id: "ctl-pods",
          name: "Matching Pods",
          badge: "Condition: Ready=True",
          sublabel: "app=booking",
          tone: "workload",
          detail: "Only Pods passing readinessProbe qualify for endpoint inclusion.",
          connectsTo: ["ctl-esc"],
        },
        {
          id: "ctl-esc",
          name: "EndpointSlice Controller",
          badge: "kube-controller-manager",
          sublabel: "Writes Ready Pod IPs + ports",
          tone: "control",
          detail: "Reconciles Service selector + Pod Ready condition into EndpointSlice objects.",
          connectsTo: ["ctl-kp"],
        },
        {
          id: "ctl-kp",
          name: "kube-proxy -> Netfilter",
          badge: "Every Node",
          sublabel: "iptables / IPVS DNAT rules",
          tone: "data",
          detail: "Watches EndpointSlices and reprograms kernel NAT rules on every node.",
          connectsTo: ["dp-dnat"],
        },
      ],
    },
    {
      id: "svc-data",
      title: "Data Path (Packet Flow)",
      subtitle: "Zero proxy hop in the request path",
      tone: "worker",
      items: [
        {
          id: "dp-caller",
          name: "Caller Pod",
          badge: "http://booking:8082/readyz",
          sublabel: "1. DNS query -> 2. TCP SYN",
          tone: "edge",
          detail: "Resolves booking to ClusterIP 10.96.x.y via CoreDNS, then opens TCP connection.",
          connectsTo: ["dp-dns", "dp-dnat"],
        },
        {
          id: "dp-dns",
          name: "CoreDNS",
          badge: "10.96.x.y",
          sublabel: "Returns Service ClusterIP",
          tone: "data",
          detail: "Answers booking.apollo-airlines.svc.cluster.local with the stable virtual ClusterIP.",
        },
        {
          id: "dp-dnat",
          name: "Node Kernel DNAT",
          badge: "Netfilter",
          sublabel: "Rewrites dst -> Ready Pod IP",
          tone: "control",
          detail: "Kernel immediately rewrites destination 10.96.x.y:8082 to an active Ready backend Pod IP.",
          connectsTo: ["dp-pod"],
        },
        {
          id: "dp-pod",
          name: "booking Pod",
          badge: "10.244.x.z:8082",
          sublabel: "Direct Pod delivery",
          tone: "workload",
          detail: "Handles HTTP request directly over Pod network.",
        },
      ],
    },
  ]}
/>

### Step-by-step control path

1. **Pod readiness evaluation:** On each node, the `kubelet` executes the container's `readinessProbe`. Only when the probe succeeds does the kubelet set the Pod's `Ready` condition to `True` in the API server.
2. **EndpointSlice reconciliation:** The `EndpointSlice` controller inside `kube-controller-manager` watches Services and Pods. For every Pod that matches `spec.selector` **and** has `Ready=True`, the controller writes its IP and `targetPort` into one or more `EndpointSlice` objects labeled `kubernetes.io/service-name: booking`.
3. **Node rule programming:** `kube-proxy` runs on every node, watches `EndpointSlice` objects, and translates them into kernel packet-filtering rules (`iptables` DNAT rules or `IPVS` virtual servers).

:::note[Packets never traverse an EndpointSlice]
An `EndpointSlice` is pure control-plane metadata stored in etcd. When a caller Pod sends a TCP packet to `10.96.x.y:8082`, the Linux kernel on the **caller's own node** intercepts the packet via `iptables`/`IPVS` rules programmed by `kube-proxy`, rewrites the destination IP (DNAT) to a healthy Pod IP (for example, `10.244.1.14:8082`), and routes it directly over the Pod network.
:::

### Step-by-step data path

1. A caller in namespace `apollo-airlines` resolves `booking` (expanded via `/etc/resolv.conf` search domains to `booking.apollo-airlines.svc.cluster.local`). CoreDNS returns the Service's `ClusterIP`.
2. The caller opens a TCP socket to `<ClusterIP>:8082`.
3. The local node's kernel matches the `<ClusterIP>:8082` rule, selects one ready backend Pod IP at random (with iptables) or via scheduling algorithm (with IPVS), rewrites the destination address, and tracks the connection in `conntrack` so return packets are un-NATed back to the caller.

---

## Readiness vs. liveness: gating traffic without CrashLoopBackOff

A container can be *alive* (its Go HTTP server process is running and not deadlocked) while being *unready* (its PostgreSQL database `booking-db` is restarting or its startup migration has not finished). Kubernetes separates these two questions into distinct probes:

| Probe | Endpoint in `booking` | Action on failure | Effect on `EndpointSlice` | When to use it |
|---|---|---|---|---|
| **Liveness** | `GET /healthz` | `kubelet` kills and restarts the container | Pod disappears briefly while restarting | Process is deadlocked or wedged in an unrecoverable state |
| **Readiness** | `GET /readyz` | Container **keeps running**; `Ready` becomes `False` | `EndpointSlice` controller **removes** Pod IP; `kube-proxy` removes DNAT rule | Startup warm-up, temporary downstream/DB outage, graceful drain |

If `booking-db` goes down for 15 seconds, `booking`'s `/readyz` returns HTTP `503`. The kubelet marks the Pod `NotReady`, removing it from the `booking` EndpointSlice without restarting the Go process. The moment `booking-db` recovers, `/readyz` returns `200`, the Pod re-enters the EndpointSlice, and traffic resumes cleanly. Restarting `booking` on a database hiccup would only trigger a `CrashLoopBackOff` storm.

---

## What a Service and EndpointSlice do NOT do

| Component | What it DOES | What it does NOT do |
|---|---|---|
| **`Service`** | Allocates a stable `ClusterIP`, defines `spec.selector` and `spec.ports`, and gives CoreDNS a name to resolve | Does **not** run a userspace proxy process, terminate TLS, or check application health itself |
| **CoreDNS** | Resolves `booking` / `booking.apollo-airlines.svc.cluster.local` to the Service's `ClusterIP` | Does **not** check whether any Pods match the selector (`nslookup booking` still succeeds when `ENDPOINTS` is `<unset>`) |
| **`kube-proxy`** | Programs kernel netfilter (`iptables`/`IPVS`) rules for TCP/UDP/SCTP DNAT to ready Pod IPs | Does **not** respond to ICMP `ping` packets aimed at a `ClusterIP` (no interface owns the VIP) |
| **`readinessProbe`** | Gates whether the Pod IP appears in `EndpointSlice` objects | Does **not** kill or restart the container when it fails (`livenessProbe` does that) |
| **Stage 1 `ClusterIP`** | Exposes all 10 Apollo11 services inside the cluster | Does **not** open any `NodePort` or external LoadBalancer IP (`port-forward` bridges your workstation to `ClusterIP`) |

---

## Reading `booking-svc.yaml`, probes, and schema fields

Below are the actual Stage 1 manifests for Apollo's `booking` Service and the probe section of its Deployment.

### `stages/stage1/k8s/apps/booking/booking-svc.yaml`

```yaml
apiVersion: v1
kind: Service
metadata:
  name: booking                  # Becomes DNS name: booking.apollo-airlines.svc.cluster.local
  namespace: apollo-airlines
spec:
  type: ClusterIP                # Internal virtual IP only; reachable from inside the cluster
  selector:
    app: booking                 # Must exactly match Pod template labels (case-sensitive)
  ports:
    - port: 8082                 # Port exposed on the ClusterIP (what callers dial)
      targetPort: 8082           # Port the booking container listens on (containerPort)
```

### `stages/stage1/k8s/apps/booking/booking-dep.yaml` (probes excerpt)

```yaml
          ports:
            - containerPort: 8082
          livenessProbe:
            httpGet:
              path: /healthz     # Process-alive check; does NOT depend on booking-db
              port: 8082
            initialDelaySeconds: 10
            periodSeconds: 10
          readinessProbe:
            httpGet:
              path: /readyz      # Dependency-aware check; fails if booking-db is unreachable
              port: 8082
            initialDelaySeconds: 5
            periodSeconds: 5
```

### Stage 1 is strictly `ClusterIP`—reach it with `kubectl port-forward`

Every one of the 10 Services in Stage 1 (`identity`, `flight`, `booking`, `search`, `notification`, `frontend`, `identity-db`, `flight-db`, `booking-db`, `redis`) uses `type: ClusterIP` with zero host-bound `NodePort`s. Because browsers run on your host machine rather than inside the cluster, `stages/stage1/scripts/build-images.sh` bakes `VITE_IDENTITY_URL=http://localhost:8080`, `VITE_FLIGHT_URL=http://localhost:8081`, `VITE_BOOKING_URL=http://localhost:8082`, and `VITE_SEARCH_URL=http://localhost:8083` into `apollo11/frontend:latest` so local `kubectl port-forward` tunnels connect your browser directly to each `ClusterIP` Service:

| `spec.type` | Reachable from | How it builds on `ClusterIP` | Stage in Apollo11 |
|---|---|---|---|
| `ClusterIP` (default) | Inside the cluster (or via `kubectl port-forward`) | Allocates VIP + DNS name | Stage 1 (all 10 Services) |
| `NodePort` | `<NodeIP>:30000–32767` | Allocates a `ClusterIP` **and** opens a port on every node | Stage 2 (Substage 2) |
| `LoadBalancer` | External IP (MetalLB or cloud LB) | Allocates a `NodePort` + `ClusterIP` and requests an external IP | Stage 2 (Substages 4–5) |

:::tip[Author-Before-Bootstrap practice (`learner-work/stage1/`)]
Before running `stages/stage1/scripts/apply.sh`, Apollo11 includes a guided authoring exercise in `learner-work/stage1/` where you write `booking-cm.yaml`, `booking-dep.yaml`, and a `ClusterIP` `booking-svc.yaml` yourself and validate them offline with `bash learner-work/stage1/check.sh`.
:::

### Discovering Service and probe fields from the cluster schema

Instead of memorizing YAML field names, query the cluster's live OpenAPI schema with `kubectl explain` and validate manifests server-side before applying:

```bash
# 1. Inspect Service port mapping fields (port vs targetPort)
kubectl explain service.spec.ports

# 2. Inspect readinessProbe fields inside a Deployment template
kubectl explain deployment.spec.template.spec.containers.readinessProbe

# 3. Validate booking-svc.yaml against the API server without persisting changes
kubectl apply --dry-run=server -f stages/stage1/k8s/apps/booking/booking-svc.yaml
```

Realistic output (excerpt):

```text
GROUP:
KIND:       Service
VERSION:    v1

FIELD: ports <[]ServicePort>

DESCRIPTION:
    The list of ports that are exposed by this service.

FIELDS:
  name        <string>
  nodePort    <integer>
  port        <integer> -required-
  protocol    <string>
  targetPort  <IntOrString>

service/booking configured (server dry run)
```

---

## Lab: trace EndpointSlices, break a selector silently, and reach `ClusterIP` via `port-forward`

Ensure Stage 1 is running in namespace `apollo-airlines`.

### 1. Inspect the control path, data path, and `port-forward` access

Run the four-step diagnostic sequence against `booking` (note `--rm -i` works in both interactive and non-TTY shells):

```bash
# 1. Inspect the Service selector and ClusterIP
kubectl get svc booking -n apollo-airlines -o wide

# 2. Verify matching Pods are Ready (1/1)
kubectl get pods -n apollo-airlines -l app=booking -o wide

# 3. Inspect the EndpointSlice published by the controller
kubectl get endpointslices -n apollo-airlines -l kubernetes.io/service-name=booking

# 4. Exercise the live data path from an ephemeral curl Pod
kubectl run probe-client --rm -i --restart=Never -n apollo-airlines \
  --image=curlimages/curl:8.7.1 -- curl -i http://booking:8082/readyz
```

Expected output (Pod suffixes, ClusterIP, and Pod IPs vary per run):

```text
NAME      TYPE        CLUSTER-IP      EXTERNAL-IP   PORT(S)    AGE   SELECTOR
booking   ClusterIP   10.96.142.87    <none>        8082/TCP   12m   app=booking

NAME                       READY   STATUS    RESTARTS   AGE   IP            NODE
booking-6d8f7b9c4d-9k2px   1/1     Running   0          12m   10.244.1.14   apollo11-worker
booking-6d8f7b9c4d-v7tlm   1/1     Running   0          12m   10.244.2.19   apollo11-worker2

NAME            ADDRESSTYPE   PORTS   ENDPOINTS                   AGE
booking-x4p9q   IPv4          8082    10.244.1.14,10.244.2.19     12m

HTTP/1.1 200 OK
Content-Type: application/json; charset=utf-8
{"status":"ready","service":"booking"}
```

To verify workstation access to the same `ClusterIP` Service without exposing a `NodePort`, open a temporary `kubectl port-forward` tunnel:

```bash
kubectl port-forward -n apollo-airlines svc/booking 8082:8082 >/tmp/pf-booking.log 2>&1 &
PF_BK=$!
sleep 2
curl --fail http://127.0.0.1:8082/readyz
kill "$PF_BK"
```

### 2. Break: trigger a silent selector mismatch

Patch the `booking` Service selector to a typo (`app: boking`):

```bash
kubectl patch svc booking -n apollo-airlines \
  -p '{"spec":{"selector":{"app":"boking"}}}'
```

Inspect the result:

```bash
kubectl get endpointslices -n apollo-airlines -l kubernetes.io/service-name=booking
kubectl get events -n apollo-airlines --field-selector involvedObject.name=booking
```

Expected output:

```text
NAME            ADDRESSTYPE   PORTS   ENDPOINTS   AGE
booking-x4p9q   IPv4          8082    <unset>     14m

No resources found in apollo-airlines namespace.
```

Observe two critical facts:
1. **Zero events are emitted.** The API server treats `app: boking` as a valid selector waiting for future Pods.
2. **DNS still resolves `booking` to `10.96.142.87`**, but `curl http://booking:8082/readyz` immediately fails with `Connection refused` because `kube-proxy` has no backend Pod IPs to DNAT to.

### 3. Recover and prove behavior

Restore the selector and verify both the EndpointSlice and the HTTP `200` response:

```bash
kubectl patch svc booking -n apollo-airlines \
  -p '{"spec":{"selector":{"app":"booking"}}}'

kubectl get endpointslices -n apollo-airlines -l kubernetes.io/service-name=booking

kubectl run probe-client --rm -i --restart=Never -n apollo-airlines \
  --image=curlimages/curl:8.7.1 -- curl -s -o /dev/null -w "%{http_code}\n" http://booking:8082/readyz
```

Expected output:

```text
NAME            ADDRESSTYPE   PORTS   ENDPOINTS                   AGE
booking-x4p9q   IPv4          8082    10.244.1.14,10.244.2.19     15m
200
```

---

## Diagnosing silent Service failures

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| DNS resolves, but `curl` gets `Connection refused` or hangs | Service selector matches zero Pods (`ENDPOINTS: <unset>`) | `kubectl get endpointslices -n apollo-airlines -l kubernetes.io/service-name=booking` | Align `Service.spec.selector` with `Deployment.spec.template.metadata.labels` |
| Pods are `Running` (`0/1`), `ENDPOINTS` is `<unset>` | Readiness probe (`/readyz`) is failing | `kubectl describe pod -n apollo-airlines -l app=booking` (check `Events` for `Unhealthy`) | Fix downstream dependency (`booking-db`) or wrong probe path/port |
| `ENDPOINTS` has Pod IPs, but `curl` gets `Connection refused` | `Service.spec.targetPort` does not match the port the process actually binds | `kubectl get svc booking -n apollo-airlines -o yaml` and check app `PORT` env var | Match `targetPort` to the container's listening port (`8082`) |
| Brief `502`/`Connection reset` spikes during fast rollouts | **Propagation delay:** Pod terminates before every node's `kube-proxy` removes its IP from kernel rules | `kubectl get events -n apollo-airlines --sort-by=.lastTimestamp` | Add a `preStop` sleep hook so the Pod drains after EndpointSlice removal propagates (covered in Stage 4's [Termination and draining](../reliability/termination-and-draining)) |

---

## Check your understanding

<details>
<summary>1. <code>search</code> calls <code>http://flight:8081/api/flights</code> and gets <code>Connection refused</code>, even though <code>nslookup flight</code> returns <code>10.96.44.12</code> and both <code>flight</code> Pods are <code>Running</code> (<code>1/1</code>). What are the two most likely causes?</summary>

1. **Selector mismatch:** `Service/flight` has a `spec.selector` that does not match the `flight` Pods' labels, leaving the `EndpointSlice` empty.
2. **Wrong `targetPort`:** The `EndpointSlice` contains the Pod IPs, but `Service.spec.ports[].targetPort` points to a port the `flight` Go binary is not listening on (for example, `8080` instead of `8081`).

Checking `kubectl get endpointslices -n apollo-airlines -l kubernetes.io/service-name=flight` immediately distinguishes the two: `<unset>` proves cause #1; populated IPs with the wrong port proves cause #2.
</details>

<details>
<summary>2. During a transient 20-second restart of <code>booking-db</code>, <code>booking</code>'s <code>/readyz</code> returns HTTP 503 while <code>/healthz</code> returns HTTP 200. What happens to the <code>booking</code> Pods and to incoming traffic?</summary>

The kubelet marks the `booking` Pods `Ready=False`, and the `EndpointSlice` controller removes their IPs from `EndpointSlice/booking-*`. The `booking` containers are **not** restarted because `/healthz` (liveness) still succeeds. Once `booking-db` recovers, `/readyz` returns `200`, the kubelet flips `Ready=True`, and the IPs are added back automatically.
</details>

<details>
<summary>3. Why does Apollo's <code>booking</code> Deployment put database connectivity checks in <code>/readyz</code> rather than <code>/healthz</code>?</summary>

If `livenessProbe` checked `booking-db`, a database outage would cause the kubelet to repeatedly kill and restart every `booking` Pod (`CrashLoopBackOff`). Restarting `booking` cannot fix `booking-db`; it only adds CPU/API-server churn and delays recovery once the database returns.
</details>

<details>
<summary>4. Can you <code>ping</code> a ClusterIP like <code>10.96.142.87</code> from inside a Pod to verify the Service works?</summary>

No. A `ClusterIP` is a virtual IP implemented by TCP/UDP DNAT rules in `iptables`/`IPVS`—no network interface owns that address, so ICMP echo requests (`ping`) are not answered by `kube-proxy` rules. Test Services with the actual protocol and port (for example, `curl http://booking:8082/readyz`).
</details>

---

## Where this leads

Now that `booking` has a stable DNS name and readiness-gated endpoints, it still needs runtime settings (`FLIGHT_SERVICE_URL`, `POSTGRES_PASSWORD`, `JWT_SECRET`) and a Kubernetes API identity without baking any of them into its container image. Next: [ConfigMaps and Secrets](./configmaps-and-secrets).

To go deeper into `kube-proxy` modes and multi-namespace DNS later in the curriculum, see Stage 2's [Service control and data paths](../networking/service-control-and-data-paths) and Stage 4's [Probes](../reliability/probes).

### Official references
- [Kubernetes Documentation: Service](https://kubernetes.io/docs/concepts/services-networking/service/)
- [Kubernetes Documentation: EndpointSlices](https://kubernetes.io/docs/concepts/services-networking/endpoint-slices/)
- [Kubernetes Documentation: Configure Liveness, Readiness and Startup Probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)
