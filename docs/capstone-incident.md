---
title: "Capstone Incident Simulation (No Guardrails)"
description: "Diagnose and fix six simultaneous multi-layer Kubernetes incidents cold using the 5-rung evidence ladder, then write a production postmortem."
sidebar_label: "Capstone Incident Drill"
---

# Capstone incident simulation

:::info[No-guardrails challenge · after Capstone]
- [Core Capstone](./capstone) traced a working booking end to end. This page tests whether you can **diagnose and fix broken Kubernetes systems cold** without step-by-step hints.
- All six tickets run inside a self-contained `capstone-drill` namespace on `kind-apollo11` (or any test cluster) so you **never break** your working `apollo-airlines-apps` stack.
- Follow the **5-rung evidence ladder** on every ticket before guessing: **1. Snapshot (`get -o wide`) → 2. Events → 3. Detail (`describe`) → 4. Logs → 5. Behavior (`curl` / `port-forward`)**.
:::

:::caution[Unverified]
Standalone drill manifests written for `kind` (`busybox:1.36.1` and `nginx:1.27-alpine`). Verify against your own cluster; do not run on shared production clusters.
:::

## Rules of the drill

1. Run the **Inject all 6 incidents** script below **without reading the collapsed `<details>` blocks**.
2. Open a blank copy of [`EVIDENCE_TEMPLATE.md`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/learner-work/EVIDENCE_TEMPLATE.md) (or a scratch file).
3. Fix each ticket using `kubectl` so every health check passes, record what broke and why, and only then open the rubric.

## Inject all 6 incidents

```bash
kubectl create namespace capstone-drill

# Incident A: Frontend Service returns connection refused / 502
kubectl -n capstone-drill apply -f - <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web-gateway
spec:
  replicas: 2
  selector:
    matchLabels: {app: web-gateway}
  template:
    metadata:
      labels: {app: web-gateway}
    spec:
      containers:
        - name: nginx
          image: nginx:1.27-alpine
          ports: [{containerPort: 80}]
---
apiVersion: v1
kind: Service
metadata:
  name: web-gateway
spec:
  selector: {app: web-gateway}
  ports: [{port: 80, targetPort: 8080}]
YAML

# Incident B: Checkout service cannot reach payment service internally
kubectl -n capstone-drill apply -f - <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: payment-api
spec:
  replicas: 1
  selector:
    matchLabels: {app: payment-api, tier: backend}
  template:
    metadata:
      labels: {app: payment-api, tier: backend}
    spec:
      containers:
        - name: api
          image: busybox:1.36.1
          command: ["sh", "-c", "mkdir -p /www && echo ok > /www/index.html && httpd -f -p 8080 -h /www"]
          ports: [{containerPort: 8080}]
---
apiVersion: v1
kind: Service
metadata:
  name: payment-api
spec:
  selector: {app: payment-service}
  ports: [{port: 8080, targetPort: 8080}]
YAML

# Incident C: Worker Pod stays Running in Crash/OOM loop under burst
kubectl -n capstone-drill apply -f - <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: seat-allocator
spec:
  replicas: 1
  selector:
    matchLabels: {app: seat-allocator}
  template:
    metadata:
      labels: {app: seat-allocator}
    spec:
      containers:
        - name: allocator
          image: busybox:1.36.1
          command: ["sh", "-c", "dd if=/dev/zero bs=1M count=40 | tr '\\0' 'a' > /tmp/buf && sleep 300"]
          volumeMounts:
            - {name: tmp-mem, mountPath: /tmp}
          resources:
            requests: {cpu: "50m", memory: "16Mi"}
            limits: {cpu: "100m", memory: "16Mi"}
      volumes:
        - name: tmp-mem
          emptyDir: {medium: Memory}
YAML

# Incident D: Rollout + PDB deadlock blocks maintenance
kubectl -n capstone-drill apply -f - <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ticket-issuer
spec:
  replicas: 2
  selector:
    matchLabels: {app: ticket-issuer}
  template:
    metadata:
      labels: {app: ticket-issuer}
    spec:
      containers:
        - name: issuer
          image: nginx:1.27-alpine
          ports: [{containerPort: 80}]
          readinessProbe:
            httpGet: {path: /readyz-does-not-exist, port: 80}
            periodSeconds: 3
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: ticket-issuer-pdb
spec:
  minAvailable: 2
  selector:
    matchLabels: {app: ticket-issuer}
YAML

# Incident E: HPA cannot scale because CPU target shows <unknown> (requires metrics-server from Stage 7, or inspect describe hpa)
kubectl -n capstone-drill apply -f - <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: fare-estimator
spec:
  replicas: 1
  selector:
    matchLabels: {app: fare-estimator}
  template:
    metadata:
      labels: {app: fare-estimator}
    spec:
      containers:
        - name: api
          image: nginx:1.27-alpine
          ports: [{containerPort: 80}]
---
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: fare-estimator-hpa
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: fare-estimator
  minReplicas: 1
  maxReplicas: 4
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: 70
YAML

# Incident F: Stateful archive Pod stays Pending waiting on a nonexistent StorageClass
kubectl -n capstone-drill apply -f - <<'YAML'
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: audit-store-pvc
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: gp3-fast
  resources:
    requests:
      storage: 128Mi
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: audit-store
spec:
  replicas: 1
  selector:
    matchLabels: {app: audit-store}
  template:
    metadata:
      labels: {app: audit-store}
    spec:
      containers:
        - name: store
          image: busybox:1.36.1
          command: ["sh", "-c", "sleep 300"]
          volumeMounts: [{name: data, mountPath: /data}]
      volumes:
        - name: data
          persistentVolumeClaim: {claimName: audit-store-pvc}
YAML
```

Wait ~15 seconds, then start investigating `capstone-drill`:

```bash
kubectl -n capstone-drill get deploy,pods,svc,pdb,hpa,pvc,endpointslices -o wide
```

---

## Incident tickets (symptoms only)

### Ticket 1 (`web-gateway`) — Users get `Connection refused` through `svc/web-gateway`
- **Verify command (must print `200 OK`):**

```bash
kubectl -n capstone-drill run probe-1 --rm -i --restart=Never --image=busybox:1.36.1 -- \
  wget -qSO- --timeout=3 http://web-gateway
```

<details>
<summary>Rubric & solution (open only after solving)</summary>

- **Evidence ladder:**
  - `get pods -o wide` shows `web-gateway` Pods `2/2 Running`.
  - `get endpointslices` lists both Pod IPs on port `8080`, while `describe deploy web-gateway` shows container port `80`.
- **Root cause:** Service `targetPort: 8080` does not match `nginx`'s listening port `80`.
- **Fix:** Patch `svc/web-gateway` `spec.ports[0].targetPort` to `80`:

```bash
kubectl -n capstone-drill patch svc web-gateway --type='json' \
  -p='[{"op":"replace","path":"/spec/ports/0/targetPort","value":80}]'
```

</details>

---

### Ticket 2 (`payment-api`) — Checkout hangs / times out reaching `http://payment-api:8080`
- **Verify command (must print `ok`):**

```bash
kubectl -n capstone-drill run probe-2 --rm -i --restart=Never --image=busybox:1.36.1 -- \
  wget -qO- --timeout=3 http://payment-api:8080
```

<details>
<summary>Rubric & solution (open only after solving)</summary>

- **Evidence ladder:**
  - `get pods --show-labels` shows `payment-api` Pod carries `app=payment-api,tier=backend`.
  - `get svc payment-api -o wide` shows selector `app=payment-service`.
  - `get endpointslice -l kubernetes.io/service-name=payment-api` shows **empty endpoints**.
- **Root cause:** Label selector mismatch between `Service` (`app: payment-service`) and `Pod` (`app: payment-api`).
- **Fix:** Patch `svc/payment-api` selector to `app: payment-api`:

```bash
kubectl -n capstone-drill patch svc payment-api -p '{"spec":{"selector":{"app":"payment-api"}}}'
```

</details>

---

### Ticket 3 (`seat-allocator`) — Batch allocator restarts repeatedly without app stack traces
- **Verify command (`RESTARTS` stabilizes at `0` for a fresh Pod):**

```bash
kubectl -n capstone-drill get pods -l app=seat-allocator -o wide
```

<details>
<summary>Rubric & solution (open only after solving)</summary>

- **Evidence ladder:**
  - `get pods` shows `CrashLoopBackOff` / `OOMKilled`.
  - `describe pod` shows `Last State: Terminated`, **`Reason: OOMKilled`**, **`Exit Code: 137`**.
- **Root cause:** Container writes a 40 MiB buffer into `/tmp`, which is mounted as an in-memory `emptyDir` (`medium: Memory`), while `resources.limits.memory` is capped at `16Mi`. Exceeding the memory cgroup limit triggers the Linux kernel OOM killer, terminating PID 1 with `SIGKILL` (`Exit Code: 137`).
- **Fix:** Raise `requests.memory` and `limits.memory` to `96Mi` (leaving headroom above the 40 MiB working set):

```bash
kubectl -n capstone-drill set resources deployment/seat-allocator --requests=cpu=50m,memory=96Mi --limits=cpu=100m,memory=96Mi
kubectl -n capstone-drill rollout status deployment/seat-allocator --timeout=60s
```

</details>

---

### Ticket 4 (`ticket-issuer`) — Zero endpoints ready AND node drains would block forever
- **Verify command (`2/2` Pods Ready AND `ALLOWED DISRUPTIONS >= 1` on `pdb/ticket-issuer-pdb`):**

```bash
kubectl -n capstone-drill get deploy/ticket-issuer pdb/ticket-issuer-pdb
```

<details>
<summary>Rubric & solution (open only after solving)</summary>

- **Evidence ladder:**
  - `get pods` shows `0/1 Running` (`ticket-issuer`).
  - `describe pod` Events show `Readiness probe failed: HTTP probe failed with statuscode: 404` on `/readyz-does-not-exist`.
  - `get pdb ticket-issuer-pdb` shows `MIN AVAILABLE: 2`, `ALLOWED DISRUPTIONS: 0` (`minAvailable == replicas` deadlocks any `kubectl drain` even after Pods become healthy).
- **Root cause:** Two stacked bugs: (1) readiness probe hits a non-existent path (`nginx:1.27-alpine` serves `/` with `200`, not `/readyz-does-not-exist`), and (2) `PDB` sets `minAvailable: 2` on a 2-replica Deployment, leaving zero disruption budget.
- **Fix:** Point the readiness probe to `/` and lower `PDB` `minAvailable` to `1`:

```bash
kubectl -n capstone-drill patch deploy ticket-issuer --type='json' \
  -p='[{"op":"replace","path":"/spec/template/spec/containers/0/readinessProbe/httpGet/path","value":"/"}]'
kubectl -n capstone-drill patch pdb ticket-issuer-pdb --type='merge' -p '{"spec":{"minAvailable":1}}'
kubectl -n capstone-drill rollout status deployment/ticket-issuer --timeout=60s
```

</details>

---

### Ticket 5 (`fare-estimator-hpa`) — HPA refuses to scale (`<unknown>/70%`)
- **Verify command (`requests.cpu` is declared on `deploy/fare-estimator` and `hpa/fare-estimator-hpa` reports `ValidMetricFound` when `metrics-server` is running):**

```bash
kubectl -n capstone-drill get deploy/fare-estimator -o jsonpath='{.spec.template.spec.containers[0].resources.requests}{"\n"}'
kubectl -n capstone-drill describe hpa fare-estimator-hpa | grep -E 'Targets:|ScalingActive'
```

<details>
<summary>Rubric & solution (open only after solving)</summary>

- **Evidence ladder:**
  - `get hpa` prints `TARGETS: cpu: <unknown>/70%`.
  - `describe hpa fare-estimator-hpa` shows `ScalingActive: False` with `FailedGetResourceMetric` / `missing request for cpu in container api`.
- **Root cause:** `Deployment/fare-estimator` omits `resources.requests.cpu`, so HPA has no denominator to compute CPU utilization percentage.
- **Fix:** Set CPU/memory requests (and limits) on `deploy/fare-estimator`:

```bash
kubectl -n capstone-drill set resources deploy/fare-estimator --requests=cpu=50m,memory=64Mi --limits=cpu=100m,memory=128Mi
kubectl -n capstone-drill rollout status deploy/fare-estimator --timeout=60s
```

</details>

---

### Ticket 6 (`audit-store`) — Pod stuck in `Pending` (`unbound immediate PersistentVolumeClaims`)
- **Verify command (`pvc/audit-store-pvc` is `Bound` and `deploy/audit-store` is `1/1 Available`):**

```bash
kubectl -n capstone-drill get pvc/audit-store-pvc deploy/audit-store
```

<details>
<summary>Rubric & solution (open only after solving)</summary>

- **Evidence ladder:**
  - `get pods` shows `audit-store` `Pending` (`0/1`).
  - `describe pod` shows `FailedScheduling`: `pod has unbound immediate PersistentVolumeClaims`.
  - `describe pvc audit-store-pvc` shows `ProvisioningFailed`: `storageclass.storage.k8s.io "gp3-fast" not found` (`kubectl get sc` shows `standard`).
- **Root cause:** `PVC/audit-store-pvc` requests nonexistent `storageClassName: gp3-fast`, and `spec.storageClassName` is immutable on an existing PVC.
- **Fix:** Recreate the PVC (delete Pod/Deployment hold or delete the unbound PVC and recreate it with `storageClassName: standard`, or omit `storageClassName` to use the cluster default):

```bash
kubectl -n capstone-drill delete pvc audit-store-pvc --wait=false
kubectl -n capstone-drill delete deploy audit-store
kubectl -n capstone-drill apply -f - <<'YAML'
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: audit-store-pvc
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: standard
  resources:
    requests:
      storage: 128Mi
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: audit-store
spec:
  replicas: 1
  selector:
    matchLabels: {app: audit-store}
  template:
    metadata:
      labels: {app: audit-store}
    spec:
      containers:
        - name: store
          image: busybox:1.36.1
          command: ["sh", "-c", "sleep 300"]
          volumeMounts: [{name: data, mountPath: /data}]
      volumes:
        - name: data
          persistentVolumeClaim: {claimName: audit-store-pvc}
YAML
kubectl -n capstone-drill rollout status deploy/audit-store --timeout=60s
```

</details>

---

## Write your postmortem

In production, fixing the cluster is only half the job. Fill out this template for whichever ticket took you the longest:

```markdown
## Incident Postmortem: <Ticket Name>
- **Impact:** What failed from a user or downstream service perspective?
- **Detection & Evidence:** Which rung of the ladder (`Status` / `Events` / `Describe` / `Logs` / `Curl`) proved the root cause?
- **Root Cause:** Exact Kubernetes mechanism or configuration mismatch.
- **Mitigation:** What change restored health?
- **Preventive Action (Shift Left):** What CI check, Kyverno/ValidatingAdmissionPolicy rule, or Prometheus alert would catch this before production?
```

## Clean up

```bash
kubectl delete namespace capstone-drill
```

**Next:** Explore [Stage 10: Optional Missions](./stage-10) (CloudNativePG & Falco) or [Stage 11: Platform Engineering Specializations](./stage-11).
