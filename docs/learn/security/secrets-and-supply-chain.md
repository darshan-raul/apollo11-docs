---
title: "Secrets and supply chain"
description: "External secret stores, digests and signatures: planned controls for secret exposure and image provenance."
---

# Secrets and supply chain

*Command Module · Planned*

:::note[Conceptual chapter · Stage 8 planned]
HashiCorp Vault, External Secrets Operator (ESO), Stakater Reloader, Cosign signing, and Kyverno image-signature verification are planned Stage 8 controls—none are installed in Apollo11 Stages 1–7 yet. Only the GitHub Actions CI **Trivy v0.75.0** scan gate runs today in `.github/workflows/main.yml`. Manifests labeled `Illustrative Stage 8 target` show the planned architecture from `ROADMAP.md`.
:::

:::info[What you will learn]
- Why Stage 7's Helm-rendered Kubernetes `Secret` leaves credentials exposed in Git and breaks automated rotation—and how **Vault + External Secrets Operator (ESO)** separates secret storage from cluster delivery.
- Why **delivering a rotated Secret does not restart running Pods**, when to use Helm **`checksum/*`** annotations vs **Stakater Reloader v1.4.22**, and why Postgres StatefulSets must **not** be opted in.
- Why rotating `JWT_SECRET` creates a temporary **mixed-key window** across overlapping ReplicaSets.
- Why mutable image tags (`:latest`, `:v1.0.0`) fail provenance, and how **Trivy v0.75.0** (`docker save` handoff), **immutable digests (`@sha256:...`)**, **Cosign**, and **Kyverno** enforce end-to-end supply chain trust.
:::

## Two unclosed Stage 7 risks: plaintext Git secrets and mutable image tags

Two structural risks sit at opposite ends of Apollo11's Stage 7 deployment pipeline:

1. **Secrets in Git and stale rotations:** In Stage 7 (`stages/stage7/helm/apollo11/values.yaml` and `templates/config/secrets.yaml`), `POSTGRES_PASSWORD` and `JWT_SECRET` live as plaintext Helm defaults, get rendered into `apollo-airlines-secrets` (`base64` is encoding, not encryption), and are injected via `env` (`secretKeyRef`): **`JWT_SECRET`** goes into all five backends (`identity`, `flight`, `booking`, `search`, `notification`), while **`POSTGRES_PASSWORD`** goes into the three database-backed services (`identity`, `flight`, `booking`), the three PostgreSQL StatefulSets (`identity-db`, `flight-db`, `booking-db`), and the three seed Jobs (`seed-identity-db`, `seed-flight-db`, `seed-booking-db`). `templates/config/secrets.yaml` also creates a symmetric `apollo-airlines-secrets` (`JWT_SECRET` only) in `apollo-airlines-ui`. Anyone with read access to the repo holds those defaults, and rotating `JWT_SECRET` requires manual edits and manual Deployment restarts.
2. **Unverified image provenance:** Stage 7 `values.yaml` defaults to `apollo11/<service>:latest`, CI publishes `ghcr.io/darshan-raul/apollo11/stage7/<service>:sha-<commit>` and `:latest`, and `values-prod.yaml` targets `ghcr.io/darshan-raul/apollo11/stage7/<service>:v1.0.0` (a release tag not yet published). While CI already runs Trivy before publishing, the cluster itself does not yet verify Cosign signatures or pin immutable digests at admission.

## Separating secret storage from cluster delivery with Vault, ESO, and Reloader

Instead of committing secret values to Git, Stage 8 stores the source of truth in **HashiCorp Vault** (which provides access policies, audit logs, and versioned rotation) and runs the **External Secrets Operator (ESO)** inside the cluster to synchronize Vault paths into standard Kubernetes `Secret` objects.

<FlowStepper
  title="External Secrets Synchronization: Vault -> ESO -> Kubernetes Secret -> Pods"
  subtitle="Pods stay native (reading standard Kubernetes Secrets), while HashiCorp Vault holds the external source of truth and External Secrets Operator syncs updates."
  viewBox="0 0 780 215"
  nodes={[
    {id: "vault", label: "HashiCorp Vault", sublabel: "Source of truth · Audit · Rotation", x: 95, y: 108, width: 170, height: 64, tone: "data"},
    {id: "eso", label: "External Secrets Operator", sublabel: "SecretStore + ExternalSecret", x: 325, y: 108, width: 185, height: 64, tone: "control"},
    {id: "ksec", label: "Kubernetes Secret", sublabel: "apollo-airlines-secrets", x: 540, y: 108, width: 155, height: 64, tone: "warn"},
    {id: "pods", label: "Apollo Pods", sublabel: "booking / identity / flight", x: 705, y: 108, width: 125, height: 64, tone: "workload"},
  ]}
  edges={[
    {id: "e1", from: "vault", to: "eso", label: "K8s SA Auth (refreshInterval)", tone: "data"},
    {id: "e2", from: "eso", to: "ksec", label: "Create / update", tone: "control"},
    {id: "e3", from: "ksec", to: "pods", label: "env / secretKeyRef", tone: "workload"},
  ]}
  steps={[
    {
      title: "1. ESO authenticates to HashiCorp Vault using Kubernetes ServiceAccount JWT",
      badge: "refreshInterval",
      description: "SecretStore points ESO to Vault; ExternalSecret polls Vault on refreshInterval without baking static Vault root tokens into app workloads.",
      activeNodes: ["vault", "eso"],
      activeEdges: ["e1"],
    },
    {
      title: "2. ESO reconciles Kubernetes Secret apollo-airlines-secrets",
      badge: "Cluster Secret",
      description: "ESO creates or updates native Kubernetes Secret apollo-airlines-secrets with fetched values.",
      activeNodes: ["eso", "ksec"],
      activeEdges: ["e2"],
    },
    {
      title: "3. Workloads read secretKeyRef / env cleanly with zero Vault coupling",
      badge: "App start",
      description: "booking, identity, and flight Pods consume apollo-airlines-secrets via standard Kubernetes env / secretKeyRef mounts.",
      activeNodes: ["ksec", "pods"],
      activeEdges: ["e3"],
    },
  ]}
/>

| Concern | Stage 7 (Current) | Stage 8 (Planned) |
|---|---|---|
| **Where secret values live** | `values.yaml` in Git → rendered into `Secret` YAML | **HashiCorp Vault** (outside Git); Git holds only the `ExternalSecret` *pointer* |
| **How values enter the cluster** | `helm upgrade` writes `apollo-airlines-secrets` | **ESO** reconciles `ExternalSecret` → creates/updates `apollo-airlines-secrets` |
| **Audit & rotation** | Manual file edit + `helm upgrade` | Vault audit log + automatic ESO sync on `refreshInterval` |
| **In-cluster protection** | Still a Kubernetes `Secret` in etcd | Still a Kubernetes `Secret` in etcd—RBAC and etcd encryption at rest remain mandatory |

:::warning[ESO does not eliminate Kubernetes Secrets]
ESO still materializes a standard `v1/Secret` (`apollo-airlines-secrets`) inside `apollo-airlines-apps` so applications remain decoupled from Vault's API. Consequently, you still need least-privilege RBAC (no `get secrets` or `pods/exec` for unauthorized identities) and etcd encryption at rest in production.
:::

### Delivery is not restart

Rotation stops at the Kubernetes `Secret`. Every Apollo backend reads `apollo-airlines-secrets` through `env` (`secretKeyRef`), and Kubernetes copies environment variables **once, at container start** ([Delivery and timing](../workloads/configmaps-and-secrets#delivery-and-timing)). After ESO writes a rotated `JWT_SECRET` into `apollo-airlines-secrets`, the Secret's `resourceVersion` increments, but every running `booking`, `identity`, and `flight` Pod still holds the **old** key in process memory. Kubernetes has no built-in controller that links *"Secret changed"* to *"roll the Deployment"*.

A Deployment triggers a rolling update only when `spec.template` changes. Stage 8 enforces one clear rule for which mechanism mutates `spec.template`:

| Where the change originates | Trigger mechanism | Why |
|---|---|---|
| **Inside Git** (Helm values, chart ConfigMaps) | **`checksum/<name>`** Pod-template annotation | The Git commit *is* the event; Helm or Argo CD re-renders the SHA-256 hash into the Pod template and rolls the Deployment with no extra controller. Stage 7's Tempo Deployment already uses this (`checksum/config`). |
| **Outside Git** (ESO sync from Vault, cert-manager TLS renewal, operators) | **Stakater Reloader** | No Git commit or Helm render occurs, so an in-cluster controller must watch the Secret and patch the Deployment's Pod template. |

<FlowStepper
  title="Automated Secret Rotation Rollout: Vault -> ESO -> Reloader -> Deployment"
  subtitle="Updating a Kubernetes Secret in etcd does not automatically restart Pods reading env secretKeyRef — Stakater Reloader bridges the gap safely."
  viewBox="0 0 780 220"
  nodes={[
    {id: "v", label: "1. Vault Rotate", sublabel: "New JWT_SECRET", x: 80, y: 110, width: 130, height: 60, tone: "data"},
    {id: "eso", label: "2-3. ESO -> etcd", sublabel: "apollo-airlines-secrets v+", x: 255, y: 110, width: 165, height: 64, tone: "control"},
    {id: "rel", label: "4-5. Stakater Reloader", sublabel: "Patches template annotation", x: 475, y: 110, width: 185, height: 64, tone: "warn"},
    {id: "dep", label: "6. Deployment Rollout", sublabel: "New ReplicaSet picks secret", x: 690, y: 110, width: 155, height: 64, tone: "workload"},
  ]}
  edges={[
    {id: "e1", from: "v", to: "eso", label: "ESO sync", tone: "data"},
    {id: "e2", from: "eso", to: "rel", label: "Watch Secret digest", tone: "control"},
    {id: "e3", from: "rel", to: "dep", label: "New pod-template-hash", tone: "workload"},
  ]}
  steps={[
    {
      title: "1. Operator / system rotates JWT_SECRET in HashiCorp Vault",
      badge: "New secret version",
      description: "Vault generates and stores a new credential version with full audit logging.",
      activeNodes: ["v"],
      activeEdges: [],
    },
    {
      title: "2. ESO syncs update into apollo-airlines-secrets (new resourceVersion)",
      badge: "etcd updated",
      description: "External Secrets Operator writes the updated secret payload into etcd, incrementing resourceVersion.",
      activeNodes: ["v", "eso"],
      activeEdges: ["e1"],
    },
    {
      title: "3. Stakater Reloader detects change and patches Deployment template",
      badge: "Opt-in annotation",
      description: "Watching Secret hashes for opted-in workloads, Reloader updates a template annotation on the Deployment.",
      activeNodes: ["eso", "rel"],
      activeEdges: ["e2"],
    },
    {
      title: "4. Deployment controller creates new ReplicaSet for zero-downtime rollover",
      badge: "Pods refreshed",
      description: "Changed Pod template triggers a normal readiness-gated RollingUpdate so new Pods start with the rotated JWT_SECRET.",
      activeNodes: ["rel", "dep"],
      activeEdges: ["e3"],
    },
  ]}
/>

Stage 8 (`ROADMAP.md`) pins **Stakater Reloader v1.4.22** (offline GA bundle; Reloader v2 is still beta and preserves the same workload annotations) with **four operational constraints**:

1. **Opt-in, per workload, by Secret name.** Reloader runs with `--auto-reload-all=false`. Each Deployment explicitly declares `secret.reloader.stakater.com/reload: "apollo-airlines-secrets"` rather than blanket auto-reload, making the restart trigger auditable in Git.
2. **Bound the blast radius across five backends.** Because `identity`, `flight`, `booking`, `search`, and `notification` all read `JWT_SECRET` from `apollo-airlines-secrets`, a single rotation rolls **five** Deployments. Stage 4 PodDisruptionBudgets and `deployment.reloader.stakater.com/pause-period` prevent a simultaneous restart storm.
3. **Never opt in the PostgreSQL StatefulSets.** `identity-db`, `flight-db`, and `booking-db` read `POSTGRES_PASSWORD` only during initial `initdb` when `PGDATA` is empty. Restarting `booking-db` with a new `POSTGRES_PASSWORD` env var does **not** change the password stored inside PostgreSQL's `pg_authid` catalog—it leaves the old password in Postgres while `booking`, `flight`, and `identity` switch to the new password, causing immediate auth failures. Database credential rotation requires a coordinated `ALTER USER` step on the database side.
4. **Account for the `JWT_SECRET` mixed-key window.** `identity` signs JWTs with `JWT_SECRET`, and `booking`, `flight`, and `identity` verify them. During a rolling restart, old Pods (holding key `K1`) and new Pods (holding key `K2`) coexist briefly: a token minted by a new `identity` Pod fails verification on an old `booking` Pod (`401 Unauthorized`). Production systems avoid this with **overlapping key sets** (e.g. JWKS with `kid` headers: publish `K2` for verification first, switch signing to `K2`, then retire `K1`).

## Proving image integrity from Trivy CI gates to Cosign and Kyverno admission

Tags like `ghcr.io/darshan-raul/apollo11/stage7/booking:latest` or `:v1.0.0` are **mutable pointers** in an OCI registry—a compromised CI token or accidental re-push can overwrite a tag with completely different layers without any change in your Helm values. Supply chain security closes three distinct gaps:

| Threat | Control | Tool (Apollo11 CI & Planned Stage 8) |
|---|---|---|
| Known CVEs in OS packages or Go/Python dependencies | Fail CI build on `CRITICAL,HIGH` CVEs (`ignore-unfixed: true`, `exit-code: '1'`) and pass exact scanned bytes via `docker save` → `docker load` | **Trivy v0.75.0** (`.github/workflows/main.yml`, commit-pinned `trivy-action`) |
| Tag mutation / tampering after build | Pin images by immutable content digest (`@sha256:...`) and attach a cryptographic signature | **Cosign** (Sigstore, Stage 8) |
| Deploying an unsigned or untrusted image directly to the cluster | Reject Pods at `kube-apiserver` admission if signature verification fails | **Kyverno** (`verifyImages` policy, Stage 8) |

Notice an important integrity detail already implemented in `.github/workflows/main.yml`: the `build` job loads each built image into Docker, scans it with commit-pinned `aquasecurity/trivy-action` (`Trivy v0.75.0`, `CRITICAL,HIGH`), saves that exact image via `docker save` into an artifact tarball, and the `publish` job runs `docker load` before tagging and pushing to `ghcr.io/darshan-raul/apollo11/stage{5,6,7}/<service>`. That guarantees the **exact bytes scanned by Trivy** are the bytes published to GHCR—never a fresh second build.

<FlowStepper
  title="Supply Chain Verification Gate: Trivy -> Cosign -> GHCR -> Kyverno verifyImages"
  subtitle="Scanning at CI build time plus signature verification at cluster admission blocks untrusted or tampered container images from ever scheduling."
  viewBox="0 0 780 225"
  nodes={[
    {id: "ci", label: "CI + Trivy v0.75.0", sublabel: "CRITICAL/HIGH gate -> build", x: 90, y: 115, width: 155, height: 64, tone: "control"},
    {id: "sign", label: "GHCR + Cosign Sign", sublabel: "image@sha256 + OCI sig", x: 295, y: 115, width: 175, height: 64, tone: "data"},
    {id: "kyv", label: "Kyverno verifyImages", sublabel: "Checks public key / OIDC", x: 505, y: 115, width: 170, height: 64, tone: "warn"},
    {id: "ok", label: "Pod Scheduled", sublabel: "Valid signature", x: 695, y: 55, width: 135, height: 54, tone: "workload"},
    {id: "rej", label: "403 Forbidden", sublabel: "Missing / tampered sig", x: 695, y: 175, width: 135, height: 54, tone: "danger"},
  ]}
  edges={[
    {id: "e1", from: "ci", to: "sign", label: "Pass -> push digest", tone: "control"},
    {id: "e2", from: "sign", to: "kyv", label: "Deployment @sha256:...", tone: "data"},
    {id: "e3", from: "kyv", to: "ok", label: "Signature valid", tone: "workload"},
    {id: "e4", from: "kyv", to: "rej", label: "Signature invalid", dashed: true, tone: "danger"},
  ]}
  steps={[
    {
      title: "1. GitHub Actions scans built archive with Trivy v0.75.0",
      badge: "CVE Gate",
      description: "Reviewed Git commit builds an OCI image scanned by Trivy v0.75.0 against CRITICAL/HIGH vulnerability thresholds.",
      activeNodes: ["ci"],
      activeEdges: [],
    },
    {
      title: "2. Push immutable digest to GHCR and sign with Cosign (Stage 8)",
      badge: "@sha256 + OCI sig",
      description: "Verified image is loaded to GHCR under an immutable @sha256 digest and signed with Cosign, attaching an OCI signature artifact.",
      activeNodes: ["ci", "sign"],
      activeEdges: ["e1"],
    },
    {
      title: "3. Kyverno verifyImages intercepts Deployment Pod creation",
      badge: "Admission Check",
      description: "At admission time, Kyverno inspects GHCR signatures against the trusted public key / OIDC issuer before admitting any Pod.",
      activeNodes: ["sign", "kyv"],
      activeEdges: ["e2"],
    },
    {
      title: "4. Valid signatures schedule cleanly; tampered/unsigned return 403",
      badge: "Scheduled vs 403",
      description: "Signed digest images admit and schedule normally; missing, altered, or untrusted images are rejected immediately with 403 Forbidden.",
      activeNodes: ["kyv", "ok", "rej"],
      activeEdges: ["e3", "e4"],
    },
  ]}
/>

### What each secret and supply-chain control does NOT do

| Control | What It Does | What It Does **NOT** Do |
|---|---|---|
| **`base64` in `v1/Secret`** | Encodes binary/text keys into YAML-safe ASCII | Does **not** encrypt secret values in Git or etcd (`base64 -d` reverses it trivially) |
| **External Secrets Operator (ESO)** | Syncs Vault keys into Kubernetes `Secret` objects on `refreshInterval` | Does **not** remove `v1/Secret` objects from etcd and does **not** restart running Pods |
| **Stakater Reloader (`v1.4.22`)** | Patches Pod-template annotations on opted-in Deployments when a watched Secret changes | Does **not** update PostgreSQL `pg_authid` passwords (never opt in Postgres StatefulSets) |
| **Helm `checksum/*` annotation** | Rolls a Deployment when Git-managed chart templates/values change | Does **not** trigger when Vault or ESO rotates a secret out of band |
| **Trivy CI scan (`v0.75.0`)** | Blocks publishing images that contain known `CRITICAL`/`HIGH` CVEs at build time | Does **not** detect newly disclosed CVEs discovered *after* the image was pushed |
| **Cosign signature** | Proves cryptographic provenance and integrity of an OCI digest | Does **not** prove the image is vulnerability-free or configured safely |
| **Kyverno `verifyImages`** | Blocks unverified or unsigned images at `kube-apiserver` admission | Does **not** enforce runtime syscall confinement or network isolation after the Pod starts |

## Stage 7 checksum/Secrets vs. Stage 8 ExternalSecret, Reloader, and verifyImages

### What exists today in Stage 7

Stage 7 already uses a Helm **`checksum/*`** annotation for Git-managed configuration (`stages/stage7/helm/apollo11/templates/observability/tempo/deployment.yaml`), while its credentials still come from plain Helm values (`stages/stage7/helm/apollo11/templates/config/secrets.yaml`):

```yaml
# Real Stage 7 snippet: stages/stage7/helm/apollo11/templates/observability/tempo/deployment.yaml
    metadata:
      annotations:
        checksum/config: {{ include (print $.Template.BasePath "/observability/tempo/config.yaml") . | sha256sum }}
```

```yaml
# Real Stage 7 template: stages/stage7/helm/apollo11/templates/config/secrets.yaml
apiVersion: v1
kind: Secret
metadata:
  name: apollo-airlines-secrets
  namespace: {{ .Values.namespaces.apps }}
type: Opaque
stringData:
  POSTGRES_PASSWORD: {{ .Values.secret.postgresPassword | quote }}
  JWT_SECRET:        {{ .Values.secret.jwtSecret | quote }}
```

### What Stage 8 adds: `ExternalSecret`, Reloader opt-in, and Kyverno `verifyImages`

```yaml
# Illustrative Stage 8 target — not yet in Apollo11
apiVersion: external-secrets.io/v1beta1
kind: ExternalSecret
metadata:
  name: apollo-airlines-secrets
  namespace: apollo-airlines-apps
spec:
  refreshInterval: 1m                   # Polls Vault every minute for rotated values
  secretStoreRef:
    name: vault-backend                 # Points to SecretStore authenticated to Vault
    kind: SecretStore
  target:
    name: apollo-airlines-secrets       # Materialized Kubernetes Secret name
    creationPolicy: Owner
  data:
    - secretKey: JWT_SECRET             # Key inside the K8s Secret
      remoteRef:
        key: secret/data/apollo11/app   # Vault KV v2 path
        property: jwt_secret
    - secretKey: POSTGRES_PASSWORD
      remoteRef:
        key: secret/data/apollo11/db
        property: postgres_password
```

```yaml
# Illustrative Stage 8 target — not yet in Apollo11
# Opt-in Reloader annotation on booking Deployment (NOT on postgres StatefulSets!)
apiVersion: apps/v1
kind: Deployment
metadata:
  name: booking
  namespace: apollo-airlines-apps
  annotations:
    secret.reloader.stakater.com/reload: "apollo-airlines-secrets"
    deployment.reloader.stakater.com/pause-period: "30s"  # Dampens rapid back-to-back rotations
```

```yaml
# Illustrative Stage 8 target — not yet in Apollo11
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata:
  name: verify-apollo-image-signatures
spec:
  validationFailureAction: Enforce      # Start in 'Audit', promote to 'Enforce' once clean
  background: false
  rules:
    - name: verify-ghcr-cosign
      match:
        any:
          - resources:
              kinds: ["Pod"]
              namespaces: ["apollo-airlines-apps", "apollo-airlines-ui"]
      verifyImages:
        - imageReferences:
            - "ghcr.io/darshan-raul/apollo11/*:*"
          mutateDigest: true            # Resolves tag to immutable @sha256 digest at admission
          verifyDigest: true
          attestors:
            - entries:
                - keys:
                    publicKeys: |
                      -----BEGIN PUBLIC KEY-----
                      <cosign-public-key>
                      -----END PUBLIC KEY-----
```

## Inspecting Stage 7 checksums/secrets and verifying Stage 8 rotation and signatures

### Inspecting Secret schemas and Stage 8 CRD availability

Before writing `Secret` or `ExternalSecret` manifests, inspect the exact core field contracts with `kubectl explain`, scaffold a Secret without writing to etcd using `--dry-run=client`, and check which external-secrets or Kyverno CRDs exist on the cluster:

```bash
kubectl explain secret.stringData
kubectl explain pod.spec.containers.env.valueFrom.secretKeyRef

# Scaffold a Secret locally without applying it (note data becomes base64 automatically)
kubectl create secret generic apollo-airlines-secrets \
  -n apollo-airlines-apps \
  --from-literal=JWT_SECRET=demo-only \
  --dry-run=client -o yaml

# Check whether Stage 8 ESO/Kyverno CRDs are installed (empty on Stage 7)
kubectl api-resources | grep -E 'externalsecret|kyverno' || echo "Stage 8 CRDs not installed"
```

### Read-only checks you can run on Stage 7 today

Verify where Stage 7 already uses `checksum/config` (Git-origin config) and where secrets are still static Helm values:

```bash
# Repo checks (no cluster required)
grep -rn "checksum/" stages/stage7/helm/apollo11/templates/
cat stages/stage7/helm/apollo11/templates/config/secrets.yaml
```

Expected output:

```text
stages/stage7/helm/apollo11/templates/observability/tempo/deployment.yaml:24:        checksum/config: {{ include (print $.Template.BasePath "/observability/tempo/config.yaml") . | sha256sum }}
apiVersion: v1
kind: Secret
...
```

### Target verification for Stage 8 (planned)

Stage 8 must prove the full rotation loop (including the break test with the Reloader annotation removed) and signature rejection against the `ghcr.io/darshan-raul/apollo11/*` registry path:

```bash
# Illustrative Stage 8 verification — target behavior
# 1. Confirm ExternalSecret is synced from Vault
kubectl get externalsecret apollo-airlines-secrets -n apollo-airlines-apps

# 2. After rotating JWT_SECRET in Vault, confirm Reloader triggered a new Deployment revision
kubectl rollout history deployment/booking -n apollo-airlines-apps

# 3. Verify image signature locally with Cosign
cosign verify --key cosign.pub ghcr.io/darshan-raul/apollo11/stage7/booking@sha256:<digest>

# 4. Break test: attempt to deploy an unsigned Apollo image tag (matches imageReferences!)
kubectl run unsigned-test -n apollo-airlines-apps \
  --image=ghcr.io/darshan-raul/apollo11/stage7/booking:unsigned-test \
  --restart=Never 2>&1 || true
```

Expected Stage 8 output:

```text
NAME                      STORE           REFRESH INTERVAL   STATUS         READY
apollo-airlines-secrets   vault-backend   1m                 SecretSynced   True

deployment.apps/booking
REVISION  CHANGE-CAUSE
1         <none>
2         <none>   # Triggered by Reloader updating Pod template annotation

Verification for ghcr.io/darshan-raul/apollo11/stage7/booking@sha256:<digest> --
The following checks were performed on each of these signatures:
  - The cosign claims were validated
  - The signatures were verified against the specified public key

Error from server: admission webhook "mutate.kyverno.svc-fail" denied the request:
resource Pod/apollo-airlines-apps/unsigned-test was blocked due to the following policies
verify-apollo-image-signatures:
  verify-ghcr-cosign: failed to verify image ... no matching signatures
```

## Diagnosing ESO sync errors, stale Pod env keys, and Kyverno rejections

| Symptom / Error Message | Root Cause | Diagnostic Command | Fix |
|---|---|---|---|
| `ExternalSecret` status shows `SecretSyncedError` | Vault token/K8s auth role misconfigured, Vault sealed, or wrong KV v2 path (`secret/data/...` vs `secret/...`) | `kubectl describe externalsecret apollo-airlines-secrets -n apollo-airlines-apps` | Check Vault status (`vault status`), `SecretStore` auth role, and exact KV v2 path |
| `JWT_SECRET` updated in `apollo-airlines-secrets`, but old JWTs are still accepted by `booking` | Running Pods still hold the startup `env` value; Reloader annotation is missing or misspelled | `kubectl logs -n reloader deploy/reloader` and `kubectl get deploy booking -n apollo-airlines-apps -o yaml \| grep reloader` | Add `secret.reloader.stakater.com/reload: "apollo-airlines-secrets"` to the Deployment metadata |
| After rotating `POSTGRES_PASSWORD`, DB-backed Pods fail auth with `password authentication failed for user "postgres"` | Postgres StatefulSet was restarted with a new `POSTGRES_PASSWORD` env var, which `initdb` ignores on an existing `PGDATA` volume | `kubectl logs -n apollo-airlines-apps statefulset/booking-db` | Remove Reloader annotation from Postgres StatefulSets; rotate DB passwords with `ALTER USER` inside Postgres before updating Vault |
| Brief burst of `401 Unauthorized` errors during `JWT_SECRET` rotation | Mixed-key window while old `booking` Pods (old key) verify tokens signed by new `identity` Pods (new key) | `kubectl get rs -n apollo-airlines-apps -l app=booking` | Expected for single-key HS256 rotation; use overlapping keys (JWKS / multi-key verification) in production |
| Kyverno rejects a legitimate image with `no matching signatures` | Image was rebuilt locally (`kind load`) without signing, or `verifyImages` matched third-party images (`postgres:15-alpine`) without a rule exception | `kubectl get events -n apollo-airlines-apps \| grep -i signature` | Scope `imageReferences` to `ghcr.io/darshan-raul/apollo11/*:*` (or sign all internal/mirrored images) and pin by digest |

## Secret management and supply-chain misconceptions

- **"Base64-encoded Secrets in a private Git repo are safe."** Base64 is trivially reversible (`base64 -d`), and Git history preserves leaked credentials forever across clones, forks, and CI logs.
- **"ESO updated the Kubernetes Secret, so my application is now using the new secret."** Only newly started containers read updated `env` (`secretKeyRef`) values. Something—Reloader for out-of-band updates, or `checksum/*` for Git updates—must mutate the Pod template to trigger a rollout.
- **"A pinned semver tag like `booking:v1.0.0` is immutable."** Tags are mutable pointers in OCI registries. Only a content digest (`@sha256:...`) guarantees the exact bytes; Cosign + Kyverno bind that digest to a trusted CI build.
- **"A Cosign-signed image is guaranteed to be vulnerability-free."** A signature proves **provenance** (who built it and that it was not tampered with), not code quality. You still need **Trivy** scanning in CI (`docker save` → scan → `docker load` → push) and runtime hardening (`securityContext`, `NetworkPolicy`) in the cluster.

## Check Your Understanding

<details>
<summary>1. Vault rotates <code>JWT_SECRET</code> and ESO updates <code>apollo-airlines-secrets</code>, yet <code>booking</code> continues accepting tokens signed with the old key. Why didn't a Helm <code>checksum/*</code> annotation trigger a rollout?</summary>

Two mechanisms are at work: first, `booking` reads `JWT_SECRET` via `env` (`secretKeyRef`), which is read once at container start—updating the Kubernetes `Secret` never restarts running Pods. Second, the rotation happened **in Vault**, not via a Git commit or `helm upgrade`, so Helm never re-rendered a `checksum/*` annotation. Stakater Reloader is required to watch the Secret in-cluster and patch `booking`'s Pod template.
</details>

<details>
<summary>2. Why does Stage 8 explicitly forbid adding <code>secret.reloader.stakater.com/reload</code> to the <code>booking-db</code> PostgreSQL StatefulSet?</summary>

The official `postgres:15-alpine` entrypoint only applies `POSTGRES_PASSWORD` during initial database creation (`initdb`) when `PGDATA` is empty. On an existing PVC, restarting `booking-db` with a rotated `POSTGRES_PASSWORD` env var leaves the old password active in PostgreSQL while `booking`, `flight`, and `identity` restart with the new password—breaking every database connection.
</details>

<details>
<summary>3. During a <code>JWT_SECRET</code> rotation triggered by Reloader, an engineer sees a few seconds of <code>401 Unauthorized</code> responses on <code>POST /api/bookings</code> even though every Pod is healthy. What caused this, and how do production systems eliminate it?</summary>

This is the **mixed-key window**: while Deployments roll, a newly started `identity` Pod signs a JWT with the new `JWT_SECRET`, and Envoy/Service load-balances the subsequent `POST /api/bookings` request to an older `booking` Pod still holding the previous `JWT_SECRET` (or vice versa). Production systems eliminate this window with **overlapping keys** (for example, asymmetric JWKS with `kid` headers): deploy the new verification key first, switch signing to the new key, and retire the old key only after all issued tokens expire.
</details>

<details>
<summary>4. An attacker gains write access to your container registry and pushes a malicious image overwriting <code>ghcr.io/darshan-raul/apollo11/stage7/booking:v1.0.0</code>. Which control catches this even if your Helm values still say <code>v1.0.0</code>?</summary>

Both **digest pinning** (`@sha256:...`) and **Kyverno `verifyImages` + Cosign**. With digest pinning, `containerd` refuses to run bytes whose SHA-256 hash does not match the manifest. With Kyverno `verifyImages`, even if a mutable tag is used, Kyverno resolves the tag's current digest and rejects the Pod at admission because the attacker cannot produce a valid Cosign signature matching your CI's public key / OIDC identity.
</details>

## Where This Leads

That completes the four security pillars planned for Stage 8: API identity (RBAC), admission and kernel sandboxing (PSA + `securityContext`), L3/L4 isolation (Calico `NetworkPolicy`), and external secrets + supply chain provenance (Vault, ESO, Reloader, Trivy, Cosign). Next, the [Local to cloud](../cloud/local-to-cloud) chapter examines what changes when Apollo Airlines moves from a local kind cluster to AWS EKS in Stage 9.

## References

- [External Secrets Operator Documentation](https://external-secrets.io/latest/)
- [Stakater Reloader Documentation](https://github.com/stakater/Reloader)
- [Sigstore Cosign Documentation](https://docs.sigstore.dev/cosign/overview/)
- [Kyverno Documentation: Verify Images](https://kyverno.io/docs/writing-policies/verify-images/)
- [Trivy Documentation](https://trivy.dev/latest/)
- [Stage 8 — Security Enforcement Roadmap](../../stage-8)
