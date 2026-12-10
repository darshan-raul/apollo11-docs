---
title: "Identity and authorization"
description: "Authentication, authorization, and least-privilege RBAC over kube-apiserver."
---

# Identity and authorization

*Command Module · Planned*

:::warning[Planned module — design reference (standalone lab available)]
`Apollo11/stages/stage8/` is a placeholder for a planned security rebuild on top of Stage 7. This chapter explains the design target cleanly—what you can verify against Stage 7 today versus what waits for Stage 8.
:::

Every cluster mutation—reading `apollo-airlines-secrets`, patching a Deployment, or deleting a StatefulSet—passes through `kube-apiserver` via ordered gates before `etcd` persistence:

1. **Authentication:** Who are you? (Human certificate/OIDC token vs. Pod `ServiceAccount` projected token.)
2. **Authorization (RBAC):** Are you allowed to perform that verb on that resource in that namespace?
3. **Admission (`Mutating → Validating`):** Does the final object pass cluster policy before `etcd` writes it? Mutating plugins and webhooks (such as `LimitRange` defaults or sidecar injectors) always execute **first**, followed by schema validation and validating plugins/webhooks (Pod Security Admission, `ResourceQuota`, Kyverno validate rules)—ensuring policy checks inspect the **final mutated** spec rather than allowing a later mutation to slip unsafe settings past validation. (Covered in detail in [Admission and runtime](./admission-and-runtime).)

## What exists in Stage 7 today vs. Stage 8's target

In Stage 7 (`stages/stage7/helm/apollo11/templates/config/serviceaccount.yaml`), Apollo already creates dedicated `ServiceAccount`s for every workload with **`automountServiceAccountToken: false`**. Application Pods hold **zero** Kubernetes API tokens on disk because `booking`, `flight`, `search`, and `frontend` never need to talk to `kube-apiserver`.

What is still missing until Stage 8:
- **Human/CI scoping:** Your local `kind` user (`kubernetes-admin`) is in group `kubeadm:cluster-admins`, which a ClusterRoleBinding grants `cluster-admin`. On Kubernetes 1.29 and later, kubeadm no longer puts the admin user in `system:masters` (the group that bypasses RBAC entirely and cannot be revoked). `kubectl auth whoami` shows which applies to you—either way, your laptop identity can do everything, and CI should not reuse it.
- **Controller scoping:** Planned Stage 8 add-ons (External Secrets Operator, Stakater Reloader, Kyverno) need tight `Role` / `RoleBinding` rules rather than wildcard `verbs: ["*"]`.

## Check what your ServiceAccounts can do right now

Even without Stage 8 manifests, you can test RBAC rules deterministically on your Stage 7 cluster using `kubectl auth can-i` and list any existing Roles or Bindings:

```bash
kubectl --context kind-apollo11 auth can-i get secrets -n apollo-airlines-apps \
  --as=system:serviceaccount:apollo-airlines-apps:booking
# Expected: no

kubectl --context kind-apollo11 auth can-i get pods -n apollo-airlines-apps \
  --as=system:serviceaccount:apollo-airlines-apps:booking
# Expected: no

# Inspect the full effective permission matrix for booking's ServiceAccount
kubectl --context kind-apollo11 auth can-i --list -n apollo-airlines-apps \
  --as=system:serviceaccount:apollo-airlines-apps:booking
# Expected: only the built-in discovery rows, for example
#   selfsubjectreviews.authentication.k8s.io        []  []  [create]
#   selfsubjectaccessreviews.authorization.k8s.io   []  []  [create]
#   selfsubjectrulesreviews.authorization.k8s.io    []  []  [create]
#                                                   [/api/*]  []  [get]
# No application resources appear: no Role or RoleBinding grants booking anything.

# Who are you?
kubectl --context kind-apollo11 auth whoami
# Expected: Username kubernetes-admin, Groups [kubeadm:cluster-admins system:authenticated]

# Inspect namespace Roles/RoleBindings and cluster-wide ClusterRoles/ClusterRoleBindings
kubectl --context kind-apollo11 get role,rolebinding -n apollo-airlines-apps
kubectl --context kind-apollo11 get clusterrole,clusterrolebinding | grep -E 'NAME|apollo|envoy|metallb'
```

:::tip[Operate it: standalone lab]
These checks only ever show `no`. To grant a verb, see `yes`, get a real `403 Forbidden` with a ServiceAccount token, and remove an over-broad binding, run [Operate: RBAC, Pod Security Admission and kubectl debug](../../operate/rbac-and-psa) on a throwaway `apollo11-rbac` cluster.
:::

## Mental model: Least-privilege RBAC

| Object | Scope | Design rule |
|---|---|---|
| `Role` | Single namespace | Grant exact `resources` and `verbs` needed (for example `get`/`watch` on one Secret name via `resourceNames`). |
| `ClusterRole` | Cluster-wide | Use only for cluster-scoped APIs (`nodes`, CRDs) or reusable verb sets bound per namespace. |
| `RoleBinding` | Single namespace | Attaches a `Role` (or `ClusterRole`) to a `User`, `Group`, or `ServiceAccount` inside one namespace. |
| `automountServiceAccountToken: false` | Pod / SA | Prevents an exploited app container from reading a bearer token to call `kube-apiserver`. |

Notice three common traps:
- **RBAC is additive only.** There are no "deny" rules, so start from zero and grant narrowly.
- **`resourceNames` cannot narrow `list` or `watch`.** Those requests name no object, so a rule restricted to one Secret name never matches them.
- **Never give automation `verbs: ["*"]`, `cluster-admin` or `system:masters`.**

## How a request is matched

An RBAC decision answers one question: does **any** binding give this subject this `verb` on this `resource` (or subresource) in this `apiGroup` and namespace?

| Request part | Where it comes from | Example |
|---|---|---|
| Subject | `User`, `Group`, or `ServiceAccount` (`system:serviceaccount:<ns>:<name>`; also member of group `system:serviceaccounts:<ns>`) | `system:serviceaccount:apollo-observability:observability-stack` |
| Verb | HTTP method mapped to `get`, `list`, `watch`, `create`, `update`, `patch`, `delete`, `deletecollection` | `kubectl logs` → `get` on `pods/log` |
| Resource + subresource | URL path | `pods/log`, `pods/exec`, `deployments/scale`, `secrets` |
| API group | `""` for core, `apps`, `networking.k8s.io`, CRD groups | `monitoring.coreos.com` for ServiceMonitors |
| Namespace | URL path; absent for cluster-scoped resources | `apollo-airlines-apps` |

- **Subresources are separate grants.** `get pods` does not allow `kubectl logs` (`pods/log`) or `kubectl exec` (`pods/exec`, verb `create`).
- **`resourceNames` narrows `get`/`update`/`patch`/`delete` only.** It cannot restrict `list` or `watch`, so "watch only this one Secret" is impossible without a field selector on the client side.
- **Escalation guard:** you cannot create a Role granting permissions you don't hold yourself unless you have the `escalate` verb, and you cannot bind a role you don't hold without `bind`. Those two verbs are therefore as sensitive as `*`.
- **Short-lived bound ServiceAccount tokens:** Modern Kubernetes issues time-bounded, audience-scoped JWTs via the `TokenRequest` API (`projected` volume with `expirationSeconds` and `audience`), automatically invalidating the token when the Pod deletes—avoid creating legacy long-lived static `Secret` tokens for ServiceAccounts.

### Indirect RBAC privilege escalation (what security audits catch)

| Grant | Why it escalates privilege beyond what it looks like |
|---|---|
| `create` on `pods` | Caller can launch a Pod in that namespace mounting **any** privileged `ServiceAccount` in the namespace |
| `create` on `pods/exec` | Caller can exec into another Pod and read its mounted SA token, env secrets, or database socket |
| `create` on `serviceaccounts/token` | Caller can mint a short-lived `TokenRequest` JWT as **any** `ServiceAccount` in the namespace |
| `impersonate` on `users` / `groups` / `serviceaccounts` | Caller can act as another identity (`kubectl --as=...`) without holding its credentials |
| Cluster-wide `get`/`list` `secrets`, or `create`/`update` `mutatingwebhookconfigurations` | Caller can read all cluster tokens or intercept/mutate every incoming Pod spec across all namespaces |

## Apollo example: a real binding that already runs

Stages 6 and 7 already depend on RBAC. Prometheus and Alloy run as `ServiceAccount/observability-stack`, bound by `ClusterRoleBinding/apollo-observability` to [`ClusterRole/apollo-observability`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage7/helm/apollo11/templates/observability/serviceaccount.yaml):

```yaml
# stages/stage7/helm/apollo11/templates/observability/serviceaccount.yaml (trimmed)
rules:
  - apiGroups: [""]
    resources: [services, endpoints, pods, pods/log, configmaps, namespaces]
    verbs: [get, list, watch]          # read-only; no secrets
  - apiGroups: ["monitoring.coreos.com"]
    resources: [servicemonitors, podmonitors, prometheusrules]
    verbs: [get, list, watch]
```

## Try it (runnable on Stage 6/7)

```bash
SA=system:serviceaccount:apollo-observability:observability-stack
kubectl --context kind-apollo11 auth can-i get pods/log -n apollo-airlines-apps --as=$SA     # yes  (Alloy tails logs)
kubectl --context kind-apollo11 auth can-i get secrets -n apollo-airlines-apps --as=$SA     # no
kubectl --context kind-apollo11 auth can-i delete pods -n apollo-airlines-apps --as=$SA     # no
kubectl --context kind-apollo11 auth whoami                                                  # who *you* are (k8s >= 1.28)
```

- **What it proves:** the binding grants exactly the reads Alloy and Prometheus need, and no writes or Secrets. A `ClusterRole` bound with a `ClusterRoleBinding` applies in **every** namespace, including ones created later. Reading ConfigMaps cluster-wide is the broadest grant here, and it is worth questioning in a review.
- **The failure it prevents seeing:** if `pods/log` were removed, Alloy's logs would show `403 Forbidden` for each Pod and Loki would stop receiving new lines, while every Pod stays `Running`. [Operate the Collector, Loki and Tempo](../../operate/otel-loki-tempo.md#if-it-fails) lists that symptom.

## Authoring a least-privilege Role (illustrative for Stage 8)

Stakater Reloader (planned) must read Secrets and patch Deployments to trigger a rollout. Scoped to one namespace:

```yaml
# Planned / Illustrative — not yet in Apollo11
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: reloader, namespace: apollo-airlines-apps }
rules:
  - apiGroups: [""]
    resources: [secrets, configmaps]
    verbs: [get, list, watch]
  - apiGroups: ["apps"]
    resources: [deployments]
    verbs: [get, list, watch, patch]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: reloader, namespace: apollo-airlines-apps }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: Role, name: reloader }
subjects:
  - { kind: ServiceAccount, name: reloader, namespace: reloader }
```

- **Generate, don't type:** `kubectl create role reloader -n apollo-airlines-apps --verb=get,list,watch --resource=secrets,configmaps --dry-run=client -o yaml` produces a starting point. Then `kubectl apply --dry-run=server -f role.yaml` lets the API server validate it.
- **Verify by subject, not by reading YAML:** `kubectl auth can-i --list -n apollo-airlines-apps --as=system:serviceaccount:reloader:reloader`.
- **Trade-off to notice:** `list secrets` exposes **every** Secret's value in the namespace. That is why Reloader stays opt-in and namespace-scoped.

## Reading a 403

```text
Error from server (Forbidden): pods "booking-6d..." is forbidden: User "system:serviceaccount:apollo-observability:observability-stack"
cannot get resource "pods/log" in API group "" in the namespace "apollo-airlines-apps"
```

The message names all five parts of the request: subject, verb, resource/subresource, API group, namespace. Fix the Role to grant that exact tuple. Do not reach for a wildcard.

<KnowledgeCheck
  title="Check your understanding"
  questions={[
    {
      question: "What does automountServiceAccountToken: false prevent on Apollo's booking or frontend Pods?",
      options: [
        "External users reaching the Pod through Envoy Gateway.",
        "A compromised app container reading a mounted ServiceAccount JWT to query kube-apiserver.",
        "Prometheus scraping /metrics."
      ],
      answer: 1,
      explanation: "Apps that do not call the Kubernetes API should not carry a mounted API credential on disk."
    },
    {
      question: "Why does kubectl auth can-i still return yes for local admin commands even with no custom Roles?",
      options: [
        "The kind admin user is full admin: in group kubeadm:cluster-admins bound to cluster-admin (Kubernetes 1.29+), or in the RBAC-bypassing system:masters group on older versions.",
        "RBAC defaults to allow-all for every ServiceAccount.",
        "automountServiceAccountToken: false grants admin."
      ],
      answer: 0,
      explanation: "On Kubernetes 1.29+ kubeadm binds the admin group to cluster-admin through ordinary RBAC (kubectl auth whoami shows the group). ServiceAccounts start with zero permissions."
    },
    {
      question: "Why should a RoleBinding never point a workload to ClusterRole/cluster-admin?",
      options: [
        "Helm cannot template ClusterRoleBindings.",
        "RBAC is additive-only, so cluster-admin gives a single compromised token full control of every namespace and Secret.",
        "ClusterRoles block DNS."
      ],
      answer: 1,
      explanation: "Because RBAC has no deny rules, least privilege depends on scoping Roles to minimal resources and verbs."
    }
  ]}
/>

**Next chapter:** [Admission and runtime](./admission-and-runtime)
