---
title: "ConfigMaps and Secrets"
description: "Separate non-secret config (ConfigMap) from credentials (Secret), watch $(VAR) ordering, and learn why running Pods need a rollout restart after edits."
---

# ConfigMaps and Secrets

*Stage 1 · Liftoff*

:::info[What you will build and learn]
- Separate non-sensitive runtime settings (**`ConfigMap`**) from credentials (**`Secret`**) in `apollo-airlines`.
- Read how `booking-dep.yaml` injects both—and why `$(VAR)` ordering matters inside `env:`.
- Understand **Delivery and timing**: why editing a `ConfigMap` or `Secret` does **not** update environment variables in already-running Pods until restarted.
- Know what a Kubernetes `Secret` actually protects (and why base64 is not encryption).
:::

In Launchpad, `.env` held passwords while `docker-compose.yml` held service URLs—all mixed in one `environment:` block. Kubernetes splits those into two namespace-scoped objects so later stages can restrict who reads passwords (`Secret`) separately from plain settings (`ConfigMap`).

## `ConfigMap` vs. `Secret` in `apollo-airlines`

| Object | Name in Stage 1 | Holds | Security reality |
|---|---|---|---|
| **`ConfigMap`** | `apollo-airlines-config` | Ports, `FLIGHT_SERVICE_URL`, `IDENTITY_SERVICE_URL`, `REDIS_URL` | Plaintext config readable by anyone with `get configmaps` |
| **`Secret`** | `apollo-airlines-secrets` | `POSTGRES_PASSWORD`, `JWT_SECRET` (`POSTGRES_USER` is hardcoded to `"postgres"` in DB Deployments and init Jobs) | **Base64-encoded, not encrypted** in `etcd` by default—anyone who can read the Secret can decode it |

Inspect both in your live `apollo-airlines` namespace:

```bash
kubectl get cm,secret -n apollo-airlines
kubectl get cm apollo-airlines-config -n apollo-airlines -o yaml
```

## Wiring them into `booking-dep.yaml` (and the `$(VAR)` ordering rule)

Look at how `stages/stage1/k8s/apps/booking/booking-dep.yaml` loads both into container environment variables:

```yaml
          env:
            - name: POSTGRES_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: apollo-airlines-secrets
                  key: POSTGRES_PASSWORD
            - name: DATABASE_URL
              value: "postgresql://postgres:$(POSTGRES_PASSWORD)@booking-db:5432/booking?sslmode=disable"
            - name: FLIGHT_SERVICE_URL
              valueFrom:
                configMapKeyRef:
                  name: apollo-airlines-config
                  key: FLIGHT_SERVICE_URL
```

Watch one subtle trap: **`$(POSTGRES_PASSWORD)` only expands variables declared earlier in the same `env:` list.** If you put `DATABASE_URL` above `POSTGRES_PASSWORD`, Kubernetes passes the literal string `$(POSTGRES_PASSWORD)` to Go instead of the password.

Here is the trimmed shape of a `ConfigMap`, a `Secret` (`stringData:` lets you write plain text that Kubernetes base64-encodes into `data:`), and bulk injection via `envFrom:`:

```yaml
apiVersion: v1
kind: ConfigMap
metadata: {name: apollo-airlines-config, namespace: apollo-airlines}
data:
  FLIGHT_SERVICE_URL: "http://flight:8081"
---
apiVersion: v1
kind: Secret
metadata: {name: apollo-airlines-secrets, namespace: apollo-airlines}
stringData:
  JWT_SECRET: "change-me-in-stage8"
# ...and in a Deployment container to inject every key at once:
# envFrom:
#   - configMapRef: {name: apollo-airlines-config}
#   - secretRef: {name: apollo-airlines-secrets}
```

## Delivery and timing

When a container starts, Kubernetes copies `ConfigMap` and `Secret` values specified under `env:` / `envFrom:` into the process's startup environment **once**.

<ComparisonView
  title="ConfigMap & Secret Delivery Paths: Env Vars vs. Volume Mounts"
  subtitle="How Kubernetes delivers updates determines whether running Pods see edits automatically or require a rollout restart."
  left={{
    title: "env / envFrom Injection",
    badge: "Apollo app pattern",
    tone: "control",
    summary: "Values are copied into the process environment once when the container starts (execve).",
    points: [
      {label: "Updates after edit", value: "Never — running Pods keep old values in RAM"},
      {label: "How to pick up edits", value: "kubectl rollout restart deployment/<name>"},
      {label: "$(VAR) expansion", value: "Only expands keys declared earlier in the same env: list"},
      {label: "Missing key behavior", value: "New Pods stall in CreateContainerConfigError (unless optional: true)"}
    ],
    verdict: "Use when apps read process env at startup (all 6 Stage 1 Apollo services)."
  }}
  right={{
    title: "Volume Mount (volumes[].configMap)",
    badge: "init.sql & reloadable files",
    tone: "data",
    summary: "Keys are projected as files inside the container filesystem via kubelet's sync loop.",
    points: [
      {label: "Updates after edit", value: "Refreshed atomically via ..data symlink swap (~1 min)"},
      {label: "subPath exception", value: "Mounting a single file with subPath uses a bind-mount and NEVER updates"},
      {label: "App requirement", value: "The process must re-read the file (or watch SIGHUP) to notice changes"},
      {label: "Stage 1 example", value: "init-*-db Jobs mount init.sql from a ConfigMap volume"}
    ],
    verdict: "Use for SQL scripts, config files, or apps that watch files on disk."
  }}
/>

- **Editing a `ConfigMap` or `Secret` does NOT update `env` in running Pods.** Running `booking` containers keep their old `JWT_SECRET` or URLs in RAM until the Pods are replaced (`kubectl rollout restart deployment/booking -n apollo-airlines`).
- **Missing keys block startup:** If `booking-dep.yaml` references a missing `ConfigMap`, `Secret`, or key (without `optional: true`), new Pods hang in `CreateContainerConfigError` (`kubectl describe pod` reveals the missing key).

Verify what is currently injected inside the live `booking` Pod:

```bash
kubectl exec -n apollo-airlines deploy/booking -- printenv | grep -E 'PORT=|FLIGHT_SERVICE_URL='
```

*(You will run the full hands-on `env-demo` mutation and rollout-restart drill in Step 8 of the [Stage 1 walkthrough](../../stage-1). To create ConfigMaps and Secrets yourself with `kubectl create --from-literal/--from-file` and compare volume vs env reload, see [Write and change workloads with kubectl](../../operate/kubectl-from-blank.md).)*

## Try it: a mounted ConfigMap does update

Environment variables never change in a running process, but files from a ConfigMap **volume** do. Prove the difference with a scratch ConfigMap and Pod (both deleted at the end):

*(In the `patch` command below, `--type merge` sends an RFC 7386 JSON merge patch that updates only `data.GREETING` on the existing ConfigMap without replacing other keys.)*

```bash
kubectl create configmap mount-demo -n apollo-airlines --from-literal=GREETING=hello
kubectl apply -n apollo-airlines -f - <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: mount-demo, namespace: apollo-airlines}
spec:
  serviceAccountName: frontend
  containers:
    - name: demo
      image: redis:7-alpine          # already loaded in Stage 1; any image with sh works
      imagePullPolicy: IfNotPresent
      command: ["sh", "-c", "sleep 3600"]
      env:
        - {name: GREETING, valueFrom: {configMapKeyRef: {name: mount-demo, key: GREETING}}}
      volumeMounts:
        - {name: cfg, mountPath: /etc/demo}
  volumes:
    - {name: cfg, configMap: {name: mount-demo}}
YAML
kubectl wait --for=condition=Ready pod/mount-demo -n apollo-airlines --timeout=60s
kubectl patch configmap mount-demo -n apollo-airlines --type merge -p '{"data":{"GREETING":"bonjour"}}'
sleep 90     # the kubelet refreshes ConfigMap volumes on its sync loop (typically within a minute)
kubectl exec -n apollo-airlines mount-demo -- sh -c 'echo "env=$GREETING file=$(cat /etc/demo/GREETING)"'
kubectl delete pod mount-demo -n apollo-airlines --wait=false
kubectl delete configmap mount-demo -n apollo-airlines
```

```text
env=hello file=bonjour
```

The file changed, the environment variable did not. Apps that want live reload must read the file again (and a `subPath` mount never updates). Apollo's services read env vars, so every config change needs a rollout.

## Change config and Secrets the operator way

The full workflow (edit the file, `kubectl diff`, apply the ConfigMap **before** the Deployment that reads a new key, restart, prove with `printenv`, revert in reverse order) is a hands-on section of [Write and change workloads with kubectl](../../operate/kubectl-from-blank.md#task-6-reversible-configmap-rollout). The rules it teaches:

- **Order:** add the key, then the consumer; on removal, remove the consumer first. The other way round strands new Pods in `CreateContainerConfigError`.
- **Author Secrets with `kubectl create secret generic … --from-literal/--from-file --dry-run=client -o yaml`**, never by hand: `echo s3cr3t | base64` encodes a trailing newline into the password. `stringData` takes plain text, `data` takes base64.
- **Rotation is coordinated:** `JWT_SECRET` is read by `identity`, `booking` and `flight`, so restart them together and expect old login tokens to stop working. `POSTGRES_PASSWORD` is read by Postgres only when it initialises an empty data directory, so changing the Secret alone breaks every `DATABASE_URL`.

:::caution[Unverified]
The mount-demo timing and output follow kubelet defaults (sync period plus cache TTL, usually under a minute) and were not captured from a recorded run.
:::

## Quick troubleshooting & common traps

| Symptom | Root cause | Diagnostic / Fix |
|---|---|---|
| Pod stuck in `CreateContainerConfigError` | Referenced `ConfigMap`, `Secret`, or key name is missing | `kubectl describe pod <name> -n apollo-airlines` to see which key failed |
| Updated `ConfigMap`/`Secret` ignored by running Pods | Process read `env` once at container boot | Run `kubectl rollout restart deployment/<name> -n apollo-airlines` |
| `DATABASE_URL` contains literal `$(POSTGRES_PASSWORD)` | `DATABASE_URL` was listed *before* `POSTGRES_PASSWORD` in `env:` | Put `POSTGRES_PASSWORD` above `DATABASE_URL` |
| Treating `Secret` as encrypted storage | YAML `data:` uses `base64` encoding, not encryption | Restrict RBAC `get secrets` (Stage 8) and enable KMS/etcd encryption in production |

## Under the hood (optional)

<details>
<summary>Under the hood (optional): volume-mounted ConfigMaps vs subPath and base64 decoding</summary>

1. **Environment variables vs. volume mounts:** `env` variables never reload without a Pod restart because Linux `execve()` passes `environ` once at process boot. When a `ConfigMap` or `Secret` is mounted as a **volume** (like `init.sql` in Stage 1's init Jobs), `kubelet` updates the mounted files periodically using atomic `..data` symlink swaps—**unless** you mount a single file via `subPath`, which uses a Linux inode bind-mount and never updates!
2. **Decoding a Secret:** Anyone with RBAC `get secrets` permission can inspect the value immediately with `kubectl get secret apollo-airlines-secrets -n apollo-airlines -o jsonpath='{.data.POSTGRES_PASSWORD}' | base64 -d`.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: ConfigMaps and Secrets"
  questions={[
    {
      question: "You update FLIGHT_SERVICE_URL in ConfigMap/apollo-airlines-config. When do running booking Pods see the new URL?",
      options: [
        "Immediately on the next HTTP request.",
        "Only after booking Pods are replaced (for example, via kubectl rollout restart deployment/booking -n apollo-airlines).",
        "Within 60 seconds automatically."
      ],
      answer: 1,
      explanation: "Environment variables injected from ConfigMaps or Secrets are read once at container startup and never hot-reload."
    },
    {
      question: "In booking-dep.yaml, why must POSTGRES_PASSWORD appear before DATABASE_URL in the env: list?",
      options: [
        "Kubernetes expands $(VAR) syntax only for variables declared earlier in the same env: list.",
        "YAML sorts environment variables alphabetically.",
        "Secrets must always precede ConfigMaps."
      ],
      answer: 0,
      explanation: "Putting DATABASE_URL first passes the literal text '$(POSTGRES_PASSWORD)' instead of the secret value."
    },
    {
      question: "Does storing JWT_SECRET in a Kubernetes Secret encrypt it against someone who has get secrets RBAC access?",
      options: [
        "Yes—Secrets are automatically encrypted with per-Pod keys.",
        "No—Secret values are only base64-encoded by default and trivially decoded by anyone permitted to read them.",
        "Yes—kubectl masks Secret values permanently."
      ],
      answer: 1,
      explanation: "A Secret separates sensitive data for RBAC access control, but base64 is encoding, not encryption."
    }
  ]}
/>

Next: [Namespaces and workload identity](./workload-identity-and-namespaces) shows how `apollo-airlines` groups objects and keeps Kubernetes API tokens out of Apollo's containers.
