---
title: "NodePort and host port mapping"
description: "Deploy Stage 2 Substage 2 (NodePort), trace localhost:30081 into kind, learn port vs targetPort vs nodePort, and see where Layer 4 hits a wall."
---

# NodePort and host port mapping

*Stage 2 · Guidance*

:::info[What you will build and learn]
- Upgrade Apollo Services to **`type: NodePort`** in Substage 2 and curl `localhost:30081`–`30083` from your laptop without `port-forward`.
- Keep `port`, `targetPort`, and `nodePort` straight.
- Understand why `kind` requires `extraPortMappings` at cluster creation—and why raw `NodePort` hits a wall fast.
:::

In Substage 1, every Service was `ClusterIP` (`10.96.x.x`), which your laptop cannot route to. **`type: NodePort`** keeps the `ClusterIP` intact and also opens one port (`30000`–`32767`) on **every node** in the cluster.

## How `NodePort` maps ports and forwards across `kind`

Every `NodePort` Service connects three distinct ports along the packet path:

| Field | Who uses it | Value for `flight` |
|---|---|---|
| **`port`** | Internal Pods calling `flight:8081` via `ClusterIP` | `8081` |
| **`targetPort`** | What the `flight` container process listens on | `8081` |
| **`nodePort`** | External clients hitting any cluster node (`30000`–`32767`) | `30081` |

When an external packet hits a node on `:30082`, `kube-proxy`'s `KUBE-NODEPORTS` `iptables` rules jump into the same `KUBE-SVC-*` chains used by `ClusterIP` (and apply `SNAT`/`MASQUERADE` via `conntrack` under the default `externalTrafficPolicy: Cluster` so replies return through the receiving node).

<FlowStepper
  title="NodePort Two-Hop Path on kind: Laptop -> Control Plane -> Worker Pod"
  subtitle="kind forwards localhost:30082 only into apollo11-control-plane, where kube-proxy routes it across to a ready worker Pod."
  viewBox="0 0 760 210"
  nodes={[
    {id: "laptop", label: "Laptop curl / browser", sublabel: "localhost:30082", x: 105, y: 105, width: 165, height: 64, tone: "edge"},
    {id: "cp", label: "apollo11-control-plane", sublabel: ":30082 NodePort", x: 380, y: 105, width: 190, height: 68, tone: "control"},
    {id: "worker", label: "apollo11-worker / worker2", sublabel: "booking Pod (10.244.1.9:8082)", x: 650, y: 105, width: 175, height: 64, tone: "workload"},
  ]}
  edges={[
    {id: "e-hop1", from: "laptop", to: "cp", label: "Hop 1: extraPortMappings", tone: "edge"},
    {id: "e-hop2", from: "cp", to: "worker", label: "Hop 2: kube-proxy forward", tone: "control"},
  ]}
  steps={[
    {
      title: "1. Request leaves laptop to localhost:30082",
      badge: "Host listener",
      description: "Docker binds localhost:30082 on your laptop because stages/ignition/kind-config.yaml listed extraPortMappings for 30080–30084 and 30443.",
      activeNodes: ["laptop"],
      activeEdges: [],
    },
    {
      title: "2. Hop 1 lands on apollo11-control-plane:30082",
      badge: "NodePort",
      description: "Even though zero booking Pods run on control-plane, kube-proxy listens on :30082 on every node and picks a ready booking Pod on a worker.",
      activeNodes: ["laptop", "cp"],
      activeEdges: ["e-hop1"],
    },
    {
      title: "3. Hop 2 delivers to a ready booking Pod on worker/worker2",
      badge: "Delivered",
      description: "kube-proxy forwards across the kind bridge to 10.244.1.9:8082 and conntrack SNAT handles the return path cleanly.",
      activeNodes: ["cp", "worker"],
      activeEdges: ["e-hop2"],
    },
  ]}
/>

**Why `kind` needs `extraPortMappings`:** Creating a `NodePort` Service opens the port on the `kind` Docker node containers—**not** on your laptop—unless `stages/ignition/kind-config.yaml` mapped that port when the cluster was created (`30080`–`30084` and `30443`). That is why `notification` stays `ClusterIP` only (only `booking` calls it internally).

## Step 1: Deploy Substage 2 and reach Apollo from your laptop

Apply Substage 2 (using `--skip-build` since your images are already built) and hit `flight` and `booking` directly from your terminal:

```bash
bash stages/stage2/scripts/apply.sh --substage 2 --skip-build
kubectl get svc -n apollo-airlines-apps flight \
  -o jsonpath='port={.spec.ports[0].port} targetPort={.spec.ports[0].targetPort} nodePort={.spec.ports[0].nodePort}{"\n"}'
curl -s http://localhost:30081/healthz
curl -s http://localhost:30082/healthz
```

```text
port=8081 targetPort=8081 nodePort=30081
{"status":"ok"}
{"status":"ok"}
```

Look at the manifest (`stages/stage2/k8s/substages/02-nodeport/nodeport-services.yaml`) that did this:

```yaml
apiVersion: v1
kind: Service
metadata:
  name: flight
  namespace: apollo-airlines-apps
spec:
  type: NodePort
  selector:
    app: flight
  ports:
    - port: 8081         # Internal ClusterIP port (booking calls flight:8081)
      targetPort: 8081   # Port inside the flight container
      nodePort: 30081    # Port opened on every cluster node (30000–32767)
```

Inspect the `Service` schema and `kube-proxy` DaemonSet Pods (which program the `NodePort` listeners on every node):

```bash
kubectl explain service.spec
kubectl explain service.spec.ports
kubectl get pods -n kube-system -l k8s-app=kube-proxy -o wide
kubectl logs -n kube-system -l k8s-app=kube-proxy --tail=30
```

### Break and fix a `targetPort` mismatch

Patching `flight` to a wrong `targetPort` (`9999`) breaks `localhost:30081` immediately even though the `flight` Pods stay `Running` and `Ready`:

```bash
kubectl patch svc flight -n apollo-airlines-apps --type=json \
  -p '[{"op":"replace","path":"/spec/ports/0/targetPort","value":9999}]'
curl -v http://localhost:30081/healthz                 # Connection refused / empty reply
kubectl apply -f stages/stage2/k8s/substages/02-nodeport/nodeport-services.yaml
curl -s http://localhost:30081/healthz                 # {"status":"ok"}
```

## Why `NodePort` hits a wall fast

1. **One port per service:** Exposing a 6th service on `kind` means editing `kind-config.yaml` and recreating the cluster.
2. **Awkward high ports (`30000`–`32767`):** Users expect `https://booking.apollo.local`, not `:30082`.
3. **Layer 4 only (no HTTP routing or TLS):** `kube-proxy` forwards raw TCP connections—it cannot read HTTP `Host` headers or terminate HTTPS certificates.

## Under the hood (optional)

<details>
<summary>Under the hood (optional): KUBE-NODEPORTS iptables and externalTrafficPolicy Cluster vs Local</summary>

1. **`KUBE-NODEPORTS`:** `kube-proxy` adds rules in the `KUBE-NODEPORTS` `iptables` chain that jump to the same `KUBE-SVC-*` chains used by `ClusterIP`.
2. **`externalTrafficPolicy: Cluster` (default) vs. `Local`:** `Cluster` lets any node accept traffic and forward across nodes (applying `SNAT`/`MASQUERADE`, which hides the real client IP). `Local` skips `SNAT` and only routes to Pods on **that same node**. On `kind`, because `extraPortMappings` lands on `apollo11-control-plane` (which runs zero app Pods), setting `externalTrafficPolicy: Local` on an app Service breaks `localhost:30082`.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: NodePort"
  questions={[
    {
      question: "In a NodePort Service, what is the difference between port, targetPort, and nodePort?",
      options: [
        "All three must always be the exact same number.",
        "port is the internal ClusterIP port, targetPort is the port inside the container, and nodePort (30000-32767) is opened on every cluster node.",
        "nodePort is only opened on the Pod's own node."
      ],
      answer: 1,
      explanation: "Each field maps one hop: external callers hit nodePort, internal Pods dial port, and containers listen on targetPort."
    },
    {
      question: "You create a NodePort Service in kind on nodePort 30099, yet curl localhost:30099 gets Connection refused. Why?",
      options: [
        "kind only forwards host ports declared in extraPortMappings (30080-30084, 30443) in kind-config.yaml.",
        "NodePort only works for UDP.",
        "kube-proxy ignores ports above 30090."
      ],
      answer: 0,
      explanation: "30099 is open inside the kind node containers, but Docker doesn't publish it on your laptop unless mapped at cluster creation."
    },
    {
      question: "Why can't NodePort route flight.apollo.local and booking.apollo.local on the same port 443?",
      options: [
        "NodePort operates at Layer 4 (TCP/UDP) and never inspects HTTP Host headers or TLS certificates.",
        "NodePort only supports one Pod per cluster.",
        "Ports 80 and 443 are reserved for etcd."
      ],
      answer: 0,
      explanation: "Host-header routing and TLS termination require a Layer 7 Ingress or Gateway proxy."
    }
  ]}
/>

Next: [Ingress and TLS](./ingress-and-tls) puts a single Layer 7 reverse proxy (Traefik) in front of all five services.
