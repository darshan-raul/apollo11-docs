---
title: "Stage 2 — Guidance: Find the Right Way Home"
sidebar_label: "Mission briefing"
---

# Stage 2 · Guidance: networking

:::info[Module overview]
- **Status:** Runnable local lab (`Apollo11/stages/stage2`, 5 progressive substages)
- **Prerequisites:** [Stage 1 · Liftoff](./liftoff) (Deployments, ClusterIP Services, `kubectl` fluency)
- **Estimated study time:** 5–6 hours (7 chapters + 5-substage progressive walkthrough + network and edge operator guide)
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
      id: "edge-zone",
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
      id: "ui-zone",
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
      id: "apps-zone",
      title: "Apps Namespace",
      subtitle: "apollo-airlines-apps",
      tone: "data",
      items: [
        {
          id: "apps",
          name: "ClusterIPs & EndpointSlices",
          badge: "kube-proxy",
          sublabel: "5 Apps (10 Pods) + 4 Infra",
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
| **`05-envoy-gateway`** | Envoy Gateway v1.5.0 + `Gateway` + 8 `HTTPRoute`s (`*.apollo.local`, cross-namespace `ReferenceGrant`, HTTPS redirect) | `*.apollo.local` on MetalLB IP (canonical) | `68/68` |

## Chapter roadmap

| # | Chapter | Focus | Est. Time |
|---|---|---|---|
| 1 | [DNS and namespaces](../learn/networking/dns-and-namespaces) | Substage 1: Tear down Stage 1, split into `apps` & `ui`, and fix cross-namespace DNS | 20 min |
| 2 | [NodePort and host port mapping](../learn/networking/nodeport) | Substage 2: Expose Services on `localhost:30080–30084` and see where Layer 4 stops | 20 min |
| 3 | [Ingress and TLS](../learn/networking/ingress-and-tls) | Substage 3: One Traefik proxy routing by `Host` header with TLS termination | 20 min |
| 4 | [LoadBalancer Services and MetalLB](../learn/networking/metallb-and-loadbalancer) | Substage 4: Assign a real `172.18.0.50` external IP on ports `80`/`443` | 20 min |
| 5 | [Gateway API](../learn/networking/gateway-api) | Substage 5: Role-oriented Envoy Gateway edge (`Gateway`, `HTTPRoute`, `ReferenceGrant`) | 25 min |
| 6 | [Pod networks and CNI](../learn/networking/pod-network-and-cni) | Under the hood: flat `10.244.0.0/16` Pod IPs, `kindnet`, and why `NetworkPolicy` waits for Stage 8 | 20 min |
| 7 | [Service control path vs packet path](../learn/networking/service-control-and-data-paths) | Under the hood: `EndpointSlice` reconciliation vs. `kube-proxy` `iptables` NAT | 20 min |
| Operate | [Operate the edge](../operate/ingress-and-gateway) & [MetalLB, CoreDNS and Services](../operate/load-balancer-dns-and-services) | After the walkthrough: CoreDNS logging, MetalLB L2, Envoy access log / `config_dump` / admin, writing HTTPRoutes, break-and-fix drills | 60–90 min |

## Hands-on walkthrough & lab track

Follow the [Stage 2 walkthrough](../stage-2) from the `Apollo11` repo root.

<LabCard
  title="Stage 2: Walk the Networking Ladder to Envoy Gateway"
  badge="5 SUBSTAGES + DRILL"
  directory="Apollo11"
  command="export KUBE_CONTEXT=kind-apollo11 && bash stages/stage2/scripts/apply.sh --substage 5 && bash stages/stage2/scripts/verify.sh"
  environment="kind-apollo11 (apps + ui + envoy-gateway-system)"
  duration="35–45 min"
  verify="MetalLB assigns IP, Gateway is Programmed, and HTTPS *.apollo.local routes pass."
  walkthroughTo="/docs/stage-2"
  walkthroughLabel="Open Stage 2 walkthrough →"
/>

In the walkthrough you will:
- **Build & progress** through `scripts/apply.sh --substage 1..5`, upgrading Apollo Airlines from internal-only DNS to full HTTPS routing over Envoy Gateway + MetalLB (`172.18.0.50–100`).
- **Inspect** `EndpointSlice` addresses, CoreDNS resolution across `apollo-airlines-apps` and `apollo-airlines-ui`, MetalLB L2 IP assignment, and Envoy Gateway route attachment status.
- **Break & recover** using the Substage 5 blind drill `scripts/fault-drill.sh` (`--inject` / `--verify` / `--restore`; inject before reading `--list`, so you diagnose from the symptom alone), proving recovery with live `curl` requests to `*.apollo.local`.

After the walkthrough, practise operating the edge yourself (including break-and-fix challenges):
- [Operate the edge: Ingress, Gateway routes and TLS](../operate/ingress-and-gateway): add a host and a certificate, reproduce `NotAllowedByListeners`, a bad `parentRef` and `NoMatchingListenerHostname`, and read Envoy's access log and `config_dump`.
- [Operate MetalLB, CoreDNS and Services](../operate/load-balancer-dns-and-services): an assigned-but-unreachable IP, pool exhaustion, a CoreDNS outage, a Corefile edit, and kube-proxy `REJECT` rules.

**Start reading:** [DNS and namespaces](../learn/networking/dns-and-namespaces).
