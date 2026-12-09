---
title: "The Apollo11 Kubernetes Command Reference"
description: "A practical, task-oriented command cheat sheet for kubectl, kind, helm, and docker compose grounded in Apollo Airlines workflows."
sidebar_label: "Command Reference"
---

# The Apollo11 Kubernetes Command Reference

Commands grouped by task across all stages. Namespaces: `apollo-airlines` (Stage 1), `apollo-airlines-apps` / `apollo-airlines-ui` (Stage 2+), `apollo-observability` (Stage 6+), `argocd` (Stage 5/7 GitOps).

---

## 🏗️ 1. Cluster, Nodes & Container Runtime (`kind`, `kubectl`, `crictl`)

### Managing Local Clusters
```bash
# Create the 3-node Apollo11 cluster with port mappings
kind create cluster --config stages/ignition/kind-config.yaml

# List running kind clusters
kind get clusters

# Load a locally built Docker image into every node of the kind cluster (use `--nodes` to choose)
kind load docker-image apollo11/booking:latest --name apollo11

# List the node containers, export kubelet/containerd logs, write a kubeconfig
kind get nodes --name apollo11
kind export logs /tmp/kind-logs --name apollo11     # kubelet/containerd logs when the API is down
kind get kubeconfig --name apollo11 > ~/.kube/apollo11.yaml

# Delete the kind cluster completely
kind delete cluster --name apollo11
```
Full tasks: [Operate kind clusters](./operate/kind-operations.md) and [kubectl from a blank terminal](./operate/kubectl-from-blank.md).

### Contexts & Multiple Clusters
See [Contexts and a second cluster](./flight-deck/contexts-and-clusters).
```bash
# Which cluster will the next command hit?
kubectl config current-context
# List every context (cluster + user + namespace) in your kubeconfig
kubectl config get-contexts
# Switch the current context (affects every terminal and tool)
kubectl config use-context kind-apollo11
# Run one command against another cluster without switching
kubectl --context kind-apollo11-sandbox get nodes
# Remember a default namespace on the current context
kubectl config set-context --current --namespace=apollo-airlines
# Show only the current context's cluster, user and namespace
kubectl config view --minify
```

### Terminal & Graphical UIs
See the [k9s](./flight-deck/k9s) and [Headlamp](./flight-deck/headlamp) tutorials.
```bash
# k9s, read-only, on a given context and namespace
k9s --context kind-apollo11 -n apollo-airlines --readonly
# Inside k9s:  :pods  :deploy  :svc  :ctx   / filter   d describe   y YAML   l logs   Shift-J owner   ? help
```

### Node Inspection & Taints
```bash
# View all nodes with roles, status, and IP addresses
kubectl get nodes -o wide

# View node labels
kubectl get nodes --show-labels

# Taint a worker node (repel non-tolerating pods)
kubectl taint node apollo11-worker workload=search:NoSchedule

# Remove a taint from a node (note the trailing minus '-')
kubectl taint node apollo11-worker workload=search:NoSchedule-

# Safely drain a node for maintenance (evicts pods respecting PDBs)
kubectl drain apollo11-worker --ignore-daemonsets --delete-emptydir-data

# Mark a node schedulable again after maintenance
kubectl uncordon apollo11-worker
```

---

## 🔎 2. Inspecting Workloads & Resources

```bash
# Get all resources in the apps namespace
kubectl get all -n apollo-airlines-apps

# Filter resources by label selector
kubectl get pods -n apollo-airlines-apps -l app=booking

# Print custom columns (e.g. Pod Name, Node, and QoS Class)
kubectl get pods -n apollo-airlines-apps -o custom-columns=\
'NAME:.metadata.name,NODE:.spec.nodeName,QOS:.status.qosClass'

# Extract a specific field using JSONPath (e.g. all container images)
kubectl get pods -n apollo-airlines-apps \
  -o jsonpath='{range .items[*]}{.metadata.name}{": "}{.spec.containers[*].image}{"\n"}{end}'

# Watch pod status transitions in real time
kubectl get pods -n apollo-airlines-apps -w

# Describe full resource specifications, status conditions, and events
kubectl describe deployment booking -n apollo-airlines-apps
kubectl describe pod <pod-name> -n apollo-airlines-apps
```

---

## 🔄 3. Deploying, Updating & Rollbacks

```bash
# Apply a declarative manifest or directory
kubectl apply -f stages/stage1/k8s/apps/booking/booking-dep.yaml
kubectl apply -k stages/stage5/overlays/dev/

# Preview changes without applying (dry run)
kubectl apply --dry-run=client -f stages/stage1/k8s/apps/booking/booking-dep.yaml

# Update a container image imperatively
kubectl set image deployment/booking booking=apollo11/booking:v1.1.0 -n apollo-airlines-apps

# Monitor rollout progression until completion
kubectl rollout status deployment/booking -n apollo-airlines-apps

# View deployment revision history
kubectl rollout history deployment/booking -n apollo-airlines-apps

# Undo a failed rollout (rollback to previous stable revision)
kubectl rollout undo deployment/booking -n apollo-airlines-apps

# Request a rolling restart (availability depends on replicas, readiness, and strategy)
kubectl rollout restart deployment/booking -n apollo-airlines-apps

# Scale replicas imperatively
kubectl scale deployment/booking --replicas=4 -n apollo-airlines-apps

# Generate ConfigMap / Secret / CronJob YAML, trigger a CronJob now
kubectl create configmap web-content --from-file=index.html --from-literal=GREETING=hello --dry-run=client -o yaml
kubectl create secret generic web-creds --from-literal=API_TOKEN=... --dry-run=client -o yaml
kubectl create cronjob tick --image=busybox:1.36.1 --schedule='*/1 * * * *' -- sh -c 'date'
kubectl create job tick-now --from=cronjob/tick

# Edit live, record a change cause, pause/resume, inspect and undo specific revisions
kubectl edit deploy/booking
kubectl annotate deploy/booking kubernetes.io/change-cause="..." --overwrite
kubectl rollout pause deploy/booking && kubectl rollout resume deploy/booking
kubectl rollout history deploy/booking --revision=2
kubectl rollout undo deploy/booking --to-revision=1
kubectl replace --force -f job.yaml               # immutable objects (Jobs)
```

---

## 🩺 4. Debugging, Logs & Execution

```bash
# View recent stdout/stderr logs of a Pod
kubectl logs <pod-name> -n apollo-airlines-apps

# Stream logs in real time
kubectl logs -f <pod-name> -n apollo-airlines-apps

# View logs from a previously crashed container (vital for CrashLoopBackOff!)
kubectl logs <pod-name> -n apollo-airlines-apps --previous

# Stream combined logs for all pods matching a label
kubectl logs -n apollo-airlines-apps -l app=booking --tail=50 -f

# Execute an interactive shell inside a running container
kubectl exec -it <pod-name> -n apollo-airlines-apps -- /bin/sh

# Run a single command inside a container without an interactive TTY
kubectl exec -n apollo-airlines-apps identity-db-0 -- \
  psql -U postgres -d identity -c "SELECT count(*) FROM users;"

# Forward a local port directly to a private cluster Pod
kubectl port-forward pod/booking-xxx 18082:8082 -n apollo-airlines-apps

# Forward a local port to a Service or Gateway
kubectl port-forward svc/grafana 3000:3000 -n apollo-observability

# Copy files out, debug a copy of a Pod, debug a node, read events
kubectl cp <pod>:/path ./local-file
kubectl debug <pod> -it --copy-to=<pod>-debug --container=<c> -- sh
kubectl debug node/<node> -it --image=busybox:1.36.1      # node root fs at /host
kubectl events --for pod/<pod> ; kubectl events --types=Warning

# Stage 1 hidden-fault practice
bash learner-work/stage1/mystery-faults.sh inject|hint|answer|verify|reset
```
Full tasks: [Debug broken workloads](./operate/debugging-workloads.md), [k9s and Headlamp](./operate/k9s-and-headlamp.md).

---

## 🌐 5. Networking & Gateway API

```bash
# List all Services with their ClusterIPs and NodePorts
kubectl get svc -A

# Inspect auto-generated endpoints tracking healthy Pods
kubectl get endpoints -n apollo-airlines-apps
kubectl get endpointslices -n apollo-airlines-apps

# Inspect Gateway API infrastructure & Envoy Gateway
kubectl get gatewayclass,envoyproxy -A
kubectl get gateway,httproute,referencegrants -A
kubectl get pods -n envoy-gateway-system

# Check conditions on Envoy Gateway (verify Programmed=True)
kubectl describe gateway apollo-gateway -n apollo-airlines-apps

# Retrieve the external LoadBalancer IP assigned by MetalLB
kubectl get gateway apollo-gateway -n apollo-airlines-apps \
  -o jsonpath='{.status.addresses[0].value}'

# Inspect MetalLB pools, advertisements & speaker/controller pods
kubectl get ipaddresspool,l2advertisement -n metallb-system
kubectl get pods -n metallb-system

# Inspect CoreDNS & kube-proxy in kube-system
kubectl get pods,cm -n kube-system -l k8s-app=kube-dns
kubectl get pods -n kube-system -l k8s-app=kube-proxy

# Inspect TLS certificate SANs & expiry from a Secret
kubectl get secret apollo-edge-tls -n apollo-airlines-apps -o jsonpath='{.data.tls\.crt}' | base64 -d | openssl x509 -noout -subject -dates -ext subjectAltName

# HTTPRoute conditions, Envoy access-log response flags, Envoy admin config dump
kubectl get httproute <name> -n <ns> -o jsonpath='{range .status.parents[*].conditions[*]}{.type}={.status} {.reason}{"\n"}{end}'
kubectl logs -n envoy-gateway-system -l gateway.envoyproxy.io/owning-gateway-name=apollo-gateway -c envoy --tail=20 | grep '^{' | jq -c '{host: .[":authority"], code: .response_code, flags: .response_flags}'
kubectl -n envoy-gateway-system port-forward pod/<envoy-pod> 19000:19000   # then: curl localhost:19000/config_dump

# Certificate served at the edge (SNI)
openssl s_client -connect "$GW:443" -servername identity.apollo.local </dev/null | openssl x509 -noout -subject -enddate

# Restore CoreDNS after an outage drill
kubectl -n kube-system scale deploy coredns --replicas=2
```
Full tasks: [Operate the edge: Ingress and Gateway](./operate/ingress-and-gateway.md), [LoadBalancers, DNS and Services](./operate/load-balancer-dns-and-services.md).

---

## 💾 6. StatefulSets, Storage & PostgreSQL

```bash
# List StatefulSets and their replicas
kubectl get statefulsets -n apollo-airlines-apps

# List PersistentVolumeClaims (PVCs) and binding status
kubectl get pvc -n apollo-airlines-apps

# List physical PersistentVolumes (PVs) and reclaim policies
kubectl get pv

# View available StorageClasses and provisioners
kubectl get storageclass

# Interactive psql & common inspection meta-commands (\l, \dt, \d <table>)
kubectl exec -it -n apollo-airlines-apps identity-db-0 -- psql -U postgres -d identity
kubectl exec -n apollo-airlines-apps booking-db-0 -- psql -U postgres -d booking -c '\dt'
kubectl exec -n apollo-airlines-apps booking-db-0 -- psql -U postgres -d booking -c 'SELECT pid, usename, datname, state FROM pg_stat_activity;'

# Logical backup and restore rehearsal into a scratch database (plain SQL)
kubectl exec -n apollo-airlines-apps identity-db-0 -- pg_dump -U postgres identity > /tmp/identity.sql
kubectl exec -n apollo-airlines-apps identity-db-0 -- psql -U postgres -c 'CREATE DATABASE identity_restore_test;'
kubectl exec -i -n apollo-airlines-apps identity-db-0 -- psql -U postgres -d identity_restore_test -v ON_ERROR_STOP=1 < /tmp/identity.sql
kubectl exec -n apollo-airlines-apps identity-db-0 -- psql -U postgres -d identity_restore_test -tAc 'SELECT count(*) FROM users;'   # 2
kubectl exec -n apollo-airlines-apps identity-db-0 -- psql -U postgres -c 'DROP DATABASE identity_restore_test;'

# On-demand backup from the Stage 3 CronJob
kubectl create job --from=cronjob/pg-backup pg-backup-now -n apollo-airlines-apps

# Restoring a LOST live database (drop + recreate first, because init.sql pre-creates tables):
# see docs/operate/postgres-and-pvcs.md, Task 3

# Safe PVC deletion: scale down, wait for the Pod to go, then delete the claim
kubectl scale sts/<db> -n apollo-airlines-apps --replicas=0
kubectl wait --for=delete pod/<db>-0 -n apollo-airlines-apps --timeout=90s
kubectl delete pvc pg-data-<db>-0 -n apollo-airlines-apps

# Can this class be resized? (kind "standard": false)
kubectl get sc standard -o jsonpath='{.allowVolumeExpansion}{"\n"}'

# Redis persistence status
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli INFO persistence

# Preview a drain; bound a drain that may hang on a PDB
kubectl drain <node> --ignore-daemonsets --delete-emptydir-data --dry-run=server
kubectl drain <node> --ignore-daemonsets --delete-emptydir-data --timeout=120s
```
Full tasks: [Operate PostgreSQL, Redis and PVCs](./operate/postgres-and-pvcs.md#task-3-restore-a-lost-database-in-place), [Drains, disruptions and probe failures](./operate/drains-and-disruptions.md).

---

## 📦 7. Delivery: Helm, Kustomize & Argo CD

### Helm Release Management
```bash
# Check syntax and validate a chart
helm lint stages/stage5/helm/apollo11

# Render templates locally to inspect generated YAML
helm template apollo11 stages/stage5/helm/apollo11 \
  -f stages/stage5/helm/apollo11/values-dev.yaml

# Install or upgrade with environment overrides (same flags as stages/stage5/scripts/apply.sh;
# Envoy Gateway/MetalLB bundles, both namespaces and apollo-edge-tls must already exist: run apply.sh once)
helm upgrade --install apollo11 stages/stage5/helm/apollo11 \
  -f stages/stage5/helm/apollo11/values-dev.yaml \
  --set gateway.envoy.bundleInstall=false --set metallb.bundleInstall=false \
  -n apollo-airlines-apps --wait --wait-for-jobs --timeout 10m
# Add --rollback-on-failure (Helm 4; --atomic is the deprecated Helm 3 name) to roll back automatically

# Inspect deployed values, live rendered manifest, and revision history
helm get values apollo11 -n apollo-airlines-apps
helm get manifest apollo11 -n apollo-airlines-apps
helm history apollo11 -n apollo-airlines-apps
helm get values apollo11 -n apollo-airlines-apps --all     # merged values, defaults included
helm status apollo11 -n apollo-airlines-apps
# Stuck "another operation (install/upgrade/rollback) is in progress" (pending-upgrade):
helm history apollo11 -n apollo-airlines-apps              # find the revision still marked "deployed"
helm rollback apollo11 <deployed-revision> -n apollo-airlines-apps --wait

# Run chart smoke tests & roll back if needed
helm test apollo11 -n apollo-airlines-apps --logs
helm rollback apollo11 1 -n apollo-airlines-apps

# Uninstall a release cleanly
helm uninstall apollo11 -n apollo-airlines-apps --wait
```
Full tasks: [Operate Helm](./operate/helm.md).

### Kustomize Overlays
```bash
# Render an overlay locally and preview cluster diff
kubectl kustomize stages/stage5/overlays/dev/
kubectl diff -k stages/stage5/overlays/dev/

# Apply or delete an overlay (requires pre-installed Gateway/MetalLB CRDs)
kubectl apply -k stages/stage5/overlays/dev/
kubectl delete -k stages/stage5/overlays/dev/
```
Full tasks: [Operate Kustomize](./operate/kustomize.md).

### Argo CD (GitOps)
```bash
# Port-forward Argo CD UI (https://localhost:8080) & fetch initial admin password
kubectl port-forward svc/argocd-server -n argocd 8080:443 &
ARGOCD_PW=$(kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath='{.data.password}' | base64 -d)

# Authenticate the argocd CLI over port-forward
argocd login localhost:8080 --username admin --password "$ARGOCD_PW" --insecure --grpc-web

# Inspect Applications, diff Git vs. cluster, and sync manually (e.g., prod)
kubectl get application,appproject -n argocd
argocd app list
argocd app get apollo11-prod
argocd app diff apollo11-prod
argocd app sync apollo11-prod
argocd app wait apollo11-prod --health --sync

# View sync history, roll back, or delete an Application
argocd app history apollo11-prod
argocd app rollback apollo11-prod 1
# rollback is refused on auto-sync apps (dev/staging): "rollback cannot be initiated when auto-sync is enabled"
argocd app set apollo11-dev --sync-policy none        # pause automation, then rollback; re-enable after fixing Git
argocd app get apollo11-dev --hard-refresh            # re-read Git now instead of waiting for the 3-min poll
argocd app set apollo11-dev -p image.tag=<tag>        # image tag is an Application Helm parameter (overrides values files)
argocd app delete apollo11-dev
```
Full tasks: [Operate Argo CD](./operate/argocd.md).

### GitHub Actions
```bash
gh run list --workflow=main.yml --limit 5
gh run watch <run-id>
gh run view <run-id> --log-failed
bash test/ci.sh                                         # local equivalent of the lint job (needs Helm 4)
```
Full tasks: [Operate GitHub Actions](./operate/github-actions.md).

---

## 🔭 8. Observability: Prometheus, Alertmanager, Grafana, Loki, Tempo & Blackbox

```bash
# Port-forward the observability stack (Namespace: apollo-observability)
kubectl port-forward -n apollo-observability svc/prometheus 19090:9090 &
kubectl port-forward -n apollo-observability svc/alertmanager 19093:9093 &
kubectl port-forward -n apollo-observability svc/alert-receiver 18090:8080 &
kubectl port-forward -n apollo-observability svc/grafana 13000:3000 &     # admin / apollo-admin
kubectl port-forward -n apollo-observability svc/loki 13100:3100 &
kubectl port-forward -n apollo-observability svc/tempo 13200:3100 &
kubectl port-forward -n apollo-observability svc/blackbox 19115:9115 &

# Inspect Operator CRDs (must live in apollo-observability with part-of=apollo-airlines)
kubectl get prometheus,servicemonitor,prometheusrule,probe -n apollo-observability

# Prometheus HTTP API (instant query, targets, rules, Alertmanager discovery)
curl -sG localhost:19090/api/v1/query --data-urlencode 'query=sum by (service) (rate(http_requests_total[2m]))' | jq '.data.result'
curl -s localhost:19090/api/v1/targets | jq '.data.activeTargets[] | {job: .labels.job, health, lastError}'
curl -s localhost:19090/api/v1/alertmanagers | jq '.data.activeAlertmanagers'

# Validate and unit-test Prometheus rules offline with promtool
promtool check rules /tmp/rules.yaml
# (the test file loads rules.yaml from its own directory, so render the rules next to a copy of it)
helm template apollo11 stages/stage6/helm/apollo11 --show-only templates/observability/prometheus/rules.yaml | yq '{"groups": .spec.groups}' > /tmp/rules.yaml
cp test/stage6_slo_rules_test.yaml /tmp/ && promtool test rules /tmp/stage6_slo_rules_test.yaml

# Prometheus version, config-reload state, TSDB head stats
curl -s localhost:19090/api/v1/status/buildinfo | jq -r .data.version
curl -s localhost:19090/metrics | grep prometheus_config_last_reload_successful   # Prometheus does not scrape itself
curl -s localhost:19090/api/v1/status/tsdb | jq '.data.headStats'

# Alertmanager API & webhook receiver inspection
curl -s localhost:19093/api/v2/status | jq '.cluster.status'
curl -s localhost:19093/api/v2/alerts | jq '.[] | {name: .labels.alertname, state: .status.state}'
curl -s localhost:19093/api/v2/silences | jq '.[] | {id, state: .status.state, matchers}'
curl -s localhost:18090/ | jq '.[0]'

# amtool through the Pod (amtool is not in mise.toml); manual reload (no config reloader in Stage 6)
kubectl exec -n apollo-observability deploy/alertmanager -- amtool --alertmanager.url=http://127.0.0.1:9093 silence query
kubectl exec -n apollo-observability deploy/alertmanager -- amtool config routes test --config.file=/etc/alertmanager/alertmanager.yml severity=warning
kubectl exec -n apollo-observability deploy/alertmanager -- wget -qO- --post-data= http://127.0.0.1:9093/-/reload

# Loki HTTP API (stream label is service="booking", JSON log field is "message")
curl -sG localhost:13100/loki/api/v1/label/service/values | jq '.data'
curl -sG localhost:13100/loki/api/v1/query_range \
  --data-urlencode 'query={namespace="apollo-airlines-apps", service="booking"} | json | level="ERROR"' \
  --data-urlencode 'limit=10' | jq '.data.result[].values[]'

# Tempo trace search & retrieval + OTel Collector health check
curl -sG localhost:13200/api/search --data-urlencode 'q={ resource.service.name="booking" }' | jq '.traces[:3]'
curl -s localhost:13200/api/traces/<trace_id> | jq '.batches | length'
kubectl logs -n apollo-observability ds/alloy --tail=40
kubectl logs -n apollo-observability ds/otel-collector --tail=40
# Collector self-metrics (exporter sent vs failed spans)
kubectl port-forward -n apollo-observability <otel-pod> 18888:8888 &
curl -s localhost:18888/metrics | grep -E 'otelcol_exporter_(sent|send_failed)_spans'

# Direct Blackbox Exporter probe test (with debug trace)
curl -s "localhost:19115/probe?target=http://frontend.apollo-airlines-ui.svc:3000/healthz&module=http_2xx&debug=true"
```
Full tasks: [Operate Prometheus](./operate/prometheus.md), [Alerting](./operate/alerting.md), [Grafana](./operate/grafana.md), [OTel, Loki and Tempo](./operate/otel-loki-tempo.md).

---

## 📈 9. Metrics, Autoscaling, Redis & Load Testing (`k6`, `redis-cli`)

```bash
# Check Metrics Server APIService & logs (Stage 7+)
kubectl get apiservice v1beta1.metrics.k8s.io
kubectl logs -n kube-system deploy/metrics-server --tail=30

# Check CPU and memory consumption across worker nodes and Pods
kubectl top nodes
kubectl top pods -n apollo-airlines-apps

# Inspect Horizontal Pod Autoscaler (HPA) & conditions
kubectl get hpa -A
kubectl describe hpa search-hpa -n apollo-airlines-apps
kubectl get hpa search-hpa -n apollo-airlines-apps -o yaml | grep -A 20 status:
kubectl describe hpa search-hpa -n apollo-airlines-apps | sed -n '/Conditions:/,$p'

# Inspect Vertical Pod Autoscaler (VPA) components & recommendations
kubectl get deploy,pods -n kube-system | grep vpa
kubectl get vpa -A -o yaml
kubectl get vpa search-vpa -n apollo-airlines-apps     # columns MODE / CPU / MEM / PROVIDED

# Query the raw Metrics API endpoint
kubectl get --raw /apis/metrics.k8s.io/v1beta1/namespaces/apollo-airlines-apps/pods

# Redis operational inspection (avoid FLUSHALL/FLUSHDB: shares notifications:queue!)
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli PING
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli INFO stats | grep -E 'keyspace_hits|keyspace_misses|evicted_keys'
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli INFO memory | grep -E 'used_memory_human|maxmemory_human'
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli SCAN 0 MATCH 'search:*' COUNT 50
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli LLEN notifications:queue

# k6 load testing (Linux MetalLB vs. Docker Desktop port-forward without 127.0.0.1 IP SAN)
k6 inspect stages/stage7/k6/search.js                  # scenarios, executors, thresholds without running
# search.js defaults to https://search.apollo.local; without the edge cert trusted, port-forward and use plain HTTP
BASE_URL=http://localhost:18083 k6 run --summary-export=/tmp/k6-baseline.json stages/stage7/k6/search.js
jq '(.metrics.dropped_iterations.count // 0)' /tmp/k6-baseline.json   # 0 = the generator kept up
BASE_URL=https://127.0.0.1:18443 HOST_HEADER=search.apollo.local k6 run --insecure-skip-tls-verify stages/stage7/k6/capacity.js
```
Full tasks: [Operate HPA and VPA](./operate/hpa-and-vpa.md), [Operate k6](./operate/k6.md).

---

## 🛡️ 10. Security, Optional Labs & Planned Cloud Reference

```bash
# RBAC & Pod inspection (live on any stage)
kubectl auth can-i --list -n apollo-airlines-apps --as=system:serviceaccount:apollo-airlines-apps:booking
kubectl get role,rolebinding,clusterrole,clusterrolebinding -A
# restricted profile requires non-root; busybox runs as root, so override the UID (kubectl >= 1.31)
echo '{"securityContext":{"runAsUser":65534}}' > debug-nonroot.json
kubectl debug -it <pod-name> -n apollo-airlines-apps --image=busybox:1.37.0 --target=<container> --profile=restricted --custom=debug-nonroot.json -- sh

# Trivy local container image CVE scan (mirrors CI gate) & illustrative Cosign check
trivy image --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 apollo11/booking:latest
# cosign verify --certificate-identity-regexp=... --certificate-oidc-issuer=https://token.actions.githubusercontent.com ghcr.io/darshan-raul/apollo11/stage5/booking@sha256:...

# Apollo companion CLI (available on Apollo11 main / commit 6cf135f+; optional)
# apollo doctor && apollo status && apollo cluster up && apollo stage up 5

# Stage 10 Optional Lab: CloudNativePG (namespace: apollo-data-lab)
kubectl get cluster,pods -n apollo-data-lab
kubectl describe cluster booking-lab -n apollo-data-lab
kubectl exec -n apollo-data-lab booking-lab-1 -c postgres -- psql -U postgres -c 'SELECT client_addr, state, sync_state FROM pg_stat_replication;'
# If kubectl-cnpg plugin is installed: kubectl cnpg status booking-lab -n apollo-data-lab

# Stage 10 Optional Lab: Falco (namespace: falco)
kubectl -n falco logs -l app.kubernetes.io/name=falco -c falco --tail=50
kubectl -n falco exec ds/falco -c falco -- falco --validate /etc/falco/rules.d/apollo.yaml
# metrics: see labs/falco.md (requires --set metrics.enabled=true; sleep before curl)

# Standalone operate labs (throwaway apollo11-<lab> kind clusters): docs/operate/
kubectl auth whoami                                   # kind admin = group kubeadm:cluster-admins (not system:masters) on k8s >= 1.29
kubectl label --dry-run=server --overwrite ns <ns> pod-security.kubernetes.io/enforce=restricted   # list PSA violators, change nothing
cosign verify --key cosign.pub <image>@sha256:<digest>                        # key-based
cosign verify --certificate-identity-regexp '<repo workflow regex>' --certificate-oidc-issuer https://token.actions.githubusercontent.com <image>@sha256:<digest>  # keyless
velero restore create --from-backup <b> --namespace-mappings old:new --wait   # rehearse into a clean namespace

# Stage 9 / EKS Reference (planned / prototype — illustrative)
# velero backup get && velero backup describe <backup> --details
# kubectl get clusterissuer,certificate,certificaterequest -A
# terraform -chdir=stages/eks/terraform init -backend=false && terraform -chdir=stages/eks/terraform validate   # expected to FAIL today: Reference to undeclared module (eks.md defect 6)
# aws ec2 describe-nat-gateways --filter Name=state,Values=available
# aws elbv2 describe-load-balancers && aws ec2 describe-volumes --filters Name=status,Values=available
```
Full tasks (standalone, Unverified): [RBAC and PSA](./operate/rbac-and-psa.md), [NetworkPolicy with Calico](./operate/network-policy-calico.md), [Secrets, Vault and ESO](./operate/secrets-vault-eso.md), [Kyverno and Cosign](./operate/kyverno-and-cosign.md), [Terraform locally](./operate/terraform-local.md), [Velero backup and restore](./operate/velero-backup-restore.md), [EKS basics](./operate/eks-basics.md).

---

## 🐳 11. Docker & Docker Compose (Launchpad)

```bash
# Build and launch Apollo Airlines in background
docker compose up --build -d

# Inspect running container status and health
docker compose ps

# Follow container logs
docker compose logs -f booking

# Inspect the bridge network and container IPs
docker network inspect launchpad_apollo-airlines

# Stop containers without removing persistent named volumes
docker compose down

# Stop containers and DESTROY all persistent volumes
docker compose down -v

# Rebuild and replace ONE service (no dependency restarts)
docker compose up -d --build --no-deps --wait booking
# Re-read .env / compose changes (restart does NOT)
docker compose up -d
# See the resolved config (prints secrets!)
docker compose config booking
# Shell in a container that will not start
docker compose run --rm --no-deps --entrypoint sh booking
# Why is it unhealthy / restarting?
docker inspect -f '{{json .State}}' launchpad-booking-1 | jq '{Status,ExitCode,OOMKilled,RestartCount,Health: .Health.Log[-1]}'
docker events --since 10m --filter label=com.docker.compose.service=identity
# Who holds a port?
docker ps --filter publish=8081
ss -ltnp 'sport = :8081'                 # Linux
lsof -nP -iTCP:8081 -sTCP:LISTEN         # macOS
# Images, registry, disk
docker image ls; docker history launchpad-booking
docker tag launchpad-booking localhost:5001/apollo/booking:0.1.0 && docker push localhost:5001/apollo/booking:0.1.0
docker system df; docker image prune; docker builder prune
# NEVER during the course: docker system prune -a --volumes  (deletes DB volumes)
```
Full tasks: [Operate Docker and Compose](./operate/docker-and-compose.md).

---

## 🔬 12. Node Runtime (`crictl`) & Stage One-Liners

```bash
# Container runtime view inside a kind node (crictl talks to containerd.sock)
docker exec apollo11-worker crictl pods
docker exec apollo11-worker crictl ps -a --name <container>
docker exec apollo11-worker crictl images | grep apollo11
docker exec apollo11-worker crictl logs <container-id>
docker exec apollo11-worker crictl inspect <container-id> | jq '.status.exitCode'

# Which component produced these events? (From column)
kubectl describe pod <pod> | sed -n '/^Events:/,$p'

# EndpointSlice readiness per address
kubectl get endpointslice -n <ns> -l kubernetes.io/service-name=<svc> \
  -o jsonpath='{range .items[*].endpoints[*]}{.addresses[0]} ready={.conditions.ready}{"\n"}{end}'

# Voluntary eviction through the Eviction API (respects PDBs)
kubectl create --raw "/api/v1/namespaces/<ns>/pods/<pod>/eviction" -f - <<JSON
{"apiVersion":"policy/v1","kind":"Eviction","metadata":{"name":"<pod>","namespace":"<ns>"}}
JSON

# Redis cache inspection
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli keys 'search:*'
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli ttl "search:BOM:SIN:$(date -u +%F)"

# Helm: fail loudly and roll back automatically
helm upgrade <rel> <chart> -f values.yaml --rollback-on-failure --timeout 60s   # --atomic in Helm 3

# Render without touching the cluster
helm template <rel> <chart> -f values.yaml | grep -E 'replicas|image:'
kubectl kustomize <overlay-dir>

# Cordon / uncordon to test volume-node pinning
kubectl cordon <node>; kubectl uncordon <node>

# Gateway API conditions
kubectl get httproute <name> -n <ns> -o jsonpath='{range .status.parents[0].conditions[*]}{.type}={.status}({.reason}) {end}{"\n"}'
```
