---
title: "Stage 2 — Guidance: Find the Right Way Home"
sidebar_label: "Mission briefing"
---

# Stage 2 · Guidance: networking

:::info[Module overview]
- **Status:** Runnable local lab (`Apollo11/stages/stage2`, 5 progressive substages)
- **Prerequisites:** [Stage 1 · Liftoff](./liftoff) (Deployments, ClusterIP Services, `kubectl` fluency)
- **Estimated study time:** 4–5 hours (7 chapters + 5-substage progressive walkthrough)
- **Architectural shift:** Single-namespace ClusterIP + `kubectl port-forward` → two namespaces (`apollo-airlines-apps`, `apollo-airlines-ui`), CoreDNS cross-namespace resolution, MetalLB L2 external IPs, and Envoy Gateway API HTTPS routing (`*.apollo.local`)
:::

## The mission problem

In Stage 1, every service lives in one flat namespace and external callers rely on `kubectl port-forward` tunnels. That breaks down as soon as you separate UI from backend teams across namespaces or expose real hostnames (`frontend.apollo.local`, `booking.apollo.local`) over HTTPS.

Pod IPs are ephemeral, yet `booking` must reliably resolve `flight` by name, `frontend` in `apollo-airlines-ui` must reach APIs in `apollo-airlines-apps`, and browser traffic must traverse a real edge proxy without port-forwarding. Stage 2 walks up the Kubernetes networking ladder one mechanism at a time so you can trace every packet from **DNS → edge IP → Gateway/Ingress → Service → ready Pod**.

## What changes in this module

<ArchitectureCanvas
  title="Stage 2 Canonical Edge: MetalLB + Envoy Gateway Across Namespaces"
  subtitle="Substage 5 promotes Envoy Gateway v1.5.0 as Apollo's baseline ingress architecture for Stages 3–7."
  flow={["Client (*.apollo.local)", "MetalLB (172.18.0.50)", "Envoy Gateway (:443 TLS)", "HTTPRoute + ReferenceGrant", "ClusterIP -> Ready Pod"]}
  zones={[
    {
      id: "edge",
      title: "Edge & Gateway Control",
      subtitle: "envoy-gateway-system",
      tone: "edge",
      items: [
        {
          id: "metallb",
          name: "MetalLB L2 Pool",
          badge: "172.18.0.50–100",
          sublabel: "type: LoadBalancer ARP/NDP",
          tone: "edge",
          connectsTo: ["envoy"],
          detail: "Allocates a real reachable LAN/Docker IP for the Envoy Proxy LoadBalancer Service so browsers hit *.apollo.local without NodePorts or port-forwarding."
        },
        {
          id: "envoy",
          name: "Envoy Gateway v1.5.0",
          badge: "Gateway API",
          sublabel: "Gateway + 8 HTTPRoutes (xDS)",
          tone: "control",
          connectsTo: ["fe", "apps"],
          detail: "Terminates local TLS, attaches 6 core + 2 exercise HTTPRoutes, and dynamically updates Envoy listeners/routes via xDS without restarting Proxy Pods."
        }
      ]
    },
    {
      id: "ui",
      title: "UI Namespace",
      subtitle: "apollo-airlines-ui",
      tone: "worker",
      items: [
        {
          id: "fe",
          name: "frontend Service + Pod",
          badge: "Cross-ns",
          sublabel: "Authorized by ReferenceGrant",
          tone: "workload",
          connectsTo: ["apps"],
          detail: "Cross-namespace routing from apollo-airlines-apps HTTPRoutes (or Gateway listeners) to frontend requires explicit ReferenceGrant permission in apollo-airlines-ui."
        }
      ]
    },
    {
      id: "apps",
      title: "Apps Namespace",
      subtitle: "apollo-airlines-apps",
      tone: "data",
      items: [
        {
          id: "apps",
          name: "ClusterIPs & EndpointSlices",
          badge: "kube-proxy",
          sublabel: "5 App Pods + 4 Infra Pods",
          tone: "data",
          detail: "CoreDNS resolves cross-namespace FQDNs (<svc>.apollo-airlines-apps), while EndpointSlices and kube-proxy NAT rules forward packets to Ready Pods only."
        }
      ]
    }
  ]}
/>

### The 5-substage progressive access ladder

| Substage | Mechanism introduced | Entry point | Verify checks |
|---|---|---|---|
| **`01-internal-dns`** | `ClusterIP` + CoreDNS across `apps` & `ui` namespaces | Internal cluster DNS only | `46/46` |
| **`02-nodeport`** | `Service type: NodePort` | `localhost:30080–30084` | `48/48` |
| **`03-traefik-ingress-tls`** | Traefik v3 Ingress + local TLS Secrets | `*.apollo.local:30080 / 30443` | `49/49` |
| **`04-metallb`** | MetalLB v0.14.5 L2 `IPAddressPool` + `type: LoadBalancer` | `*.apollo.local` on MetalLB IP | `46/46` |
| **`05-envoy-gateway`** | Envoy Gateway v1.5.0 + `Gateway` + 6 core `HTTPRoute`s (`02`–`07`) + `08-httproute-cross-ns-refgrant.yaml` (`frontend-cross-ns` / `cross-ns.apollo.local`) + `09-httproute-https-redirect.yaml` (`https-redirect` / `redirect.apollo.local` `301` `RequestRedirect`) + `ReferenceGrant` | `*.apollo.local` on MetalLB IP (canonical) | `61/61` |

## Chapter roadmap

| # | Chapter | Focus | Est. Time |
|---|---|---|---|
| 1 | [Pod network and CNI](../learn/networking/pod-network-and-cni) | Flat Pod-to-Pod IP model, veth pairs, Linux bridges, and `kindnet` CNI behavior | 30 min |
| 2 | [Service control path vs packet path](../learn/networking/service-control-and-data-paths) | EndpointSlices as routing data vs kube-proxy iptables/IPVS packet forwarding | 35 min |
| 3 | [DNS and namespaces](../learn/networking/dns-and-namespaces) | CoreDNS records, `/etc/resolv.conf` search paths, and short names vs cross-namespace FQDNs | 30 min |
| 4 | [NodePort and host port mapping](../learn/networking/nodeport) | Substage 2: kind `extraPortMappings` and `kube-proxy` `KUBE-NODEPORTS` (`30080–30084`) | 25 min |
| 5 | [Ingress and TLS](../learn/networking/ingress-and-tls) | Substage 3: Host-based L7 routing, TLS Secrets, and transitional Traefik v3 | 35 min |
| 6 | [LoadBalancer Services and MetalLB](../learn/networking/metallb-and-loadbalancer) | Substage 4: MetalLB L2 ARP/NDP IP allocation (`172.18.0.50–100`) | 25 min |
| 7 | [Gateway API](../learn/networking/gateway-api) | Substage 5: Role-oriented `GatewayClass`, `Gateway`, `HTTPRoute`, and `ReferenceGrant` (canonical Envoy Gateway v1.5.0) | 40 min |

:::tip[Two-pass reading strategy]
**First pass:** stop after Chapter 6 once you can trace **DNS → address → edge proxy → Service → ready Pod**. Then read Chapter 7 before running substage 5 (the Envoy Gateway + MetalLB stack that carries forward into Stages 3–7).
:::

## Hands-on walkthrough & lab track

Follow the [Stage 2 walkthrough](../stage-2) from `Apollo11/stages/stage2`.

<LabCard
  title="Stage 2: Walk the Networking Ladder to Envoy Gateway"
  badge="5 SUBSTAGES + DRILL"
  directory="Apollo11/stages/stage2"
  command="bash scripts/apply.sh --substage 5 && bash scripts/verify.sh --substage 5"
  environment="kind-apollo11 (apps + ui + envoy-gateway-system)"
  duration="35–45 min"
  verify="MetalLB assigns IP, Gateway is Programmed, and HTTPS *.apollo.local routes pass."
  walkthroughTo="/docs/stage-2"
  walkthroughLabel="Open Stage 2 walkthrough →"
/>

In the walkthrough you will:
- **Build & progress** through `scripts/apply.sh --substage 1..5`, upgrading Apollo Airlines from internal-only DNS to full HTTPS routing over Envoy Gateway + MetalLB (`172.18.0.50–100`).
- **Inspect** `EndpointSlice` addresses, CoreDNS resolution across `apollo-airlines-apps` and `apollo-airlines-ui`, MetalLB L2 IP assignment, and Envoy Gateway route attachment status.
- **Break & recover** at each substage (such as breaking a Service selector, TLS Secret, or `ReferenceGrant`) and run the Substage 5 blind drill `scripts/fault-drill.sh` (`wrong-selector`, `bad-route-port`, `missing-tls-secret`, `missing-refgrant` via `--inject` / `--verify` / `--restore`), proving recovery with live `curl` requests to `*.apollo.local`.

## Readiness gate: before you move on

<KnowledgeCheck
  title="Stage 2 readiness check"
  questions={[
    {
      question: "How does kube-proxy use EndpointSlice objects during live traffic?",
      options: [
        "HTTP packets are proxied through the EndpointSlice API object.",
        "kube-proxy watches EndpointSlices and programs node iptables/IPVS rules; packets go straight from client to Ready Pod IPs.",
        "CoreDNS reads EndpointSlices on every TCP packet."
      ],
      answer: 1,
      explanation: "EndpointSlice is control-plane metadata. Only Pods matching the Service selector AND passing readiness appear as ready endpoints in kernel rules."
    },
    {
      question: "What DNS name must frontend (in apollo-airlines-ui) use to reach booking (in apollo-airlines-apps)?",
      options: [
        "booking",
        "booking.apollo-airlines-apps.svc.cluster.local (or booking.apollo-airlines-apps)",
        "apollo-airlines-apps.booking"
      ],
      answer: 1,
      explanation: "Short names only search the caller's own namespace; cross-namespace calls require at least <service>.<namespace>."
    },
    {
      question: "In Gateway API, which resource authorizes an HTTPRoute to send traffic to a backend Service in a different namespace?",
      options: [
        "ReferenceGrant in the target Service's namespace",
        "GatewayClass",
        "IngressClass"
      ],
      answer: 0,
      explanation: "Gateway listeners control route attachment (allowedRoutes), while ReferenceGrant in the backend namespace permits cross-namespace backendRefs."
    }
  ]}
/>
