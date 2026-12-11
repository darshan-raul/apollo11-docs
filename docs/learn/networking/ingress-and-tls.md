---
title: "Ingress and TLS"
description: "Deploy Stage 2 Substage 3 (Traefik v3 Ingress + TLS), route by Host header on one front door, and distinguish 404 from 503."
---

# Ingress and TLS

*Stage 2 · Guidance*

:::info[What you will build and learn]
- Understand how **SNI (Server Name Indication)** inside TLS `ClientHello` lets one `IP:443` serve multiple hostnames—and compare **TLS Termination** vs. **TLS Passthrough**.
- Deploy Substage 3 (`Traefik v3` + `Ingress`) to replace five separate `NodePort`s with **one front door** routing by `Host` header.
- Separate an **`Ingress`** (routing rules), **`IngressClass`**, and an **Ingress controller** (the actual proxy Pod).
- Test HTTP routing and HTTPS TLS termination live, see SNI choose a certificate with `openssl s_client`, and read Traefik's `404` accurately (it can mean either "no rule matched" or "no ready endpoints").
:::

With `NodePort`, every service needed its own port (`30080`–`30084`) and spoke plain unencrypted HTTP. An **Ingress controller** solves both: one reverse proxy Pod listens on shared ports, reads each request's `Host` header (`flight.apollo.local`), decrypts TLS centrally, and forwards plain HTTP to ready backend Pods. Stage 2 uses **Traefik v3.1** as its Ingress controller (not `ingress-nginx`).

## How SNI, TLS Termination, and TLS Passthrough work

<FlowStepper
  title="Ingress Control + Data Path via Traefik v3.1"
  subtitle="Traefik watches Ingress objects in Kubernetes, reads SNI during TLS ClientHello at :30443, and forwards plain HTTP directly to ready Pod IPs."
  viewBox="0 0 880 250"
  nodes={[
    {id: "client", label: "Client Browser", sublabel: "SNI: flight.apollo.local", x: 30, y: 150, width: 175, height: 64, tone: "edge"},
    {id: "traefik", label: "Traefik v3.1 Pod", sublabel: "control-plane DaemonSet :30443", x: 350, y: 150, width: 185, height: 66, tone: "control"},
    {id: "ing", label: "Ingress: flight", sublabel: "ingressClassName: traefik", x: 350, y: 20, width: 185, height: 54, tone: "data"},
    {id: "pod", label: "flight Pod", sublabel: "EndpointSlice :8081", x: 665, y: 150, width: 175, height: 64, tone: "workload"},
  ]}
  edges={[
    {id: "e-https", from: "client", to: "traefik", label: "HTTPS :30443 (TLS)", tone: "edge"},
    {id: "e-watch", from: "traefik", to: "ing", label: "Watches rules", dashed: true, tone: "data"},
    {id: "e-http", from: "traefik", to: "pod", label: "HTTP via Endpoint", tone: "workload"},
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
      title: "2. Client connects over HTTPS and sends SNI in ClientHello",
      badge: "SNI + TLS termination",
      description: "Traefik reads the plaintext SNI hostname from ClientHello to select Secret/apollo-tls-secret, decrypts HTTPS, and leaves backend Pods on plain HTTP.",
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

**Why SNI exists:** The TLS handshake completes **before** any HTTP request—including the `Host:` header—is ever sent, because HTTP headers are encrypted inside the TLS tunnel. To let one shared `IP:443` listener present the right certificate (`identity.apollo.local` vs. `flight.apollo.local`), the client sends the target hostname in plaintext inside the TLS **`ClientHello` SNI (Server Name Indication)** extension before decryption begins.

<ComparisonView
  title="Edge TLS Patterns: TLS Termination vs. TLS Passthrough"
  subtitle="Both inspect plaintext SNI in TLS ClientHello, but they differ on where the private key lives and whether the proxy can read HTTP headers."
  left={{
    title: "TLS Termination",
    badge: "Apollo Stages 2–7",
    tone: "control",
    summary: "Edge proxy decrypts HTTPS using apollo-tls-secret and forwards plain HTTP to backend Pods.",
    points: [
      {label: "Private key location", value: "On the edge proxy (Ingress or Gateway)"},
      {label: "HTTP inspection", value: "Yes — can route by path, rewrite headers, or redirect"},
      {label: "Backend traffic", value: "Plain HTTP over the internal Pod network"},
      {label: "Cert management", value: "Centralized in one edge Secret (Gateway API)"}
    ],
    verdict: "Default pattern for HTTP routing, path rewrites, and centralized certs."
  }}
  right={{
    title: "TLS Passthrough",
    badge: "End-to-end encrypted",
    tone: "data",
    summary: "Edge proxy reads only SNI and forwards encrypted TCP bytes untouched to the backend Pod.",
    points: [
      {label: "Private key location", value: "Inside the backend application Pod"},
      {label: "HTTP inspection", value: "No — HTTP headers remain encrypted across the proxy"},
      {label: "Backend traffic", value: "Encrypted TLS straight to the Pod"},
      {label: "Gateway API object", value: "tls.mode: Passthrough paired with TLSRoute"}
    ],
    verdict: "Use when compliance forbids edge decryption or requires end-to-end mTLS."
  }}
/>

| TLS pattern | How the edge proxy handles `ClientHello` & traffic | Used in |
|---|---|---|
| **TLS Termination** (`Gateway` `tls.mode: Terminate` / `Ingress.spec.tls`) | Reads SNI to pick the edge certificate (`apollo-tls-secret`), decrypts TLS at the proxy, inspects HTTP `Host`/paths, and forwards plain HTTP to backend Pods. | Apollo Stages 2–7 (Traefik Ingress & Envoy Gateway) |
| **TLS Passthrough** (`Gateway` `tls.mode: Passthrough` + `TLSRoute`) | Reads only the plaintext SNI in `ClientHello` to select a backend, then forwards the **encrypted TLS stream untouched** so the backend Pod itself holds the private key and terminates TLS. | End-to-end mTLS or strict compliance backends that forbid edge decryption |

## Step 1: Deploy Substage 3 and test host-based routing + TLS

Apply Substage 3 from the `Apollo11` repo root:

```bash
bash stages/stage2/scripts/apply.sh --substage 3 --skip-build
kubectl get pods -n kube-system -l app=traefik
kubectl get ingressclass
kubectl get ingress -A
kubectl describe ingress flight -n apollo-airlines-apps
kubectl logs -n kube-system -l app=traefik --tail=30
```

Now hit the **same port (`30080`)** with different `Host` headers, extract the self-signed certificate from `apollo-tls-secret` to inspect its SANs and expiry, and verify HTTPS with `--cacert` on `30443` *(CLI flags: `-s -o /dev/null -w '%{http_code}\n'` silences output, discards the body, and prints only the HTTP status code; `--resolve <host>:<port>:<ip>` maps the hostname to `127.0.0.1` without editing `/etc/hosts` so `curl` sends the TLS SNI hostname and verifies the certificate SAN)*:

```bash
for h in identity flight booking search nonexistent; do
  printf '%-12s ' $h; curl -s -o /dev/null -w '%{http_code}\n' -H "Host: $h.apollo.local" http://localhost:30080/healthz
done
kubectl -n apollo-airlines-apps get secret apollo-tls-secret -o jsonpath='{.data.tls\.crt}' | base64 -d > /tmp/apollo-ca.crt
openssl x509 -in /tmp/apollo-ca.crt -noout -text | grep -A1 -E 'Subject:|Validity|Subject Alternative Name'
curl --cacert /tmp/apollo-ca.crt --resolve identity.apollo.local:30443:127.0.0.1 https://identity.apollo.local:30443/healthz
```

```text
identity     200
flight       200
booking      200
search       200
nonexistent  404
```

Look at what a Traefik `404` tells you when debugging. Traefik itself replied and contacted no backend, for one of two reasons:
- **No rule matched** the host, as with `Host: nonexistent.apollo.local`, or the Ingress has another `ingressClassName`.
- **The rule's Service has zero ready endpoints.** Traefik's Kubernetes Ingress provider drops such backends by default (`allowEmptyServices: false` in Traefik v3.1), so the host looks unknown.
- **Traefik logs:** a missing Secret or Service shows up as a `level=error` line naming the Ingress; the `Ingress` object has no status field to tell you.

Traefik returns `503` for an empty backend only when started with `--providers.kubernetesingress.allowEmptyServices=true`. Stage 2's DaemonSet (`01-traefik-daemonset.yaml`) does not set it. So when a host that has an Ingress returns `404`, check the backend's `EndpointSlice` before the Ingress. [Operate the edge, Task 3](../../operate/ingress-and-gateway.md#task-3-why-traefik-says-404-not-503-for-a-backend-with-no-pods-and-how-to-change-it) shows both behaviours. Envoy Gateway in Substage 5 ([Gateway API](./gateway-api)) separates the cases: `404` for no route, `500` for an unresolved backend, `503` for no ready endpoints.

### See SNI pick the certificate

`curl` hides the handshake. `openssl s_client` shows which certificate the proxy presents for a given SNI name *(`-connect` opens the TCP socket, `-servername` injects the TLS SNI extension, and `</dev/null` closes stdin immediately so `s_client` exits after printing the handshake)*:

```bash
openssl s_client -connect 127.0.0.1:30443 -servername identity.apollo.local </dev/null 2>/dev/null \
  | openssl x509 -noout -subject -issuer -ext subjectAltName
openssl s_client -connect 127.0.0.1:30443 </dev/null 2>/dev/null | openssl x509 -noout -subject   # no SNI sent
```

```text
subject=CN = *.apollo.local
issuer=CN = *.apollo.local
X509v3 Subject Alternative Name:
    DNS:*.apollo.local, DNS:apollo.local
```

- `-servername` sets the SNI. With an SNI matching an Ingress `tls.hosts` entry, Traefik serves `apollo-tls-secret`. Without SNI (second command) Traefik may fall back to its default certificate; compare the subjects. *(Unverified: the no-SNI result depends on Traefik's default-certificate selection.)*
- Self-signed means subject equals issuer. That is why clients need `--cacert` with this exact certificate.
- The same commands work against the Envoy Gateway in Substage 5: `openssl s_client -connect $GW:443 -servername identity.apollo.local`.

## Inspect the `Ingress` manifest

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
2. **Why `TRAEFIK DEFAULT CERT` appears if `apollo-tls-secret` is missing:** If Traefik cannot find the TLS Secret, it falls back to a self-signed `TRAEFIK DEFAULT CERT` instead of closing the socket. Because Traefik pools certs across namespaces, you only trigger that fallback if `apollo-tls-secret` is removed from **both** `apollo-airlines-apps` and `apollo-airlines-ui`:

```bash
for ns in apollo-airlines-apps apollo-airlines-ui; do kubectl delete secret apollo-tls-secret -n "$ns"; done
curl -kv --resolve identity.apollo.local:30443:127.0.0.1 https://identity.apollo.local:30443/healthz 2>&1 | grep -E 'subject:|issuer:'
bash stages/stage2/k8s/substages/03-traefik-ingress-tls/generate-certs.sh --context kind-apollo11
```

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
      question: "With Stage 2's Traefik flags, flight.apollo.local has a valid Ingress but returns 404 on port 30080. What should you check besides the Ingress rule?",
      options: [
        "Whether Service flight has any ready endpoints: Traefik drops empty backends by default (allowEmptyServices=false), which looks like an unknown host.",
        "Whether CoreDNS can resolve flight.apollo.local inside the cluster.",
        "Whether the TLS Secret exists, because HTTP requests on 30080 need it."
      ],
      answer: 0,
      explanation: "Traefik's 404 covers both 'no rule matched' and 'rule matched but no ready endpoints' (default allowEmptyServices=false). Check the EndpointSlice first; only with --providers.kubernetesingress.allowEmptyServices=true does an empty backend return 503."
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

To add an Ingress for a new host yourself, break the `IngressClass`, read Traefik's access log and dashboard, or remove Traefik by hand, see [Operate the edge: Ingress, Gateway routes and TLS](../../operate/ingress-and-gateway.md).

Next: [LoadBalancer Services and MetalLB](./metallb-and-loadbalancer) drops `30080`/`30443` by giving Traefik a real external IP on ports `80` and `443`.
