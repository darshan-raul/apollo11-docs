---
title: "DNS and namespaces"
description: "Deploy Stage 2 Substage 1, split Apollo into apps and ui namespaces, and prove why cross-namespace calls need qualified Service names."
---

# DNS and namespaces

*Stage 2 · Guidance*

:::info[What you will build and learn]
- Tear down Stage 1 and deploy Stage 2 Substage 1 with separate `apollo-airlines-apps` and `apollo-airlines-ui` namespaces.
- Reproduce why a bare name (`identity`) fails across namespaces while `identity.apollo-airlines-apps` succeeds.
- Know everything a Namespace isolates (names, Secrets, Service selectors)—and why it does **not** block network traffic on `kindnet`.
:::

## Step 1: Tear down Stage 1 and deploy Substage 1

Stage 1 put all 10 workloads inside one flat `apollo-airlines` namespace. Stage 2 splits the UI from the backends (`stages/stage2/k8s/config/00-namespaces.yaml`):

- `apollo-airlines-apps`: `identity`, `flight`, `booking`, `search`, `notification`, 3 PostgreSQL databases, and `redis`.
- `apollo-airlines-ui`: `frontend` (plus a `curl-client` test Pod in Substage 1).

From the `Apollo11` repo root, replace Stage 1 with Substage 1:

```bash
bash stages/stage1/scripts/teardown.sh
bash stages/stage2/scripts/apply.sh --substage 1
kubectl get deploy,svc -n apollo-airlines-apps
kubectl get deploy,pod -n apollo-airlines-ui
```

Notice why splitting namespaces helps immediately: Pods can only mount `ConfigMap`s and `Secret`s from their **own** namespace. `apollo-airlines-ui/apollo-airlines-secrets` contains only `JWT_SECRET`, so `frontend` never even sees `POSTGRES_PASSWORD`.

## Step 2: Reproduce cross-namespace `NXDOMAIN` and fix it

Inside `apollo-airlines-apps`, `booking` can still call `http://flight:8081` using a short name. Watch what happens when `curl-client` inside `apollo-airlines-ui` tries the same short name `identity`:

```bash
C="kubectl exec -n apollo-airlines-ui curl-client --"
$C nslookup identity || echo "short name failed across namespaces"
$C nslookup identity.apollo-airlines-apps
$C curl -s http://identity.apollo-airlines-apps.svc.cluster.local:8080/healthz
```

```text
** server can't find identity.apollo-airlines-ui.svc.cluster.local: NXDOMAIN
short name failed across namespaces

Name:   identity.apollo-airlines-apps.svc.cluster.local
Address: 10.96.x.y

{"status":"ok"}
```

<FlowStepper
  title="Cross-Namespace CoreDNS Search Order"
  subtitle="Short names expand inside the caller's own namespace first; cross-namespace calls must include .<namespace>."
  viewBox="0 0 760 230"
  nodes={[
    {id: "client", label: "curl-client Pod", sublabel: "ns: apollo-airlines-ui", x: 105, y: 115, width: 155, height: 68, tone: "edge"},
    {id: "ns-local", label: "Search #1 (.ui.svc)", sublabel: "*.apollo-airlines-ui.svc.cluster.local", x: 350, y: 50, width: 230, height: 58, tone: "warn"},
    {id: "svc-local", label: "Search #2 (.svc.cluster)", sublabel: "*.svc.cluster.local -> CoreDNS", x: 350, y: 180, width: 230, height: 58, tone: "control"},
    {id: "result", label: "ClusterIP Hit", sublabel: "10.96.x.y (identity.apollo-airlines-apps)", x: 635, y: 115, width: 190, height: 68, tone: "workload"},
  ]}
  edges={[
    {id: "e-case1-a", from: "client", to: "ns-local", label: "Case 1: 'identity'", tone: "danger"},
    {id: "e-case1-b", from: "ns-local", to: "svc-local", label: "NXDOMAIN -> keep walking", dashed: true, tone: "danger"},
    {id: "e-case2-a", from: "client", to: "svc-local", label: "Case 2: 'identity.apollo-airlines-apps'", tone: "control"},
    {id: "e-case2-hit", from: "svc-local", to: "result", label: "A? 10.96.x.y", tone: "workload"},
  ]}
  steps={[
    {
      title: "1. Bare 'identity' checks apollo-airlines-ui first",
      badge: "Case 1 · Fails",
      description: "CoreDNS expands bare 'identity' using curl-client's own namespace (identity.apollo-airlines-ui.svc.cluster.local) and returns NXDOMAIN.",
      activeNodes: ["client", "ns-local"],
      activeEdges: ["e-case1-a"],
    },
    {
      title: "2. Remaining search suffixes fail too",
      badge: "NXDOMAIN",
      description: "Without the target namespace, none of the search suffixes match identity in apollo-airlines-apps.",
      activeNodes: ["ns-local", "svc-local", "client"],
      activeEdges: ["e-case1-b"],
    },
    {
      title: "3. 'identity.apollo-airlines-apps' hits *.svc.cluster.local",
      badge: "Case 2 · Cross-ns",
      description: "Qualifying <service>.<namespace> matches identity.apollo-airlines-apps.svc.cluster.local on search suffix #2.",
      activeNodes: ["client", "svc-local"],
      activeEdges: ["e-case2-a"],
    },
    {
      title: "4. CoreDNS returns the ClusterIP",
      badge: "Resolved",
      description: "CoreDNS returns the stable ClusterIP for identity, and the HTTP call succeeds.",
      activeNodes: ["svc-local", "result"],
      activeEdges: ["e-case2-hit"],
    },
  ]}
/>

**The rule to remember:**
- **Same namespace:** `<service>` (`http://flight:8081`) works.
- **Different namespace:** `<service>.<namespace>` or `<service>.<namespace>.svc.cluster.local` is required.

## What else a Namespace scopes (and does NOT scope)

| Boundary | Behavior across namespaces |
|---|---|
| **ConfigMaps & Secrets** | Pods can only reference ConfigMaps/Secrets in their **own** namespace (`ui` never sees `POSTGRES_PASSWORD`). |
| **Service selectors** | A `Service` selector matches Pods only inside the **same** namespace. |
| **RBAC & Quotas** | `Role`, `ResourceQuota`, and `LimitRange` are namespace-scoped. |
| **Network traffic** | **NOT blocked by Namespaces.** As you just proved with `curl-client`, Pods in `ui` can reach `apps` freely. (`kind`'s default `kindnet` CNI ignores `NetworkPolicy`; enforcement waits for Calico in Stage 8.) |

## Under the hood (optional)

<details>
<summary>Under the hood (optional): /etc/resolv.conf, ndots:5 overhead, dnsPolicy, and NodeLocal DNSCache</summary>

1. **`/etc/resolv.conf` & `ndots:5`:** `kubelet` injects `search <ns>.svc.cluster.local svc.cluster.local cluster.local`, `nameserver 10.96.0.10` (`kube-dns`), and `options ndots:5`. Any hostname with fewer than 5 dots (including external hosts like `api.example.com` or `identity.apollo-airlines-apps.svc.cluster.local` without a trailing dot `.`) walks the internal search list before resolving as an absolute domain. High-throughput clusters mitigate external lookup overhead with a trailing `.`, custom `dnsConfig.options` (`ndots: "2"`), or `NodeLocal DNSCache`.
2. **`dnsPolicy` options:** `ClusterFirst` (default), `ClusterFirstWithHostNet` (needed for `hostNetwork: true` Pods that still want CoreDNS), `Default` (node `/etc/resolv.conf`), and `None` (custom `dnsConfig`).
3. **CoreDNS doesn't check Pod health:** CoreDNS returns a `ClusterIP` `A` record as soon as a `Service` exists, even if zero Pods are Ready.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: DNS and namespaces"
  questions={[
    {
      question: "From curl-client in apollo-airlines-ui, nslookup identity fails with NXDOMAIN while nslookup identity.apollo-airlines-apps works. Why?",
      options: [
        "CoreDNS blocks lookups from the ui namespace.",
        "Short names search the caller's own namespace first; cross-namespace lookups must include at least <service>.<namespace>.",
        "identity has no ClusterIP."
      ],
      answer: 1,
      explanation: "Search domains expand bare names inside the caller's namespace (apollo-airlines-ui). Include the target namespace when calling across namespaces."
    },
    {
      question: "Why did Stage 2 split apollo-airlines into apollo-airlines-apps and apollo-airlines-ui?",
      options: [
        "So frontend in -ui cannot mount Secrets from -apps (like POSTGRES_PASSWORD) and teams get clean ownership boundaries.",
        "Because Kubernetes stops all network traffic between namespaces automatically.",
        "Because Services only work with two namespaces."
      ],
      answer: 0,
      explanation: "Namespaces isolate object names, ConfigMaps, Secrets, and RBAC—though network isolation still requires NetworkPolicy + an enforcing CNI."
    },
    {
      question: "If you deploy a Service in apollo-airlines-apps with zero Ready Pods, does CoreDNS stop resolving its ClusterIP?",
      options: [
        "Yes—CoreDNS removes the DNS record immediately.",
        "No—CoreDNS publishes the ClusterIP record as long as the Service exists (readiness removes Pod IPs from EndpointSlice, not DNS).",
        "Yes—after 5 seconds."
      ],
      answer: 1,
      explanation: "CoreDNS resolves the Service's virtual ClusterIP regardless of EndpointSlice readiness."
    }
  ]}
/>

**The wall Substage 1 hits:** `ClusterIP` addresses (`10.96.x.x`) exist only inside the cluster—your laptop still cannot reach Apollo without `kubectl port-forward`.

Next: [NodePort and host port mapping](./nodeport) opens our first external door out of the cluster.
