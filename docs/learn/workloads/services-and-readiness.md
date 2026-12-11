---
title: "Services and readiness"
description: "Deploy Stage 1, inspect stable ClusterIP Services and EndpointSlices, and prove how readiness gating and selector mismatches behave."
---

# Services and readiness

*Stage 1 · Liftoff*

:::info[What you will build and learn]
- Deploy Apollo Airlines (`stages/stage1`) onto `kind-apollo11` so every Stage 1 chapter runs live.
- Understand why `Deployment`s alone aren't enough—and how a **`ClusterIP` `Service`** gives changing Pods one stable IP and DNS name.
- Inspect `EndpointSlice`s to verify that a Service sends traffic **only to Ready Pods**.
- Create a broken selector test to see why Kubernetes accepts typos silently (`<unset>` endpoints).
- Make `booking` unready by removing a dependency, and read the evidence on every rung.
:::

In Ignition's [Deployments](../cluster/deployments) chapter, a `Deployment` replaced deleted Pods automatically—but every replacement Pod got a **brand-new IP address**. If `booking` hardcoded `flight`'s Pod IP, every restart or rollout would break reservations. A **Kubernetes `Service`** puts one stable virtual IP and DNS name (`flight`, `booking-db`) in front of matching Pods and keeps an `EndpointSlice` list updated with only **Ready** Pod IPs.

## Step 1: Deploy Stage 1 onto `kind-apollo11`

:::note[From 1 bare Pod to 10 services]
`stages/stage1/scripts/apply.sh` builds all 6 Apollo images locally, loads them into `kind`, and applies all 42 resources across 6 dependency phases (`ConfigMap`/`Secret`/`ServiceAccount`s → databases → `init-*-db` Jobs → app `Deployment`s & `ClusterIP` `Service`s). If you prefer to read a service manifest end-to-end or author your own `booking` manifests in `learner-work/stage1/` first, start with [Step 1 of the Stage 1 walkthrough](../../stage-1#step-1-read-one-service-end-to-end-before-applying-anything) and [Practice before bootstrapping](../../stage-1#practice-before-bootstrapping-learner-workstage1).
:::

If you haven't deployed Stage 1 yet, run `apply.sh` from the `Apollo11` repo root (and clean up Ignition's bare `apollo-shell` Pod if it's still sitting around):

```bash
kubectl delete pod apollo-shell --ignore-not-found
bash stages/stage1/scripts/apply.sh
kubectl get svc,pods -n apollo-airlines
```

All 10 Deployments and 10 `ClusterIP` Services are now live in `namespace/apollo-airlines`. You are deploying before reading how every piece works on purpose: the next chapters inspect this running stack one object type at a time, and the [Stage 1 walkthrough](../../stage-1) explains the full apply order. Re-running `apply.sh` later is safe; it only changes what differs.

<FlowStepper
  title="How a ClusterIP Service, its EndpointSlice and readiness route traffic"
  subtitle="booking dials one fixed name. The EndpointSlice tracks which flight Pods match and which are ready; kube-proxy sends traffic only to ready=true endpoints."
  viewBox="0 0 860 260"
  nodes={[
    {id: "caller", label: "booking", sublabel: "dials flight:8081", x: 20, y: 30, width: 150, height: 60, tone: "workload"},
    {id: "svc", label: "Service/flight", sublabel: "app=flight", x: 240, y: 30, width: 150, height: 60, tone: "edge"},
    {id: "eps", label: "EndpointSlice", sublabel: "IPs + ready flag", x: 460, y: 30, width: 150, height: 60, tone: "control"},
    {id: "pods", label: "flight Pods", sublabel: "app=flight", x: 680, y: 30, width: 150, height: 60, tone: "data"},
    {id: "own", label: "booking endpoints", sublabel: "ready=false", x: 20, y: 180, width: 150, height: 60, tone: "danger"}
  ]}
  edges={[
    {id: "e1", from: "caller", to: "svc", label: "DNS", tone: "workload"},
    {id: "e2", from: "svc", to: "eps", label: "selector", tone: "edge"},
    {id: "e3", from: "eps", to: "pods", label: "ready", tone: "data"},
    {id: "e4", from: "caller", to: "own", label: "/readyz 503", tone: "danger"}
  ]}
  steps={[
    {
      title: "1. Healthy: Service name → ready flight endpoints",
      badge: "Normal traffic",
      description: "booking resolves flight to a fixed 10.96.x.x ClusterIP. The EndpointSlice lists both flight Pod IPs with ready=true, so kube-proxy spreads requests across them.",
      activeNodes: ["caller", "svc", "eps", "pods"],
      activeEdges: ["e1", "e2", "e3"]
    },
    {
      title: "2. Selector typo: apply succeeds, the EndpointSlice stays empty",
      badge: "Silent failure",
      description: "If Service/flight selected app: flight-typo, no Pod would match. The Service is created without any warning and has zero endpoints, so callers get Connection refused while every flight Pod is 1/1 Running. Step 3 below proves this with a scratch Service.",
      activeNodes: ["svc", "eps"],
      activeEdges: ["e2"]
    },
    {
      title: "3. flight scaled to 0: the flight EndpointSlice empties",
      badge: "Cause",
      description: "With no flight Pods, the EndpointSlice has nothing to list. Calls from booking to http://flight:8081 are refused.",
      activeNodes: ["svc", "eps", "pods"],
      activeEdges: ["e2", "e3"]
    },
    {
      title: "4. booking's own readiness fails, so booking leaves its own Service",
      badge: "Symptom one hop away",
      description: "booking's /readyz calls flight, gets an error and returns 503. The kubelet marks booking 0/1 and its EndpointSlice flips to ready=false. RESTARTS stays 0: readiness removes traffic, it never restarts the container. Step 4 below reproduces this.",
      activeNodes: ["caller", "own"],
      activeEdges: ["e4"]
    }
  ]}
/>

## Step 2: Inspect `Service/booking` and its `EndpointSlice`

Here is `stages/stage1/k8s/apps/booking/booking-svc.yaml`:

```yaml
apiVersion: v1
kind: Service
metadata:
  name: booking
  namespace: apollo-airlines
spec:
  type: ClusterIP
  selector:
    app: booking        # Must match Pod labels
  ports:
    - port: 8082        # Port callers dial (booking:8082)
      targetPort: 8082  # Port the container listens on
```

Check the Service's virtual IP alongside the live Pod IPs it currently points to:

```bash
kubectl get svc booking -n apollo-airlines
kubectl get endpointslices -n apollo-airlines -l kubernetes.io/service-name=booking
kubectl get pods -n apollo-airlines -l app=booking -o wide
```

Notice two crucial things:
1. **The `ClusterIP` stays fixed** for the lifetime of the Service, while Pod IPs change whenever a Pod is replaced.
2. **Only Ready endpoints receive traffic:** If one `booking` Pod fails its `/readyz` check (`0/1 Ready`), the EndpointSlice controller keeps its address in the slice but marks it `conditions.ready: false`. kube-proxy only forwards to ready endpoints, so callers only hit healthy replicas. Read the flag, not just the address list:

```bash
kubectl get endpointslice -n apollo-airlines -l kubernetes.io/service-name=booking \
  -o jsonpath='{range .items[*].endpoints[*]}{.addresses[0]}{" ready="}{.conditions.ready}{"\n"}{end}'
```

### Ports, CoreDNS names, and Service types at a glance

- **`port` vs. `targetPort` vs. `containerPort`:** Callers dial **`port`** (`http://booking:8082`). Kubernetes forwards traffic to **`targetPort`** inside each matching Pod (matching the container's listening port, documented by `containerPort` on the Deployment).
- **CoreDNS naming:** Pods in the same namespace reach `http://booking:8082`; Pods in another namespace dial `http://booking.apollo-airlines.svc.cluster.local:8082` (covered in Stage 2).

| Service `type` | Reachable from | Where used in Apollo |
|---|---|---|
| **`ClusterIP`** *(default)* | Inside the cluster only | Stage 1 internal services & databases |
| **`NodePort`** | `<NodeIP>:<30000–32767>` | Stage 2 host-mapped gateways |
| **`LoadBalancer`** | External IP (MetalLB or cloud LB) | Stage 2 Envoy Gateway (`externalTrafficPolicy`) |
| **Headless (`clusterIP: None`)** | Direct per-Pod DNS (`booking-db-0.booking-db`) | Stage 3 StatefulSet databases |

### Probe fields used in Stage 1

Every service Deployment pairs **`readinessProbe`** and **`livenessProbe`** using `httpGet` (`path` + `port`), **`periodSeconds`** (how often kubelet checks), and **`failureThreshold`** (consecutive failures before flipping state, default `3`):
- **`readinessProbe` failure:** removes the Pod from the Service's `EndpointSlice` (`0/1 Ready`, zero restarts).
- **`livenessProbe` failure:** restarts the container (`RESTARTS` increments).

## Step 3: Break a Service selector safely (silent failure!)

Kubernetes does **not** verify that a Service's `selector` matches any running Pod. Prove how quiet a typo is by creating a temporary Service with `app: booking-typo`:

```bash
kubectl apply -f - <<'YAML'
apiVersion: v1
kind: Service
metadata:
  name: booking-broken-demo
  namespace: apollo-airlines
spec:
  type: ClusterIP
  selector:
    app: booking-typo
  ports:
    - port: 8082
      targetPort: 8082
YAML
kubectl get endpointslices -n apollo-airlines -l kubernetes.io/service-name=booking-broken-demo
```

`kubectl apply` succeeded with zero warnings, yet `ENDPOINTS` shows **`<unset>`**! (`kubectl get endpointslices` prints `<unset>` for an empty slice; `kubectl describe svc` prints the same fact as `Endpoints: <none>`.) Any caller dialing `booking-broken-demo:8082` gets `Connection refused` or hangs.

Clean up the temporary test Service:

```bash
kubectl delete svc booking-broken-demo -n apollo-airlines
```

## Step 4: Make `booking` unready without touching `booking`

Readiness is not only "is my process up". `booking`'s `/readyz` handler ([`main.go`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage1/code/booking/main.go)) pings `booking-db` and then calls `/readyz` on `identity`, `flight` and `notification`. `search` calls `flight` the same way. So removing `flight` should take `booking` and `search` out of their own Services while their processes keep running. Prove it:

*(CLI flags used below: `-l 'app in (booking,search)'` is a set-based label selector matching either app; `kubectl events --types=Warning` filters to Warning events only; `kubectl run ... --rm -i --restart=Never` runs a throwaway one-shot Pod attached to your terminal and deletes it on exit; and appending `& PF=$!` runs `port-forward` in the background while saving its process ID so `kill "$PF"` closes the tunnel cleanly afterward.)*

```bash
kubectl scale deploy/flight -n apollo-airlines --replicas=0
kubectl get pods -n apollo-airlines -l 'app in (booking,search)' -w     # Ctrl-C once both show 0/1
```

```text
# after about 15 s (periodSeconds 5 x default failureThreshold 3); hashes vary
booking-6c9f7d8b5c-2xk4q   0/1     Running   0          20m
booking-6c9f7d8b5c-9lm7p   0/1     Running   0          20m
search-7d4b9c6f5-k2m8x     0/1     Running   0          20m
search-7d4b9c6f5-q7w3n     0/1     Running   0          20m
```

Read the evidence on each rung:

```bash
kubectl events -n apollo-airlines --types=Warning | grep -i readiness | tail -n 3
kubectl get endpointslice -n apollo-airlines -l kubernetes.io/service-name=booking \
  -o jsonpath='{range .items[*].endpoints[*]}{.addresses[0]}{" ready="}{.conditions.ready}{"\n"}{end}'
kubectl run -n apollo-airlines --rm -i --restart=Never net-check --image=busybox:1.36.1 -- \
  wget -qO- -T 3 http://booking:8082/readyz || echo "Service unreachable: no Ready endpoints"
BOOKING_POD=$(kubectl get pod -n apollo-airlines -l app=booking -o jsonpath='{.items[0].metadata.name}')
kubectl port-forward -n apollo-airlines "pod/$BOOKING_POD" 18082:8082 >/dev/null 2>&1 & PF=$!
sleep 2; curl -s http://127.0.0.1:18082/readyz; echo; kill "$PF"
```

```text
Warning   Unhealthy   pod/booking-6c9f7d8b5c-2xk4q   Readiness probe failed: HTTP probe failed with statuscode: 503
10.244.1.12 ready=false
10.244.2.19 ready=false
wget: can't connect to remote host (10.96.x.x): Connection refused
Service unreachable: no Ready endpoints
{"status":"error","detail":"flight readiness request failed: Get \"http://flight:8081/readyz\": dial tcp 10.96.x.x:8081: connect: connection refused"}
```

- **`RESTARTS` stays `0`.** A failing readiness probe only removes the Pod from Service traffic; the liveness probe (`/healthz`) only checks the process, so the kubelet leaves the container alone. Only a failing *liveness* probe makes the kubelet restart the container.
- **The EndpointSlice keeps the addresses with `ready=false`.** A plain `kubectl get endpointslice` can still list them, so check the `ready` flag—kube-proxy stops sending them traffic.
- **Service routing honors readiness, while `kubectl port-forward` bypasses it.** In-cluster calls to `http://booking:8082` go through `ClusterIP` / `kube-proxy` and fail when every EndpointSlice entry has `ready=false`. By contrast, `kubectl port-forward` (even `svc/…`) tunnels directly to a Running Pod without checking readiness—so `port-forward pod/…` lets you read `/readyz` on an unready Pod and see which dependency broke.
- **The failure appears one hop from its cause.** `flight` is the problem; `booking` and `search` show the symptom. Always read the `detail`. (Readiness that checks dependencies spreads one outage across every caller; Stage 4 splits `/healthz/ready` so `booking` only checks its own database.)

Restore and watch them return to `1/1` without any restart:

```bash
kubectl scale deploy/flight -n apollo-airlines --replicas=2
kubectl rollout status deploy/flight -n apollo-airlines
kubectl get pods -n apollo-airlines -l 'app in (booking,search)'
```

:::caution[Unverified]
The output above is reconstructed from the Stage 1 manifests and service code; exact event wording and the ClusterIP vary. Watch the same thing in a UI: [k9s Check 4](../../flight-deck/k9s#check-4-how-stage-1-clusterip-services-select-pods) or [Headlamp Check 4](../../flight-deck/headlamp#check-4-stage-1-clusterip-services-and-endpoints).
:::

To diagnose failures like this without being told the cause, use the hidden-fault drill in [Debug broken workloads](../../operate/debugging-workloads.md).

## Quick troubleshooting & common traps

| Symptom | Likely cause | First command to run |
|---|---|---|
| Service exists, `ENDPOINTS` is `<unset>` | Typo in `spec.selector` (no Pod matches) | `kubectl get pods -n apollo-airlines --show-labels` |
| Endpoints listed, but every one is `ready=false` | Pods are not passing `readinessProbe` | `kubectl describe pod <pod> -n apollo-airlines` → `Readiness probe failed` |
| `ENDPOINTS` has Pod IPs, connection refused | `targetPort` doesn't match what the container listens on (or app bound `127.0.0.1`) | `kubectl describe svc <name> -n apollo-airlines` |
| Service DNS works inside cluster, unreachable from laptop | `type: ClusterIP` is internal-only (`10.96.x.x` virtual IP) | Use `kubectl port-forward` (Stage 1) or Ingress/Gateway (Stage 2) |

## Under the hood (optional)

<details>
<summary>Under the hood (optional): how kube-proxy forwards ClusterIP traffic</summary>

A `ClusterIP` (`10.96.0.0/16`) is a virtual IP—there is no single router or proxy process holding it. On every node, `kube-proxy` watches `EndpointSlice` updates from `kube-apiserver` and programs Linux kernel `iptables` (or `IPVS`) NAT rules so packets addressed to the `ClusterIP` are rewritten straight to one of the Ready Pod IPs. You will inspect those kernel `iptables` chains directly in Stage 2's [Service control path vs. packet path](../networking/service-control-and-data-paths).

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: Services and readiness"
  questions={[
    {
      question: "A booking Pod is deleted and replaced by its Deployment. Which address changes and which stays stable?",
      options: [
        "Both the Pod IP and Service ClusterIP change.",
        "The replacement Pod gets a new IP, while Service/booking keeps its ClusterIP and DNS name.",
        "Only the Pod name changes; Pod IPs never change."
      ],
      answer: 1,
      explanation: "Pods are disposable and get new IPs when replaced; a Service gives callers one stable virtual IP and DNS name."
    },
    {
      question: "A flight Pod is Running (0/1 Ready) because flight-db is down. Does Service/flight send it traffic?",
      options: [
        "Yes—as long as the container hasn't exited, the Service routes to it.",
        "No—when readinessProbe (/readyz) fails, the EndpointSlice marks that Pod's endpoint ready=false and kube-proxy stops sending it traffic.",
        "Only on port 8081."
      ],
      answer: 1,
      explanation: "The EndpointSlice lists every Pod that matches the selector, with conditions.ready reflecting the readinessProbe; only ready endpoints receive Service traffic."
    },
    {
      question: "You deploy a Service with a typo in spec.selector. What happens on kubectl apply?",
      options: [
        "kube-apiserver rejects it immediately with 422.",
        "kubectl apply succeeds quietly, leaving the Service with an empty (<unset>) EndpointSlice.",
        "Kubernetes guesses the closest Pod label automatically."
      ],
      answer: 1,
      explanation: "Label mismatches are valid YAML, so always check kubectl get endpointslices when a Service fails to connect."
    }
  ]}
/>

Next: [ConfigMaps and Secrets](./configmaps-and-secrets) shows how Stage 1 injects `DATABASE_URL`, `FLIGHT_SERVICE_URL`, and `JWT_SECRET` without baking them into images.
