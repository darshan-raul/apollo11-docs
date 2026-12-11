---
title: "Operate the edge: Ingress, Gateway routes and TLS"
description: "Add a new host to Traefik Ingress and Envoy Gateway, give it TLS, and diagnose 404, 503, route-not-accepted and certificate failures with real Apollo11 Stage 2 objects."
---

# Operate the edge: Ingress, Gateway routes and TLS

*Stage 2 · Guidance · operating tasks*

This page follows the [Stage 2 walkthrough](../stage-2). In the walkthrough, `apply.sh` created every edge object. Here you write and break the objects yourself, then repair them. All names come from `Apollo11/stages/stage2` at the pinned commit. Run commands from the `Apollo11` repo root with context `kind-apollo11`.

:::caution[Unverified]
These tasks were checked against the Stage 2 manifests, `apply.sh`, and the upstream Traefik v3.1 and Envoy Gateway v1.5.0 sources. They have not been recorded on a live cluster. Exact log lines, condition messages and Envoy cluster names may differ slightly. Trust the condition **types** and **reasons** over the message text.
:::

**You will be able to:**
- Expose an existing Service on a new hostname through a Traefik `Ingress` and through a Gateway API `HTTPRoute`, with TLS.
- Tell what a 404 means for each controller, and make Traefik return 503 on purpose.
- Reproduce and fix the three common "route not attached" failures: `NotAllowedByListeners`, a misspelled `parentRef`, and `NoMatchingListenerHostname`.
- Read Envoy access-log `response_flags` and the Envoy admin `config_dump`.
- Inspect, rotate and add edge certificates.

## Before you start

| Tasks | Substage | Command |
|---|---|---|
| 1–3 (Traefik) | 3 | `bash stages/stage2/scripts/apply.sh --substage 3 --skip-build` |
| 4–9 (Envoy Gateway) | 5 | `bash stages/stage2/scripts/apply.sh --substage 5` (rebuilds the HTTPS frontend) |

- **Docker Desktop (macOS/Windows):** in Tasks 4–9, prefix the `curl` commands that target `$GW` with `docker exec apollo11-control-plane` (the node image ships `curl`). For `--cacert` checks, use the port-forward route in [Local Gateway and browser access](../labs/local-access#https-through-a-local-port-forward).
- Every task ends with a restore command. If you get lost, re-run `apply.sh` for the substage.

### The request path and who owns each hop

When something fails, find the first hop that is wrong; everything downstream is noise:

<LayerStack
  title="Stage 2 Seven-Hop Edge Request Path (Client → Backend Pod)"
  subtitle="Trace each hop in order—click any layer to inspect the Kubernetes object, healthy condition, and first command."
  direction="top-down"
  layers={[
    {
      id: "h1",
      name: "1. Name (CoreDNS)",
      badge: "kube-system",
      sublabel: "nslookup <svc>.<ns> -> 10.96.x.x",
      tone: "control",
      items: ["Corefile", "Pod /etc/resolv.conf"],
      detail: "Resolves cross-namespace ClusterIPs inside the cluster. Check first with: kubectl exec -n apollo-airlines-ui curl-client -- nslookup booking.apollo-airlines-apps"
    },
    {
      id: "h2",
      name: "2. Edge Address (MetalLB)",
      badge: "172.18.0.50",
      sublabel: "IPAddressPool + L2Advertisement",
      tone: "edge",
      items: ["EXTERNAL-IP set", "IPAllocated + nodeAssigned"],
      detail: "Controller allocates the LoadBalancer IP; speaker answers L2 ARP. Check with: kubectl get svc -n envoy-gateway-system"
    },
    {
      id: "h3",
      name: "3. Edge Listener (Gateway)",
      badge: ":80 / :443 TLS",
      sublabel: "Gateway/apollo-gateway listeners",
      tone: "control",
      items: ["Accepted=True", "Programmed=True", "ResolvedRefs=True"],
      detail: "Platform team listener ports, allowedRoutes, and TLS Secret (apollo-tls-secret). Check: kubectl get gateway apollo-gateway -n apollo-airlines-apps -o yaml"
    },
    {
      id: "h4",
      name: "4. Route (HTTPRoute + ReferenceGrant)",
      badge: "xDS control",
      sublabel: "Hostnames, paths, filters, backendRefs",
      tone: "workload",
      items: ["Accepted=True", "ResolvedRefs=True", "ReferenceGrant"],
      detail: "Maps *.apollo.local hostnames to backend Services and needs ReferenceGrant for cross-namespace targets. Check: kubectl get httproute -A"
    },
    {
      id: "h5",
      name: "5. Data Plane (Envoy Proxy)",
      badge: "envoy-gateway-system",
      sublabel: "Access log response_code & response_flags",
      tone: "warn",
      items: ["NR (404)", "UH / UF (503)", "- (500 / 200)"],
      detail: "Terminates TLS via xDS and dispatches HTTP. Check: kubectl logs -n envoy-gateway-system -l gateway.envoyproxy.io/owning-gateway-name=apollo-gateway -c envoy"
    },
    {
      id: "h6",
      name: "6. Service & EndpointSlice",
      badge: "ClusterIP NAT",
      sublabel: "Selector + ready=true endpoints",
      tone: "data",
      items: ["ready=true", "targetPort == containerPort"],
      detail: "Only Ready Pod IPs receive traffic from Envoy's EDS cluster. Check: kubectl get endpointslice -n <ns> -l kubernetes.io/service-name=<svc>"
    },
    {
      id: "h7",
      name: "7. Backend Pod",
      badge: "1/1 Ready",
      sublabel: "/readyz HTTP 200",
      tone: "data",
      items: ["Running", "App logs", "DB reachable"],
      detail: "Serves the actual HTTP response. Check: kubectl get pods -n <ns> -o wide"
    }
  ]}
/>

<DiagnosticTree
  title="Edge Status & TLS Error Triage"
  subtitle="Select the HTTP status or TLS error you observe to jump to the Envoy flag / condition and fix."
  branches={[
    {
      id: "e404",
      symptom: "Envoy 404 (flag NR)",
      badge: "No Route",
      tone: "warn",
      owner: "HTTPRoute hostnames/paths or attachment",
      command: "kubectl get httproute -A && kubectl logs -n envoy-gateway-system -l gateway.envoyproxy.io/owning-gateway-name=apollo-gateway -c envoy --tail=20",
      lookFor: "response_flags: \"NR\" (No Route). Either Host/path didn't match, or the HTTPRoute failed to attach.",
      fix: "Verify HTTPRoute hostnames, path matches, and status.parents conditions."
    },
    {
      id: "e500",
      symptom: "Envoy 500 (ResolvedRefs=False)",
      badge: "Bad backendRef",
      tone: "danger",
      owner: "HTTPRoute backendRefs or ReferenceGrant",
      command: "kubectl describe httproute <name> -n <ns>",
      lookFor: "ResolvedRefs=False (BackendNotFound for wrong Service/port, or RefNotPermitted for missing ReferenceGrant).",
      fix: "Fix backendRefs name/port or create a ReferenceGrant in the target Service's namespace."
    },
    {
      id: "e503",
      symptom: "Envoy 503 (flag UH / UF)",
      badge: "No healthy upstream",
      tone: "danger",
      owner: "Backend Service selector, targetPort, or Pods",
      command: "kubectl get endpointslice -n apollo-airlines-apps -l kubernetes.io/service-name=<svc> -o wide",
      lookFor: "UH (no ready endpoints) or UF (upstream connection refused on wrong targetPort).",
      fix: "Restore backend Pods to 1/1 Ready or fix Service selector / targetPort."
    },
    {
      id: "r-attach",
      symptom: "HTTPRoute empty status / Accepted=False",
      badge: "parentRefs / listener",
      tone: "control",
      owner: "parentRefs or Gateway listener",
      command: "kubectl get httproute <name> -n <ns> -o jsonpath='{.status}{\"\\n\"}'",
      lookFor: "Empty status = misspelled parentRefs or missing namespace; Accepted=False = NotAllowedByListeners or NoMatchingListenerHostname.",
      fix: "Correct parentRefs or update Gateway listener allowedRoutes / hostname."
    },
    {
      id: "t404",
      symptom: "Traefik 404 (Substage 3)",
      badge: "allowEmptyServices=false",
      tone: "control",
      owner: "Ingress rule, class, or empty EndpointSlice",
      command: "kubectl get ingress -A && kubectl logs -n kube-system -l app=traefik --tail=15",
      lookFor: "Ingress class != traefik, wrong Host, or empty backend (Traefik returns 404 instead of 503 unless allowEmptyServices=true).",
      fix: "Set ingressClassName: traefik and verify backend EndpointSlice has Ready Pods."
    },
    {
      id: "curl60",
      symptom: "curl exit 60 (TLS / SAN error)",
      badge: "Certificate mismatch",
      tone: "warn",
      owner: "Listener certificateRefs or stale /tmp/apollo-ca.crt",
      command: "openssl s_client -connect $GW:443 -servername identity.apollo.local </dev/null 2>/dev/null | openssl x509 -noout -subject -ext subjectAltName",
      lookFor: "Wildcard *.apollo.local covers only 1 DNS label (v2.api fails), or /tmp/apollo-ca.crt is stale after --rotate.",
      fix: "Re-extract tls.crt into /tmp/apollo-ca.crt or add a listener/Secret covering the exact domain."
    }
  ]}
/>

| Hop | Object(s) | Healthy looks like | First command |
|---|---|---|---|
| Name | CoreDNS (`kube-system`), Pod `/etc/resolv.conf` | `nslookup <svc>.<ns>` returns a `10.96.x.x` address | `kubectl exec -n apollo-airlines-ui curl-client -- nslookup booking.apollo-airlines-apps` |
| Edge address | MetalLB `IPAddressPool`, proxy `Service` `type: LoadBalancer` | `EXTERNAL-IP` set, `IPAllocated` + `nodeAssigned` events | `kubectl get svc -n envoy-gateway-system` |
| Edge listener | `Gateway` listeners | `Accepted=True`, `Programmed=True`, listener `ResolvedRefs=True` | `kubectl get gateway apollo-gateway -n apollo-airlines-apps -o yaml` |
| Route | `HTTPRoute`, `ReferenceGrant` | `Accepted=True`, `ResolvedRefs=True` per parent | `kubectl get httproute -A` |
| Data plane | Envoy proxy Pod (`envoy-gateway-system`) | access log `response_code` 2xx, `response_flags` `-` | `kubectl logs -n envoy-gateway-system -l gateway.envoyproxy.io/owning-gateway-name=apollo-gateway -c envoy` |
| Service | `Service`, `EndpointSlice` | at least one endpoint `ready=true` | `kubectl get endpointslice -n <ns> -l kubernetes.io/service-name=<svc>` |
| Pod | Deployment Pods | `READY 1/1`, `/readyz` 200 | `kubectl get pods -n <ns> -o wide` |

What the Envoy Gateway edge status code tells you: `404` (`NR`) means no route matched `Host`/path; `500` means a route matched but its `backendRef` failed resolution (wrong port, missing Service, missing `ReferenceGrant`); `503` (`UH`/`UF`) means the backend resolved but has no healthy endpoints or refused connection; curl exit `60` means a wrong/missing certificate or SAN mismatch; timeout means the edge IP is unreachable from where you ran `curl`.

## Task 1: Expose `notification` through Traefik on a new host

Substage 3 ships Ingresses for `frontend`, `identity`, `flight`, `booking` and `search` (`03-traefik-ingress-tls/02-ingress-frontend.yaml`, `03-ingress-apps.yaml`). It has none for `notification` (Service `notification:8084` in `apollo-airlines-apps`).

1. Confirm the host is unknown to Traefik:
   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: notification.apollo.local' http://localhost:30080/healthz
   ```
   ```text
   404
   ```
2. Write the Ingress. The TLS Secret must sit in the Ingress's own namespace. `apollo-tls-secret` already exists in `apollo-airlines-apps`.
   ```bash
   cat <<'EOF' | kubectl apply -f -
   apiVersion: networking.k8s.io/v1
   kind: Ingress
   metadata:
     name: notification
     namespace: apollo-airlines-apps
   spec:
     ingressClassName: traefik          # must match IngressClass/traefik
     tls:
       - hosts: [notification.apollo.local]
         secretName: apollo-tls-secret
     rules:
       - host: notification.apollo.local
         http:
           paths:
             - path: /
               pathType: Prefix
               backend:
                 service:
                   name: notification
                   port:
                     number: 8084
   EOF
   ```
3. Test HTTP and verified HTTPS:
   ```bash
   curl -s -H 'Host: notification.apollo.local' http://localhost:30080/healthz
   kubectl -n apollo-airlines-apps get secret apollo-tls-secret -o jsonpath='{.data.tls\.crt}' | base64 -d > /tmp/apollo-ca.crt
   curl -s --cacert /tmp/apollo-ca.crt --resolve notification.apollo.local:30443:127.0.0.1 \
     https://notification.apollo.local:30443/healthz
   ```
   ```text
   {"status":"ok"}
   {"status":"ok"}
   ```
   - The `*.apollo.local` wildcard already covers `notification.apollo.local`, so no new certificate is needed.

| If it fails | Likely cause | Check |
|---|---|---|
| Still `404` | Wrong `ingressClassName`, host typo, or Traefik has not seen the object yet | `kubectl describe ingress notification -n apollo-airlines-apps`; `kubectl logs -n kube-system -l app=traefik --tail=20` |
| `404` and the Service has no ready Pods | Traefik drops Ingress backends with no endpoints (see Task 3) | `kubectl get endpointslice -n apollo-airlines-apps -l kubernetes.io/service-name=notification` |
| curl exit `60` | `/tmp/apollo-ca.crt` is stale (Secret was regenerated) | Re-extract the certificate |
| curl exit `7` (refused) | Not on Substage 3, or Traefik not running | `kubectl get pods -n kube-system -l app=traefik` |

## Task 2: IngressClass mismatch and the Traefik access log

The Traefik DaemonSet runs with `--accesslog=true` (`01-traefik-daemonset.yaml`), so every request leaves one line in its log.

1. Change the class to one no controller owns:
   ```bash
   kubectl patch ingress notification -n apollo-airlines-apps --type=merge -p '{"spec":{"ingressClassName":"nginx"}}'
   curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: notification.apollo.local' http://localhost:30080/healthz
   kubectl get ingress notification -n apollo-airlines-apps
   kubectl logs -n kube-system -l app=traefik --tail=3
   ```
   ```text
   404
   NAME           CLASS   HOSTS                       ADDRESS   PORTS     AGE
   notification   nginx   notification.apollo.local             80, 443   2m
   10.244.0.1 - - [..] "GET /healthz HTTP/1.1" 404 19 "-" "-" 42 "-" "-" 0ms
   ```
   - The API server stores the Ingress happily. Traefik ignores it because its class is not `traefik`.
   - In Traefik's common-log format, the two `"-"` fields after the request counter are the **router** and **backend URL**. `"-"` means no router matched. A matched request shows a router name such as `notification-apollo-airlines-apps-notification-apollo-local@kubernetes` and the Pod `IP:port`.
2. Restore:
   ```bash
   kubectl patch ingress notification -n apollo-airlines-apps --type=merge -p '{"spec":{"ingressClassName":"traefik"}}'
   ```

| If it fails | Likely cause | Check |
|---|---|---|
| No access-log lines | You read the wrong Pod, or the request never reached Traefik | `kubectl get pods -n kube-system -l app=traefik -o wide` |
| `kubectl get ingressclass` shows nothing | Substage 5 deleted Traefik | Re-apply Substage 3 |

## Task 3: Why Traefik says 404, not 503, for a backend with no Pods (and how to change it)

- **Rule (Traefik v3.1 Kubernetes Ingress provider):** `providers.kubernetesIngress.allowEmptyServices` defaults to `false`. When a Service has no ready endpoints, Traefik skips that backend and the client gets **404**, the same as an unknown host. With the flag set to `true`, Traefik keeps the route and returns **503**.

1. Empty the backend:
   ```bash
   kubectl scale deploy notification -n apollo-airlines-apps --replicas=0
   curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: notification.apollo.local' http://localhost:30080/healthz
   kubectl logs -n kube-system -l app=traefik --tail=20 | grep -i notification
   ```
   ```text
   404
   ... a log line mentioning apollo-airlines-apps/notification and missing endpoints ...
   ```
2. Turn on `allowEmptyServices`, plus the read-only dashboard API (`--api.insecure=true` serves the dashboard on port `8080` inside the Pod):
   ```bash
   kubectl -n kube-system patch ds traefik --type=json -p '[
     {"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--providers.kubernetesingress.allowEmptyServices=true"},
     {"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--api.insecure=true"}]'
   kubectl -n kube-system rollout status ds/traefik
   curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: notification.apollo.local' http://localhost:30080/healthz
   ```
   ```text
   503
   ```
3. Read the live routing table through the dashboard API. In a second terminal, run `kubectl -n kube-system port-forward ds/traefik 8080:8080`, then:
   ```bash
   curl -s localhost:8080/api/http/routers | jq -r '.[] | "\(.name)  \(.rule)  \(.status)"'
   ```
   - `http://localhost:8080/dashboard/` shows the same data in a browser.
4. Restore everything:
   ```bash
   kubectl scale deploy notification -n apollo-airlines-apps --replicas=2
   kubectl apply -f stages/stage2/k8s/substages/03-traefik-ingress-tls/01-traefik-daemonset.yaml
   kubectl delete ingress notification -n apollo-airlines-apps
   ```

| If it fails | Likely cause | Check |
|---|---|---|
| Still `404` after the patch | The DaemonSet has not rolled | `kubectl -n kube-system get pods -l app=traefik` (Pod age) |
| Port-forward refuses `8080` | `--api.insecure=true` is missing | `kubectl -n kube-system get ds traefik -o jsonpath='{.spec.template.spec.containers[0].args}'` |

- **Middlewares:** Traefik middlewares (header rewrites, redirects, rate limits) need Traefik's own CRDs (`traefik.io/v1alpha1`). Stage 2 does not install them. Apollo uses Gateway API filters instead (Task 4).
- **Removing Traefik by hand** (what `apply.sh --substage 5` does before installing Envoy Gateway): delete Ingresses in both namespaces, then Service, DaemonSet, IngressClass, ClusterRoleBinding, ClusterRole and ServiceAccount `traefik` (exact list in [`05-envoy-gateway/README.md` §1.1](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage2/k8s/substages/05-envoy-gateway/README.md)).

## Task 4: Add a new host with path routing through Envoy Gateway

Switch to Substage 5 first. Then set the Gateway address and the certificate used by every later task:

```bash
GW=$(kubectl get gateway apollo-gateway -n apollo-airlines-apps -o jsonpath='{.status.addresses[0].value}'); echo "$GW"
kubectl -n apollo-airlines-apps get secret apollo-tls-secret -o jsonpath='{.data.tls\.crt}' | base64 -d > /tmp/apollo-ca.crt
```

1. Create one host, `api.apollo.local`, that splits by path across two Services and adds a response header with a standard filter:
   ```bash
   cat <<'EOF' | kubectl apply -f -
   apiVersion: gateway.networking.k8s.io/v1
   kind: HTTPRoute
   metadata:
     name: api
     namespace: apollo-airlines-apps
   spec:
     parentRefs:
       - name: apollo-gateway               # same namespace, so no namespace field
     hostnames: ["api.apollo.local"]
     rules:
       - matches:
           - path: {type: PathPrefix, value: /api/flights}
         backendRefs:
           - {name: flight, port: 8081}
       - matches:
           - path: {type: PathPrefix, value: /api/search}
         filters:
           - type: ResponseHeaderModifier
             responseHeaderModifier:
               add: [{name: X-Apollo-Route, value: api-search}]
         backendRefs:
           - {name: search, port: 8083}
   EOF
   kubectl get httproute api -n apollo-airlines-apps \
     -o jsonpath='{range .status.parents[*].conditions[*]}{.type}={.status} {.reason}{"\n"}{end}'
   ```
   ```text
   Accepted=True Accepted
   ResolvedRefs=True ResolvedRefs
   ```
2. Test with TLS verification on:
   ```bash
   curl -s --cacert /tmp/apollo-ca.crt --resolve api.apollo.local:443:$GW \
     https://api.apollo.local/api/flights | jq '.flights | length'
   curl -s -D - -o /dev/null --cacert /tmp/apollo-ca.crt --resolve api.apollo.local:443:$GW \
     'https://api.apollo.local/api/search?origin=X' | grep -i x-apollo-route
   curl -s -o /dev/null -w '%{http_code}\n' --cacert /tmp/apollo-ca.crt --resolve api.apollo.local:443:$GW \
     https://api.apollo.local/healthz
   ```
   ```text
   <a number greater than 0>
   x-apollo-route: api-search
   404
   ```
   - `/healthz` matches no rule on this host, so Envoy answers 404 itself.
   - Rules match by precision, not file order: an `Exact` path beats a `PathPrefix`, and a longer prefix beats a shorter one.
   - Preview route edits first with `kubectl diff -f <file>` and `kubectl apply --dry-run=server -f <file>`. Server-side dry-run validates the Gateway API CRD schema (such as a misspelled `pathType`), but cannot prove the route will attach or resolve—only `status.parents` after apply proves that.
3. To open it in a browser on Linux, add `api.apollo.local` to the `# Apollo11 lab` line in `/etc/hosts` ([Local access](../labs/local-access#browser-on-a-routable-linux-host)).
4. Keep `HTTPRoute/api` for Task 8. Delete it at the end with `kubectl delete httproute api -n apollo-airlines-apps`.

| If it fails | Likely cause | Check |
|---|---|---|
| No `status.parents` | `parentRefs` names a Gateway that does not exist (Task 6) | `kubectl get gateway -A` |
| `ResolvedRefs=False` | Service name or port wrong (`BackendNotFound`), or a cross-namespace backend without a `ReferenceGrant` (`RefNotPermitted`) | `kubectl get svc -n apollo-airlines-apps` |
| `404` on every path | Host header or `--resolve` hostname differs from `hostnames` | Compare with `kubectl get httproute api -n apollo-airlines-apps -o yaml` |
| curl exit `60` | The hostname is not covered by the certificate. `*.apollo.local` covers **one** label only, so `v2.api.apollo.local` fails | `openssl x509 -in /tmp/apollo-ca.crt -noout -ext subjectAltName` |

## Task 5: Reproduce `NotAllowedByListeners`

Both listeners in `05-envoy-gateway/01-gateway.yaml` use `allowedRoutes.namespaces.from: All`. `HTTPRoute/frontend` lives in `apollo-airlines-ui`, a different namespace from the Gateway.

1. Restrict both listeners to the Gateway's own namespace:
   ```bash
   kubectl patch gateway apollo-gateway -n apollo-airlines-apps --type=json -p '[
     {"op":"replace","path":"/spec/listeners/0/allowedRoutes/namespaces/from","value":"Same"},
     {"op":"replace","path":"/spec/listeners/1/allowedRoutes/namespaces/from","value":"Same"}]'
   kubectl get httproute frontend -n apollo-airlines-ui \
     -o jsonpath='{range .status.parents[*].conditions[*]}{.type}={.status} {.reason}{"\n"}{end}'
   curl -s -o /dev/null -w 'frontend %{http_code}\n' -H 'Host: frontend.apollo.local' http://$GW/
   curl -s -o /dev/null -w 'identity %{http_code}\n' -H 'Host: identity.apollo.local' http://$GW/healthz
   ```
   ```text
   Accepted=False NotAllowedByListeners
   ResolvedRefs=True ResolvedRefs
   frontend 404
   identity 200
   ```
   - The route is fine. The **Gateway** refuses it. You fix the listener, not the route.
   - Inspect per-listener attachment counts and health directly:
     ```bash
     kubectl get gateway apollo-gateway -n apollo-airlines-apps \
       -o jsonpath='{range .status.listeners[*]}{.name}: attachedRoutes={.attachedRoutes} {range .conditions[*]}{.type}={.status} {end}{"\n"}{end}'
     ```
     Routes without `sectionName` attach to both `http` and `https`; `https-redirect` binds only to `http`, so `http` and `https` counts differ by one. A single listener can also turn unhealthy (`ResolvedRefs=False` / `InvalidCertificateRef` if `apollo-tls-secret` is deleted) while `http` keeps serving and the Gateway stays `Programmed=True`.
2. Restore:
   ```bash
   kubectl apply -f stages/stage2/k8s/substages/05-envoy-gateway/01-gateway.yaml
   ```

| If it fails | Likely cause | Check |
|---|---|---|
| Still `Accepted=True` | The patch hit the wrong listener index | `kubectl get gateway apollo-gateway -n apollo-airlines-apps -o jsonpath='{.spec.listeners[*].allowedRoutes}'` |
| `frontend` still `404` after the restore | Status is still converging | Wait a few seconds; re-read the conditions |

## Task 6: A misspelled `parentRef` produces no status at all

```bash
cat <<'EOF' | kubectl apply -f -
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: parent-typo
  namespace: apollo-airlines-apps
spec:
  parentRefs:
    - name: apollo-gatway        # typo
  hostnames: ["typo.apollo.local"]
  rules:
    - backendRefs: [{name: notification, port: 8084}]
EOF
kubectl get httproute parent-typo -n apollo-airlines-apps -o jsonpath='{.status}{"\n"}'
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: typo.apollo.local' http://$GW/healthz
```
```text
{}            (or {"parents":[]})
404
```

- **What it means:** no controller claims this route, so nobody writes its status. `Accepted=False` means "a Gateway looked and said no". An **empty** status means "no Gateway looked".
- **Fix:** `kubectl patch httproute parent-typo -n apollo-airlines-apps --type=json -p '[{"op":"replace","path":"/spec/parentRefs/0/name","value":"apollo-gateway"}]'` returns `200`. Then delete it: `kubectl delete httproute parent-typo -n apollo-airlines-apps`.

| If it fails | Likely cause | Check |
|---|---|---|
| Status empty even with the right name | The Gateway is in another namespace and `parentRefs[0].namespace` is missing | Compare with `07-httproute-frontend.yaml` |
| Status names an unknown `sectionName` | `sectionName` must equal a listener name (`http`, `https`) | `kubectl get gateway apollo-gateway -n apollo-airlines-apps -o jsonpath='{.spec.listeners[*].name}'` |

## Task 7: Reproduce `NoMatchingListenerHostname`

A listener with a `hostname` only accepts routes whose `hostnames` overlap with it. Apollo's listeners have no hostname, so they accept everything.

```bash
kubectl patch gateway apollo-gateway -n apollo-airlines-apps --type=json -p '[
  {"op":"add","path":"/spec/listeners/0/hostname","value":"*.apollo.test"},
  {"op":"add","path":"/spec/listeners/1/hostname","value":"*.apollo.test"}]'
kubectl get httproute identity -n apollo-airlines-apps \
  -o jsonpath='{range .status.parents[*].conditions[*]}{.type}={.status} {.reason}{"\n"}{end}'
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: identity.apollo.local' http://$GW/healthz
kubectl apply -f stages/stage2/k8s/substages/05-envoy-gateway/01-gateway.yaml   # restore
```
```text
Accepted=False NoMatchingListenerHostname
ResolvedRefs=True ResolvedRefs
404
```

| If it fails | Likely cause | Check |
|---|---|---|
| Only some routes fail | You patched one listener; the route still attaches through the other | Patch both, or set `sectionName` on the route |

## Task 8: Read Envoy's own evidence (access log, admin `config_dump`, clusters)

Envoy Gateway v1.5.0 writes a JSON access log to stdout by default. It also binds the Envoy admin API to `127.0.0.1:19000` inside each proxy Pod.

1. Generate three outcomes, then read the log:
   ```bash
   curl -s -o /dev/null -H 'Host: nothing.apollo.local' http://$GW/          # no route
   kubectl scale deploy notification -n apollo-airlines-apps --replicas=0
   curl -s -o /dev/null -H 'Host: notification.apollo.local' http://$GW/healthz   # no ready Pods
   kubectl scale deploy notification -n apollo-airlines-apps --replicas=2
   curl -s -o /dev/null -H 'Host: flight.apollo.local' http://$GW/healthz    # healthy
   kubectl logs -n envoy-gateway-system -l gateway.envoyproxy.io/owning-gateway-name=apollo-gateway \
     -c envoy --tail=50 | grep '^{' | \
     jq -c '{host: .[":authority"], code: .response_code, flags: .response_flags, upstream: .upstream_host, route: .route_name}'
   ```
   ```text
   {"host":"nothing.apollo.local","code":404,"flags":"NR","upstream":null,"route":null}
   {"host":"notification.apollo.local","code":503,"flags":"UH","upstream":null,"route":"httproute/apollo-airlines-apps/notification/rule/0/match/0/..."}
   {"host":"flight.apollo.local","code":200,"flags":"-","upstream":"10.244.x.y:8081","route":"httproute/apollo-airlines-apps/flight/rule/0/match/0/..."}
   ```

   | `response_flags` | Meaning | Where to look next |
   |---|---|---|
   | `NR` | No route: no `HTTPRoute` matched host and path | `kubectl get httproute -A`; Tasks 5–7 |
   | `UH` | No healthy upstream: route matched, zero ready endpoints | EndpointSlice; selector; readiness |
   | `UF` / `URX` | Upstream connection failure / retries exhausted | `targetPort`; the Pod's listening port |
   | `DC` / `UC` | Downstream or upstream closed the connection | App logs |
   | `-` with code `500` and no upstream | Route matched but the backend could not be resolved (`ResolvedRefs=False`) | Route conditions |

2. Ask Envoy what it was told. In a second terminal:
   ```bash
   ENVOY_POD=$(kubectl -n envoy-gateway-system get pod \
     -l gateway.envoyproxy.io/owning-gateway-name=apollo-gateway -o jsonpath='{.items[0].metadata.name}')
   kubectl -n envoy-gateway-system port-forward "pod/$ENVOY_POD" 19000:19000
   ```
   Then in the first terminal:
   ```bash
   curl -s 'localhost:19000/config_dump?resource=dynamic_route_configs' | jq -r '.. | .domains? // empty | .[]' | sort -u
   curl -s localhost:19000/clusters | grep -E '^httproute/apollo-airlines-apps/flight/.*::health_flags'
   ```
   ```text
   api.apollo.local
   booking.apollo.local
   ...
   httproute/apollo-airlines-apps/flight/rule/0::10.244.1.7:8081::health_flags::healthy
   httproute/apollo-airlines-apps/flight/rule/0::10.244.2.9:8081::health_flags::healthy
   ```
   - Each route hostname appears in `domains` (some versions also list a `host:*` port variant).
   - A host missing from `domains` is a control-plane problem (route status). A host present with no healthy cluster members is an endpoint problem.
   - The optional `egctl` CLI (`go install github.com/envoyproxy/gateway/cmd/egctl@v1.5.0`) *(unverified)* prints the same data without a port-forward: `egctl config envoy-proxy route -n envoy-gateway-system "$ENVOY_POD"`, `egctl config envoy-proxy cluster -n envoy-gateway-system "$ENVOY_POD"`, and `egctl x status httproute -A`. It is not installed by the course.

| If it fails | Likely cause | Check |
|---|---|---|
| `jq: parse error` | Non-JSON lines (Envoy startup logs) | Keep the `grep '^{'` filter |
| `error: container envoy not found` | The proxy Pod has `envoy` and `shutdown-manager` containers; the name differs in your version | `kubectl -n envoy-gateway-system get pod "$ENVOY_POD" -o jsonpath='{.spec.containers[*].name}'` |
| Port-forward fails | Wrong Pod or port | `kubectl -n envoy-gateway-system get pods` |

## Task 9: Inspect, rotate and add edge certificates

1. **See the certificate Envoy actually serves** (SNI chooses it):
   ```bash
   openssl s_client -connect "$GW:443" -servername identity.apollo.local </dev/null 2>/dev/null \
     | openssl x509 -noout -subject -serial -enddate -ext subjectAltName
   ```
   ```text
   subject=CN = *.apollo.local
   serial=...
   notAfter=<365 days after generation>
   X509v3 Subject Alternative Name:
       DNS:*.apollo.local, DNS:apollo.local
   ```
2. **Rotate without restarting Envoy:**
   ```bash
   kubectl -n envoy-gateway-system get pods -l gateway.envoyproxy.io/owning-gateway-name=apollo-gateway   # note AGE
   bash stages/stage2/k8s/substages/03-traefik-ingress-tls/generate-certs.sh --rotate --context kind-apollo11
   sleep 10
   openssl s_client -connect "$GW:443" -servername identity.apollo.local </dev/null 2>/dev/null | openssl x509 -noout -serial
   kubectl -n apollo-airlines-apps get secret apollo-tls-secret -o jsonpath='{.data.tls\.crt}' | base64 -d > /tmp/apollo-ca.crt
   ```
   - The serial changes and the Pod age does not. Envoy Gateway pushes the new Secret over xDS.
   - Re-extract `/tmp/apollo-ca.crt`; the old copy now fails with exit 60.
3. **Serve a different domain with its own certificate.** `*.apollo.local` cannot cover `demo.apollo.test`. Add a second HTTPS listener with a hostname and its own Secret:
   ```bash
   TMP=$(mktemp -d)
   openssl req -x509 -nodes -days 30 -newkey rsa:2048 -keyout "$TMP/tls.key" -out "$TMP/tls.crt" \
     -subj '/CN=*.apollo.test' -addext 'subjectAltName=DNS:*.apollo.test' 2>/dev/null
   kubectl -n apollo-airlines-apps create secret tls apollo-test-tls --cert="$TMP/tls.crt" --key="$TMP/tls.key"
   kubectl patch gateway apollo-gateway -n apollo-airlines-apps --type=json -p '[{"op":"add","path":"/spec/listeners/-","value":
     {"name":"https-test","port":443,"protocol":"HTTPS","hostname":"*.apollo.test",
      "tls":{"mode":"Terminate","certificateRefs":[{"name":"apollo-test-tls"}]},
      "allowedRoutes":{"namespaces":{"from":"Same"}}}}]'
   cat <<'EOF' | kubectl apply -f -
   apiVersion: gateway.networking.k8s.io/v1
   kind: HTTPRoute
   metadata: {name: demo-test, namespace: apollo-airlines-apps}
   spec:
     parentRefs: [{name: apollo-gateway, sectionName: https-test}]
     hostnames: ["demo.apollo.test"]
     rules:
       - backendRefs: [{name: notification, port: 8084}]
   EOF
   kubectl get gateway apollo-gateway -n apollo-airlines-apps \
     -o jsonpath='{range .status.listeners[*]}{.name}: {range .conditions[*]}{.type}={.status} {end}{"\n"}{end}'
   curl -s --cacert "$TMP/tls.crt" --resolve demo.apollo.test:443:$GW https://demo.apollo.test/healthz
   ```
   ```text
   http: Accepted=True Programmed=True ResolvedRefs=True ...
   https: Accepted=True Programmed=True ResolvedRefs=True ...
   https-test: Accepted=True Programmed=True ResolvedRefs=True ...
   {"status":"ok"}
   ```
   - Two HTTPS listeners share port `443`. Envoy picks the certificate by SNI, and the more specific hostname wins.
4. **Restore:**
   ```bash
   kubectl delete httproute demo-test api -n apollo-airlines-apps
   kubectl delete secret apollo-test-tls -n apollo-airlines-apps
   kubectl apply -f stages/stage2/k8s/substages/05-envoy-gateway/01-gateway.yaml
   rm -rf "$TMP"
   ```

| If it fails | Likely cause | Check |
|---|---|---|
| `https-test` `ResolvedRefs=False InvalidCertificateRef` | Secret missing or in another namespace | `kubectl get secret apollo-test-tls -n apollo-airlines-apps` |
| `https-test` `Conflicted=True` | Hostname clash with another listener on the same port | Listener `hostname` values |
| curl exit `60` on `demo.apollo.test` | Envoy served the `*.apollo.local` certificate: the listener is not programmed or SNI was not sent | Listener conditions; always use `--resolve`, not an IP URL |
| After `--rotate`, browsers still warn | You trusted the old certificate | Re-import the new one ([Local access](../labs/local-access#clean-up-host-changes)) |

- **mkcert:** if you load an mkcert certificate instead, `tls.crt` is no longer self-signed. Verify with `--cacert "$(mkcert -CAROOT)/rootCA.pem"`, not the extracted `tls.crt`.
- **cert-manager:** the verified stages do not install it. Its `Certificate` object would write the same `kubernetes.io/tls` Secret that `generate-certs.sh` writes. The Gateway YAML would not change.
- **Envoy Gateway lifecycle *(unverified)*:**
  - *Install:* `05-envoy-gateway/00-envoy-gateway-install.yaml` bundles Gateway API CRDs, Envoy Gateway CRDs and the controller, applied with `--server-side` because the CRDs exceed the client-side `last-applied-configuration` annotation limit. `GatewayClass/eg` is applied separately (`00a-gatewayclass.yaml`).
  - *Upgrade:* read the release notes, apply with `kubectl apply --server-side --force-conflicts -f <new-install.yaml>`, wait for `envoy-gateway` to roll out, and check `kubectl get gatewayclass eg -o yaml` (`Accepted=True`, `SupportedVersion=True`) plus route statuses (or `helm upgrade eg oci://docker.io/envoyproxy/gateway-helm --version <v> -n envoy-gateway-system`).
  - *Uninstall order:* HTTPRoutes and Gateways first (so the controller deletes the proxy Deployment and Service), then the GatewayClass, then the install manifest, and CRDs last only if nothing else uses them (`stages/stage2/scripts/teardown.sh` skips shared CRDs still in use).

## Break and fix

Do these on a healthy Substage 5 cluster (except C6, which uses Substage 3). If you get lost, `bash stages/stage2/scripts/apply.sh --substage 5 --skip-build` restores Stage 2.

1. **C1 · HTTPS-only path route.** Expose `https://api.apollo.local/api/flights` and `/api/search` over HTTPS only (plain HTTP must return `404`), without editing any existing route.
2. **C2 · Canary split (80/20).** Send roughly 20% of `flight.apollo.local` traffic to a second Service and prove the ratio from the client side.
3. **C3 · Cascading 503.** Run `kubectl scale deploy flight -n apollo-airlines-apps --replicas=0`, then diagnose starting only from `curl -i -H "Host: search.apollo.local" http://$GW/healthz` and `/readyz`.
4. **C4 · Certificate SAN mismatch.** Replace `apollo-tls-secret` with a self-signed certificate for `*.example.local`, then diagnose why `curl -k` succeeds while verified calls fail.
5. **C5 · Service port mismatch (HTTP 500).** Run `kubectl patch svc booking -n apollo-airlines-apps --type=json -p '[{"op":"replace","path":"/spec/ports/0/port","value":18082}]'`. Trace from the edge inward and identify which object is wrong.
6. **C6 · Path-based Ingress on Traefik (Substage 3).** Switch to `apply.sh --substage 3 --skip-build` and write an Ingress serving `https://apollo.local:30443/identity/healthz` from `identity`. Explain why the backend responds with `404` from the app itself rather than Traefik.
7. **C7 · Blind fault drill.** Run `bash stages/stage2/scripts/fault-drill.sh --inject --context kind-apollo11` without reading the scenario list. Use the hop table and Envoy access log to name the broken object before opening YAML, then finish with `--verify`.

<details>
<summary>How to check / solutions</summary>

1. **C1:** Use Task 4's `HTTPRoute/api` with `parentRefs: [{name: apollo-gateway, sectionName: https}]`. Check: `curl --cacert /tmp/apollo-ca.crt --resolve api.apollo.local:443:$GW https://api.apollo.local/api/flights` returns `200`, HTTP returns `404`, and `attachedRoutes` on `https` is one higher than on `http`. Restore: `kubectl delete httproute api -n apollo-airlines-apps`.
2. **C2:** Create `Service/flight-canary` in `apollo-airlines-apps` selecting `app: flight` on port `8081`. Edit `httproute/flight` to two `backendRefs` (`weight: 80` and `weight: 20`) with a `ResponseHeaderModifier` filter on `flight-canary` setting `x-apollo-backend: canary` *(backend-level filters unverified on v1.5.0; if rejected, count `upstream_cluster` in the access log instead)*. Check over 100 curls (`~20` matches). Restore: `kubectl apply -f stages/stage2/k8s/substages/05-envoy-gateway/03-httproute-flight.yaml` and `kubectl delete svc flight-canary -n apollo-airlines-apps`.
3. **C3:** `search` `/readyz` calls `flight` `/readyz`, so `search` Pods go `READY 0/1` and leave `search`'s EndpointSlice (`ready=false`); Envoy logs `503` with `UH` for both `search` and `flight`. Both `HTTPRoute` statuses stay `Accepted=True ResolvedRefs=True` because conditions check references, not endpoints. Restore: `kubectl scale deploy flight -n apollo-airlines-apps --replicas=2`.
4. **C4:** The HTTPS listener stays `ResolvedRefs=True Programmed=True` (the Secret exists and is a valid TLS pair). `openssl s_client -connect $GW:443 -servername identity.apollo.local </dev/null 2>/dev/null | openssl x509 -noout -subject -ext subjectAltName` shows `*.example.local`; `curl --cacert` fails with exit `60`. Restore: `kubectl delete secret apollo-tls-secret -n apollo-airlines-apps`, re-run `stages/stage2/k8s/substages/03-traefik-ingress-tls/generate-certs.sh --context kind-apollo11`, and re-extract `/tmp/apollo-ca.crt`.
5. **C5:** The access log shows `500` with no `upstream_host`; `HTTPRoute/booking` reports `ResolvedRefs=False` (typically `BackendNotFound` or a version-dependent reason naming port `8082`). `kubectl get svc booking` shows `18082`: the Service changed, not the route. Restore: `kubectl apply -f stages/stage2/k8s/apps/booking/booking-svc.yaml`.
6. **C6:** An Ingress in `apollo-airlines-apps` with `ingressClassName: traefik`, `tls: [{hosts: [apollo.local], secretName: apollo-tls-secret}]`, host `apollo.local`, `path: /identity`, `pathType: Prefix`, backend `identity:8080`. Plain Ingress has no portable prefix rewrite, so `identity` receives `/identity/healthz` and answers `404` itself (Gateway API uses `URLRewrite`). Check `kubectl logs -n kube-system -l app=traefik --tail=5` to see the router name match. Restore: delete the Ingress and run `bash stages/stage2/scripts/apply.sh --substage 5` (add `--skip-build` only if your HTTPS `frontend` image was already built before switching to Substage 3).
7. **C7:** Run `bash stages/stage2/scripts/fault-drill.sh --verify --context kind-apollo11` (or `--restore` if stuck).

</details>

## Check yourself

<details>
<summary>Traefik returns 404 for <code>flight.apollo.local</code>, yet <code>kubectl get ingress flight</code> exists and the host is spelled right. Name two causes.</summary>

The class is not `traefik`, or the Service has no ready endpoints (`allowEmptyServices` is false by default, so Traefik drops the backend). Check the class in `kubectl get ingress`, then the EndpointSlice.
</details>

<details>
<summary>An HTTPRoute has an empty <code>status</code>. Another has <code>Accepted=False NotAllowedByListeners</code>. Which object do you fix in each case?</summary>

Empty status: the route's `parentRefs` (name, namespace or `sectionName`). `NotAllowedByListeners`: the Gateway listener's `allowedRoutes`.
</details>

<details>
<summary>Envoy logs <code>"response_code":503,"response_flags":"UH"</code>. Is the route wrong?</summary>

No. `UH` means the route matched but the backend cluster has no healthy members. Check the Service's EndpointSlice and Pod readiness.
</details>

<details>
<summary>Why does <code>v2.api.apollo.local</code> fail TLS while <code>api.apollo.local</code> works?</summary>

A wildcard SAN matches exactly one DNS label. `*.apollo.local` covers `api.apollo.local` but not `v2.api.apollo.local`. You need a SAN for `*.api.apollo.local` (or the exact name) on a listener whose certificate carries it.
</details>

<details>
<summary>After <code>generate-certs.sh --rotate</code>, do the Envoy proxy Pods restart?</summary>

No. Envoy Gateway watches the Secret and pushes the new certificate over xDS. The served serial changes while the Pod age stays the same.
</details>

<details>
<summary>A route shows <code>Accepted=True ResolvedRefs=True</code>, yet users get 503. Which hop do you check next?</summary>

The backend's endpoints: route status only proves the reference resolves. Check `kubectl get endpointslice -n <ns> -l kubernetes.io/service-name=<svc>` and the proxy's `/clusters` or access log `response_flags: UH`.
</details>

<details>
<summary>Why does <code>kubectl apply --dry-run=server</code> not prove an HTTPRoute will work?</summary>

It runs CRD schema validation and admission only. Attachment (`allowedRoutes`, `sectionName`, hostnames) and reference resolution (`ReferenceGrant`, Service ports) are decided afterwards by the Envoy Gateway controller and reported in `status`.
</details>

Next: [Operate MetalLB, CoreDNS and Services](./load-balancer-dns-and-services).
