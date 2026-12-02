---
title: "Identity and authorization"
description: "Authentication, authorization and admission as three gates; least-privilege RBAC."
---

# Identity and authorization

*Command Module · Planned*

:::note[Conceptual chapter · Stage 8 planned]
Apollo11 does not have a runnable Stage 8 implementation yet (`stages/stage8/` is a status placeholder). This chapter distinguishes between **what exists in the Stage 7 baseline** (read-only repo/cluster checks you can run today) and **illustrative Stage 8 target manifests and verification outputs** planned in `ROADMAP.md`.
:::

:::info[What you will learn]
- How `kube-apiserver` processes every request through three ordered, independent gates: **Authentication**, **Authorization**, and **Admission**.
- How ServiceAccounts, projected bound tokens, and `automountServiceAccountToken: false` eliminate unnecessary API credentials from application Pods.
- How Kubernetes RBAC composes `Role` / `ClusterRole` rules with `RoleBinding` / `ClusterRoleBinding` subjects—and why RBAC is strictly additive (no deny rules).
- How to audit and test permissions deterministically with `kubectl auth can-i` and `SubjectAccessReview`.
:::

## Why 13 tokenless ServiceAccounts are not yet least privilege

Every cluster mutation—reading `apollo-airlines-secrets` (`JWT_SECRET`, `POSTGRES_PASSWORD`), patching the `booking` Deployment to inject a backdoor container, or deleting `booking-db`—flows through a single HTTP endpoint: `kube-apiserver`.

In the Stage 7 baseline (`stages/stage7/`), Apollo Airlines has 13 dedicated ServiceAccounts across `apollo-airlines-apps` and `apollo-airlines-ui`, and every one of them sets `automountServiceAccountToken: false`. That means `booking`, `flight`, `identity`, `search`, `notification`, and `frontend` hold **zero** Kubernetes API credentials inside their containers today.

However, two problems remain unsolved until Stage 8:

1. **Human and automation identities are still coarse.** Local operators and CI scripts run against kind's `kubernetes-admin` client certificate, which belongs to `system:masters`—a hardcoded superuser group that bypasses RBAC entirely.
2. **Platform controllers and future API-calling workloads need scoped, auditable access.** When Stage 8 introduces External Secrets Operator, Stakater Reloader, Kyverno, or a read-only operator/debugger identity, granting `cluster-admin` or wildcard verbs (`verbs: ["*"]`) turns a single compromised credential into full cluster takeover.

## How kube-apiserver evaluates Authentication, Authorization, and Admission

Every HTTP request hitting `kube-apiserver` passes through a fixed pipeline before touching etcd. Passing one stage never implies passing the next; a failure at any stage aborts the request immediately with a specific HTTP status code.

- **Control path (state in etcd):** `Role`, `ClusterRole`, `RoleBinding`, and `ClusterRoleBinding` objects live in etcd as declarative rules; `TokenRequest` calls ask `kube-apiserver` to mint short-lived, audience-bound JWTs signed by the cluster's service account issuer key.
- **Data path (credential delivery & request verification):** On the node, `kubelet` requests a projected token on behalf of the Pod and mounts it into a `tmpfs` volume at `/var/run/secrets/kubernetes.io/serviceaccount/token` (unless disabled). When a client calls `kube-apiserver`, it sends that bearer JWT (or x509 client certificate) over TLS, and `kube-apiserver` evaluates AuthN → AuthZ → Admission synchronously before reading or writing etcd.

<LayerStack
  title="Kubernetes API Server Request Gate: AuthN -> AuthZ -> Admission -> etcd"
  subtitle="Every HTTPS API request from kubectl, a controller, or an in-cluster Pod must survive all three sequential gates before etcd writes anything."
  direction="top-down"
  layers={[
    {
      id: "api-authn",
      name: "1. Authentication (Who are you?)",
      badge: "Fail -> 401 Unauthorized",
      sublabel: "x509 client certs · OIDC · Bound ServiceAccount JWT",
      tone: "edge",
      detail: "Verifies caller cryptographic identity. Anonymous/invalid credentials return 401 Unauthorized; valid callers pass UserInfo (username + groups).",
      items: ["x509 / OIDC / SA JWT", "Rejected -> 401"],
    },
    {
      id: "api-authz",
      name: "2. Authorization (Can you do this verb on this resource?)",
      badge: "Fail -> 403 Forbidden",
      sublabel: "RBAC Roles/ClusterRoles · Node authorizer · Webhook",
      tone: "warn",
      detail: "Deny-by-default evaluator. If no RBAC RoleBinding/ClusterRoleBinding explicitly grants the verb + resource, rejects immediately with 403 Forbidden.",
      items: ["Additive RBAC rules only", "Rejected -> 403"],
    },
    {
      id: "api-adm",
      name: "3. Admission Control (Does the object satisfy cluster policy?)",
      badge: "Fail -> 403 / 422",
      sublabel: "Mutating -> OpenAPI Schema -> Validating",
      tone: "danger",
      detail: "Runs mutating webhooks, schema checks, and validating controllers (PSA, Kyverno). Policy violations fail with 403 Forbidden or 422 Unprocessable Entity.",
      items: ["Mutating -> Schema -> Validating", "Policy fail -> 403 / 422"],
    },
    {
      id: "api-etcd",
      name: "4. etcd Persistence",
      badge: "Admitted",
      sublabel: "Stored as desired state",
      tone: "workload",
      detail: "Only requests clearing AuthN, AuthZ, and Admission reach etcd and wake watching Kubernetes controllers.",
      items: ["Committed to etcd"],
    },
  ]}
/>

| Gate | Core Question | Mechanisms in Kubernetes | Failure HTTP Code | Scope of Control |
|---|---|---|---|---|
| **1. Authentication (AuthN)** | *Who is making this request?* | Client x509 certificates, OIDC bearer JWTs, ServiceAccount projected JWTs (TokenRequest API), bootstrap tokens | `401 Unauthorized` | Establishes `username`, `uid`, and `groups` (for example, `system:serviceaccounts:apollo-airlines-apps`) |
| **2. Authorization (AuthZ)** | *May this identity perform this verb on this API group/resource/namespace?* | RBAC (standard), Node authorizer (for kubelets), ABAC, Webhook | `403 Forbidden` | Evaluates verb + API group + resource + optional `resourceNames` against bound rules |
| **3. Admission Control** | *Is this specific object payload allowed to be persisted?* | Built-in plugins (Pod Security Admission, LimitRanger, ResourceQuota) + webhooks (Kyverno) | `403 Forbidden` or `422 Unprocessable Entity` | Inspects or mutates the full object spec (covered in [Admission and runtime controls](./admission-and-runtime)) |

### Why ServiceAccounts and Token Projection Matter

Kubernetes does not manage human users as API objects—humans authenticate via external identity providers (OIDC) or client certificates. Workloads inside the cluster authenticate using **ServiceAccounts**, which *are* namespaced API objects.

When `automountServiceAccountToken` is left at its default (`true`), kubelet mounts a projected volume at `/var/run/secrets/kubernetes.io/serviceaccount/token` inside every container of the Pod. Modern Kubernetes (v1.24+) issues **bound, time-limited JWTs** via the `TokenRequest` API (typically 1-hour expiry, audience-scoped, bound to the specific Pod UID so the token becomes invalid if the Pod is deleted), rather than legacy non-expiring Secret-based tokens.

Even with bound tokens, mounting a token into a workload that never calls `kube-apiserver` violates least privilege: if an attacker exploits an SSRF or RCE bug in `frontend` or `booking`, that token lets them query whatever permissions `system:authenticated` or the ServiceAccount's bindings allow. Setting `automountServiceAccountToken: false` removes the file from the container filesystem altogether.

### RBAC Evaluation Semantics

RBAC uses four API resources in `rbac.authorization.k8s.io/v1`:

| Object | Scope | Purpose |
|---|---|---|
| `Role` | Single namespace | Defines allowed `(apiGroups, resources, resourceNames, verbs)` inside one namespace |
| `ClusterRole` | Cluster-wide | Defines rules for cluster-scoped resources (`nodes`, `namespaces`, `persistentvolumes`), non-resource URLs (`/healthz`), or reusable templates across namespaces |
| `RoleBinding` | Single namespace | Attaches a `Role` **or** `ClusterRole` to subjects (`User`, `Group`, `ServiceAccount`), granting access **only inside the RoleBinding's namespace** |
| `ClusterRoleBinding` | Cluster-wide | Attaches a `ClusterRole` to subjects across **every** namespace and cluster-scoped resource |

:::warning[RBAC is strictly additive—there are no Deny rules]
Kubernetes RBAC starts from **implicit deny** and only evaluates **allow** rules. You cannot write a `Role` that grants `get` on all Secrets *except* `apollo-airlines-secrets`. If a subject holds two bindings, its effective permission is the **union** of both. Also note that `system:masters` is hardcoded inside `kube-apiserver` as a superuser group that bypasses the RBAC authorizer completely—deleting a `ClusterRoleBinding` will never revoke a certificate whose `O=` field is `system:masters`.
:::

Notice the powerful pattern of pairing a **`ClusterRole` with a `RoleBinding`**: you can define a reusable `ClusterRole` (such as built-in `view` or a custom `apollo-readonly`) once, then bind it with a `RoleBinding` in `apollo-airlines-apps`. The subject receives those permissions *only* in `apollo-airlines-apps`, not in `kube-system` or `apollo-airlines-ui`.

### What Authentication, ServiceAccounts, and RBAC do NOT do

| Mechanism | What it enforces | What it does **NOT** do |
|---|---|---|
| **Authentication (AuthN)** | Establishes `UserInfo` (`username`, `uid`, `groups`) | Does **not** authorize verbs or resources—an authenticated user with zero bindings still receives `403 Forbidden` |
| **RBAC (`Role` / `RoleBinding`)** | Evaluates additive `allow` rules against `(apiGroup, resource, verb, namespace)` | Has **no `Deny` rules**, does **not** inspect Pod `securityContext` fields (PSA/Kyverno), and does **not** restrict Linux syscalls or Pod network packets |
| **`automountServiceAccountToken: false`** | Prevents `kubelet` from mounting a projected token file inside the Pod | Does **not** prevent an admin from creating a `RoleBinding` targeting that ServiceAccount or stop an authorized `TokenRequest` call |
| **Deleting a `ClusterRoleBinding`** | Revokes RBAC-granted cluster permissions for normal users and ServiceAccounts | Does **not** revoke x509 certificates whose subject includes `O=system:masters` (`kube-apiserver` hardcodes a bypass for that group) |
| **EKS Pod Identity (Stage 9)** | Maps a Kubernetes ServiceAccount to temporary AWS IAM credentials | Does **not** grant Kubernetes API RBAC permissions inside the cluster |

## Disabling token automount in Stage 7 and scoping Roles for Stage 8

### What exists today in Stage 7

Stage 7 already provisions 13 dedicated ServiceAccounts with token automount disabled (`stages/stage7/helm/apollo11/templates/config/serviceaccount.yaml`):

```yaml
# Real Stage 7 template: stages/stage7/helm/apollo11/templates/config/serviceaccount.yaml
{{- range $sa := concat .Values.serviceAccounts.apps .Values.serviceAccounts.data .Values.serviceAccounts.initJobs }}
---
apiVersion: v1
kind: ServiceAccount
automountServiceAccountToken: false   # Kubelet will NOT mount /var/run/secrets/.../token
metadata:
  name: {{ $sa }}                     # Dedicated SA per workload (booking, flight, identity, ...)
  namespace: {{ $.Values.namespaces.apps }}
  labels:
    {{- include "apollo11.labels" $ | nindent 4 }}
{{- end }}
```

Each Deployment binds its own identity (`stages/stage7/helm/apollo11/templates/apps/booking.yaml`):

```yaml
# Real Stage 7 snippet: stages/stage7/helm/apollo11/templates/apps/booking.yaml
spec:
  template:
    spec:
      serviceAccountName: booking     # Isolates identity from the namespace 'default' SA
```

### What Stage 8 adds: Least-Privilege RBAC

Application workloads (`booking`, `flight`, `identity`, `search`, `notification`, `frontend`) still need **no** RBAC roles because they never talk to `kube-apiserver`. RBAC is written for identities that *do* call the API—such as an on-call diagnostic identity, CI deployer, or a controller like Reloader/ESO.

```yaml
# Illustrative Stage 8 target — not yet in Apollo11
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: apollo-ops-readonly
  namespace: apollo-airlines-apps     # Scoped strictly to the apps namespace
rules:
  - apiGroups: [""]                   # "" = core API group (pods, services, events, configmaps)
    resources: ["pods", "pods/log", "services", "events", "configmaps"]
    verbs: ["get", "list", "watch"]   # Read-only; no create/update/patch/delete
  - apiGroups: ["apps"]               # Deployments and ReplicaSets live in the 'apps' group
    resources: ["deployments", "replicasets", "statefulsets"]
    verbs: ["get", "list", "watch"]
  # Intentionally omitted:
  # - "secrets": prevents reading JWT_SECRET or POSTGRES_PASSWORD
  # - "pods/exec": prevents shelling into containers to read env vars (indirect Secret theft!)
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: apollo-ops-readonly-binding
  namespace: apollo-airlines-apps
subjects:
  - kind: ServiceAccount
    name: ops-inspector
    namespace: apollo-airlines-apps
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: apollo-ops-readonly           # roleRef is immutable after creation
```

:::danger[Subresource privilege escalation: `pods/exec` equals reading Secrets]
Granting `create` on `pods/exec` inside `apollo-airlines-apps` without granting `get` on `secrets` still exposes `JWT_SECRET` and `POSTGRES_PASSWORD`: anyone who can `kubectl exec` into `deploy/booking` can run `env` and print every secret injected via `secretKeyRef`. Similarly, granting `create` on `pods` lets a user mount any Secret in the namespace into a new Pod and read it. Always treat `pods/exec`, `pods/attach`, and `create pods` as Secret-equivalent privileges within that namespace.
:::

## Auditing Stage 7 ServiceAccounts and testing Stage 8 RBAC

### Inspecting the RBAC API schema before authoring manifests

Use `kubectl api-resources` and `kubectl explain` to verify exact API groups, resource names, and field constraints against the live cluster OpenAPI schema, then scaffold and validate manifests with `--dry-run`:

```bash
# 1. Confirm exact RBAC resource names and namespaced scope
kubectl api-resources --api-group=rbac.authorization.k8s.io

# 2. Inspect ServiceAccount token-automount and RBAC field contracts
kubectl explain serviceaccount.automountServiceAccountToken
kubectl explain role.rules
kubectl explain rolebinding.roleRef

# 3. Scaffold a namespaced Role without writing to etcd, then dry-run against kube-apiserver
kubectl create role apollo-ops-readonly \
  --verb=get,list,watch \
  --resource=pods,pods/log,services,events,configmaps \
  -n apollo-airlines-apps --dry-run=client -o yaml | \
  kubectl apply --dry-run=server -f -
```

Notice `kubectl explain rolebinding.roleRef` explicitly notes that `roleRef` is immutable after creation, and `kubectl api-resources` confirms `roles` and `rolebindings` are `NAMESPACED: true` while `clusterroles` and `clusterrolebindings` are `NAMESPACED: false`.

### Read-only checks you can run on Stage 7 today

Verify that token automount is disabled in the Stage 7 Helm templates and that no RBAC Roles exist yet:

```bash
# Repo check (no cluster required)
grep -n "automountServiceAccountToken" \
  stages/stage7/helm/apollo11/templates/config/serviceaccount.yaml
```

Expected output:

```text
15:automountServiceAccountToken: false
26:automountServiceAccountToken: false
```

On a running Stage 7 cluster, confirm that `booking` has no mounted API token and cannot read Secrets:

```bash
kubectl get sa booking -n apollo-airlines-apps -o jsonpath='{.automountServiceAccountToken}{"\n"}'
kubectl exec -n apollo-airlines-apps deploy/booking -- ls /var/run/secrets/kubernetes.io/serviceaccount 2>&1 || true
kubectl auth can-i get secrets \
  --as=system:serviceaccount:apollo-airlines-apps:booking \
  -n apollo-airlines-apps
```

Expected output:

```text
false
ls: /var/run/secrets/kubernetes.io/serviceaccount: No such file or directory
no
```

### Target verification for Stage 8 (planned)

Once Stage 8 introduces scoped Roles and RoleBindings, `kubectl auth can-i` submits a `SelfSubjectAccessReview` (or `SubjectAccessReview` with `--as`) directly to `kube-apiserver`'s authorizer, proving both **allowed** and **denied** paths:

```bash
# Illustrative Stage 8 verification — target behavior
# 1. Prove allowed read-only verbs succeed
kubectl auth can-i list pods \
  --as=system:serviceaccount:apollo-airlines-apps:ops-inspector \
  -n apollo-airlines-apps

# 2. Prove sensitive resources and mutations are denied
kubectl auth can-i get secrets \
  --as=system:serviceaccount:apollo-airlines-apps:ops-inspector \
  -n apollo-airlines-apps

kubectl auth can-i create pods/exec \
  --as=system:serviceaccount:apollo-airlines-apps:ops-inspector \
  -n apollo-airlines-apps

# 3. Prove namespace boundary holds (no access in apollo-airlines-ui)
kubectl auth can-i list pods \
  --as=system:serviceaccount:apollo-airlines-apps:ops-inspector \
  -n apollo-airlines-ui
```

Expected Stage 8 output:

```text
yes
no
no
no
```

## Diagnosing 401, 403, and immutable roleRef errors

| Symptom / Error Message | Root Cause | Diagnostic Command | Fix |
|---|---|---|---|
| `Error from server (Unauthorized): You must be logged in to the server` (`401`) | Expired/revoked OIDC or ServiceAccount token, invalid client cert, or kubeconfig pointing at wrong cluster CA | `kubectl auth whoami` | Refresh token/kubeconfig; for a Pod, verify `automountServiceAccountToken` and projected volume expiry |
| `deployments.apps is forbidden: User "system:serviceaccount:apollo-airlines-apps:X" cannot list resource "deployments" in API group "apps"` (`403`) | Missing RBAC rule, wrong `apiGroups` (e.g. `""` instead of `"apps"`), or `RoleBinding` created in the wrong namespace | `kubectl auth can-i --list --as=system:serviceaccount:apollo-airlines-apps:X -n apollo-airlines-apps` | Add the exact `apiGroups`, `resources`, and `verbs` to the `Role` and verify `RoleBinding` namespace |
| `RoleBinding ... roleRef: Invalid value: ... cannot change roleRef` | Attempted to `kubectl apply` a modified `roleRef.name` on an existing `RoleBinding` | `kubectl get rolebinding <name> -n apollo-airlines-apps -o yaml` | Delete and recreate the `RoleBinding` (`roleRef` is immutable by design to prevent silent privilege reassignment) |
| Controller fails to watch CRDs (e.g. `ExternalSecret` or `HTTPRoute`) | RBAC rule omitted the CRD's API group (`external-secrets.io` or `gateway.networking.k8s.io`) or omitted `watch` verb | `kubectl api-resources \| grep -i externalsecret` | Match the exact API group and plural resource name returned by `kubectl api-resources` |
| Deleting a `ClusterRoleBinding` does not revoke an admin's access | The admin's x509 certificate has `O=system:masters`, which bypasses RBAC | `kubectl config view --raw` (inspect cert subject) | Stop issuing `system:masters` certificates to operators; use OIDC groups bound via explicit RBAC |

## Authentication and RBAC misconceptions

- **"Authenticated means authorized."** Authentication only populates `UserInfo` (who you are). Authorization is a separate gate that defaults to deny; a valid token with no RoleBinding receives `403 Forbidden`.
- **"RBAC restricts what a container process can do on the Linux host."** RBAC governs only HTTP requests to `kube-apiserver`. Limiting syscalls, UIDs, capabilities, and filesystem writes is the job of Pod Security Standards and the container runtime (`containerd` + Linux kernel), covered in the next chapter.
- **"A ServiceAccount without a RoleBinding is completely powerless, so leaving token automount on is harmless."** Every authenticated ServiceAccount automatically belongs to `system:authenticated`, which by default has discovery access to API endpoints and version metadata. More importantly, any misconfigured ClusterRoleBinding targeting `system:authenticated` immediately exposes every Pod that mounted a token. Turning off `automountServiceAccountToken` removes the credential entirely.
- **"I can bind a `ClusterRole` only with a `ClusterRoleBinding`."** You can bind a `ClusterRole` with a namespaced `RoleBinding`. Doing so restricts the `ClusterRole`'s permissions to that single namespace, which is the standard way to reuse role definitions without granting cluster-wide privileges.

## Check Your Understanding

<details>
<summary>1. An operator runs <code>kubectl get pods -n apollo-airlines-apps</code> and receives <code>Error from server (Forbidden): pods is forbidden: User "jane@apolloairlines.com" cannot list resource "pods"</code>. Which API server gate rejected the request, and what does the error prove about the previous gate?</summary>

**Gate 2 (Authorization / RBAC)** rejected the request (`403 Forbidden`). Because the API server printed the exact username `jane@apolloairlines.com`, **Gate 1 (Authentication) succeeded**—the server verified Jane's certificate or OIDC token, mapped it to her identity, and then found no `RoleBinding` or `ClusterRoleBinding` granting `list` on core `pods` in `apollo-airlines-apps`.
</details>

<details>
<summary>2. A teammate proposes giving the <code>ops-inspector</code> ServiceAccount <code>get/list</code> on Pods and <code>create</code> on <code>pods/exec</code> in <code>apollo-airlines-apps</code>, arguing "it's safe because we did not grant access to Secrets." Why does this fail least privilege in Apollo Airlines?</summary>

In Apollo Airlines, `identity`, `flight`, and `booking` inject `POSTGRES_PASSWORD` and `JWT_SECRET` from `apollo-airlines-secrets` into container environment variables, and `search` and `notification` inject `JWT_SECRET`. Anyone permitted to run `pods/exec` on `deploy/booking` can execute `printenv` (or read `/proc/1/environ`) inside the container and extract the plaintext secret values without ever calling `GET /api/v1/namespaces/apollo-airlines-apps/secrets`.
</details>

<details>
<summary>3. Why does Stage 7 create 13 separate ServiceAccounts even though none of them have RoleBindings yet?</summary>

Sharing the namespace `default` ServiceAccount couples every workload's identity together: if one service ever needs an API permission (or a cloud IAM role via EKS Pod Identity in Stage 9), granting it to `default` would grant it to all 10 components at once. Creating dedicated ServiceAccounts early with `automountServiceAccountToken: false` establishes clean identity boundaries with zero blast radius.
</details>

<details>
<summary>4. You need to grant the same read-only permissions to a team in <code>apollo-airlines-apps</code> and <code>apollo-airlines-ui</code>, but NOT in <code>kube-system</code>. Should you use a <code>ClusterRoleBinding</code>?</summary>

No. A `ClusterRoleBinding` grants permissions across **all** namespaces, including `kube-system`. Instead, define the permission set once as a `ClusterRole`, and create two namespaced `RoleBinding` objects—one in `apollo-airlines-apps` and one in `apollo-airlines-ui`—both referencing that `ClusterRole`.
</details>

## Where This Leads

Authentication and RBAC decide *who* can call the API and *which verbs* they may invoke—but an authorized Deployment controller or CI pipeline can still submit a privileged, root-running container. The next chapter, [Admission and runtime controls](./admission-and-runtime), examines Gate 3 (Pod Security Admission and Kyverno) and the Linux kernel sandboxing controls enforced after a container starts.

## References

- [Kubernetes Documentation: Controlling Access to the Kubernetes API](https://kubernetes.io/docs/concepts/security/controlling-access/)
- [Kubernetes Documentation: Using RBAC Authorization](https://kubernetes.io/docs/reference/access-authn-authz/rbac/)
- [Kubernetes Documentation: Configure Service Accounts for Pods](https://kubernetes.io/docs/tasks/configure-pod-container/configure-service-account/)
- [Stage 8 — Security Enforcement Roadmap](../../stage-8)
