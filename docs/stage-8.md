---
title: "Stage 8 — Security Enforcement Roadmap"
description: "Planned Apollo11 security stage: what the Stage 7 platform leaves open, which tools will close each gap, and why in that order."
sidebar_label: "Stage 8: Security (Planned)"
---

# Stage 8: Command Module (security)

:::warning[Status: not implemented]
- `stages/stage8/` holds a status placeholder (`README.md`) only. The roadmap says Stage 8 is rebuilt from scratch on the verified Stage 7 Helm baseline, with no trust inheritance from earlier branches.
- Any Stage 8 YAML or CLI examples below are **Planned / Illustrative — not yet in Apollo11**. Do not assemble a stage from older branches.
- Source: `stages/stage8/README.md` and the Stage 8 / "Implementation and trust policy" sections of `ROADMAP.md`.
- Concepts: [Identity and authorization](./learn/security/identity-and-authorization) · [Admission and runtime](./learn/security/admission-and-runtime) · [Network policy](./learn/security/network-policy) · [Secrets and supply chain](./learn/security/secrets-and-supply-chain)
:::

## Where we left off

Stage 7 runs, scales, and emits observability signals, and Stages 5–7 Dockerfiles already build images with numeric non-root runtime users (`USER 10001:10001` for Go/Python backends, `USER 101:101` for the NGINX `frontend`). However, Kubernetes itself still enforces very few runtime or network boundaries:

- **Any Pod can talk to any Pod.** Stages 1–7 define no `NetworkPolicy` objects, so the `frontend` Pod can open a TCP socket directly to `booking-db`. kind v0.24.0+ ships `kindnet` with NetworkPolicy support (older releases ignore policies; check `kind version`), but the course does not rely on kind's built-in policy support: Stage 8 installs Calico. See [NetworkPolicy on kind](./learn/networking/pod-network-and-cni#networkpolicy-on-kind).
- **Kubernetes does not enforce non-root, read-only rootfs, or capability drops.** `stages/stage7/helm/apollo11/templates/{apps,ui}/` omits Pod and container `securityContext` fields and applies no Pod Security Admission (PSA) namespace label (`restricted`). Without Pod-spec enforcement, Kubernetes cannot reject an image swap back to `root`, block privilege escalation, drop Linux capabilities, or prevent writes to the container root filesystem.
- **Secrets are plain Kubernetes Secrets in the chart.** They're base64, rendered from values, and readable by anyone who can read Secrets in the namespace.
- **Any image can run.** Nothing checks where an image came from, or whether it has known vulnerabilities.
- **One thing was done right early:** Stage 1 turned off ServiceAccount token automount (`automountServiceAccountToken: false`), and Stage 7's `templates/config/serviceaccount.yaml` still does. Apps have identities but no API access.

## What changes in this stage (planned)

| Concern | Stage 7 | Stage 8 (planned) | Why it's better |
|---|---|---|---|
| Who may call the Kubernetes API | No tokens mounted; no Roles | **RBAC** Roles and RoleBindings, only where a workload needs API access | Least privilege you can prove with `kubectl auth can-i` |
| What a container may do | Image `USER 10001`/`101` only; no K8s `securityContext` or PSA | Namespace PSA `restricted` + `runAsNonRoot: true`, `allowPrivilegeEscalation: false`, `readOnlyRootFilesystem: true`, `capabilities.drop: [ALL]`, `seccompProfile.type: RuntimeDefault` | `kube-apiserver` rejects unhardened specs; `kubelet`/CRI drops capabilities and locks rootfs |
| Debugging & sidecars | `kubectl exec` into mutable containers | **`kubectl debug`** ephemeral containers + **native sidecars** (`initContainers` with `restartPolicy: Always`) | Inspect read-only, shell-less Pods without weakening runtime images |
| Pod-to-Pod traffic | All allowed (no policies; kind's built-in `kindnet` policy support, v0.24.0+, is not relied on) | **Calico** CNI + default-deny **NetworkPolicies** with explicit allows | Calico Felix enforces L3/L4 rules so only `booking` reaches `booking-db` |
| Secrets | Kubernetes Secret from Helm values | **Vault** + **External Secrets Operator** | The source of truth is outside Git and can be rotated |
| Rotated secret reaches the app | Never: Pods keep the `env` value from start-up | **Stakater Reloader `v1.4.22`** (`--auto-reload-all=false`, opt-in `secret.reloader.stakater.com/reload`) | A rotation takes effect without a manual `rollout restart` |
| What may be deployed | Anything | **Kyverno** admission policies (audit first, then enforce) | Bad manifests are rejected at the API server |
| Image trust | Whatever tag is in values | **Trivy** scan in CI, **Cosign** signatures checked at admission | Only scanned, signed images run |

## Why in this order

1. **Workload identity, Pod hardening, and `kubectl debug` first.** They need no new cluster controllers, just namespace PSA labels and chart `securityContext` fields, and establish how to troubleshoot minimal, read-only, shell-less Pods using `kubectl debug` ephemeral containers and native sidecars (`initContainers` with `restartPolicy: Always`).
2. **Then the network.** `NetworkPolicy` objects do nothing until the CNI enforces them. So the CNI changes from `kindnet` to **Calico** (whose **Felix** agent programs host iptables/eBPF rules) *before* any policy is written.
3. **Then secrets.** Vault and ESO add moving parts: bootstrap, sync, rotation, failure. Hardened, policy-limited Pods are a safer place to deliver real secrets to. **Stakater Reloader `v1.4.22`** comes with them, because a rotation that no Pod picks up has not rotated anything ([Delivery is not restart](./learn/security/secrets-and-supply-chain#delivery-is-not-restart)).
4. **Then admission and supply chain last.** Admission webhooks run inside `kube-apiserver`'s chain on every `CREATE`/`UPDATE` before `etcd` persistence and can block your own deploys. You turn them on only when the earlier controls are stable, and in `Audit` mode before `Enforce`.

## Control-plane vs. data-plane mechanics and negative boundaries

- **Admission chain (`kube-apiserver` → `etcd`):** Built-in **Pod Security Admission (PSA)** and **Kyverno** validating/mutating webhooks inspect API requests *only* at admission time before `etcd` writes. They do not retroactively terminate already-running Pods.
- **Node runtime (`kubelet` + `containerd`):** Translates `securityContext` into Linux kernel controls (UID/GID, `NoNewPrivs`, seccomp filter, read-only bind mount, capability bounding set). Also resolves `env` `secretKeyRef` values **once at container start**—`kubelet` syncs Secret volumes, but never mutates environment variables inside a running process.
- **CNI data path (Calico Felix vs. `kindnet`):** `kindnet` only routes Pod CIDRs. Calico Felix watches `NetworkPolicy` and `EndpointSlice` objects and programs kernel iptables/eBPF filters on every node.

| Control | What it enforces | What it does NOT do |
|---|---|---|
| **PSA `restricted` + `securityContext`** | Blocks privileged specs at admission; enforces non-root UID, dropped capabilities, seccomp, read-only rootfs | Does not scan image CVEs, filter Pod-to-Pod packets, or fix app-layer authorization bugs |
| **Calico `NetworkPolicy`** | Filters L3/L4 ingress/egress IP and port flows across Pod selectors/namespaces | Does not inspect HTTP paths or JWTs (L7), encrypt traffic (mTLS), or enforce anything without a policy-enforcing CNI |
| **Stakater Reloader** | Watches opted-in Deployments and patches their Pod template when a referenced Secret's **data hash** changes, which triggers a normal rolling update | Does not rotate Vault secrets, update PostgreSQL internal passwords, or keep pre-rotation JWTs valid |
| **Kyverno + Cosign** | Verifies manifest rules and cryptographic image signatures before `etcd` persistence | Does not detect runtime syscalls or file tampering after startup (see [Falco](./labs/falco) for runtime detection) |

## Secret rotation policy: Stakater Reloader `v1.4.22` and `checksum/*`

Stage 8 follows one rule for choosing who triggers a rollout when config or secrets change:

| Change originates in | Trigger | Why |
|---|---|---|
| **Git** (Helm values, chart ConfigMaps) | `checksum/<name>` Pod-template annotation | The commit/Helm upgrade mutates the Pod template directly; no extra controller is needed |
| **Outside Git** (Vault → ESO sync, `cert-manager`, operators) | **Stakater Reloader `v1.4.22`** | No Git commit occurs, so an in-cluster controller must watch the Secret |

- **Opt-in only (`--auto-reload-all=false`):** Explicitly annotate workloads with `secret.reloader.stakater.com/reload: "<secret>"` (for example `apollo-airlines-secrets`) instead of auto-reloading every workload in the cluster.
- **Exclude the 3 PostgreSQL StatefulSets (`identity-db`, `flight-db`, `booking-db`):** `POSTGRES_PASSWORD` applies only at `initdb` on an empty volume. Restarting a database Pod with a new `Secret` does **not** change PostgreSQL's internal role password and breaks existing clients.
- **`JWT_SECRET` blast radius and overlap window:** All five backend Deployments (`identity`, `flight`, `booking`, `search`, `notification`) read `apollo-airlines-secrets`. Rotating `JWT_SECRET` triggers five Deployment rollouts at once. Each rollout is paced by its own RollingUpdate strategy (`maxSurge`, `maxUnavailable`) and readiness probes. PodDisruptionBudgets do **not** apply, because they only gate evictions, not Deployment rollouts. `deployment.reloader.stakater.com/pause-period` pauses a Deployment after a reload so further Secret changes batch into one rollout; it does not stagger different Deployments. During the rollout, `identity` signs with the new key while remaining old Pods still hold the old key—demonstrating the mixed-key overlap window and why production systems use overlapping key IDs.

## Illustrative target manifests & CLI inspection

:::note[Planned / Illustrative — not yet in Apollo11]
The manifest and CLI examples below illustrate the Stage 8 target state. They do **not** exist in `stages/stage8/` yet.
:::

```yaml
# Planned / Illustrative — not yet in Apollo11
apiVersion: apps/v1
kind: Deployment
metadata:
  name: booking
  namespace: apollo-airlines-apps
  annotations:
    secret.reloader.stakater.com/reload: "apollo-airlines-secrets"
    deployment.reloader.stakater.com/pause-period: "30s"
spec:
  template:
    spec:
      serviceAccountName: booking
      automountServiceAccountToken: false
      securityContext:
        runAsNonRoot: true
        seccompProfile:
          type: RuntimeDefault
      initContainers:
        - name: log-shipper          # Native sidecar: starts first, stays running
          image: ghcr.io/example/shipper:latest
          restartPolicy: Always
      containers:
        - name: booking
          image: apollo11/booking:latest
          securityContext:
            runAsUser: 10001
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
```

```bash
kubectl explain pod.spec.securityContext
kubectl explain pod.spec.containers.securityContext
kubectl auth can-i get secrets -n apollo-airlines-apps \
  --as=system:serviceaccount:apollo-airlines-apps:booking
kubectl auth can-i --list -n apollo-airlines-apps \
  --as=system:serviceaccount:apollo-airlines-apps:booking
BOOKING_POD=$(kubectl get pod -n apollo-airlines-apps -l app=booking -o jsonpath='{.items[0].metadata.name}')
echo '{"securityContext":{"runAsUser":65534}}' > debug-nonroot.json   # restricted profile requires non-root
kubectl debug -it "$BOOKING_POD" -n apollo-airlines-apps \
  --image=busybox:1.37.0 --target=booking --profile=restricted --custom=debug-nonroot.json -- sh
```

## What the stage must prove before it counts

| Control | Evidence the stage must show |
|---|---|
| RBAC | `kubectl auth can-i` answers yes for the one needed verb and no for the rest |
| Hardening & debug | `touch /x` fails inside a container; `id` shows `uid=10001`; `kubectl debug` inspects a read-only, shell-less Pod |
| NetworkPolicy | One allowed path works and one blocked path fails under Calico, both tested |
| External secrets | Bootstrap, sync, rotation, a failure, and recovery |
| Reloader | With `secret.reloader.stakater.com/reload` removed, a rotated Secret leaves the old value inside a running Pod. With it restored, a new ReplicaSet rolls out and old tokens are rejected |
| Admission + signing | An unsigned image is rejected by Kyverno/Cosign, and a signed one is admitted |

## Operate the mechanisms now: standalone labs

Stage 8 itself is not implemented, but each control can be practised on a **throwaway kind cluster** that never touches `kind-apollo11`. These labs teach the mechanism. They are not Apollo implementations and do not count as Stage 8 evidence.

| Control | Standalone lab | Shows the evidence row above as a mechanism |
|---|---|---|
| RBAC, PSA `restricted`, `kubectl debug`, native sidecars | [Operate: RBAC, PSA and kubectl debug](./operate/rbac-and-psa) | `can-i` yes/no plus a real 403; `id` = non-root; `touch /x` fails; debugging a shell-less Pod |
| Calico NetworkPolicy | [Operate: NetworkPolicy with Calico](./operate/network-policy-calico) | One allowed path works, one blocked path fails |
| Vault + ESO + Reloader | [Operate: Vault, External Secrets and Reloader](./operate/secrets-vault-eso) | Sync, failure, recovery, rotation; env stale without Reloader, new ReplicaSet with it |
| Kyverno + Cosign + Trivy | [Operate: Kyverno, Cosign and Trivy](./operate/kyverno-and-cosign) | An unsigned image is rejected and a signed one is admitted; Audit vs Enforce |
| Runtime detection (optional) | [Falco](./labs/falco) | A syscall event detected without blocking |

## See where Stage 7 stands today

These read-only commands run against the repo, with no cluster needed:

```bash
grep -n "automountServiceAccountToken" stages/stage7/helm/apollo11/templates/config/serviceaccount.yaml | head -3
grep -R -n -E "runAsNonRoot|seccompProfile|readOnlyRootFilesystem|allowPrivilegeEscalation" \
  stages/stage7/helm/apollo11/templates/apps stages/stage7/helm/apollo11/templates/ui || echo "no hardening fields in Stage 7"
grep -n "USER" stages/stage7/code/booking/Dockerfile stages/stage7/code/frontend/Dockerfile
cat stages/stage8/README.md
```

Expected output excerpt:

```text
15:automountServiceAccountToken: false
26:automountServiceAccountToken: false
no hardening fields in Stage 7
stages/stage7/code/booking/Dockerfile:26:USER 10001:10001
stages/stage7/code/frontend/Dockerfile:37:USER 101:101
```

- Automount is off: that control carried forward from Stage 1, and Stage 7 Dockerfiles already set non-root numeric UIDs (`10001`/`101`).
- The Pod-spec hardening `grep` finds nothing: Kubernetes-enforced `securityContext` and PSA `restricted` do not exist yet.
- With a cluster up, `kubectl get pods -n kube-system` shows `kindnet` and no Calico. Whether `kindnet` would enforce a `NetworkPolicy` depends on your kind release (v0.24.0+ does; check `kind version`); the course's enforcement path is Calico.

## The journey so far

| Concern | Stage 1 | Stage 7 | Stage 8 (planned) |
|---|---|---|---|
| Workload identity | ServiceAccount per workload, no token | same | **+ RBAC where needed** |
| Container privileges | image defaults | Dockerfile `USER 10001`/`101`; no K8s `securityContext` | **hardened `securityContext` + PSA `restricted`** |
| Network | flat | flat | **Calico default-deny + allow-list** |
| Secrets | Secret in Git | Secret from Helm values | **Vault + ESO** |
| Secret rotation reaches Pods | manual restart | manual restart | **Stakater Reloader `v1.4.22` (opt-in)** |
| Admission | none | none | **Kyverno, Cosign** |

## You should now be able to explain

- Why Dockerfile `USER 10001`/`101` is not enough without Kubernetes `securityContext` and PSA `restricted`.
- Why `NetworkPolicy` needs an enforcing CNI (Calico Felix) before any policy filters traffic.
- Why `kubectl debug` ephemeral containers and native sidecars (`restartPolicy: Always`) matter once `readOnlyRootFilesystem: true` is enforced.
- When a rotated Secret uses Stakater Reloader (`--auto-reload-all=false`, opt-in annotation) versus a Helm `checksum/*` annotation, and why Postgres StatefulSets are excluded.
- Why a planned control can't be claimed until a stage shows its evidence.

**Next:** [Stage 9](./stage-9) (planned) takes the platform to the cloud.
