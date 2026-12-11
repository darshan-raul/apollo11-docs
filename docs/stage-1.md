---
title: "Stage 1 — Liftoff: Workloads on Kubernetes"
description: "Move all ten Apollo components onto Kubernetes with Deployments, Services, ConfigMaps, Secrets, ServiceAccounts and Jobs, and understand why each replaces something from Launchpad and Ignition."
sidebar_label: "Stage 1: Liftoff (Workloads)"
---

# Stage 1: Liftoff

:::info[Page type · stage walkthrough]
- Repo folder: [`stages/stage1`](https://github.com/darshan-raul/Apollo11/tree/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage1) at the [pinned commit](./labs/setup#prepare-the-verified-workspace). Run commands from the repo root.
- Builds on: the `kind-apollo11` cluster from [Ignition](./ignition). Namespace: `apollo-airlines`.
- Concepts behind this stage: [ReplicaSets](./learn/cluster/replicasets) · [Deployments](./learn/cluster/deployments) · [Services and readiness](./learn/workloads/services-and-readiness) · [ConfigMaps and Secrets](./learn/workloads/configmaps-and-secrets) · [Namespaces and workload identity](./learn/workloads/workload-identity-and-namespaces) · [Jobs and initialization](./learn/workloads/jobs-and-initialization) · [DaemonSets, CronJobs, and native sidecars](./learn/workloads/daemonsets-cronjobs-and-sidecars) · [Rollouts and rollback](./learn/workloads/rollouts-and-rollback) · [Ephemeral state](./learn/workloads/ephemeral-state)
:::

## Where we left off

- **Launchpad** ran all ten components with Docker Compose on one machine. Compose gave us names (`booking-db`), environment variables and restart policies, but only on that one host.
- **Ignition** built a three-node cluster and ran **one bare Pod**. When we deleted it, it stayed deleted: nothing in the cluster wanted it back.
- So two gaps remain before Apollo can live on Kubernetes:
  - **Nothing keeps Pods alive.** A bare Pod is a one-off. Lose it and the airline loses that service.
  - **Nothing gives Pods a stable address.** Every replacement Pod gets a new IP. Booking cannot hard-code where flight lives.

Stage 1 closes both gaps, and moves the rest of what Compose did (config, secrets, start-up order) into Kubernetes objects.

## What changes in this stage

| Concern | Before (Launchpad / Ignition) | Stage 1 | Why it's better |
|---|---|---|---|
| Keeping a service running | Compose `restart:` on one host; bare Pod in Ignition | **Deployment → ReplicaSet → Pods** (2 replicas per app) | A controller compares *desired* vs *actual* and replaces lost Pods on any node |
| Finding another service | Compose service name on a Docker network | **Service** (`booking`, `flight`, …) with a label selector | One stable name and virtual IP in front of changing Pod IPs |
| Reaching the app from your laptop | Compose `ports:` | **`ClusterIP` Services + `kubectl port-forward`** (`127.0.0.1:3000`, `8080–8083`) | Keeps all Services internal with zero host ports; Stage 2 introduces `NodePort`, Ingress, and Gateway API |
| Configuration | `environment:` in `docker-compose.yml` | **ConfigMap** `apollo-airlines-config` | Config lives outside the image and outside the Pod template; change it once for all apps |
| Passwords and JWT key | Plain env vars in Compose | **Secret** `apollo-airlines-secrets` | Separated from config so access can be controlled (still not encrypted: Stage 8) |
| "Who is this Pod?" | Nothing | **13 ServiceAccounts**, token automount off | Each workload has its own identity, ready for RBAC later, with no API token it doesn't need |
| Loading seed data | `init.sql` mounted into Postgres in Compose | **Jobs** `init-*-db` that run once to completion | A one-shot task with retries and a clear `Complete`/`Failed` result |
| Database storage | Compose named volume (survived restarts) | **`emptyDir`** | Deliberately a step *backwards*: it shows what Pod-scoped storage means before Stage 3 fixes it |
| Shipping a new version | Rebuild and `docker compose up` | **Rolling update** with history and `rollout undo` | Old Pods keep serving until new ones are ready; bad versions can be undone |

## What's in the folder

| Path | What it is | New or replaces |
|---|---|---|
| `k8s/config/namespace.yaml` | The `apollo-airlines` Namespace | New: a boundary for names, quotas and later policy |
| `k8s/config/configmap.yaml` | Ports, DB names, service URLs, Redis URL | Replaces Compose `environment:` |
| `k8s/config/secrets.yaml` | `POSTGRES_PASSWORD`, `JWT_SECRET` | Replaces plain env vars |
| `k8s/config/serviceaccounts.yaml` | One ServiceAccount per workload and Job | New |
| `k8s/infra/<db>/` | Postgres ×3 and Redis: Deployment + Service each | Replaces Compose database services |
| `k8s/jobs/` | SQL in ConfigMaps + one Job per database | Replaces Compose's init-script mount |
| `k8s/apps/<service>/` | Six app Deployments + Services | Replaces Compose app services; replaces Ignition's `pod.yaml` |
| `k8s/kustomization.yaml` | Lists every file above | A single list for rendering; Kustomize proper comes in Stage 5 |
| `scripts/apply.sh` | Builds, loads and applies in dependency order | Replaces `docker compose up` |
| `scripts/verify.sh`, `teardown.sh` | Full 197-check verification, and clean removal | — |
| `../../learner-work/stage1/` | Authoring lab (`booking-cm.yaml`, `booking-dep.yaml`, `ClusterIP` `booking-svc.yaml`) and `check.sh`; on `main` (newer than `18c887e`), objects are named `booking-lab` / `booking-lab-config` and `mystery-faults.sh` is included | Authoring and debugging practice (see [setup](./labs/setup#the-learner-work-author-before-bootstrap-labs)) |

## Walkthrough

### Step 1: Read one service end to end before applying anything

Open [`k8s/apps/booking/booking-dep.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage1/k8s/apps/booking/booking-dep.yaml) and [`booking-svc.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage1/k8s/apps/booking/booking-svc.yaml). The parts that matter:

```yaml
# booking-dep.yaml (trimmed)
kind: Deployment
spec:
  replicas: 2                 # desired state: always two booking Pods
  selector:
    matchLabels: {app: booking}   # "the Pods I own carry this label"
  template:                   # the Pod shape the ReplicaSet stamps out
    metadata:
      labels: {app: booking}  # must match the selector above
    spec:
      serviceAccountName: booking
      containers:
        - image: apollo11/booking:latest
          ports: [{containerPort: 8082}]
          env:
            - name: POSTGRES_PASSWORD
              valueFrom: {secretKeyRef: {name: apollo-airlines-secrets, key: POSTGRES_PASSWORD}}
            # Kubernetes expands only variables declared earlier in this list.
            - name: DATABASE_URL
              value: "postgresql://postgres:$(POSTGRES_PASSWORD)@booking-db:5432/booking?sslmode=disable"
            - name: FLIGHT_SERVICE_URL
              valueFrom: {configMapKeyRef: {name: apollo-airlines-config, key: FLIGHT_SERVICE_URL}}
            - name: JWT_SECRET
              valueFrom: {secretKeyRef: {name: apollo-airlines-secrets, key: JWT_SECRET}}
          readinessProbe: {httpGet: {path: /readyz, port: 8082}}
---
# booking-svc.yaml
kind: Service
spec:
  type: ClusterIP
  selector: {app: booking}    # the same label again: this is the only link to the Pods
  ports: [{port: 8082, targetPort: 8082}]
```

- **What it is:** the Ignition Pod, wrapped in a template, plus a controller that wants two copies of it, plus a stable internal `ClusterIP` Service in front.
- **Dependent `$(VAR)` ordering:** `POSTGRES_PASSWORD` is declared *before* `DATABASE_URL` so Kubernetes substitutes `$(POSTGRES_PASSWORD)` into the connection string when creating the container environment. Reversing the order leaves the literal `$(POSTGRES_PASSWORD)` unexpanded.
- **Why this way:** the label `app: booking` appears three times. The Deployment uses it to find its Pods. The Service uses it to find where to send traffic. Neither one has a list of Pod names, because Pod names change. Labels are how Kubernetes connects things that come and go.
- **Compared with Ignition:** `pod.yaml` was a single, named Pod. Here nobody writes a Pod by hand. You write the *template*, and the controller produces Pods from it.
- **Compared with Launchpad:** in Compose, `FLIGHT_SERVICE_URL=http://flight:8081` worked because of Docker's DNS. It still says `http://flight:8081`, but now `flight` is a Kubernetes Service name, resolved by cluster DNS. The app code did not change.
- **Watch out:** Kubernetes does not check that these three labels agree. A typo is accepted and fails quietly. That is why the checks in "When something looks wrong" start with endpoints.

### Practice before bootstrapping (`learner-work/stage1/`)

[`learner-work/stage1/`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/learner-work/stage1/README.md) holds an authoring lab: write a ConfigMap, Deployment and `ClusterIP` Service from starter templates. *(Pin note: on the pinned commit `18c887e` these lab objects are named `booking`; on `Apollo11` `main` they are named `booking-lab` so applying them creates a separate copy alongside live `booking` — see [setup](./labs/setup#the-learner-work-author-before-bootstrap-labs).)* Check the files offline now, and apply them after Step 2 (`learner-work/stage1/README.md` has the apply and `curl` steps).

```bash
kubectl explain deployment.spec.strategy
kubectl explain service.spec.type
kubectl explain job.spec.backoffLimit

mkdir -p learner-work/stage1/work
cp learner-work/stage1/starter/*.yaml learner-work/stage1/work/
# Complete booking-cm.yaml, booking-dep.yaml, and booking-svc.yaml in learner-work/stage1/work/
bash learner-work/stage1/check.sh
bash learner-work/stage1/check.sh --solution   # compare against the reference solution
```

- **Why `booking-lab` on `main` (vs `booking` on `18c887e`):** using a distinct name (`booking-lab`) creates new objects next to the real `booking` instead of replacing it, so a mistake in your file cannot take `booking` down. (On `18c887e`, run this exercise before Step 2 or in a scratch namespace if you don't want to overwrite live `booking`.)
- **Why it still needs the Secret:** booking builds `DATABASE_URL` from `POSTGRES_PASSWORD`. A ConfigMap alone leaves the Pod `Running` but `0/1`, which is the readiness failure from Step 4.

### Step 2: Apply in dependency order

```bash
kubectl config current-context        # must be kind-apollo11 (or pass --context kind-apollo11-dev)
bash stages/stage1/scripts/apply.sh   # add --skip-build to reuse loaded images, or --context kind-apollo11-dev
```

[`apply.sh`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage1/scripts/apply.sh) runs six phases:

1. Namespace, ConfigMap, Secret, ServiceAccounts.
2. The three Postgres Deployments and Redis, with their Services.
3. Wait for those to be ready.
4. Run the three `init-*-db` Jobs and wait for `Complete`.
5. The six application Deployments and Services.
6. Wait for every rollout.

<FlowStepper
  title="Stage 1 Dependency Order & Service Wiring (apply.sh → Port-Forward)"
  subtitle="Kubernetes has no built-in cross-object depends_on; apply.sh waits at each boundary before starting the next tier."
  viewBox="0 0 960 280"
  nodes={[
    {id: "cfg", label: "1. Config, Secret & SAs", sublabel: "Phase 1 · apollo-airlines", x: 30, y: 30, width: 195, height: 62, tone: "control"},
    {id: "db", label: "2. Postgres & Redis", sublabel: "Phase 2-3 · Wait Ready", x: 315, y: 30, width: 195, height: 62, tone: "data"},
    {id: "jobs", label: "3. 3 Init Jobs", sublabel: "Phase 4 · Wait Complete", x: 600, y: 30, width: 195, height: 62, tone: "warn"},
    {id: "pf", label: "6. kubectl port-forward", sublabel: "127.0.0.1:3000, 8080-83", x: 30, y: 168, width: 195, height: 62, tone: "edge"},
    {id: "svc", label: "5. ClusterIP Services", sublabel: "10 internal DNS names", x: 315, y: 168, width: 195, height: 62, tone: "edge"},
    {id: "apps", label: "4. 6 App Deployments", sublabel: "Phase 5-6 · 2 replicas", x: 600, y: 168, width: 195, height: 62, tone: "workload"}
  ]}
  edges={[
    {id: "e1", from: "cfg", to: "db", label: "Env & identity", tone: "control"},
    {id: "e2", from: "db", to: "jobs", label: "pg_isready", tone: "data"},
    {id: "e3", from: "jobs", to: "apps", label: "186 flights seeded", tone: "warn"},
    {id: "e4", from: "apps", to: "svc", label: "app: <name>", tone: "workload"},
    {id: "e5", from: "pf", to: "svc", label: "Local tunnel", dashed: true, tone: "edge"}
  ]}
  steps={[
    {
      title: "Phase 1: Namespace, ConfigMap, Secret, and 13 ServiceAccounts",
      badge: "Foundation",
      description: "Creates apollo-airlines and shared runtime configuration/credentials before any Pod mounts or reads them.",
      activeNodes: ["cfg"],
      activeEdges: ["e1"]
    },
    {
      title: "Phases 2-3: Three Postgres DBs + Redis wait until Ready",
      badge: "Data tier",
      description: "Starts identity-db, flight-db, booking-db (emptyDir), and redis (pure RAM), waiting for rollout status before seeding.",
      activeNodes: ["db"],
      activeEdges: ["e2"]
    },
    {
      title: "Phase 4: Three bounded init Jobs seed PostgreSQL",
      badge: "psql ON_ERROR_STOP=1",
      description: "Each init-*-db Job waits for pg_isready and loads schema + 186 flights across 31 days once to Complete.",
      activeNodes: ["jobs"],
      activeEdges: ["e3"]
    },
    {
      title: "Phases 5-6: Six app Deployments roll out behind ClusterIPs",
      badge: "Apps + DNS",
      description: "Once databases are seeded, all 6 app Deployments (2 replicas each) start and register Ready endpoints under their ClusterIP Services.",
      activeNodes: ["apps", "svc"],
      activeEdges: ["e4"]
    },
    {
      title: "Local access: kubectl port-forward reaches internal Services",
      badge: "No host ports",
      description: "Every Stage 1 Service is ClusterIP-only. Developers open temporary kubectl port-forward tunnels to 127.0.0.1:3000 and 8080-8083.",
      activeNodes: ["pf", "svc"],
      activeEdges: ["e5"]
    }
  ]}
/>

- **What happens:** the script builds six images, loads them straight into the kind nodes (no registry yet), then applies files in that order.
- **Why the order matters:** Kubernetes itself does not do ordering. If you apply everything at once, booking starts before its database exists, fails readiness, and keeps retrying. It would get there eventually, but the Jobs could fail first. The script waits at each boundary so every step starts on solid ground.
- **Compared with Launchpad:** Compose's `depends_on` did a weaker version of this. In Kubernetes, the cluster is expected to converge on its own, and scripts (later Helm hooks and Argo sync waves) add ordering only where it really matters.
- **Why images are loaded, not pulled:** there is no image registry yet. `imagePullPolicy: IfNotPresent` tells the kubelet to use the image already on the node. Stage 5 and the CI chapter introduce a registry.

### Step 3: See the ownership chain that keeps Pods alive

```bash
kubectl get deploy,rs,pods -n apollo-airlines -l app=booking
kubectl get rs -n apollo-airlines -l app=booking \
  -o custom-columns='RS:.metadata.name,DESIRED:.spec.replicas,OWNER:.metadata.ownerReferences[0].name'
```

- **What you see:** one Deployment, one ReplicaSet with a hash suffix, and two Pods whose names start with that ReplicaSet's name.
- **What it means:**
  - The **Deployment** owns the ReplicaSet. It manages *versions*: each new Pod template gets a new ReplicaSet.
  - The **ReplicaSet** owns the Pods. It manages *count*: it keeps exactly `replicas` Pods matching its selector.
  - Each Pod carries an `ownerReference` pointing back up. Delete a Pod and its ReplicaSet notices the count is short and makes a new one, with a new name and a new UID.
- **Compared with Ignition:** the bare Pod had no owner, so nothing noticed when it disappeared. Ownership is the difference.

### Step 4: See how the Service finds Pods

```bash
kubectl get svc booking -n apollo-airlines
kubectl get endpointslice -n apollo-airlines -l kubernetes.io/service-name=booking -o wide
kubectl get pods -n apollo-airlines -l app=booking -o wide
```

- **What you see:** the Service has one ClusterIP that never changes. The EndpointSlice lists the two Pod IPs, which match the Pod list.
- **What it means:** the EndpointSlice controller keeps watching for Pods that match the selector and records each one with a `ready` condition taken from its readiness probe. kube-proxy on every node turns the **ready** endpoints into forwarding rules. Callers only ever use the Service name.
- **Why readiness is involved:** booking's `/readyz` checks its database and dependencies. A booking Pod that is running but can't reach its database stays in the list marked `ready: false`, so it gets no traffic. A failing Pod stops receiving requests without anyone touching the Service.
- **Why `ClusterIP` everywhere:** Stage 1 keeps every Service strictly internal (`type: ClusterIP`) with zero host-bound ports, and uses `kubectl port-forward` for local inspection. Stage 2 introduces `NodePort` as Substage 2.
- **Why `notification` needs no `port-forward`:** only `booking` calls `notification` (`8084`) inside the cluster. A service that no external client calls stays internal-only.

### Step 5: See configuration and identity arrive in the Pod

```bash
kubectl get deploy booking -n apollo-airlines \
  -o jsonpath='{range .spec.template.spec.containers[0].env[*]}{.name}{" <- "}{.valueFrom.configMapKeyRef.name}{.valueFrom.secretKeyRef.name}{"\n"}{end}'
kubectl get pod -n apollo-airlines -l app=booking -o jsonpath='{.items[0].spec.serviceAccountName}{"\n"}'
kubectl auth can-i get pods --as=system:serviceaccount:apollo-airlines:booking -n apollo-airlines   # no
```

- **ConfigMap vs Secret:** both become environment variables in the container. The split is about *who may read them*: later stages can let people read the ConfigMap but not the Secret. A Secret is only base64-encoded, not encrypted. Stage 8 introduces an external secret store.
- **Env vars are read at start-up:** if you change the ConfigMap, running Pods keep the old values until they restart. This is why config changes in later stages go with a rollout.
- **ServiceAccounts:** each workload runs as its own identity (`booking`, `booking-db`, `init-booking-db`, …). None of them need to talk to the Kubernetes API, so `automountServiceAccountToken: false` keeps a usable token out of the container. Stage 8 grants real permissions with RBAC where they are needed.
- **Compared with Launchpad:** Compose mixed config and secrets into one `environment:` block, and every container ran with the same (no) identity.

### Step 6: See the Jobs that seeded the databases

```bash
kubectl get jobs -n apollo-airlines
kubectl logs job/init-booking-db -n apollo-airlines
```

- **What a Job is:** a controller for work that should *finish*. A Deployment restarts a container that exits. A Job counts an exit code 0 as success and stops.
- **How these Jobs work** ([`init-booking-db.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage1/k8s/jobs/init-booking-db.yaml)):
  - Wait for `pg_isready` on `booking-db`, up to 30 tries.
  - Run `psql -v ON_ERROR_STOP=1 -f /init/init.sql`. The SQL is mounted from a ConfigMap.
  - `backoffLimit: 3` with `restartPolicy: Never`: failed attempts leave Pods you can read logs from.
- **Why `ON_ERROR_STOP`:** without it, a broken SQL file would still "succeed" and you would find out from empty tables later.

### Step 7: Use the airline (`ClusterIP` + `kubectl port-forward`)

Every Service in Stage 1 is `ClusterIP`, so open temporary local tunnels with `kubectl port-forward` (`stages/stage1/scripts/build-images.sh` bakes `http://localhost:8080`–`8083` into the `frontend` bundle for this local port-forwarded setup):

| Component | Port-forward command | Local URL |
|---|---|---|
| Frontend | `kubectl port-forward -n apollo-airlines svc/frontend 3000:3000` | `http://127.0.0.1:3000` (log in as `passenger@apolloairlines.com` / `pass123`) |
| Identity | `kubectl port-forward -n apollo-airlines svc/identity 8080:8080` | `http://127.0.0.1:8080/metrics` |
| Flight API | `kubectl port-forward -n apollo-airlines svc/flight 8081:8081` | `http://127.0.0.1:8081/api/flights` |
| Booking | `kubectl port-forward -n apollo-airlines svc/booking 8082:8082` | `http://127.0.0.1:8082/readyz` |
| Search | `kubectl port-forward -n apollo-airlines svc/search 8083:8083` | `http://127.0.0.1:8083/readyz` |

```bash
kubectl port-forward -n apollo-airlines svc/frontend 3000:3000 >/dev/null 2>&1 & PF_FE=$!
kubectl port-forward -n apollo-airlines svc/identity 8080:8080 >/dev/null 2>&1 & PF_ID=$!
kubectl port-forward -n apollo-airlines svc/flight   8081:8081 >/dev/null 2>&1 & PF_FL=$!
kubectl port-forward -n apollo-airlines svc/booking  8082:8082 >/dev/null 2>&1 & PF_BK=$!
kubectl port-forward -n apollo-airlines svc/search   8083:8083 >/dev/null 2>&1 & PF_SR=$!
sleep 2

curl --fail -s http://127.0.0.1:8081/api/flights | jq '.flights | length'
curl --fail -s http://127.0.0.1:8082/readyz
# Keep these running while testing the UI at http://127.0.0.1:3000, then stop them:
kill "$PF_FE" "$PF_ID" "$PF_FL" "$PF_BK" "$PF_SR"
```

Make a booking in the UI. The request travels frontend → booking → identity and flight → booking-db → notification. Every hop inside the cluster is a `ClusterIP` Service name resolved by CoreDNS.

### Step 8: See self-healing, rolling updates, config non-reload, and Job failure limits

These behaviours show why controllers exist in Stage 1. Run each check once and watch:

```bash
# 1. Self-healing: delete a booking Pod and watch a new one appear
kubectl delete -n apollo-airlines --wait=false \
  $(kubectl get pod -n apollo-airlines -l app=booking -o name | head -1)
kubectl get pods -n apollo-airlines -l app=booking -w     # Ctrl-C after 2/2 Running

# 2. Rolling update and rollback: ship a tag that doesn't exist, then undo it
kubectl set image deploy/search search=apollo11/search:missing-stage1-demo -n apollo-airlines
kubectl get rs,pods -n apollo-airlines -l app=search      # new RS stuck in ImagePullBackOff, old Pods still serving
kubectl port-forward -n apollo-airlines svc/search 8083:8083 >/dev/null 2>&1 & PF_SR=$!
sleep 2
curl --fail -s http://127.0.0.1:8083/readyz               # still 200 from the old ReplicaSet
kill "$PF_SR"
kubectl rollout undo deploy/search -n apollo-airlines
kubectl rollout status deploy/search -n apollo-airlines
```

- **Self-healing:** the deleted name is gone for good. The ReplicaSet made a *new* Pod to get back to two. That is reconciliation, the idea from Ignition, now doing real work.
- **The rollout:** changing the image changes the Pod template, so the Deployment creates a second ReplicaSet and scales it up while scaling the old one down. With the default `maxUnavailable` setting, an old Pod is not removed until a new one is Ready. Because the new Pods never become Ready, the old ones keep serving. A bad release stalls instead of causing an outage.
- **`rollout undo`:** points the Deployment back at the previous ReplicaSet's template. Nothing is rebuilt, the old ReplicaSet was kept for exactly this. `rollout undo` changes only the live Deployment: the file on disk and the `kubectl.kubernetes.io/last-applied-configuration` annotation still describe the broken version you last applied, so fix the source and re-run `kubectl apply` afterwards to bring file and cluster back into agreement. [Three-way merge, drift, and Server-Side Apply](./operate/kubectl-from-blank.md#task-5-three-way-merge-drift-and-server-side-apply) explains the annotation.

Now verify two controller boundaries that surprise newcomers:

**Break 3 — ConfigMap and Secret `env` mutation does not reload running Pods:** Kubernetes injects `configMapKeyRef` and `secretKeyRef` environment variables only at container start. Mutating the ConfigMap or Secret afterward leaves running Pods with stale values until a rollout replaces them:

```bash
kubectl patch configmap apollo-airlines-config -n apollo-airlines --type merge -p '{"data":{"STAGE1_ENV_PROBE":"v1"}}'
kubectl patch secret apollo-airlines-secrets -n apollo-airlines --type merge -p '{"stringData":{"STAGE1_SECRET_PROBE":"s1"}}'
kubectl apply -n apollo-airlines -f - <<'EOF'
apiVersion: apps/v1
kind: Deployment
metadata: {name: env-demo, namespace: apollo-airlines}
spec:
  replicas: 1
  selector: {matchLabels: {app: env-demo}}
  template:
    metadata: {labels: {app: env-demo}}
    spec:
      serviceAccountName: frontend
      containers:
        - name: env-demo
          image: redis:7-alpine
          imagePullPolicy: IfNotPresent
          command: ["sh", "-c", "sleep 3600"]
          env:
            - {name: DEMO_CFG, valueFrom: {configMapKeyRef: {name: apollo-airlines-config, key: STAGE1_ENV_PROBE}}}
            - {name: DEMO_SEC, valueFrom: {secretKeyRef: {name: apollo-airlines-secrets, key: STAGE1_SECRET_PROBE}}}
EOF
kubectl rollout status deployment/env-demo -n apollo-airlines --timeout=120s
ENV_POD=$(kubectl get pod -n apollo-airlines -l app=env-demo -o jsonpath='{.items[0].metadata.name}')
kubectl exec -n apollo-airlines "$ENV_POD" -- printenv DEMO_CFG DEMO_SEC   # v1, s1

kubectl patch configmap apollo-airlines-config -n apollo-airlines --type merge -p '{"data":{"STAGE1_ENV_PROBE":"v2"}}'
kubectl patch secret apollo-airlines-secrets -n apollo-airlines --type merge -p '{"stringData":{"STAGE1_SECRET_PROBE":"s2"}}'
kubectl exec -n apollo-airlines "$ENV_POD" -- printenv DEMO_CFG DEMO_SEC   # still v1, s1

kubectl rollout restart deployment/env-demo -n apollo-airlines
kubectl rollout status deployment/env-demo -n apollo-airlines --timeout=120s
NEW_ENV_POD=$(kubectl get pod -n apollo-airlines -l app=env-demo -o jsonpath='{.items[0].metadata.name}')
kubectl exec -n apollo-airlines "$NEW_ENV_POD" -- printenv DEMO_CFG DEMO_SEC   # now v2, s2

kubectl delete deployment env-demo -n apollo-airlines
kubectl replace -f stages/stage1/k8s/config/configmap.yaml
kubectl replace -f stages/stage1/k8s/config/secrets.yaml
```

**Break 4 — Job `backoffLimit: 2` with `restartPolicy: Never`:** A failing Job retries up to `backoffLimit` times (`status.failed` reaches `3`: 1 initial attempt + 2 retries), transitions to `Failed` with reason `BackoffLimitExceeded`, and preserves the failed Pods so `kubectl logs` stays readable:

```bash
kubectl apply -n apollo-airlines -f - <<'EOF'
apiVersion: batch/v1
kind: Job
metadata: {name: stage1-backoff-lab, namespace: apollo-airlines}
spec:
  backoffLimit: 2
  template:
    metadata: {labels: {app: stage1-backoff-lab}}
    spec:
      serviceAccountName: init-booking-db
      restartPolicy: Never
      containers:
        - name: fail-probe
          image: postgres:15-alpine
          imagePullPolicy: IfNotPresent
          command: ["sh", "-c", "echo stage1-backoff-probe >&2; exit 1"]
EOF
kubectl wait --for=condition=Failed job/stage1-backoff-lab -n apollo-airlines --timeout=120s
kubectl describe job stage1-backoff-lab -n apollo-airlines   # Reason: BackoffLimitExceeded, Failed: 3
kubectl logs job/stage1-backoff-lab -n apollo-airlines       # stage1-backoff-probe
kubectl delete job stage1-backoff-lab -n apollo-airlines
```

## When something looks wrong

<DiagnosticTree
  title="Stage 1 Workload Failure Triage"
  subtitle="Pick the symptom you see to jump straight to the responsible component, first command, and fix."
  branches={[
    {
      id: "svc-fail",
      symptom: "Pods 1/1 Ready, Service fails",
      badge: "Selector / targetPort",
      tone: "warn",
      owner: "Service selector or port mismatch",
      command: "kubectl get endpointslice -n apollo-airlines -l kubernetes.io/service-name=<svc> -o wide",
      lookFor: "ENDPOINTS <unset> (selector typo) or PORTS differing from the container's listening port.",
      fix: "Align Service spec.selector with Pod labels and match spec.ports[].targetPort to containerPort."
    },
    {
      id: "unready",
      symptom: "Pod 0/1 Running",
      badge: "Readiness probe",
      tone: "control",
      owner: "App /readyz dependency or startup",
      command: "kubectl describe pod <pod> -n apollo-airlines | sed -n '/^Events:/,$p'",
      lookFor: "Readiness probe failed (503). For booking/search, port-forward pod/<pod> 18082:8082 and curl /readyz.",
      fix: "Read the /readyz JSON detail field to find which upstream Service (e.g. flight) or DB is down."
    },
    {
      id: "img-pull",
      symptom: "ImagePullBackOff / ErrImagePull",
      badge: "kubelet / kind",
      tone: "danger",
      owner: "Missing image tag or not loaded in kind",
      command: "kubectl describe pod <pod> -n apollo-airlines | sed -n '/^Events:/,$p'",
      lookFor: "Failed to pull image for a tag never loaded into kind nodes (imagePullPolicy: IfNotPresent).",
      fix: "Re-run bash stages/stage1/scripts/apply.sh (without --skip-build) or roll back the bad tag."
    },
    {
      id: "crash",
      symptom: "CrashLoopBackOff",
      badge: "App exit / liveness",
      tone: "danger",
      owner: "Container process or livenessProbe",
      command: "kubectl logs <pod> -n apollo-airlines --previous",
      lookFor: "Startup crash, bad DB credentials, or Liveness probe failed events killing a listening process.",
      fix: "Fix the failing env/Secret/DB connection or restore the container PORT to match the probes."
    },
    {
      id: "cfg-err",
      symptom: "CreateContainerConfigError",
      badge: "Missing key",
      tone: "warn",
      owner: "ConfigMap or Secret reference",
      command: "kubectl events -n apollo-airlines --for pod/<pod>",
      lookFor: "Couldn't find key <KEY> in ConfigMap or Secret before container creation.",
      fix: "Add the missing key to apollo-airlines-config / apollo-airlines-secrets (or mark optional: true)."
    },
    {
      id: "job-fail",
      symptom: "Job Failed (no flights in API)",
      badge: "BackoffLimitExceeded",
      tone: "danger",
      owner: "init-*-db Job / SQL",
      command: "kubectl logs job/init-flight-db -n apollo-airlines",
      lookFor: "pg_isready timeout or psql ON_ERROR_STOP=1 SQL error.",
      fix: "Ensure the target Postgres Pod is Ready, then recreate the Job with kubectl replace --force -f."
    }
  ]}
/>

| You see | Likely cause | First command |
|---|---|---|
| Pods Running, `curl` fails, no errors anywhere | Service selector or `targetPort` doesn't match the Pods | `kubectl get endpointslice -n apollo-airlines -l kubernetes.io/service-name=<svc>` |
| Pod `0/1 Running` | Readiness failing, usually a dependency | `kubectl describe pod <pod>` → Events, then `/readyz` |
| `ImagePullBackOff` / `ErrImagePull` | Image tag not loaded into kind | `kubectl describe pod`; rerun `apply.sh` |
| `CrashLoopBackOff` | App exits on start (bad env, DB unreachable) | `kubectl logs <pod> --previous` |
| `CreateContainerConfigError` | ConfigMap or Secret key missing | `kubectl describe pod` → Events |
| Job `Failed`, no flights in the API | Seed SQL failed | `kubectl logs job/init-<name>-db` |
| `booking` or `search` `0/1` although nobody changed them | A dependency their `/readyz` calls (`flight`, `identity`, `notification`, their database) is not reachable | `kubectl port-forward pod/<pod> 18082:8082` then `curl localhost:18082/readyz`: the `detail` names the dependency |
| Pods `1/1` Ready, Service calls refused | Service `targetPort` differs from the container port | `kubectl get endpointslice -l kubernetes.io/service-name=<svc> -o wide` (check `PORTS`) |
| `kubectl` itself errors (`connection refused`, `No resources found in default namespace`) | Client side: cluster stopped, wrong context or namespace | [When kubectl itself fails](./flight-deck/kubectl-zero-to-hero#when-kubectl-itself-fails) |

The [troubleshooting page](./troubleshooting) has more.

## What this stage does not solve yet

| Limitation you can see now | Why it hurts | Fixed in |
|---|---|---|
| Delete `booking-db`'s Pod and every booking is gone | `emptyDir` lives and dies with the Pod | [Stage 3](./stage-3): PVCs and StatefulSets |
| `ClusterIP`-only Services (manual `port-forward` per service, plain HTTP) | No external door, no hostnames, no TLS | [Stage 2](./stage-2): DNS, NodePort, Ingress, Gateway API |
| Everything in one namespace | Apps, UI and databases share one boundary | Stage 2 splits into `apollo-airlines-apps` / `-ui` |
| Probes are basic; Pods have no resource requests | The scheduler and kubelet are guessing | [Stage 4](./stage-4): probes, requests/limits, PDBs |
| 30 resource manifests (35 YAML files) applied by a script | Repeating values; no environments; no release history | [Stage 5](./stage-5): Helm, Kustomize, Argo CD |
| Secret is base64 in Git; no RBAC in use | Anyone with repo access has the password | Stage 8 (planned): Vault, RBAC |

## The journey so far

| Concern | Launchpad | Ignition | **Stage 1** |
|---|---|---|---|
| Runs on | One Docker host | Three-node kind cluster | Same cluster |
| Unit of deployment | Compose service | Bare Pod | **Deployment** |
| Recovery | `restart:` on one host | None | **ReplicaSet replaces Pods** |
| Service discovery | Docker DNS | Pod IP only | **Service + cluster DNS** |
| External access | `ports:` | `kubectl port-forward` | **`ClusterIP` + `kubectl port-forward`** |
| Config / secrets | `environment:` | Inline in `pod.yaml` | **ConfigMap / Secret** |
| Data | Named volume | — | **`emptyDir` (ephemeral)** |

## Before you clean up: the flight deck

Keep Stage 1 running for one more detour. Every check on this page was a kubectl command handed to you. The flight deck tutorials teach the tools behind them, on this running airline:

| Tutorial | What you get out of it |
|---|---|
| [kubectl: zero to hero](./flight-deck/kubectl-zero-to-hero) | Write your own commands: discover types and fields, select, shape output, watch, preview changes |
| [Contexts and a second cluster](./flight-deck/contexts-and-clusters) | Run a side `apollo11-sandbox` cluster and always know which cluster a command hits |
| [k9s](./flight-deck/k9s) | Steps 3–8's checks (and Ignition's) in a keyboard-driven terminal UI |
| [Headlamp](./flight-deck/headlamp) | The same checks in a graphical UI, with a map of Deployments, ReplicaSets, Pods and Services |

They mostly inspect, changing Apollo only in small, reversible ways (the k9s and Headlamp drills delete one `booking` Pod so its ReplicaSet replaces it); everything that mutates freely happens on a separate sandbox cluster. To practise writing manifests, mutating live objects, and breaking things on purpose, work through the operate runbooks below:

| Runbook | What you do |
|---|---|
| [Debug broken workloads](./operate/debugging-workloads.md) | Diagnose six hidden faults injected by `learner-work/stage1/mystery-faults.sh` and solve [multi-tool `fault-drill.sh` rounds](./operate/debugging-workloads.md#task-4-multi-tool-rounds-with-fault-drillsh-kubectl-k9s-headlamp) (kubectl, k9s, Headlamp) |
| [Write and change workloads with kubectl](./operate/kubectl-from-blank.md) | Write a ConfigMap, Secret, Deployment, Service, Job and CronJob from empty files; use every mutating verb; run a [reversible ConfigMap rollout](./operate/kubectl-from-blank.md#task-6-reversible-configmap-rollout) |
| [Operate kind clusters](./operate/kind-operations.md) | Write a kind config, map ports, load images, export node logs |
| [Operate with k9s and Headlamp](./operate/k9s-and-headlamp.md) | Scale, edit, shell, port-forward and diagnose from the UIs |

Come back here when you are done.

## Clean up

```bash
bash stages/stage1/scripts/verify.sh      # optional: runs all 197 checks (ClusterIP, seed, rollout, env non-reload, backoffLimit)
bash stages/stage1/scripts/teardown.sh
kubectl get ns apollo-airlines            # NotFound
kubectl config set-context --current --namespace=default  # reset context namespace if altered during Flight Deck
```

The kind cluster stays for Stage 2.

## You should now be able to explain

- Why a deleted booking Pod comes back with a new name, when Ignition's Pod did not.
- How a Service finds its Pods, and why a label typo fails without an error.
- Why a broken image tag stalls the rollout instead of taking search down.
- What `rollout undo` actually switches back.
- Why config and secrets are separate objects, and what a Secret does *not* protect.
- Why booking's data disappears when its database Pod is replaced.

**Next:** if you skipped it, work through the [flight deck](./flight-deck/kubectl-zero-to-hero) and the Operate runbooks ([Write and change workloads with kubectl](./operate/kubectl-from-blank.md), [Debug broken workloads](./operate/debugging-workloads.md), [Operate with k9s and Headlamp](./operate/k9s-and-headlamp.md)). Then [Stage 2: Guidance briefing](./missions/guidance) introduces how these `ClusterIP` Services connect through cross-namespace DNS, `NodePort`, Traefik Ingress, MetalLB, and Envoy Gateway API.
