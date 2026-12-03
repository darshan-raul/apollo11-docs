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
2. **Only Ready Pods enter the `EndpointSlice`:** If one `booking` Pod fails its `/readyz` check (`0/1 Ready`), Kubernetes pulls its IP out of the `EndpointSlice` immediately so callers only hit healthy replicas.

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

## Quick troubleshooting & common traps

| Symptom | Likely cause | First command to run |
|---|---|---|
| Service exists, `ENDPOINTS` is `<unset>` | Typo in `spec.selector` or Pods are not passing `readinessProbe` | `kubectl get pods -n apollo-airlines --show-labels` |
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
        "No—when readinessProbe (/readyz) fails, Kubernetes removes that Pod's IP from the EndpointSlice.",
        "Only on port 8081."
      ],
      answer: 1,
      explanation: "EndpointSlice membership tracks Pods that match the selector AND pass readinessProbe."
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
