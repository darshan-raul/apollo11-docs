---
title: "Namespaces and workload identity"
description: "Scope resources in apollo-airlines, prove that booking carries zero Kubernetes API tokens, and distinguish Namespace scope from network isolation."
---

# Namespaces and workload identity

*Stage 1 · Liftoff*

:::info[What you will build and learn]
- Distinguish **namespaced** resources (`Pod`, `Deployment`, `Service`) from **cluster-wide** resources (`Namespace`, `Node`).
- Prove on the live cluster that `booking` runs under its own `ServiceAccount` with **no Kubernetes API token mounted** (`automountServiceAccountToken: false`).
- Know what a `Namespace` does **not** do (it is not a network firewall!).
:::

## Two separate identities: app traffic vs. cluster API

Every Pod lives in two separate worlds:
1. **Application world:** Passengers send a login JWT to `booking`; `booking` sends `POSTGRES_PASSWORD` to `booking-db`. Kubernetes knows nothing about these passwords.
2. **Cluster API world:** If code inside a Pod ever calls `kube-apiserver`, it authenticates using its **`ServiceAccount`** (`spec.serviceAccountName`).

By default, if you omit `serviceAccountName`, Kubernetes assigns `default` and **mounts a live API bearer token inside `/var/run/secrets/kubernetes.io/serviceaccount/token`**. Since Apollo's `booking`, `flight`, and `frontend` services never talk to `kube-apiserver`, leaving that token on disk just hands an attacker a free cluster credential if an app is ever exploited.

<ComparisonView
  title="Two Separate Trust Planes Inside Every Pod"
  subtitle="Disabling Kubernetes API tokens with automountServiceAccountToken: false never blocks app passwords or service-to-service HTTP calls."
  left={{
    title: "Application Trust Plane",
    badge: "JWT + DB Passwords",
    tone: "workload",
    summary: "Credentials your app code sends to databases, Redis, and upstream services.",
    points: [
      {label: "Where it comes from", value: "Secret/apollo-airlines-secrets via env: (POSTGRES_PASSWORD, JWT_SECRET)"},
      {label: "Who verifies it", value: "PostgreSQL and Apollo's own HTTP handlers"},
      {label: "Affected by automount?", value: "No — env vars are injected independently of ServiceAccount tokens"},
      {label: "Network boundary", value: "Namespace does NOT block cross-namespace app traffic (needs NetworkPolicy)"}
    ],
    verdict: "Controls passenger logins and database access."
  }}
  right={{
    title: "Cluster API Trust Plane",
    badge: "ServiceAccount + RBAC",
    tone: "control",
    summary: "The identity a Pod presents when calling kube-apiserver over HTTPS.",
    points: [
      {label: "Where it comes from", value: "spec.serviceAccountName (13 dedicated SAs in Stage 1)"},
      {label: "Token mount in Stage 1", value: "automountServiceAccountToken: false — no token on disk"},
      {label: "Who verifies it", value: "kube-apiserver authentication + RBAC (Stage 8 adds Roles)"},
      {label: "Namespace role", value: "Scopes resource names, DNS, and RBAC RoleBindings"}
    ],
    verdict: "Zero permissions + zero mounted token limits blast radius if compromised."
  }}
/>

## Namespaces: naming scope, not a firewall

Stage 1 places all 10 Apollo workloads and 3 init Jobs inside `namespace/apollo-airlines` (`stages/stage1/k8s/config/namespace.yaml`).

- **What a `Namespace` gives you:** Unique object names per namespace, DNS scoping (`booking.apollo-airlines.svc.cluster.local`), and clean teardown (`kubectl delete ns apollo-airlines` removes everything inside it).
- **What a `Namespace` does NOT do:** It does **not** block network traffic between namespaces (cross-namespace traffic still flows freely unless a CNI enforces `NetworkPolicy`), and it does **not** cap CPU/memory on its own.

## Inspect Apollo's 13 tokenless `ServiceAccount`s live

`stages/stage1/k8s/config/serviceaccounts.yaml` creates one dedicated `ServiceAccount` per workload (`booking`, `flight`, `identity-db`, `init-booking-db`, etc.) with `automountServiceAccountToken: false`:

```yaml
# stages/stage1/k8s/config/serviceaccounts.yaml (excerpt)
apiVersion: v1
kind: ServiceAccount
metadata:
  name: booking
  namespace: apollo-airlines
automountServiceAccountToken: false
```

*(In step 4 below, `--as=system:serviceaccount:apollo-airlines:booking` uses Kubernetes' `system:serviceaccount:<namespace>:<name>` user format to test RBAC permissions by impersonating the `booking` ServiceAccount.)*

Verify all three identity facts against your running cluster right now:

```bash
# 1. List all 13 Apollo ServiceAccounts (plus default)
kubectl get sa -n apollo-airlines

# 2. Confirm booking Pods use the booking ServiceAccount
kubectl get pod -n apollo-airlines -l app=booking -o jsonpath='{.items[0].spec.serviceAccountName}{"\n"}'

# 3. Prove NO Kubernetes API token was mounted inside the booking container
kubectl exec -n apollo-airlines deploy/booking -- \
  sh -c 'test ! -e /var/run/secrets/kubernetes.io/serviceaccount/token && echo "token absent"'

# 4. Confirm booking has zero permissions against kube-apiserver
kubectl auth can-i get secrets --as=system:serviceaccount:apollo-airlines:booking -n apollo-airlines
```

```text
booking
token absent
no
```

Notice why Apollo creates 13 separate `ServiceAccount`s even before RBAC rules exist: when Stage 8 adds fine-grained permissions, each service already has its own distinct identity ready to bind.

## Quick troubleshooting & common traps

| Trap / Misconception | Reality | Check |
|---|---|---|
| "Putting services in separate Namespaces blocks network traffic between them." | Namespaces only scope names, RBAC, and DNS; traffic still flows until `NetworkPolicy` is enforced. | Test cross-namespace DNS/curl in Stage 2 |
| "Pod label `app: booking` is workload identity." | Labels are mutable routing tags for Services; `spec.serviceAccountName` is the real API identity. | `kubectl get pod <p> -o jsonpath='{.spec.serviceAccountName}'` |
| "`automountServiceAccountToken: false` blocks database passwords." | It only stops mounting the Kubernetes API token; app env `Secret`s (`DATABASE_URL`) still work. | `kubectl exec` `test ! -e .../token` |

## Under the hood (optional)

<details>
<summary>Under the hood (optional): cluster-scoped vs namespaced resources and TokenRequest API</summary>

1. **Cluster-scoped vs. namespaced:** Check which kinds live inside a Namespace with `kubectl api-resources --namespaced=true` (`Pod`, `Deployment`, `Service`, `ConfigMap`, `Secret`, `ServiceAccount`) vs. `kubectl api-resources --namespaced=false` (`Namespace`, `Node`, `PersistentVolume`).
2. **Modern token projection:** Modern Kubernetes uses short-lived audience-bound JWT tokens via the `TokenRequest` API instead of static infinite Secret tokens—still only mounted when `automountServiceAccountToken` is not `false`.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: namespaces and workload identity"
  questions={[
    {
      question: "Why does Stage 1 set automountServiceAccountToken: false on all 13 Apollo ServiceAccounts?",
      options: [
        "Apollo services never call kube-apiserver, so omitting the projected API token reduces blast radius if a container is compromised.",
        "It speeds up PostgreSQL queries.",
        "Kubernetes requires it before Pods can get a ClusterIP."
      ],
      answer: 0,
      explanation: "If an app doesn't talk to the Kubernetes API, there is no reason to mount an API bearer token inside its filesystem."
    },
    {
      question: "If you put frontend in namespace apollo-airlines-ui and booking-db in apollo-airlines-apps, does the Namespace boundary block traffic between them?",
      options: [
        "Yes—Namespaces act as L4 firewalls automatically.",
        "No—Namespaces partition names and scope, not network packets (blocking traffic requires a NetworkPolicy and supporting CNI).",
        "Only on TCP port 5432."
      ],
      answer: 1,
      explanation: "In Stage 2, frontend and booking live in separate namespaces and talk freely across them."
    },
    {
      question: "Does automountServiceAccountToken: false affect booking's ability to log in to booking-db?",
      options: [
        "No—database passwords come from Secret/apollo-airlines-secrets via env, which is completely separate from Kubernetes API ServiceAccount tokens.",
        "Yes—Postgres verifies Kubernetes ServiceAccount tokens.",
        "Yes—it blocks all outbound TCP sockets."
      ],
      answer: 0,
      explanation: "Application credentials (JWTs, DB passwords) and Kubernetes API ServiceAccount tokens belong to two completely separate trust planes."
    }
  ]}
/>

Next: [Jobs and initialization](./jobs-and-initialization) explains how Stage 1 seeds all three PostgreSQL databases once to completion without infinite loops.
