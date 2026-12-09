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
:::

In Ignition, a `Deployment` replaced deleted Pods automatically—but every replacement Pod got a **brand-new IP address**. If `booking` hardcoded `flight`'s Pod IP, every restart or rollout would break reservations. A **Kubernetes `Service`** puts one stable virtual IP and DNS name (`flight`, `booking-db`) in front of matching Pods and keeps an `EndpointSlice` list updated with only **Ready** Pod IPs.

## Step 1: Deploy Stage 1 onto `kind-apollo11`

If you haven't deployed Stage 1 yet, run `apply.sh` from the `Apollo11` repo root (and clean up Ignition's bare `apollo-shell` Pod if it's still sitting around):

```bash
kubectl delete pod apollo-shell --ignore-not-found
bash stages/stage1/scripts/apply.sh
kubectl get svc,pods -n apollo-airlines
```

All 10 Deployments and 10 `ClusterIP` Services are now live in `namespace/apollo-airlines`.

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

`kubectl apply` succeeded with zero warnings, yet `ENDPOINTS` shows **`<unset>`**! Any caller dialing `booking-broken-demo:8082` gets `Connection refused` or hangs.

Clean up the temporary test Service:

```bash
kubectl delete svc booking-broken-demo -n apollo-airlines
```

## Step 4: Watch readiness take a Pod out of rotation

`booking`'s `/readyz` returns `200` only when its database **and** `identity`, `flight` and `notification` all answer their own `/readyz` (`stages/stage1/code/booking/main.go`). Take `notification` away and watch what that does to `booking`:

```bash
kubectl -n apollo-airlines scale deploy/notification --replicas=0
sleep 20
kubectl -n apollo-airlines get pods -l app=booking                  # Running, 0/1, RESTARTS 0
kubectl -n apollo-airlines describe pod -l app=booking | grep -m1 'Readiness probe failed'
kubectl get endpointslice -n apollo-airlines -l kubernetes.io/service-name=booking \
  -o jsonpath='{range .items[*].endpoints[*]}{.addresses[0]}{" ready="}{.conditions.ready}{"\n"}{end}'

BOOKING_POD=$(kubectl -n apollo-airlines get pod -l app=booking -o jsonpath='{.items[0].metadata.name}')
kubectl -n apollo-airlines port-forward pod/"$BOOKING_POD" 18082:8082 >/dev/null 2>&1 & PF=$!; sleep 2
curl -s localhost:18082/readyz; echo
kill $PF

kubectl -n apollo-airlines scale deploy/notification --replicas=2
kubectl -n apollo-airlines rollout status deploy/notification
sleep 10
kubectl -n apollo-airlines get pods -l app=booking                  # back to 1/1
```

Expected while `notification` is down:

```text
NAME                       READY   STATUS    RESTARTS   AGE
booking-6c9f7d8b5c-2xk4q   0/1     Running   0          20m
booking-6c9f7d8b5c-9lm7p   0/1     Running   0          20m
  Warning  Unhealthy  ...  Readiness probe failed: HTTP probe failed with statuscode: 503
10.244.1.12 ready=false
10.244.2.19 ready=false
{"detail":"notification readiness request failed: ...","status":"error"}
```

- **No restarts.** A failing readiness probe only removes the Pod from Service traffic. Only a failing *liveness* probe makes the kubelet restart the container.
- **The endpoints are still listed**, with `ready=false`. A plain `kubectl get endpointslice` can look healthy here; the `ready` flag is what kube-proxy reads.
- **Port-forward to the Pod still works.** `port-forward pod/…` tunnels to that Pod regardless of readiness, which is how you ask a not-Ready Pod why it is not ready.
- **The symptom is on `booking`, the cause is on `notification`.** Readiness that checks dependencies spreads one outage across every caller. Stage 4 splits `/healthz/ready` so booking only checks its own database.

:::caution[Unverified]
The output above is derived from booking's `/readyz` handler and the Stage 1 probe settings; it has not been captured from a live run.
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
