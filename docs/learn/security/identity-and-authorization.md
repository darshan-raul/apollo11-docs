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
- **Human/CI scoping:** Your local `kind` user (`kubernetes-admin`) is in group `kubeadm:cluster-admins`, which a ClusterRoleBinding grants `cluster-admin`. On Kubernetes 1.29 and later, kubeadm no longer puts the admin user in `system:masters`, the group that skips authorization. Either way, your laptop identity can do everything, and CI should not reuse it.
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
        "The kind admin user is in group kubeadm:cluster-admins, which a ClusterRoleBinding grants cluster-admin.",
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
