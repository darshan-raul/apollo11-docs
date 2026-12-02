---
title: "Ingress and TLS"
description: "How Ingress separates HTTP routing rules from the Traefik v3 proxy, how Apollo wires Traefik RBAC, DaemonSet, and Ingresses, and how TLS SNI, SAN verification, and dual-namespace Secrets behave."
---

# Ingress and TLS

*Stage 2 · Guidance*

:::info[What you will learn]
- Why Layer 4 `NodePort` breaks down at scale and how `Ingress`, `IngressClass`, and an Ingress controller separate API routing rules from the running reverse proxy.
- How Apollo wires Traefik `v3.1` across five manifests in Stage 2 Substage 3 (`03-traefik-ingress-tls`), why it runs as a `DaemonSet` pinned to `apollo11-control-plane`, and how it routes directly to Pod IPs via `EndpointSlice`.
- How TLS Server Name Indication (SNI), X.509 `subjectAltName` (`*.apollo.local`), and client `--cacert` verification work—and how `apollo-tls-secret` vs. `apollo-edge-tls` ownership evolves across Stages 2–7.
- How to inspect `Ingress` schemas with `kubectl explain`, verify positive and exit-code-`60` negative TLS checks, and reproduce `TRAEFIK DEFAULT CERT` by deleting `apollo-tls-secret` in both namespaces.
:::

## Why NodePort breaks down at L7—and how Ingress splits rules from the proxy

With `NodePort` (Substage 2), every exposed service demands its own TCP port (`30080`–`30084`), and exposing a sixth service requires editing `kind-config.yaml` and recreating the cluster. Worse, `kube-proxy` operates at Layer 4: it forwards TCP connections without inspecting HTTP `Host` headers, URL paths, or TLS handshakes.

Every HTTP request already carries a `Host` header (for example, `Host: flight.apollo.local`), and every HTTPS handshake carries an unencrypted **Server Name Indication (SNI)** hostname in its TLS `ClientHello`. A single Layer 7 reverse proxy listening on ports `80` and `443` can multiplex all Apollo hostnames through one edge and terminate TLS centrally so backend Pods do not manage certificates or private keys.

Kubernetes models this separation across three distinct objects:

- **`Ingress` (`networking.k8s.io/v1`):** Declarative routing configuration persisted in `etcd` (*"route `flight.apollo.local/` to `Service/flight:8081`"*). An `Ingress` starts no process and allocates no ports on its own.
- **`IngressClass` (`networking.k8s.io/v1`):** Cluster-scoped claim record (`spec.controller: traefik.io/ingress-controller`) identifying which controller reconciles Ingresses naming `ingressClassName: traefik`.
- **Ingress controller (Traefik `v3.1`):** An external Pod running in `kube-system` that watches `Ingress`, `IngressClass`, `Service`, `EndpointSlice`, and `Secret` objects via the Kubernetes API and compiles them into live reverse-proxy routes.

If you apply an `Ingress` with no running controller (or a mismatched `ingressClassName`), `kube-apiserver` stores the object in `etcd`, `kubectl get ingress` shows it as present, and zero traffic routes.

<FlowStepper
  title="Ingress Control + Data Path via Traefik v3.1"
  subtitle="Traefik watches Ingress objects in Kubernetes, terminates TLS at :30443, and forwards plain HTTP directly to EndpointSlice Pod IPs."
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
      title: "1. Traefik builds routing table from Ingress: flight",
      badge: "API Watch",
      description: "Traefik watches Ingress resources with ingressClassName: traefik and resolves flight.apollo.local to Service flight EndpointSlice Pod IPs.",
      activeNodes: ["traefik", "ing"],
      activeEdges: ["e-watch"],
    },
    {
      title: "2. Client connects over HTTPS :30443 and terminates TLS at Traefik",
      badge: "TLS termination",
      description: "The client sends SNI and HTTP Host: flight.apollo.local to Traefik v3.1, where TLS is decrypted.",
      activeNodes: ["client", "traefik"],
      activeEdges: ["e-https"],
    },
    {
      title: "3. Traefik forwards plain HTTP directly to flight Pod :8081",
      badge: "Direct Pod IP",
      description: "Traefik routes plain HTTP directly to the backend Pod IP from EndpointSlice (skipping kube-proxy overhead).",
      activeNodes: ["traefik", "pod"],
      activeEdges: ["e-http"],
    },
  ]}
/>

## How Apollo wires Traefik v3 (five manifests)

*Source: `stages/stage2/k8s/substages/03-traefik-ingress-tls/`*

Traefik is not built into Kubernetes. Substage 3 installs five resource files (plus a certificate generator script), each serving one specific role:

| File | Object(s) | Operational role |
|---|---|---|
| `00-traefik-rbac-and-class.yaml` | `ServiceAccount`, `ClusterRole`, `ClusterRoleBinding`, `IngressClass` | Grants Traefik read/watch permission across namespaces and registers `ingressClassName: traefik`. |
| `01-traefik-daemonset.yaml` | `DaemonSet` (`kube-system/traefik`) | Runs `traefik:v3.1` on `apollo11-control-plane` where `kind` port mappings arrive. |
| `01b-traefik-service.yaml` | `Service` (`kube-system/traefik`, `NodePort`) | Maps host ports `30080`/`30443` to Traefik's non-root ports `8000`/`8443` (replaced by `LoadBalancer` in Substage 4). |
| `02-ingress-frontend.yaml`, `03-ingress-apps.yaml` | Five `Ingress` objects | Defines hostnames, paths, target Services, and `apollo-tls-secret` references. |
| `generate-certs.sh` | `Secret/apollo-tls-secret` (in both namespaces) | Generates a self-signed `*.apollo.local` X.509 certificate and stores `tls.crt`/`tls.key`. |

### RBAC permissions and `IngressClass` (`00-traefik-rbac-and-class.yaml`)

Traefik watches cluster-wide API state across both `apollo-airlines-apps` and `apollo-airlines-ui`, which is why it uses a `ClusterRole` and `ClusterRoleBinding` rather than a single-namespace `Role`:

```yaml
# stages/stage2/k8s/substages/03-traefik-ingress-tls/00-traefik-rbac-and-class.yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: traefik
  namespace: kube-system
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: traefik
rules:
  - apiGroups: [""]
    resources: ["services", "endpoints", "secrets", "nodes"]
    verbs: ["get", "list", "watch"]
  - apiGroups: ["networking.k8s.io"]
    resources: ["ingressclasses", "ingresses"]
    verbs: ["get", "list", "watch"]
  - apiGroups: ["networking.k8s.io"]
    resources: ["ingresses/status"]
    verbs: ["update"]
  - apiGroups: ["discovery.k8s.io"]
    resources: ["endpointslices"]
    verbs: ["get", "list", "watch"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: traefik
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: traefik
subjects:
  - kind: ServiceAccount
    name: traefik
    namespace: kube-system
---
apiVersion: networking.k8s.io/v1
kind: IngressClass
metadata:
  name: traefik
spec:
  controller: traefik.io/ingress-controller
```

Notice `endpointslices` (`discovery.k8s.io`) and `secrets`: Traefik needs `secrets` to load TLS certificates and private keys, `ingresses/status` (`update`) to publish its load-balancer address onto `Ingress.status`, and `endpointslices` because Traefik proxies directly to ready Pod IPs rather than bouncing through `ClusterIP` `iptables` rules.

### Control-plane `DaemonSet` (`01-traefik-daemonset.yaml`) and `Service` (`01b-traefik-service.yaml`)

```yaml
# stages/stage2/k8s/substages/03-traefik-ingress-tls/01-traefik-daemonset.yaml
apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: traefik
  namespace: kube-system
  labels:
    app: traefik
spec:
  selector:
    matchLabels:
      app: traefik
  template:
    metadata:
      labels:
        app: traefik
    spec:
      serviceAccountName: traefik
      nodeSelector:
        node-role.kubernetes.io/control-plane: ""
      tolerations:
        - operator: Exists
      containers:
        - name: traefik
          image: traefik:v3.1
          args:
            - --providers.kubernetesingress
            - --entrypoints.web.address=:8000
            - --entrypoints.websecure.address=:8443
            - --entrypoints.websecure.http.tls=true
            - --log.level=INFO
            - --accesslog=true
          ports:
            - name: web
              containerPort: 8000
            - name: websecure
              containerPort: 8443
          resources:
            requests:
              cpu: 100m
              memory: 50Mi
```

```yaml
# stages/stage2/k8s/substages/03-traefik-ingress-tls/01b-traefik-service.yaml
apiVersion: v1
kind: Service
metadata:
  name: traefik
  namespace: kube-system
spec:
  type: NodePort
  selector:
    app: traefik
  ports:
    - name: web
      port: 80
      targetPort: 8000
      nodePort: 30080
    - name: websecure
      port: 443
      targetPort: 8443
      nodePort: 30443
```

Three design details explain why this works in `kind`:

- **Why a `DaemonSet` pinned to `control-plane`:** `stages/ignition/kind-config.yaml` maps host ports `30080` and `30443` only onto `apollo11-control-plane`. Using `nodeSelector: {node-role.kubernetes.io/control-plane: ""}` together with `tolerations: [{operator: Exists}]` overrides the control-plane `NoSchedule` taint and pins one Traefik Pod onto that exact node, ensuring traffic enters the proxy without an extra cross-node hop.
- **Unprivileged container ports (`8000`/`8443`):** Traefik binds high ports inside the container so it does not require `CAP_NET_BIND_SERVICE` or root privileges; `01b-traefik-service.yaml` translates `port: 80` / `443` and `nodePort: 30080` / `30443` down to `8000` / `8443` (following the two-hop path in [NodePort and host port mapping](./nodeport)).
- **`--providers.kubernetesingress`:** Enables the standard `networking.k8s.io/v1` Ingress provider (Stage 2 deliberately omits Traefik's CRD provider and dashboard; see `stages/stage2/NOTES.md`). In Substage 4, `traefik-loadbalancer-svc.yaml` swaps only `01b-traefik-service.yaml` to `type: LoadBalancer` while all five `Ingress` objects stay untouched.

## Reading an Ingress and inspecting schemas

*Source: `stages/stage2/k8s/substages/03-traefik-ingress-tls/03-ingress-apps.yaml`*

```yaml
# stages/stage2/k8s/substages/03-traefik-ingress-tls/03-ingress-apps.yaml (booking excerpt)
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: booking
  namespace: apollo-airlines-apps
spec:
  ingressClassName: traefik
  tls:
    - hosts:
        - booking.apollo.local
      secretName: apollo-tls-secret
  rules:
    - host: booking.apollo.local
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: booking
                port:
                  number: 8082
```

Apollo deploys five Ingresses following this exact template: `identity` (`8080`), `flight` (`8081`), `booking` (`8082`), and `search` (`8083`) in `apollo-airlines-apps`, plus `frontend` (`3000`) in `apollo-airlines-ui` (`02-ingress-frontend.yaml`).

To verify the `Ingress` and `IngressClass` schema directly against your cluster:

```bash
kubectl explain ingress.spec
kubectl explain ingress.spec.rules.http.paths
kubectl explain ingressclass.spec
```

### How Traefik matches a request

1. TCP arrives at `web` (`:8000`) or `websecure` (`:8443`).
2. On `websecure`, Traefik reads the **SNI** hostname in the unencrypted TLS `ClientHello` **before** any HTTP bytes are decrypted, selects the matching certificate from its loaded Secret pool, and completes the TLS handshake.
3. Traefik decrypts the HTTP request, matches the `Host` header and URL `path` (`pathType: Prefix`) against reconciled `Ingress` rules, and selects the backend `Service`.
4. Traefik resolves the target `Service`'s `EndpointSlice` (from [Service control path and packet path](./service-control-and-data-paths)) and sends plain HTTP directly to a ready Pod IP.

## TLS termination, X.509 SAN matching, and Secret ownership

Terminating TLS at the proxy means the encrypted tunnel ends at Traefik; backend Pods receive plain HTTP inside the cluster network:

<FlowStepper
  title="TLS Handshake & Edge Termination Sequence"
  subtitle="How apollo-tls-secret authenticates booking.apollo.local to the client while delivering plaintext HTTP inside the cluster."
  viewBox="0 0 760 220"
  nodes={[
    {id: "client", label: "Client (curl / browser)", sublabel: "Trusts dev CA", x: 100, y: 120, width: 165, height: 64, tone: "edge"},
    {id: "sec", label: "Secret apollo-tls-secret", sublabel: "tls.crt + tls.key", x: 380, y: 38, width: 185, height: 52, tone: "data"},
    {id: "traefik", label: "Traefik v3 (:8443)", sublabel: "websecure entrypoint", x: 380, y: 125, width: 170, height: 64, tone: "control"},
    {id: "booking", label: "booking Pod (:8082)", sublabel: "EndpointSlice Pod IP", x: 650, y: 125, width: 165, height: 64, tone: "workload"},
  ]}
  edges={[
    {id: "e-load", from: "sec", to: "traefik", label: "Loads tls.crt + tls.key", dashed: true, tone: "data"},
    {id: "e-hello", from: "client", to: "traefik", label: "ClientHello (SNI) <-> ServerHello (SAN)", tone: "control"},
    {id: "e-enc", from: "client", to: "traefik", label: "Encrypted GET /readyz", tone: "edge"},
    {id: "e-plain", from: "traefik", to: "booking", label: "Plain HTTP GET /readyz", tone: "workload"},
  ]}
  steps={[
    {
      title: "1. Traefik loads tls.crt and tls.key from apollo-tls-secret",
      badge: "Cert loaded",
      description: "Traefik watches Secret apollo-tls-secret in the API and binds the certificate/key pair to its websecure (:8443) TLS listener.",
      activeNodes: ["sec", "traefik"],
      activeEdges: ["e-load"],
    },
    {
      title: "2. ClientHello SNI matches ServerHello SAN (*.apollo.local)",
      badge: "TLS handshake",
      description: "Client sends SNI booking.apollo.local; Traefik replies with ServerHello + Certificate whose SAN matches *.apollo.local, and the client validates CA signature + dates.",
      activeNodes: ["client", "traefik"],
      activeEdges: ["e-hello"],
    },
    {
      title: "3. Client sends encrypted HTTP GET /readyz",
      badge: "TLS decrypted",
      description: "Client transmits encrypted HTTP with Host: booking.apollo.local; Traefik terminates TLS and decrypts the request.",
      activeNodes: ["client", "traefik"],
      activeEdges: ["e-enc"],
    },
    {
      title: "4. Traefik forwards plain HTTP GET /readyz to booking Pod",
      badge: "HTTP :8082",
      description: "Traefik forwards the plaintext HTTP request over the cluster Pod network directly to a Ready booking Pod IP from EndpointSlice.",
      activeNodes: ["traefik", "booking"],
      activeEdges: ["e-plain"],
    },
  ]}
/>

### How `generate-certs.sh` builds the wildcard certificate

*Source: `stages/stage2/k8s/substages/03-traefik-ingress-tls/generate-certs.sh`*

```bash
openssl req -x509 -nodes -days 365 -newkey rsa:2048 \
  -keyout "$CERT_DIR/tls.key" -out "$CERT_DIR/tls.crt" \
  -subj '/CN=*.apollo.local' \
  -addext 'subjectAltName=DNS:*.apollo.local,DNS:apollo.local'
```

- **Self-signed (`-x509`):** Signed by its own private key rather than a public CA. Fixed 365-day validity; no automatic rotation unless you pass `--rotate` to `generate-certs.sh`.
- **`subjectAltName` overrides `CN`:** Modern TLS stacks (Go, OpenSSL/curl, Chrome, Firefox) ignore the legacy `Common Name` (`/CN=`) and validate hostnames strictly against `subjectAltName` (`SAN`).
- **Single-label wildcard:** `DNS:*.apollo.local` matches `booking.apollo.local` and `identity.apollo.local`, but **not** multi-label subdomains (`a.b.apollo.local`) and **not** the apex name `apollo.local` (which is why `DNS:apollo.local` is listed separately).

### How a client verifies trust (positive and exit-code-`60` checks)

TLS encryption without trust proves nothing—an attacker can encrypt with a fake certificate. On every TLS handshake, a verifying client checks three invariants:

1. **Signature chain:** Signed by a CA in the client's trust store (for a self-signed cert, the leaf certificate itself is its own trust anchor).
2. **Hostname (`SAN`):** Requested hostname matches an entry in `subjectAltName`.
3. **Validity window:** Current time falls between `NotBefore` and `NotAfter`.

`curl -k` disables checks 1 and 2 and only proves something spoke TLS. To verify TLS properly, extract the public certificate from the Secret into a temporary CA file (`mktemp`) and pass `--cacert`:

```bash
CA_FILE=$(mktemp)
kubectl -n apollo-airlines-apps get secret apollo-tls-secret \
  -o jsonpath='{.data.tls\.crt}' | base64 -d > "$CA_FILE"

# Positive check: valid SAN (*.apollo.local) + matching trust anchor -> HTTP 200
curl -sS --cacert "$CA_FILE" --resolve "flight.apollo.local:30443:127.0.0.1" \
  https://flight.apollo.local:30443/readyz

# Negative check: hostname absent from SAN -> curl exits 60
curl -sS --max-time 15 --cacert "$CA_FILE" --resolve "untrusted.apollo.invalid:30443:127.0.0.1" \
  https://untrusted.apollo.invalid:30443/healthz || echo "exit=$?"

rm -f "$CA_FILE"
```

Expected output:

```text
{"status":"ok"}
curl: (60) SSL: no alternative certificate subject name matches target host name 'untrusted.apollo.invalid'
exit=60
```

### TLS Secret ownership across Stages 2–7

*Source: `Apollo11/docs/local-https.md`*

An `Ingress` can only reference a `Secret` in its **own** namespace (`apollo-airlines-apps` or `apollo-airlines-ui`), whereas Envoy Gateway (`Gateway`) centralizes TLS in `apollo-airlines-apps`, and Stages 5–7 rename the Secret to separate runtime certificates from Helm/Kustomize release ownership:

| Stage Scope | Controller | Secret Name | Namespace(s) | Ownership |
|---|---|---|---|---|
| **Stage 2 Substage 3–4** (`03-traefik-ingress-tls`, `04-metallb`) | Traefik Ingress | `apollo-tls-secret` | `apollo-airlines-apps` **and** `apollo-airlines-ui` | Created by `generate-certs.sh` |
| **Stage 2 Substage 5 – Stage 4** | Envoy Gateway | `apollo-tls-secret` | `apollo-airlines-apps` | Created by `generate-certs.sh` |
| **Stages 5–7** (`helm` / `kustomize`) | Envoy Gateway | `apollo-edge-tls` | `apollo-airlines-apps` | Runtime-generated outside Helm/Kustomize release ownership (`generate-certs.sh`) |
| **Stage 5 Optional Argo CD (Substage 5B)** | Envoy Gateway | `apollo-edge-tls` | `apollo-airlines-{dev,staging,prod}-{apps,ui}` | Pre-created per tenant by `argocd/scripts/bootstrap.sh` |

### What Ingress and self-signed TLS do NOT do

| Boundary | What Ingress / self-signed TLS does NOT do | Layer or pattern that handles it |
|---|---|---|
| **Built-in proxy or IP allocation** | Creating an `Ingress` does not start a proxy or allocate an external IP; it requires an Ingress controller + `NodePort`/`LoadBalancer`. | Traefik `DaemonSet` + `Service` ([MetalLB](./metallb-and-loadbalancer)) |
| **Role separation & typed extensions** | `Ingress` mixes platform TLS/entry config with app routes in one object and pushes redirects/canary weights into untyped annotations. | [Gateway API](./gateway-api) (`Gateway`, `HTTPRoute`, `RequestRedirect`) |
| **Cross-namespace TLS Secret sharing** | An `Ingress` cannot reference `tls.secretName` in another namespace; `apollo-tls-secret` must be duplicated into both `apps` and `ui`. | `Gateway` listener `certificateRefs` (or `ReferenceGrant`) |
| **Proxy-to-Pod encryption (mTLS)** | Edge TLS termination decrypts at Traefik; Pod-to-Pod and proxy-to-Pod hops remain plain HTTP. | Service mesh (e.g., Linkerd mTLS, Stage 10 optional) |
| **OS/browser trust & auto-renewal** | Self-signed OpenSSL certificates expire after 365 days and trigger browser warnings unless trusted manually. | `cert-manager` + Let's Encrypt / internal PKI in production |

## Lab: inspect Traefik routing and break TLS across both namespaces

Deploy Stage 2 Substage 3 (`./stages/stage2/scripts/apply.sh --substage 3 --skip-build` if HTTP images are built, or omit `--skip-build`):

```bash
./stages/stage2/scripts/apply.sh --substage 3 --skip-build
```

### 1. Inspect IngressClass, DaemonSet, Ingresses, and Host routing

```bash
kubectl get ingressclass
kubectl get daemonset traefik -n kube-system -o wide
kubectl get ingress -A
curl -s -H "Host: identity.apollo.local" http://localhost:30080/healthz
curl -si -H "Host: nothing.apollo.local" http://localhost:30080/healthz | head -n 1
curl -kv --resolve identity.apollo.local:30443:127.0.0.1 https://identity.apollo.local:30443/healthz 2>&1 | grep -E 'subject:|HTTP/'
```

Expected output:

```text
NAME      CONTROLLER                      PARAMETERS   AGE
traefik   traefik.io/ingress-controller   <none>       3m

NAME      DESIRED   CURRENT   READY   UP-TO-DATE   AVAILABLE   NODE SELECTOR                             IMAGES
traefik   1         1         1       1            1           node-role.kubernetes.io/control-plane=    traefik:v3.1

NAMESPACE              NAME       CLASS     HOSTS                    ADDRESS   PORTS     AGE
apollo-airlines-apps   booking    traefik   booking.apollo.local               80, 443   3m
apollo-airlines-apps   flight     traefik   flight.apollo.local                80, 443   3m
apollo-airlines-apps   identity   traefik   identity.apollo.local              80, 443   3m
apollo-airlines-apps   search     traefik   search.apollo.local                80, 443   3m
apollo-airlines-ui     frontend   traefik   frontend.apollo.local              80, 443   3m

{"status":"ok"}
HTTP/1.1 404 Not Found
*  subject: CN=*.apollo.local
< HTTP/2 200
```

Notice the useful diagnostic split: `nothing.apollo.local` returns Traefik's own `404 Not Found` (no Ingress rule matched, no backend touched), whereas a matched host whose Service has 0 ready endpoints returns `503 Service Unavailable`. You can confirm incoming requests in Traefik's access log with `kubectl logs -n kube-system daemonset/traefik --tail=20`.

### 2. Break: delete `apollo-tls-secret` in BOTH namespaces

*Source: `stages/stage2/k8s/substages/03-traefik-ingress-tls/README.md`*

Why **both** namespaces? Traefik pools every TLS certificate it reads from `Ingress` objects across all watched namespaces. Because `apollo-airlines-ui/apollo-tls-secret` holds the exact same `*.apollo.local` wildcard certificate as `apollo-airlines-apps/apollo-tls-secret`, deleting only `apollo-airlines-apps/apollo-tls-secret` leaves `CN=*.apollo.local` active in Traefik's store! Delete the Secret in **both** namespaces to trigger fallback:

```bash
kubectl delete secret apollo-tls-secret -n apollo-airlines-apps
kubectl delete secret apollo-tls-secret -n apollo-airlines-ui
curl -k -v --resolve identity.apollo.local:30443:127.0.0.1 https://identity.apollo.local:30443/healthz 2>&1 | grep "subject:"
```

Expected output:

```text
secret "apollo-tls-secret" deleted
secret "apollo-tls-secret" deleted
*  subject: CN=TRAEFIK DEFAULT CERT
```

Traefik did not drop the TCP connection—instead, it fell back to `CN=TRAEFIK DEFAULT CERT`. Plain `curl -k` still succeeds while any verifying client (`curl --cacert`) rejects the handshake with exit code `60`.

### 3. Recover: regenerate Secrets and prove `CN=*.apollo.local` is restored

Re-run `generate-certs.sh` (which recreates both missing Secrets) and verify the restored subject and `--cacert` response:

```bash
./stages/stage2/k8s/substages/03-traefik-ingress-tls/generate-certs.sh
curl -k -v --resolve identity.apollo.local:30443:127.0.0.1 https://identity.apollo.local:30443/healthz 2>&1 | grep "subject:"
```

Expected output:

```text
*  subject: CN=*.apollo.local
```

## Diagnosing edge Ingress and TLS failures

| Symptom | Layer | First command to run | Fix |
|---|---|---|---|
| `Connection refused` on `:30080` or `:30443` | Reaching Traefik (`NodePort` / `DaemonSet`) | `kubectl get pods -n kube-system -l app=traefik -o wide` | Ensure Traefik Pod is `1/1` on `apollo11-control-plane` and `01b-traefik-service.yaml` owns `30080`/`30443`. |
| `subject: CN=TRAEFIK DEFAULT CERT` | Missing TLS Secret in all referenced namespaces | `kubectl get secret -A --field-selector metadata.name=apollo-tls-secret` | Run `generate-certs.sh` to recreate `apollo-tls-secret`. |
| `curl` exits `60` (`no alternative certificate subject name matches`) | Hostname absent from certificate `SAN` | `openssl x509 -noout -ext subjectAltName < cert.crt` | Use a `*.apollo.local` hostname or add the hostname to `subjectAltName`. |
| `404 Not Found` from Traefik | No `Ingress` rule matched `Host` / `path` | `kubectl get ingress -A` and `kubectl get ingressclass` | Verify `ingressClassName: traefik` and exact `rules[].host` spelling. |
| `502` / `503` from Traefik | Rule matched, backend Service has 0 ready endpoints | `kubectl get endpointslice -n <ns> -l kubernetes.io/service-name=<svc>` | Fix backend Pod `/readyz` readiness or `backend.service.port.number`. |

## Common misconceptions

- **"An `Ingress` is a reverse proxy."** False. An `Ingress` is API configuration in `etcd`; the Ingress controller (`traefik` Pod) is the proxy process.
- **"Deleting `apollo-tls-secret` in `apollo-airlines-apps` alone forces Traefik to fall back to `TRAEFIK DEFAULT CERT`."** False. Traefik pools certificates across namespaces, and `apollo-airlines-ui/apollo-tls-secret` contains the same `*.apollo.local` wildcard; both Secrets must be removed to trigger the default certificate.
- **"`curl -k` returning 200 proves TLS is configured correctly."** False. `-k` disables CA trust and SAN hostname verification; it can silently accept `TRAEFIK DEFAULT CERT`.
- **"A wildcard `*.apollo.local` covers `a.b.apollo.local` and `apollo.local`."** False. Wildcards match exactly one DNS label (`booking.apollo.local`), which is why `generate-certs.sh` explicitly adds `DNS:apollo.local`.

## Check your understanding

<details>
<summary>1. Why does a <code>404 Not Found</code> from Traefik rule out a backend Pod crash, whereas <code>503 Service Unavailable</code> points straight at the backend?</summary>

Traefik returns `404` itself when no `Ingress` rule matches the `Host` header or path—no backend Pod is ever contacted. A `503` means Traefik matched an `Ingress` rule, looked up the target Service's `EndpointSlice`, and found zero ready endpoints.
</details>

<details>
<summary>2. Why does <code>00-traefik-rbac-and-class.yaml</code> create a <code>ClusterRole</code> with <code>endpointslices</code> permission instead of routing via <code>ClusterIP</code>?</summary>

Traefik watches `Ingress`, `Service`, `Secret`, and `EndpointSlice` objects across both `apollo-airlines-apps` and `apollo-airlines-ui` and proxies HTTP directly to ready Pod IPs listed in `EndpointSlice`, bypassing `kube-proxy` `ClusterIP` NAT.
</details>

<details>
<summary>3. Why did Stage 2 Substage 3 duplicate <code>apollo-tls-secret</code> into both <code>apollo-airlines-apps</code> and <code>apollo-airlines-ui</code>?</summary>

A `networking.k8s.io/v1` `Ingress` can only reference `spec.tls[].secretName` in its **own** namespace. Because `frontend` lives in `apollo-airlines-ui` and the APIs live in `apollo-airlines-apps`, `generate-certs.sh` creates `apollo-tls-secret` in both namespaces.
</details>

<details>
<summary>4. You delete the <code>traefik</code> <code>DaemonSet</code> while leaving all five <code>Ingress</code> objects intact. What happens to traffic and to the <code>Ingress</code> objects?</summary>

External HTTP/HTTPS traffic fails immediately (`Connection refused`) because nothing listens on `targetPort` `8000`/`8443`. The `Ingress` objects remain unchanged in `etcd` and take effect again as soon as the `DaemonSet` is reapplied.
</details>

Ingress combines platform listener/TLS settings and application routes inside one object and relies on controller-specific annotations for redirects or traffic splitting. Substage 4 swaps Traefik's `NodePort` Service for [LoadBalancer Services and MetalLB](./metallb-and-loadbalancer), and Substage 5 transitions to [Gateway API](./gateway-api) (`Envoy Gateway v1.5.0`) to split ownership cleanly.

## References

- [Kubernetes Documentation: Ingress](https://kubernetes.io/docs/concepts/services-networking/ingress/)
- [Kubernetes Documentation: Ingress Controllers](https://kubernetes.io/docs/concepts/services-networking/ingress-controllers/)
- [Kubernetes Documentation: TLS Secrets](https://kubernetes.io/docs/concepts/configuration/secret/#tls-secrets)
- [Traefik Kubernetes Ingress Provider](https://doc.traefik.io/traefik/providers/kubernetes-ingress/)
