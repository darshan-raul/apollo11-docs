---
title: "ConfigMaps and Secrets"
description: "Decoupling container images from runtime settings: env vs envFrom vs volume delivery, Secret boundaries, and Stage 1 manifests."
---

# ConfigMaps and Secrets

*Stage 1 · Liftoff*

:::info[What you will learn]
By the end of this chapter, you will be able to:
- Separate non-sensitive runtime configuration (`ConfigMap`) from credentials (`Secret`) so `apollo11/booking:latest` runs unchanged across clusters.
- Predict how `kubelet` resolves `env[].valueFrom`, `envFrom`, and sequential `$(VAR)` expansion at container start.
- Determine whether an edit to `apollo-airlines-config` or `apollo-airlines-secrets` reaches a running container (`env`, directory volume mount, `subPath` mount).
- Inspect `ConfigMap` and `Secret` schemas with `kubectl explain`, scaffold manifests with `--dry-run=client -o yaml`, and prove base64 decoding vs. restart behavior in Stage 1.
:::

## Decoupling `apollo11/booking:latest` from environment settings

The same `apollo11/booking:latest` container image must run on a developer's laptop, a local `kind` cluster, staging, and production without rebuilding. What changes between those environments is configuration (`FLIGHT_SERVICE_URL`, `PORT`, database hostnames) and credentials (`POSTGRES_PASSWORD`, `JWT_SECRET`).

Baking those values into a `Dockerfile` `ENV` instruction forces separate image builds per environment and leaks credentials into image layers. Hard-coding literal passwords inside a `Deployment` manifest exposes secrets to anyone who can read Deployment YAML. Kubernetes separates runtime settings into two API objects in namespace `apollo-airlines`:

- **`ConfigMap`** (`apollo-airlines-config`) for non-sensitive key/value settings and SQL/config files (`*-init-script`).
- **`Secret`** (`apollo-airlines-secrets`) for credentials that require tighter RBAC isolation and in-memory (`tmpfs`) volume backing.

---

## Inside `kubelet`: resolving `env`, `envFrom`, and `$(VAR)` declaration order

When a Pod lands on a worker node, the `kubelet` resolves every `ConfigMap` and `Secret` reference against `kube-apiserver` **before** calling `containerd` to start the container:

<FlowStepper
  title="Inside kubelet: Resolving ConfigMaps, Secrets & $(VAR) Order"
  subtitle="Follow how runtime settings move from etcd into a container's frozen POSIX environ at execve()."
  viewBox="0 0 900 310"
  zones={[
    {id: "api", label: "kube-apiserver / etcd", x: 18, y: 18, width: 250, height: 274, tone: "control"},
    {id: "node", label: "Worker Node (kubelet)", x: 296, y: 18, width: 294, height: 274, tone: "worker"},
    {id: "rt", label: "containerd -> booking Process", x: 618, y: 18, width: 264, height: 274, tone: "data"}
  ]}
  nodes={[
    {id: "cm", label: "ConfigMap", sublabel: "apollo-airlines-config (18 keys)", x: 36, y: 66, width: 214, height: 56, tone: "edge"},
    {id: "sec", label: "Secret", sublabel: "POSTGRES_PASSWORD, JWT_SECRET", x: 36, y: 182, width: 214, height: 56, tone: "warn"},
    {id: "kl", label: "kubelet Env Resolver", sublabel: "Fetch refs + top-to-bottom $(VAR)", x: 322, y: 124, width: 242, height: 60, tone: "control"},
    {id: "env", label: "POSIX environ", sublabel: "Frozen at execve() startup", x: 644, y: 124, width: 212, height: 60, tone: "data"}
  ]}
  edges={[
    {id: "e1", from: "cm", to: "kl", label: "configMapKeyRef"},
    {id: "e2", from: "sec", to: "kl", label: "secretKeyRef"},
    {id: "e3", from: "kl", to: "env", label: "Start container"}
  ]}
  steps={[
    {
      badge: "Step 1 · Fetch",
      title: "kubelet fetches ConfigMap and Secret from API server",
      description: "Before calling containerd, kubelet retrieves apollo-airlines-config and apollo-airlines-secrets. Any missing key blocks startup with CreateContainerConfigError.",
      activeNodes: ["cm", "sec", "kl"],
      activeEdges: ["e1", "e2"]
    },
    {
      badge: "Step 2 · Expand $(VAR)",
      title: "kubelet substitutes dependent vars top-to-bottom",
      description: "POSTGRES_PASSWORD is resolved first so DATABASE_URL can expand $(POSTGRES_PASSWORD). Reversing their YAML order passes the literal string.",
      activeNodes: ["sec", "kl"],
      activeEdges: ["e2"]
    },
    {
      badge: "Step 3 · execve()",
      title: "containerd launches booking with frozen POSIX environ",
      description: "Resolved variables are copied into the process environment at execve(). Later ConfigMap/Secret edits never reach this running process.",
      activeNodes: ["kl", "env"],
      activeEdges: ["e3"]
    },
    {
      badge: "Step 4 · Rotation",
      title: "Updating env vars requires new Pods (rollout restart)",
      description: "Run kubectl rollout restart deploy/booking so new Pods start and kubelet fetches the updated ConfigMap or Secret values.",
      activeNodes: ["cm", "sec", "kl", "env"],
      activeEdges: ["e1", "e2", "e3"]
    }
  ]}
/>

Three rules govern how `kubelet` builds a container's environment:

1. **Missing references block startup:** If a referenced `ConfigMap`, `Secret`, or key does not exist (and `optional: true` is omitted), `kubelet` refuses to start the container and reports **`CreateContainerConfigError`**.
2. **Explicit `env[].valueFrom` vs. bulk `envFrom`:**
   - Use **`env[].valueFrom`** (`configMapKeyRef` / `secretKeyRef`) when you need to rename keys (`PORT_BOOKING` → `PORT`) or pick specific keys from a shared bundle, as `stages/stage1/k8s/apps/booking/booking-dep.yaml` does.
   - Use **`envFrom`** (`configMapRef` / `secretRef`) when a workload wants every key from a ConfigMap or Secret injected under its original key name, as `stages/stage1/k8s/apps/frontend/frontend-dep.yaml:23-25` and `learner-work/stage1/solution/booking-dep.yaml:23-25` do.
3. **Sequential `$(VAR)` substitution:** When an `env[].value` string embeds `$(OTHER_VAR)`, `kubelet` resolves `env` entries strictly **top-to-bottom**. `POSTGRES_PASSWORD` must appear *above* `DATABASE_URL` in `booking-dep.yaml` or Go receives the literal string `$(POSTGRES_PASSWORD)`.

---

## Delivery and timing

How a Pod consumes a `ConfigMap` or `Secret` determines whether edits reach already-running containers:

| Delivery mechanism | Updated in a running Pod? | Underlying kernel / kubelet behavior | How to apply a change |
|---|---|---|---|
| **Environment variable** (`valueFrom` or `envFrom`) | **Never** | Linux process `environ` is copied once at `execve()` when the container starts | Start new Pods (`kubectl rollout restart`) |
| **Volume mount** (directory) | **Eventually** (kubelet sync period + cache TTL, ~60–120s) | `kubelet` atomically swaps a `..data` symlink inside the mounted directory (`tmpfs` for Secrets) | Application must watch/reload the file on disk |
| **Volume mount with `subPath`** | **Never** | Linux bind-mounts a single inode into the container; parent directory symlink swaps are invisible | Start new Pods (`kubectl rollout restart`) |

:::warning[Delivery is not restart—and rollback does not revert ConfigMaps]
Editing `apollo-airlines-config` or `apollo-airlines-secrets` never triggers a Deployment rollout because `Deployment.spec.template` did not change. Likewise, `kubectl rollout undo` only reverts `spec.template`; newly created Pods still read the **current** ConfigMap and Secret from the API server.

Stage 8 (planned) addresses automated restarts when Secrets rotate outside Git via Reloader (see [Secrets and supply chain](../security/secrets-and-supply-chain)).
:::

---

## What ConfigMaps and Secrets do NOT do

| Object / Mechanism | What it DOES | What it does NOT do |
|---|---|---|
| **`ConfigMap`** | Stores UTF-8 string pairs and file payloads in etcd separate from container images | Does **not** accept unquoted integers/booleans as raw YAML scalars in `.data` (must be strings), and does **not** restart Pods on edit |
| **`Secret`** | Creates a distinct RBAC-controllable resource (`get secrets`) and mounts Secret volumes in `tmpfs` (RAM) instead of node disk | Does **not** encrypt data (`base64 -d` reveals plaintext immediately), does **not** enable etcd encryption at rest automatically, and does **not** prevent an app from logging `DATABASE_URL` |
| **`stringData`** | Accepts plaintext strings in a manifest and lets `kube-apiserver` base64-encode them into `.data` on write | Does **not** appear when you run `kubectl get secret -o yaml` later (`.stringData` is write-only) |
| **`env` / `envFrom`** | Populates the container's initial POSIX environment at `execve()` | Does **not** live-reload into running processes when the ConfigMap or Secret changes |

---

## Reading Stage 1 manifests and discovering fields with `kubectl explain`

### `stages/stage1/k8s/config/configmap.yaml` (excerpt)

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: apollo-airlines-config
  namespace: apollo-airlines
data:
  PORT_BOOKING: "8082"                     # All ConfigMap values must be strings
  FLIGHT_SERVICE_URL: "http://flight:8081" # Internal Service DNS names
  IDENTITY_SERVICE_URL: "http://identity:8080"
  NOTIFICATION_SERVICE_URL: "http://notification:8084"
  REDIS_URL: "redis://redis:6379"
```

### `stages/stage1/k8s/config/secrets.yaml`

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: apollo-airlines-secrets
  namespace: apollo-airlines
type: Opaque                               # Generic key/value Secret
stringData:                                # Write-only convenience; API server stores base64 in .data
  POSTGRES_PASSWORD: "postgres"
  JWT_SECRET: "apollo-airlines-dev-secret-change-in-production"
```

### Explicit `env` (`booking-dep.yaml:23-36`) vs. `envFrom` (`frontend-dep.yaml:23-25`)

```yaml
# stages/stage1/k8s/apps/booking/booking-dep.yaml (lines 23-36)
          env:
            - name: POSTGRES_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: apollo-airlines-secrets
                  key: POSTGRES_PASSWORD
            # Kubernetes expands only variables declared earlier in this list.
            - name: DATABASE_URL
              value: "postgresql://postgres:$(POSTGRES_PASSWORD)@booking-db:5432/booking?sslmode=disable"
            - name: FLIGHT_SERVICE_URL
              valueFrom:
                configMapKeyRef:
                  name: apollo-airlines-config
                  key: FLIGHT_SERVICE_URL
```

```yaml
# stages/stage1/k8s/apps/frontend/frontend-dep.yaml (lines 23-25)
          envFrom:
            - configMapRef:
                name: apollo-airlines-config
```

In `learner-work/stage1/` (`booking-cm.yaml` and `solution/booking-dep.yaml`), you author a dedicated `booking-config` ConfigMap and wire it via `envFrom` before bootstrapping the full Stage 1 fleet, verified offline with `bash learner-work/stage1/check.sh`.

### Schema discovery and client-side manifest generation

```bash
kubectl explain configmap.data
kubectl explain secret.stringData
kubectl explain deployment.spec.template.spec.containers.envFrom
kubectl create configmap demo --from-literal=PORT=8082 --dry-run=client -o yaml
```

Realistic output (excerpt):

```text
KIND:       Deployment
VERSION:    apps/v1
FIELD:      envFrom <[]EnvFromSource>
DESCRIPTION:
    List of sources to populate environment variables in the container. The keys
    defined within a source must be a C_IDENTIFIER. All invalid keys will be
    reported as an event when the container is starting.

apiVersion: v1
data:
  PORT: "8082"
kind: ConfigMap
metadata:
  name: demo
```

---

## Lab: inspect base64 Secrets, mutate a ConfigMap live, and force a rollout restart

<LabCard
  title="Stage 1 Env Wiring, Base64 Decode & Rollout Restart Lab"
  badge="STAGE 1 LAB"
  directory="Apollo11"
  command={`kubectl get deploy booking -n apollo-airlines -o jsonpath='{range .spec.template.spec.containers[0].env[*]}{.name}{" <- "}{.valueFrom}{"\\n"}{end}'`}
  environment="kind-apollo11 (namespace: apollo-airlines)"
  duration="15 min"
  verify="Live ConfigMap mutation leaves running env-demo Pod at v1 until rollout restart produces v2."
  walkthroughTo="/docs/stage-1"
  walkthroughLabel="Open Stage 1 walkthrough →"
/>

This lab follows the `STAGE1_ENV_PROBE` pattern from `stages/stage1/README.md` (Break 3).

### 1. Inspect `booking` env wiring and decode a Secret

<TerminalOutput
  title="Inspect booking envFrom/valueFrom & base64 Secret"
  command={`kubectl get deploy booking -n apollo-airlines \\
  -o jsonpath='{range .spec.template.spec.containers[0].env[*]}{.name}{" <- "}{.valueFrom}{"\\n"}{end}'
kubectl get secret apollo-airlines-secrets -n apollo-airlines \\
  -o jsonpath='{.data.POSTGRES_PASSWORD}'; echo
kubectl get secret apollo-airlines-secrets -n apollo-airlines \\
  -o jsonpath='{.data.POSTGRES_PASSWORD}' | base64 -d; echo`}
  output={`POSTGRES_PASSWORD <- {"secretKeyRef":{"key":"POSTGRES_PASSWORD","name":"apollo-airlines-secrets"}}
DATABASE_URL <-
FLIGHT_SERVICE_URL <- {"configMapKeyRef":{"key":"FLIGHT_SERVICE_URL","name":"apollo-airlines-config"}}
IDENTITY_SERVICE_URL <- {"configMapKeyRef":{"key":"IDENTITY_SERVICE_URL","name":"apollo-airlines-config"}}
NOTIFICATION_SERVICE_URL <- {"configMapKeyRef":{"key":"NOTIFICATION_SERVICE_URL","name":"apollo-airlines-config"}}
JWT_SECRET <- {"secretKeyRef":{"key":"JWT_SECRET","name":"apollo-airlines-secrets"}}
PORT <- {"configMapKeyRef":{"key":"PORT_BOOKING","name":"apollo-airlines-config"}}

cG9zdGdyZXM=
postgres`}
/>

### 2. Break: mutate `apollo-airlines-config` and watch a running Pod keep stale values

Create a short-lived `env-demo` Deployment reading `STAGE1_ENV_PROBE` from `apollo-airlines-config`, then mutate the ConfigMap live:

```bash
kubectl patch configmap apollo-airlines-config -n apollo-airlines --type merge \
  -p '{"data":{"STAGE1_ENV_PROBE":"v1"}}'

kubectl apply -n apollo-airlines -f - <<'EOF'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: env-demo
  namespace: apollo-airlines
spec:
  replicas: 1
  selector:
    matchLabels:
      app: env-demo
  template:
    metadata:
      labels:
        app: env-demo
    spec:
      serviceAccountName: frontend
      containers:
        - name: env-demo
          image: redis:7-alpine
          imagePullPolicy: IfNotPresent
          command: ["sh", "-c", "sleep 3600"]
          env:
            - name: DEMO_CFG
              valueFrom:
                configMapKeyRef:
                  name: apollo-airlines-config
                  key: STAGE1_ENV_PROBE
EOF

kubectl rollout status deployment/env-demo -n apollo-airlines --timeout=120s
ENV_POD=$(kubectl get pod -n apollo-airlines -l app=env-demo -o jsonpath='{.items[0].metadata.name}')
kubectl exec -n apollo-airlines "$ENV_POD" -- printenv DEMO_CFG

# Mutate the ConfigMap to v2 and re-check the SAME Pod
kubectl patch configmap apollo-airlines-config -n apollo-airlines --type merge \
  -p '{"data":{"STAGE1_ENV_PROBE":"v2"}}'
kubectl exec -n apollo-airlines "$ENV_POD" -- printenv DEMO_CFG
```

Expected output:

```text
v1
configmap/apollo-airlines-config patched
v1
```

`apollo-airlines-config` changed to `v2` in etcd, yet the running `env-demo` container still prints `v1` because Linux `environ` is frozen at process creation.

### 3. Recover: force a rollout restart, verify `v2`, and restore clean Stage 1 state

```bash
kubectl rollout restart deployment/env-demo -n apollo-airlines
kubectl rollout status deployment/env-demo -n apollo-airlines --timeout=120s
NEW_ENV_POD=$(kubectl get pod -n apollo-airlines -l app=env-demo -o jsonpath='{.items[0].metadata.name}')
kubectl exec -n apollo-airlines "$NEW_ENV_POD" -- printenv DEMO_CFG

# Clean up temporary Deployment and restore apollo-airlines-config
kubectl delete deployment env-demo -n apollo-airlines
kubectl replace -f stages/stage1/k8s/config/configmap.yaml
```

Expected output:

```text
deployment.apps/env-demo restarted
deployment "env-demo" successfully rolled out
v2
deployment.apps "env-demo" deleted
configmap/apollo-airlines-config replaced
```

---

## Diagnosing `CreateContainerConfigError` and stale environments

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| Pod stuck in `CreateContainerConfigError` | Referenced `ConfigMap`, `Secret`, or key name is missing or misspelled | `kubectl describe pod <pod> -n apollo-airlines` (read `Warning Failed` message) | Create the missing object/key or fix the typo in `configMapKeyRef`/`secretKeyRef` |
| `DATABASE_URL` contains literal `$(POSTGRES_PASSWORD)` | `DATABASE_URL` was declared *before* `POSTGRES_PASSWORD` in `containers[].env` | `kubectl exec deploy/booking -n apollo-airlines -- printenv DATABASE_URL` | Place `POSTGRES_PASSWORD` above `DATABASE_URL` in `env` |
| Running Pods ignore a ConfigMap/Secret update | Values arrive via `env`, `envFrom`, or `subPath`, which never live-update | `kubectl exec deploy/booking -n apollo-airlines -- printenv <VAR>` | Run `kubectl rollout restart deploy/<name> -n apollo-airlines` |
| `envFrom` skips or warns on a key | Key name is not a valid POSIX `C_IDENTIFIER` (for example, contains `-` or `.`) | `kubectl describe pod <pod> -n apollo-airlines` | Rename the key or map it explicitly with `env[].valueFrom` |

---

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: ConfigMaps and Secrets"
  questions={[
    {
      question: "You rotate JWT_SECRET in apollo-airlines-secrets. Why do existing booking and identity Pods keep using the old key?",
      options: [
        "They read JWT_SECRET via env[].valueFrom, which is copied once at container startup; run kubectl rollout restart to pick up the new key.",
        "Kubernetes Secrets are immutable once created.",
        "etcd caches old Secret values for 24 hours."
      ],
      answer: 0,
      explanation: "Linux process environ does not live-reload when a Secret changes, and editing a Secret does not trigger a Deployment rollout."
    },
    {
      question: "In booking-dep.yaml, why must POSTGRES_PASSWORD appear before DATABASE_URL in containers[].env?",
      options: [
        "Secrets must always precede ConfigMaps alphabetically.",
        "kubelet evaluates $(VAR_NAME) substitution strictly top-to-bottom.",
        "Go reads environment variables in reverse order."
      ],
      answer: 1,
      explanation: "If DATABASE_URL appears first, $(POSTGRES_PASSWORD) is passed literally instead of being substituted."
    },
    {
      question: "If a Pod mounts apollo-airlines-config using subPath: app.conf, will an edit to the ConfigMap appear inside the container after 2 minutes?",
      options: [
        "Yes—kubelet updates all ConfigMap mounts automatically.",
        "No—subPath bind-mounts a single file inode directly, bypassing ..data symlink swaps until Pod recreation.",
        "Only if restartPolicy is Always."
      ],
      answer: 1,
      explanation: "Directory mounts update via atomic ..data symlink rotation; subPath mounts never live-update."
    }
  ]}
/>

---

## Where this leads

Now that `booking` receives environment settings and credentials cleanly, it still needs a scoped home in the cluster (`Namespace`) and an explicit Kubernetes API identity (`ServiceAccount`). Next: [Namespaces and workload identity](./workload-identity-and-namespaces).

You will also revisit Secret rotation and `rollout restart` interactions in [Rollouts and rollback](./rollouts-and-rollback) and finite database initialization in [Jobs and initialization](./jobs-and-initialization).

### Official references
- [Kubernetes Documentation: ConfigMaps](https://kubernetes.io/docs/concepts/configuration/configmap/)
- [Kubernetes Documentation: Secrets](https://kubernetes.io/docs/concepts/configuration/secret/)
- [Kubernetes Documentation: Define Dependent Environment Variables](https://kubernetes.io/docs/tasks/inject-data-application/define-interdependent-environment-variables/)
