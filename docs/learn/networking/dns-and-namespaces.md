---
title: "DNS and namespaces"
description: "Deploy Stage 2 Substage 1, split Apollo into apps and ui namespaces, and prove why cross-namespace calls need qualified Service names."
---

# DNS and namespaces

*Stage 2 · Guidance*

:::info[What you will build and learn]
- Understand how CoreDNS, `/etc/resolv.conf` search paths, `ndots:5` query multiplication, `SRV` records, and Pod `dnsPolicy` modes work before running lookups.
- Tear down Stage 1 and deploy Stage 2 Substage 1 with separate `apollo-airlines-apps` and `apollo-airlines-ui` namespaces.
- Reproduce why a bare name (`identity`) fails across namespaces while `identity.apollo-airlines-apps` succeeds.
- Know everything a Namespace isolates (names, Secrets, Service selectors)—and why it does **not** block network traffic on `kindnet`.
:::

## How Kubernetes DNS resolves names (`search`, `ndots:5`, `SRV`, and `dnsPolicy`)

CoreDNS runs inside `kube-system` behind the `kube-dns` Service (`10.96.0.10`). By default, `kubelet` writes an `/etc/resolv.conf` file into every Pod pointing at `nameserver 10.96.0.10` with three search suffixes and `options ndots:5`:

```text
nameserver 10.96.0.10
search apollo-airlines-ui.svc.cluster.local svc.cluster.local cluster.local
options ndots:5
```

<FlowStepper
  title="Cross-Namespace CoreDNS Search Order"
  subtitle="Short names expand inside the caller's own namespace first; cross-namespace calls must include .<namespace>."
  viewBox="0 0 880 280"
  nodes={[
    {id: "client", label: "curl-client Pod", sublabel: "ns: apollo-airlines-ui", x: 30, y: 115, width: 155, height: 64, tone: "edge"},
    {id: "ns-local", label: "Search #1 (.ui.svc)", sublabel: "*.apollo-airlines-ui.svc", x: 300, y: 30, width: 215, height: 58, tone: "warn"},
    {id: "svc-local", label: "Search #2 (.svc.cluster)", sublabel: "*.svc.cluster.local", x: 300, y: 190, width: 215, height: 58, tone: "control"},
    {id: "result", label: "ClusterIP Hit", sublabel: "10.96.x.y (identity)", x: 620, y: 115, width: 185, height: 64, tone: "workload"},
  ]}
  edges={[
    {id: "e-case1-a", from: "client", to: "ns-local", label: "Case 1: 'identity'", tone: "danger"},
    {id: "e-case1-b", from: "ns-local", to: "svc-local", label: "NXDOMAIN", dashed: true, tone: "danger"},
    {id: "e-case2-a", from: "client", to: "svc-local", label: "Case 2: '<svc>.<ns>'", tone: "control"},
    {id: "e-case2-hit", from: "svc-local", to: "result", label: "A: 10.96.x.y", tone: "workload"},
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
- **Same namespace:** `<service>` (`http://flight:8081`) works because Search #1 appends `.<caller-ns>.svc.cluster.local`.
- **Different namespace:** `<service>.<namespace>` or `<service>.<namespace>.svc.cluster.local.` is required so Search #2 (`svc.cluster.local`) or the root zone matches.

### Why `ndots:5` multiplies DNS lookups

`options ndots:5` tells the container's C library resolver: *if a hostname has fewer than 5 dots and has no trailing `.`, treat it as a relative name and walk every search suffix before querying the root zone.*

- **Query multiplication math for `api.example.com` (2 dots, fewer than 5):** The resolver expands all **3** search suffixes (`api.example.com.apollo-airlines-ui.svc.cluster.local`, `api.example.com.svc.cluster.local`, `api.example.com.cluster.local`), and sends both **`A`** (IPv4) and **`AAAA`** (IPv6) queries for each—producing **3 suffixes × 2 record types = 6 wasted `NXDOMAIN` lookups** before finally sending `A`/`AAAA` for `api.example.com.` to CoreDNS's upstream forwarder.
- **Even a 4-dot FQDN without a trailing dot triggers the search path:** `identity.apollo-airlines-apps.svc.cluster.local` has **4 dots** (still fewer than `5`), so omitting the trailing `.` still causes 6 wasted search-suffix queries before trying the exact name! Adding a trailing dot (`api.example.com.` or `identity.apollo-airlines-apps.svc.cluster.local.`) or lowering `ndots` (for example to `"2"`) skips the search list immediately.

### `A` vs. `SRV` records in CoreDNS

| Record type | Query format | What CoreDNS returns | When it is used |
|---|---|---|---|
| **`A` / `AAAA`** | `<svc>.<ns>.svc.cluster.local` | The Service's virtual `ClusterIP` (or ready Pod IPs for headless Services) | Standard HTTP/TCP calls where the client already knows the port |
| **`SRV`** | `_<port-name>._<proto>.<svc>.<ns>.svc.cluster.local` | Priority, weight, **port number**, and target hostname (e.g., `0 100 53 kube-dns.kube-system.svc.cluster.local.`) | Service discovery when clients need both the target address and port dynamically (for example, `_dns._udp.kube-dns`) |

### Pod `dnsPolicy` modes

| `dnsPolicy` | Source of `/etc/resolv.conf` | CoreDNS (`10.96.0.10`) reachable? | When to use it |
|---|---|---|---|
| **`ClusterFirst`** (default) | Cluster `kube-dns` + `search` + `ndots:5` (external names forward upstream) | **Yes** | Standard application Pods |
| **`Default`** | Inherits the **node's** `/etc/resolv.conf` directly | **No** (bypasses CoreDNS) | Pods that intentionally resolve only node/corporate DNS and never `.svc.cluster.local` |
| **`ClusterFirstWithHostNet`** | Cluster `kube-dns` + `search` + `ndots:5` | **Yes** | Required whenever `hostNetwork: true` is set and the Pod still needs cluster DNS (without it, `hostNetwork: true` falls back to `Default`) |
| **`None`** | Empty cluster defaults; built solely from `spec.dnsConfig` | Only if you list `10.96.0.10` in `dnsConfig.nameservers` | Custom nameservers, search paths, or `ndots` overrides from scratch |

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

## Step 3: Inspect CoreDNS and verify `SRV` and `ndots:5` with `dig`

Inspect CoreDNS Pods, its `kube-dns` Service, `Corefile` configuration, and logs directly:

```bash
kubectl get pods,svc -n kube-system -l k8s-app=kube-dns
kubectl get cm coredns -n kube-system -o yaml
kubectl logs -n kube-system -l k8s-app=kube-dns --tail=30
```

When `nslookup` is not enough, launch an ephemeral `dnsutils` Pod in `apollo-airlines-ui` to run `dig +search`, `SRV` lookups and direct `@10.96.0.10` queries *(here `+search` applies `/etc/resolv.conf` suffixes, `+noall +answer` hides header noise to print only the answer records, and `@10.96.0.10` aims the query directly at the `kube-dns` ClusterIP)*:

```bash
kubectl run dns-debug --rm -it --image=registry.k8s.io/e2e-test-images/jessie-dnsutils:1.3 --restart=Never -n apollo-airlines-ui -- sh -c '
  dig +search +noall +answer identity.apollo-airlines-apps
  dig @10.96.0.10 SRV _dns._udp.kube-dns.kube-system.svc.cluster.local +noall +answer
  dig +search +noall +answer example.com
  dig @10.96.0.10 example.com. +noall +answer
'
```

```text
identity.apollo-airlines-apps.svc.cluster.local. 30 IN A 10.96.x.y
_dns._udp.kube-dns.kube-system.svc.cluster.local. 30 IN SRV 0 100 53 kube-dns.kube-system.svc.cluster.local.
example.com.  30 IN A  <public address>             # empty if the kind node has no upstream DNS; trailing dot skips search list
```

- The `SRV` answer confirms port `53` on `kube-dns`: the record carries the port, an `A` record does not.
- `dig` prints only the **final** answer, so it cannot show the three `NXDOMAIN` search queries that `ndots:5` causes for `example.com` (one per search suffix) before trying the root zone. To watch the walk, turn on CoreDNS query logging (add the `log` plugin to the Corefile) and run `nslookup example.com` from `curl-client`: the CoreDNS log shows `example.com.apollo-airlines-ui.svc.cluster.local.`, `example.com.svc.cluster.local.` and `example.com.cluster.local.` answered `NXDOMAIN` before `example.com.` succeeds ([Operate MetalLB, CoreDNS and Services, Task 5](../../operate/load-balancer-dns-and-services.md#task-5-edit-the-corefile-safely-query-logging)).
- `example.com` needs internet access from the kind nodes, because CoreDNS forwards non-cluster names to the node's resolver.

:::caution[Unverified]
The `dig` output above is the expected shape, not a recorded run.
:::

### Read the Corefile

CoreDNS does exactly what the `Corefile` in ConfigMap `coredns` says. In kind's default, the lines that matter for Apollo are:

| Corefile line | What it does | Failure it explains |
|---|---|---|
| `kubernetes cluster.local in-addr.arpa ip6.arpa` | Answers `*.svc.cluster.local` names from Services and EndpointSlices via the API | Cluster names fail if CoreDNS cannot reach the API server |
| `forward . /etc/resolv.conf` | Sends every other name to the node's resolver | External names fail while cluster names work (node DNS or internet problem) |
| `cache 30` | Caches answers for 30 s | A just-changed record can be stale for up to 30 s |
| `reload` | Re-reads the Corefile when the ConfigMap changes (no restart) | Edits take about a minute to apply |
| `errors`, `log` (not on by default) | Error logging; `log` adds one line per query | Without `log`, the search walk is invisible |
| `health`, `ready` | Liveness and readiness endpoints for the CoreDNS Pods | — |

If every name fails, check that `kube-dns` has ready endpoints before reading any config: `kubectl get endpointslice -n kube-system -l kubernetes.io/service-name=kube-dns`. A DNS triage table ([Task 4](../../operate/load-balancer-dns-and-services.md#task-4-coredns-outage-vs-wrong-name)) and a full debug-Pod kit (`netshoot`, `kubectl debug`, `tcpdump` on port 53) are in [Operate MetalLB, CoreDNS and Services](../../operate/load-balancer-dns-and-services.md#test-from-the-right-place).

To lower `ndots` or override DNS settings on a workload Pod, combine `dnsPolicy` and `dnsConfig`:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: search-tuned-client
  namespace: apollo-airlines-ui
spec:
  dnsPolicy: ClusterFirst
  dnsConfig:
    options:
      - name: ndots
        value: "2"
  containers:
    - name: curl
      image: curlimages/curl:8.5.0
      command: ["sleep", "3600"]
```

## What else a Namespace scopes (and does NOT scope)

| Boundary | Behavior across namespaces |
|---|---|
| **ConfigMaps & Secrets** | Pods can only reference ConfigMaps/Secrets in their **own** namespace (`ui` never sees `POSTGRES_PASSWORD`). |
| **Service selectors** | A `Service` selector matches Pods only inside the **same** namespace. |
| **RBAC & Quotas** | `Role`, `ResourceQuota`, and `LimitRange` are namespace-scoped. |
| **Network traffic** | **NOT blocked by Namespaces.** As you just proved with `curl-client`, Pods in `ui` can reach `apps` freely. Only a `NetworkPolicy` enforced by the CNI restricts traffic. Stage 2 applies none; see [NetworkPolicy on kind](./pod-network-and-cni#networkpolicy-on-kind) and Stage 8 (Calico). |

## Under the hood (optional)

<details>
<summary>Under the hood (optional): NodeLocal DNSCache and Service readiness</summary>

1. **NodeLocal DNSCache:** High-throughput clusters deploy a `NodeLocal DNSCache` DaemonSet listening on a node-local IP (`169.254.20.10`) to cache records in memory per node and avoid `conntrack` table pressure from high UDP DNS query volumes.
2. **CoreDNS doesn't check Pod health:** CoreDNS returns a `ClusterIP` `A` record as soon as a `Service` exists, even if zero Pods are Ready (readiness only removes Pod IPs from `EndpointSlice`).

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

To tell a CoreDNS outage from a wrong name, and to edit the Corefile with a rollback, see [Operate MetalLB, CoreDNS and Services](../../operate/load-balancer-dns-and-services.md).

Next: [NodePort and host port mapping](./nodeport) opens our first external door out of the cluster.
