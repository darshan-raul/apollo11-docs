---
title: "Ingress and TLS"
description: "Deploy Stage 2 Substage 3 (Traefik v3 Ingress + TLS), route by Host header on one front door, and distinguish 404 from 503."
---

# Ingress and TLS

*Stage 2 · Guidance*

:::info[What you will build and learn]
- Deploy Substage 3 (`Traefik v3` + `Ingress`) to replace five separate `NodePort`s with **one front door** routing by `Host` header.
- Separate an **`Ingress`** (routing rules), **`IngressClass`**, and an **Ingress controller** (the actual proxy Pod).
- Test HTTP routing and HTTPS TLS termination live, and read `404` vs. `503` accurately.
:::

With `NodePort`, every service needed its own port (`30080`–`30084`) and spoke plain unencrypted HTTP. An **Ingress controller** solves both: one reverse proxy Pod (`Traefik`) listens on shared ports, reads each request's `Host` header (`flight.apollo.local`), decrypts TLS centrally, and forwards plain HTTP to ready backend Pods.

## Step 1: Deploy Substage 3 and test host-based routing + TLS

Apply Substage 3 from the `Apollo11` repo root:

```bash
bash stages/stage2/scripts/apply.sh --substage 3 --skip-build
kubectl get pods -n kube-system -l app=traefik
kubectl get ingress -A
```

Now hit the **same port (`30080`)** with different `Host` headers, plus check HTTPS on `30443`:

```bash
for h in identity flight booking search nonexistent; do
  printf '%-12s ' $h; curl -s -o /dev/null -w '%{http_code}\n' -H "Host: $h.apollo.local" http://localhost:30080/healthz
done
curl -kv --resolve identity.apollo.local:30443:127.0.0.1 https://identity.apollo.local:30443/healthz 2>&1 | grep -E 'subject:|issuer:|HTTP/'
```

```text
identity     200
flight       200
booking      200
search       200
nonexistent  404
```

Look at what `404` vs. `503` tells you when debugging:
- **`404`:** Traefik itself replied—no `Ingress` rule matched `Host: nonexistent.apollo.local`.
- **`503`:** A rule matched, **and** the target `Service` has zero Ready Pods in its `EndpointSlice`.

## How `Ingress`, `IngressClass`, and Traefik work together

<FlowStepper
  title="Ingress Control + Data Path via Traefik v3.1"
  subtitle="Traefik watches Ingress objects in Kubernetes, terminates TLS at :30443, and forwards plain HTTP directly to ready Pod IPs."
  viewBox="0 0 760 220"
  nodes={[
    {id: "client", label: "Client Browser", sublabel: "SNI + Host: flight.apollo.local", x: 100, y: 115, width: 160, height: 64, tone: "edge"},
    {id: "traefik", label: "Traefik v3.1 Pod", sublabel: "control-plane DaemonSet :30443", x: 380, y: 115, width: 175, height: 68, tone: "control"},
    {id: "ing", label: "Ingress: flight", sublabel: "ingressClassName: traefik", x: 380, y: 35, width: 175, height: 50, tone: "data"},
    {id: "pod", label: "flight Pod", sublabel: "EndpointSlice IP :8081", x: 650, y: 115, width: 155, height: 64, tone: "workload"},
  ]}
  edges={[
    {id: "e-https", from: "client", to: "traefik", label: "HTTPS :30443 (TLS terminates)", tone: "edge"},
    {id: "e-watch", from: "traefik", to: "ing", label: "Watches API rules", dashed: true, tone: "data"},
    {id: "e-http", from: "traefik", to: "pod", label: "Plain HTTP via EndpointSlice", tone: "workload"},
  ]}
  steps={[
    {
      title: "1. Traefik watches Ingress rules and EndpointSlices",
      badge: "API Watch",
      description: "An Ingress YAML object does nothing on its own; Traefik (running because ingressClassName: traefik matches IngressClass/traefik) builds live routes from it.",
      activeNodes: ["traefik", "ing"],
      activeEdges: ["e-watch"],
    },
    {
      title: "2. Client connects over HTTPS and terminates TLS at Traefik",
      badge: "TLS termination",
      description: "Traefik uses Secret/apollo-tls-secret in the Ingress's namespace to decrypt HTTPS, while backend Pods stay plain HTTP.",
      activeNodes: ["client", "traefik"],
      activeEdges: ["e-https"],
    },
    {
      title: "3. Traefik forwards directly to a ready flight Pod IP",
      badge: "Direct Pod IP",
      description: "Traefik sends plain HTTP directly to a healthy Pod IP from EndpointSlice.",
      activeNodes: ["traefik", "pod"],
      activeEdges: ["e-http"],
    },
  ]}
/>

Here is `Ingress/flight` from `stages/stage2/k8s/substages/03-traefik-ingress-tls/03-ingress-apps.yaml`:

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: flight
  namespace: apollo-airlines-apps
spec:
  ingressClassName: traefik
  tls:
    - hosts: [flight.apollo.local]
      secretName: apollo-tls-secret     # Must live in the Ingress's own namespace
  rules:
    - host: flight.apollo.local
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: flight
                port:
                  number: 8081
```

**Important catch:** Each `Ingress` can only reference a TLS `Secret` in its **own** namespace—so Substage 3 (`generate-certs.sh`) has to duplicate `apollo-tls-secret` into both `apollo-airlines-apps` and `apollo-airlines-ui`.

## Where Substage 3 still hits a wall

1. **Still stuck on high `NodePort`s (`30080` / `30443`):** Real clients expect standard ports `80` and `443` on a dedicated external IP.
2. **Ingress API limitations:** `Ingress` mixes platform concerns (TLS, ports) with app routing in one object, lacks typed filters (redirects, traffic splits), and gives almost zero per-route error status.

## Under the hood (optional)

<details>
<summary>Under the hood (optional): Traefik's 5-file setup and the TRAEFIK DEFAULT CERT gotcha</summary>

1. **Installing an Ingress controller (`03-traefik-ingress-tls/`):** Kubernetes includes the `Ingress` resource type, not the proxy itself. Substage 3 installs a `ServiceAccount` + `ClusterRole` (to watch `services`, `endpointslices`, `secrets`, and `ingresses` across namespaces), a `DaemonSet` pinned to `apollo11-control-plane` (where `kind` port mappings land), and a `NodePort` Service (`30080` → `8000`, `30443` → `8443`).
2. **Why `TRAEFIK DEFAULT CERT` appears if `apollo-tls-secret` is missing:** If Traefik cannot find the TLS Secret, it falls back to a self-signed `TRAEFIK DEFAULT CERT` instead of closing the socket. Because Traefik pools certs across namespaces, you only trigger that fallback if `apollo-tls-secret` is removed from **both** `apollo-airlines-apps` and `apollo-airlines-ui`.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: Ingress and TLS"
  questions={[
    {
      question: "You apply an Ingress with ingressClassName: nginx, but only Traefik is installed. What happens?",
      options: [
        "kube-apiserver starts an NGINX Pod automatically.",
        "kubectl apply saves the Ingress, but Traefik ignores it and requests return 404.",
        "The Ingress falls back to NodePort."
      ],
      answer: 1,
      explanation: "An Ingress is just declarative configuration; it does nothing unless a matching Ingress controller reconciles its ingressClassName."
    },
    {
      question: "When testing Traefik on port 30080, nonexistent.apollo.local returns 404 while a matched route with zero Ready Pods returns 503. What is the difference?",
      options: [
        "404 means no Ingress rule matched the Host header; 503 means routing matched, but the target Service has no Ready endpoints.",
        "404 means the backend Pod crashed; 503 means DNS failed.",
        "Both mean TLS failed."
      ],
      answer: 0,
      explanation: "404 comes from the proxy's own routing table; 5xx means the proxy matched a route but couldn't reach a healthy backend."
    },
    {
      question: "Why does Substage 3 create apollo-tls-secret in BOTH apollo-airlines-apps and apollo-airlines-ui?",
      options: [
        "Traefik requires two certificates per domain.",
        "An Ingress can only reference a TLS Secret in its own namespace.",
        "Pods in -ui verify backend certificates directly."
      ],
      answer: 1,
      explanation: "Kubernetes Ingress TLS references are strictly same-namespace (a pain point Gateway API fixes in Substage 5)."
    }
  ]}
/>

Next: [LoadBalancer Services and MetalLB](./metallb-and-loadbalancer) drops `30080`/`30443` by giving Traefik a real external IP on ports `80` and `443`.
