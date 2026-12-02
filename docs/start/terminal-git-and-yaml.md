---
title: "Terminal, Git, and YAML Essentials"
sidebar_label: "Terminal, Git & YAML"
description: "Shell, pinned Git workspace conventions, real Stage 1 YAML anatomy, and kubectl schema discovery and dry-run validation."
---

# Terminal, Git, and YAML essentials

:::info[What you will learn]
- Read shell commands, Git pin checks, and the git-ignored `learner-work/stageN/work/` workflow without accidentally dirtying your checkout.
- Trace a real Apollo11 `Namespace`, `Deployment`, and `Service` across `apiVersion`, `kind`, `metadata`, `spec`, and cross-object references.
- Discover resource types and validate fields directly against the cluster using `kubectl api-resources`, `kubectl explain`, `--dry-run=client`, `--dry-run=server`, and `kubectl diff`.
:::

## Shell

| Syntax | Meaning |
|---|---|
| `cmd --flag value` | Option with value |
| `a \| b` | Pipe `a`'s output into `b` |
| `a && b` | Run `b` only if `a` succeeded |
| `> file` | Overwrite `file` (destructive) |
| `<name>` | Placeholder—replace it, brackets included |
| `Ctrl+C` | Stop a foreground watch or port-forward |

- `pwd` shows your current directory; relative paths such as `stages/stage1/k8s/...` start from the `Apollo11` repository root.
- Check your current directory, `kubectl config current-context`, and `-n <namespace>` before running any command that mutates state.

## Git and your `learner-work/` workspace

Use a dedicated clone of `https://github.com/darshan-raul/Apollo11.git` pinned to commit `18c887e6c2dde6f86cccc521686c636d0e3c3f34` (see [Prepare your launchpad](../labs/setup#prepare-the-verified-workspace) for the full setup steps):

```bash
git rev-parse HEAD      # expect 18c887e6c2dde6f86cccc521686c636d0e3c3f34
git status --short      # empty = clean working tree
```

`Apollo11/.gitignore` ignores `learner-work/stage*/work/` while keeping `starter/`, `solution/`, `check.sh`, and `README.md` tracked. As you author exercises and incident notes inside `learner-work/stageN/work/`, `git status --short` stays clean.

## YAML anatomy on real Stage 1 manifests

In Kubernetes YAML, indentation defines nesting (spaces only, never tabs), `key: value` is a mapping, and `- item` is a list element.

Here are the actual Stage 1 manifests for the namespace (`stages/stage1/k8s/config/namespace.yaml`), the `booking` Deployment (`stages/stage1/k8s/apps/booking/booking-dep.yaml`), and its ClusterIP Service (`stages/stage1/k8s/apps/booking/booking-svc.yaml`):

```yaml
# stages/stage1/k8s/config/namespace.yaml
apiVersion: v1
kind: Namespace
metadata:
  name: apollo-airlines
  labels:
    app.kubernetes.io/name: apollo-airlines
    app.kubernetes.io/component: namespace
```

```yaml
# stages/stage1/k8s/apps/booking/booking-dep.yaml (excerpt)
apiVersion: apps/v1
kind: Deployment
metadata:
  name: booking
  namespace: apollo-airlines
spec:
  replicas: 2
  selector:
    matchLabels:
      app: booking              # Must match template.metadata.labels
  template:
    metadata:
      labels:
        app: booking
    spec:
      serviceAccountName: booking
      containers:
        - name: booking
          image: apollo11/booking:latest
          imagePullPolicy: IfNotPresent
          ports:
            - containerPort: 8082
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
          livenessProbe:
            httpGet:
              path: /healthz
              port: 8082
            initialDelaySeconds: 10
            periodSeconds: 10
          readinessProbe:
            httpGet:
              path: /readyz
              port: 8082
            initialDelaySeconds: 5
            periodSeconds: 5
```

```yaml
# stages/stage1/k8s/apps/booking/booking-svc.yaml
apiVersion: v1
kind: Service
metadata:
  name: booking
  namespace: apollo-airlines
spec:
  type: ClusterIP
  selector:
    app: booking                # Must match the Pod label above
  ports:
    - port: 8082
      targetPort: 8082
```

Read any manifest in four passes:

1. **`apiVersion` + `kind`:** Which API group, version, and object schema is this (`v1` `Namespace`/`Service`, `apps/v1` `Deployment`)?
2. **`metadata`:** What is the object's `name`, `namespace`, and `labels`?
3. **`spec`:** What desired state are you declaring (`replicas`, container image, `env`, probes, ports)?
4. **Cross-object references:** Which strings must match another object verbatim (`selector.matchLabels` ↔ `template.metadata.labels`, `serviceAccountName: booking`, `secretKeyRef.name: apollo-airlines-secrets`, `configMapKeyRef.name: apollo-airlines-config`, `Service.spec.selector.app: booking`)?

## Discovering and validating Kubernetes fields without guessing

Do not memorize YAML schemas or copy fragments blindly. Query the live `kube-apiserver` OpenAPI schema and validate manifests before committing changes to `etcd`:

### 1. List available resource types with `kubectl api-resources`

```bash
kubectl api-resources --namespaced=true | head -n 10
```

```text
NAME          SHORTNAMES   APIVERSION   NAMESPACED   KIND
configmaps    cm           v1           true         ConfigMap
endpoints     ep           v1           true         Endpoints
events        ev           v1           true         Event
pods          po           v1           true         Pod
secrets                    v1           true         Secret
services      svc          v1           true         Service
deployments   deploy       apps/v1      true         Deployment
```

This confirms the exact `APIVERSION`, `KIND`, whether the object belongs inside a `Namespace` (`NAMESPACED: true`), and its shortname (`deploy`, `svc`, `cm`).

### 2. Read field definitions with `kubectl explain`

```bash
kubectl explain deployment.spec.template.spec.containers.livenessProbe
```

```text
GROUP:      apps
KIND:       Deployment
VERSION:    v1

FIELD: livenessProbe <Probe>

DESCRIPTION:
    Periodic probe of container liveness. Container will be restarted if the
    probe fails. Cannot be updated. More info:
    https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle#container-probes

FIELDS:
  failureThreshold     <integer>
  httpGet              <HTTPGetAction>
  initialDelaySeconds  <integer>
  periodSeconds        <integer>
  timeoutSeconds       <integer>
```

### 3. Scaffold valid starter YAML with `--dry-run=client -o yaml`

```bash
kubectl create deployment booking \
  --image=apollo11/booking:latest \
  --port=8082 \
  -n apollo-airlines \
  --dry-run=client -o yaml
```

`--dry-run=client` prints the generated YAML locally without contacting `kube-apiserver` or creating any object, giving you a syntactically valid skeleton to edit.

### 4. Validate against the cluster and preview changes before `apply`

```bash
kubectl apply --dry-run=server -f stages/stage1/k8s/apps/booking/booking-dep.yaml
kubectl diff -f stages/stage1/k8s/apps/booking/booking-dep.yaml
```

- `--dry-run=server` sends the manifest through `kube-apiserver`'s full authentication, authorization, defaulting, schema validation, and admission webhook pipeline, then discards the result instead of writing to `etcd`.
- `kubectl diff` compares the server's dry-run result against the live object currently stored in `etcd` and prints a unified diff—or exits `0` with no output if nothing would change.

## Gotchas

- Key order in YAML does not mean execution order, **except** inside a container's `env:` list where Kubernetes expands `$(VAR)` only for variables declared earlier in the same list (notice `POSTGRES_PASSWORD` precedes `DATABASE_URL` in `booking-dep.yaml`).
- A YAML-valid manifest can still fail at runtime if it points at a missing `ConfigMap`, `Secret`, `ServiceAccount`, or mismatched `selector` label.
- `kubectl apply` succeeding proves only that `kube-apiserver` accepted and stored the desired state in `etcd`. For the full API server pipeline and `spec` vs `status` lifecycle, read [Objects and the API server](../learn/cluster/objects-and-api).

## Check yourself

<details>
<summary>In <code>booking-dep.yaml</code>, <code>containers:</code> contains a block starting with <code>- name: booking</code>. Why the leading hyphen?</summary>

`containers` is a YAML list, so each element starts with `- ` (a Pod can define multiple containers in that list).
</details>

<details>
<summary>Does <code>kubectl apply --dry-run=server</code> write anything to <code>etcd</code>?</summary>

No. It runs the full API server validation, defaulting, and admission pipeline on the cluster and then aborts before persisting the object to `etcd`.
</details>

<details>
<summary>Does a successful <code>kubectl apply</code> prove the <code>booking</code> service works?</summary>

No. It proves only that the API server accepted the manifest into `etcd`. Controllers, Pod scheduling, image pulls, probes, and the request path still need to be verified.
</details>

Next: [Meet Apollo Airlines](./apollo-airlines).
