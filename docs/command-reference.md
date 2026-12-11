---
title: "The Apollo11 Kubernetes Command Reference"
description: "A practical, task-oriented command cheat sheet for kubectl, kind, helm, and docker compose grounded in Apollo Airlines workflows."
sidebar_label: "Command Reference"
---

# The Apollo11 Kubernetes Command Reference

Commands grouped by task across all stages. Namespaces: `apollo-airlines` (Stage 1), `apollo-airlines-apps` / `apollo-airlines-ui` (Stage 2+), `apollo-observability` (Stage 6+), `argocd` (Stage 5/7 GitOps). Sections 2–4 use the Stage 2+ namespace `apollo-airlines-apps`; on Stage 1 replace it with `apollo-airlines` (and `identity-db-0` with `deploy/identity-db`, since Stage 1 databases are Deployments).

---

## 🏗️ 1. Cluster, Nodes & Container Runtime (`kind`, `kubectl`, `crictl`)

### Managing Local Clusters
See [Operate kind clusters](./operate/kind-operations.md).
```bash
# Create the 3-node Apollo11 cluster with port mappings
kind create cluster --config stages/ignition/kind-config.yaml
# Choose the Kubernetes version explicitly (node image built for your kind release)
kind create cluster --config stages/ignition/kind-config.yaml --image kindest/node:<version>

# List running kind clusters and a cluster's node containers
kind get clusters
kind get nodes --name apollo11

# Which Kubernetes version is running? (Server Version, and the node image)
kubectl version
docker inspect apollo11-control-plane --format '{{.Config.Image}}'

# Load a locally built Docker image into every node (rebuilding on the host does not update nodes; use `--nodes` to choose)
kind load docker-image apollo11/booking:latest --name apollo11
kind load docker-image apollo11/booking:latest --name apollo11-dev   # single-node cluster
docker exec apollo11-worker crictl images | grep apollo11            # confirm it reached a node

# Restore a lost kind-apollo11 context (or write a separate file), or collect node/kubelet/containerd logs when nodes stay NotReady or API is down
kind export kubeconfig --name apollo11
kind get kubeconfig --name apollo11 > ~/.kube/apollo11.yaml
kind export logs ./kind-logs --name apollo11

# Delete the kind cluster completely (also the only way to "upgrade": delete, change image, recreate)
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
# Inside k9s (v0.51):  :pods :deploy :rs :svc :endpointslices :cm :secrets :sa :events :ctx :pf  :xray deploy <ns>
#   / filter (/-l app=booking label, /-f fuzzy)   d describe   y YAML   l logs   p previous logs   Shift-J owner
#   u UsedBy (cm/secret/sa/pvc)   x decode Secret   z ReplicaSets (on a Deployment)   Shift-F port-forward   Ctrl-R refresh   ? help
#   Mutating (hidden with --readonly):  s scale (deploy) / shell (pod)   r restart   i set image   e edit   Ctrl-D delete   Ctrl-K kill pod

# Headlamp desktop app reads ~/.kube/config and never changes current-context
flatpak run io.kinvolk.Headlamp          # or: brew install --cask headlamp / winget install headlamp
# Headlamp in-cluster (pinned chart), then sign in with a short-lived token
helm install headlamp headlamp/headlamp --repo https://kubernetes-sigs.github.io/headlamp/ --version 0.46.0 -n kube-system
kubectl -n kube-system create token headlamp --duration=1h
kubectl -n kube-system port-forward svc/headlamp 18080:80
helm uninstall headlamp -n kube-system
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

# Stop new Pods landing on a node (running Pods stay)
kubectl cordon apollo11-worker

# Preview a drain: cordon + evictions sent as server-side dry-run (PDB checks run, nothing changes)
kubectl drain apollo11-worker --ignore-daemonsets --delete-emptydir-data --dry-run=server

# Safely drain a node for maintenance (evicts pods respecting PDBs; gives up after 3 min, node stays cordoned)
kubectl drain apollo11-worker --ignore-daemonsets --delete-emptydir-data --timeout=180s
# Never for routine maintenance: --disable-eviction (deletes Pods, bypasses every PDB)

# Mark a node schedulable again after maintenance
kubectl uncordon apollo11-worker

# PDB budget at a glance, and the four status numbers
kubectl get pdb -A
kubectl get pdb booking-pdb -n apollo-airlines-apps \
  -o jsonpath='{.status.expectedPods} expected, {.status.currentHealthy} healthy, {.status.desiredHealthy} desired, {.status.disruptionsAllowed} allowed{"\n"}'

# Who got preempted
kubectl get events -A --field-selector reason=Preempted
```
Full tasks: [Operate drains, disruptions and probe failures](./operate/drains-and-disruptions.md).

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

# Discover types and fields from your cluster's own schema
kubectl api-resources --namespaced=true
kubectl explain deployment.spec.strategy.rollingUpdate

# Events for one object, or only warnings (sorted, newest last)
kubectl events --for deploy/booking -n apollo-airlines-apps
kubectl events --types=Warning -n apollo-airlines-apps

# Block until a condition holds (scripts)
kubectl wait --for=condition=Available deployment --all -n apollo-airlines-apps --timeout=120s

# Identity and permissions
kubectl auth whoami
kubectl auth can-i get pods --as=system:serviceaccount:apollo-airlines-apps:booking -n apollo-airlines-apps
```

---

## 🔄 3. Deploying, Updating & Rollbacks

See [kubectl from a blank terminal](./operate/kubectl-from-blank.md).

```bash
# Apply a declarative manifest or directory
kubectl apply -f stages/stage1/k8s/apps/booking/booking-dep.yaml
kubectl apply -k stages/stage5/overlays/dev/

# Preview changes: what would change (exit 1 = differences), then what the API server would accept
kubectl diff -f stages/stage1/k8s/apps/booking/booking-dep.yaml
kubectl apply --dry-run=server -f stages/stage1/k8s/apps/booking/booking-dep.yaml
# (--dry-run=client only parses locally; it does not contact the API server)

# Update a container image imperatively (tag is illustrative: Apollo builds :latest locally)
kubectl set image deployment/booking booking=apollo11/booking:<tag> -n apollo-airlines-apps

# Monitor rollout progression until completion
kubectl rollout status deployment/booking -n apollo-airlines-apps

# View deployment revision history
kubectl rollout history deployment/booking -n apollo-airlines-apps

# Undo a failed rollout (rollback to previous stable revision)
kubectl rollout undo deployment/booking -n apollo-airlines-apps

# Record why, inspect a revision, roll back to a chosen one
kubectl annotate deployment/booking kubernetes.io/change-cause="<why>" --overwrite -n apollo-airlines-apps
kubectl rollout history deployment/booking --revision=<n> -n apollo-airlines-apps
kubectl rollout undo deployment/booking --to-revision=<n> -n apollo-airlines-apps
# Batch several template edits into one rollout
kubectl rollout pause deployment/booking -n apollo-airlines-apps   # ...edits...   kubectl rollout resume ...

# Edit and patch live objects (record the same change in Git afterwards)
kubectl edit deployment/booking -n apollo-airlines-apps
kubectl patch svc booking -n apollo-airlines-apps --type merge -p '{"spec":{"selector":{"app":"booking"}}}'   # maps
kubectl patch deploy booking -n apollo-airlines-apps -p '{"spec":{"template":{"spec":{"containers":[{"name":"booking","env":[{"name":"X","value":"1"}]}]}}}}'  # strategic (default): lists merge by name
kubectl patch deploy booking -n apollo-airlines-apps --type json -p '[{"op":"replace","path":"/spec/replicas","value":3}]'
# Which tool owns which field (server-side apply)
kubectl get deploy booking -n apollo-airlines-apps --show-managed-fields -o yaml | head -n 40
# Author a Secret without hand-encoding base64
kubectl create secret generic demo --from-literal=KEY=value --dry-run=client -o yaml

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

# Ephemeral debug container sharing the app container's processes (image without a shell)
kubectl debug -it <pod> -n apollo-airlines-apps --image=busybox:1.36.1 --target=<container> -- sh
# Copy of a crashing Pod with a shell instead of the app
kubectl debug <pod> -n apollo-airlines-apps -it --copy-to=<pod>-debug --container=<container> -- sh
# Node shell (host filesystem under /host); delete the node-debugger Pod afterwards
kubectl debug node/apollo11-worker -it --image=busybox:1.36.1

# Forward a local port directly to a private cluster Pod
kubectl port-forward pod/booking-xxx 18082:8082 -n apollo-airlines-apps

# Forward a local port to a Service or Gateway
kubectl port-forward svc/grafana 3000:3000 -n apollo-observability

# Copy files out, debug a copy of a Pod, debug a node, read events
kubectl cp <pod>:/path ./local-file
kubectl debug <pod> -it --copy-to=<pod>-debug --container=<c> -- sh
kubectl debug node/<node> -it --image=busybox:1.36.1      # node root fs at /host
kubectl events --for pod/<pod> ; kubectl events --types=Warning

# Stage 1 hidden-fault practice (create the script first: Debug broken workloads, Task 1)
bash learner-work/stage1/work/fault-deck.sh inject|hint|answer|verify|reset
```
Full tasks: [Debug broken workloads](./operate/debugging-workloads.md), [k9s and Headlamp](./operate/k9s-and-headlamp.md).

---

## 🌐 5. Networking & Gateway API

See [Operate the edge: Ingress and Gateway](./operate/ingress-and-gateway.md) and [LoadBalancers, DNS and Services](./operate/load-balancer-dns-and-services.md).

```bash
# List all Services with their ClusterIPs and NodePorts
kubectl get svc -A

# Inspect auto-generated EndpointSlices tracking Pods (the older Endpoints API is deprecated)
kubectl get endpointslices -n apollo-airlines-apps
kubectl get endpointslice -n apollo-airlines-apps -l kubernetes.io/service-name=booking -o wide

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

# Inspect TLS certificate SANs & expiry from a Secret (apollo-tls-secret in Stages 2–4, apollo-edge-tls in Stages 5–7)
TLS_SECRET=apollo-edge-tls
kubectl get secret "$TLS_SECRET" -n apollo-airlines-apps -o jsonpath='{.data.tls\.crt}' | base64 -d | openssl x509 -noout -subject -dates -ext subjectAltName

# What certificate does the Gateway actually present for a hostname (SNI)?
openssl s_client -connect "$GW:443" -servername identity.apollo.local </dev/null 2>/dev/null | openssl x509 -noout -subject -enddate -ext subjectAltName

# Debug Pods: test from the right namespace / from inside an app Pod
kubectl run netshoot --rm -it -n apollo-airlines-ui --image=nicolaka/netshoot:v0.13 --restart=Never -- bash
kubectl debug -it deploy/booking -n apollo-airlines-apps --image=nicolaka/netshoot:v0.13 --target=booking -- bash

# CoreDNS health, config, and recovery after an outage drill
kubectl get endpointslice -n kube-system -l kubernetes.io/service-name=kube-dns
kubectl get cm coredns -n kube-system -o jsonpath='{.data.Corefile}'
kubectl logs -n kube-system -l k8s-app=kube-dns --tail=30
kubectl -n kube-system scale deploy coredns --replicas=2

# Gateway listener & HTTPRoute status (attachedRoutes + conditions per listener/parent)
kubectl get gateway apollo-gateway -n apollo-airlines-apps \
  -o jsonpath='{range .status.listeners[*]}{.name}: attachedRoutes={.attachedRoutes} {range .conditions[*]}{.type}={.status} {end}{"\n"}{end}'
kubectl get httproute <name> -n <ns> \
  -o jsonpath='{range .status.parents[*].conditions[*]}{.type}={.status} {.reason}{"\n"}{end}'

# Envoy data plane: find the proxy by label, read its access-log response flags
ENVOY_DEPLOY=$(kubectl get deploy -n envoy-gateway-system -l gateway.envoyproxy.io/owning-gateway-name=apollo-gateway -o jsonpath='{.items[0].metadata.name}')
kubectl logs deploy/$ENVOY_DEPLOY -n envoy-gateway-system -c envoy --tail=20 | grep '^{' | jq -c '{host: .[":authority"], code: .response_code, flags: .response_flags, upstream: .upstream_host}'

# Envoy live config: egctl (unverified), or the admin API via port-forward (/config_dump or /clusters)
egctl config envoy-proxy route -n envoy-gateway-system <envoy-pod>
kubectl port-forward -n envoy-gateway-system deploy/$ENVOY_DEPLOY 19000:19000   # then: curl -s localhost:19000/clusters or /config_dump

# MetalLB: which IP and which node announces it
kubectl get events -n <svc-namespace> --field-selector involvedObject.name=<svc>   # IPAllocated, nodeAssigned

# Preview edge changes before applying
kubectl diff -f <route-or-pool>.yaml
kubectl apply --dry-run=server -f <route-or-pool>.yaml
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
kubectl exec -n apollo-airlines-apps identity-db-0 -- pg_dump -U postgres -d identity > /tmp/identity.sql
kubectl exec -n apollo-airlines-apps identity-db-0 -- psql -U postgres -c 'CREATE DATABASE identity_restore_test;'
kubectl exec -i -n apollo-airlines-apps identity-db-0 -- psql -U postgres -d identity_restore_test -v ON_ERROR_STOP=1 -q < /tmp/identity.sql
kubectl exec -n apollo-airlines-apps identity-db-0 -- psql -U postgres -d identity_restore_test -tAc 'SELECT count(*) FROM users;'   # 2
kubectl exec -n apollo-airlines-apps identity-db-0 -- psql -U postgres -c 'DROP DATABASE identity_restore_test;'

# Custom-format dump (restore with pg_restore --clean --if-exists)
kubectl exec -n apollo-airlines-apps booking-db-0 -- pg_dump -U postgres -Fc -d booking > booking-$(date +%F).dump

# Restoring a LOST live database (drop + recreate first, because init.sql pre-creates tables):
# see docs/operate/postgres-and-pvcs.md, Task 3

# PV -> claim -> node -> reclaim policy at a glance
kubectl get pv -o custom-columns=NAME:.metadata.name,CLAIM:.spec.claimRef.name,NODE:.spec.nodeAffinity.required.nodeSelectorTerms[0].matchExpressions[0].values[0],RECLAIM:.spec.persistentVolumeReclaimPolicy

# Safe PVC deletion: scale down, wait for the Pod to go, then delete the claim
kubectl scale sts/<db> -n apollo-airlines-apps --replicas=0
kubectl wait --for=delete pod/<db>-0 -n apollo-airlines-apps --timeout=90s
kubectl delete pvc pg-data-<db>-0 -n apollo-airlines-apps

# Can this class be resized? (kind "standard": false)
kubectl get sc standard -o jsonpath='{.allowVolumeExpansion}{"\n"}'

# Postgres health
kubectl exec -n apollo-airlines-apps booking-db-0 -- pg_isready -U postgres
kubectl exec -n apollo-airlines-apps booking-db-0 -- psql -U postgres -tAc "SELECT count(*), current_setting('max_connections') FROM pg_stat_activity;"
kubectl exec -n apollo-airlines-apps booking-db-0 -- psql -U postgres -tAc "SELECT pg_size_pretty(pg_database_size('booking'));"

# pg-backup CronJob: status, on-demand manual run, pause/resume
kubectl get cronjob pg-backup -n apollo-airlines-apps
kubectl create job --from=cronjob/pg-backup pg-backup-now -n apollo-airlines-apps
kubectl patch cronjob pg-backup -n apollo-airlines-apps -p '{"spec":{"suspend":true}}'    # false to resume

# Redis persistence status (Stage 3+)
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli INFO persistence
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli INFO persistence | grep -E 'aof_enabled|aof_last_write_status'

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
# Envoy Gateway/MetalLB bundles, both namespaces and apollo-edge-tls must already exist: run apply.sh once);
# --wait fails the release if Pods never become Ready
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

# Third-party charts: find, inspect, pin
helm repo add <name> <url> && helm repo update
helm search repo <name>/<chart> --versions | head
helm show values <name>/<chart> --version <v> > defaults.yaml
helm pull <name>/<chart> --version <v> --untar -d /tmp/charts
helm show chart oci://<registry>/<path>/<chart> --version <v>      # OCI: no repo add

# Release state (Helm 4: no `helm list -a`; filter by status)
helm status apollo11 -n apollo-airlines-apps
helm list -n apollo-airlines-apps --pending      # also --failed, --deployed, --superseded
helm get values apollo11 -n apollo-airlines-apps --all            # computed values
helm get values apollo11 -n apollo-airlines-apps --revision 1     # values of an older revision

# Preview an upgrade as a diff against the live cluster
helm get values apollo11 -n apollo-airlines-apps -o yaml > /tmp/current.yaml
helm template apollo11 stages/stage5/helm/apollo11 -n apollo-airlines-apps -f /tmp/current.yaml \
  --set <key>=<value> | kubectl diff -n apollo-airlines-apps -f -
helm upgrade apollo11 stages/stage5/helm/apollo11 -n apollo-airlines-apps --reuse-values --set <key>=<value> --dry-run=server

# Drift: live objects vs what the release applied
helm get manifest apollo11 -n apollo-airlines-apps | kubectl diff -f -

# Gate and auto-revert (Helm 4 name; --atomic in Helm 3)
helm upgrade apollo11 stages/stage5/helm/apollo11 -n apollo-airlines-apps --reuse-values \
  --set <key>=<value> --rollback-on-failure --timeout 5m

# Take back a field after a manual kubectl change (Helm 4 server-side apply conflict)
helm upgrade apollo11 stages/stage5/helm/apollo11 -n apollo-airlines-apps --reuse-values --force-conflicts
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

# apply -k never deletes objects removed from the overlay; prune explicitly
kubectl apply -k <overlay> --prune -l <label-unique-to-this-overlay>
KUBECTL_APPLYSET=true kubectl apply -k <overlay> -n <ns> --prune --applyset=<name>

# Which Kustomize version renders this?
kubectl version --client      # "Kustomize Version: v5.8.1" (embedded)
```
Full tasks: [Operate Kustomize](./operate/kustomize.md).

### Argo CD (GitOps)
See [Operate Argo CD](./operate/argocd.md).
```bash
# Port-forward Argo CD UI (https://localhost:8080) & fetch initial admin password
kubectl port-forward svc/argocd-server -n argocd 8080:443 &
ARGOCD_PW=$(kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath='{.data.password}' | base64 -d)

# Authenticate the argocd CLI over port-forward (keep --grpc-web on every call)
argocd login localhost:8080 --username admin --password "$ARGOCD_PW" --insecure --grpc-web
argocd version --grpc-web                                   # client and server versions

# Inspect Applications: Sync and Health, parameters, last operation
kubectl get application,appproject -n argocd
argocd app list --grpc-web
argocd app get apollo11-prod --grpc-web
argocd app get apollo11-prod --show-params --grpc-web       # values files + Helm parameter overrides
argocd app get apollo11-prod --refresh --grpc-web           # re-check Git now (--hard-refresh also re-renders instead of waiting for the 3-min poll)

# Review and approve a prod change
argocd app diff apollo11-prod --grpc-web
argocd app sync apollo11-prod --dry-run --grpc-web
argocd app sync apollo11-prod --grpc-web
argocd app wait apollo11-prod --health --sync --timeout 600 --grpc-web

# Pause / resume self-heal or auto-sync (edits the live Application, not Git)
argocd app set apollo11-dev --self-heal=false --grpc-web
argocd app set apollo11-dev --sync-policy none --grpc-web
argocd app set apollo11-dev -p image.tag=<tag> --grpc-web   # image tag is an Application Helm parameter (overrides values files)
kubectl apply -f stages/stage5/argocd/applications/dev.yaml # restore Git's definition

# History and rollback (refused on auto-sync apps: "rollback cannot be initiated when auto-sync is enabled")
argocd app history apollo11-prod --grpc-web
argocd app rollback apollo11-prod 1 --grpc-web

# Delete an Application (cascades by default; --cascade=false orphans workloads)
argocd app delete apollo11-dev --grpc-web
```
Full tasks: [Operate Argo CD](./operate/argocd.md).

### GitHub Actions (CI)
```bash
gh run list --workflow=main.yml --limit 5 -R darshan-raul/Apollo11
gh run view <run-id> --log-failed -R darshan-raul/Apollo11   # only failing steps
gh run watch <run-id>                                        # follow a run (your fork)
gh run rerun <run-id> --failed                               # rerun failed jobs
gh workflow run main.yml --ref main                          # workflow_dispatch
bash test/ci.sh                                              # local equivalent of the lint job (needs Helm 4)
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

# Rule health (a rule with health "err" shows lastError) and series cardinality
curl -s localhost:19090/api/v1/rules | jq -r '.data.groups[].rules[] | "\(.name) \(.health) \(.lastError // "")"'
curl -s localhost:19090/api/v1/status/tsdb | jq '{head: .data.headStats.numSeries, top: .data.seriesCountByMetricName[:5]}'

# Validate and unit-test Prometheus rules offline with promtool (extract .spec from the PrometheusRule first)
kubectl get prometheusrule apollo-services -n apollo-observability -o json \
  | jq '{groups: .spec.groups}' > /tmp/rules.yaml
promtool check rules /tmp/rules.yaml
# The test file loads rules.yaml relative to itself, so render or extract rules.yaml beside a copy of it
helm template apollo11 stages/stage6/helm/apollo11 --show-only templates/observability/prometheus/rules.yaml | yq '{"groups": .spec.groups}' > /tmp/rules.yaml
cp test/stage6_slo_rules_test.yaml /tmp/stage6_slo_rules_test.yaml
promtool test rules /tmp/stage6_slo_rules_test.yaml

# Prometheus version, config-reload state, TSDB head stats
curl -s localhost:19090/api/v1/status/buildinfo | jq -r .data.version
curl -s localhost:19090/metrics | grep prometheus_config_last_reload_successful   # Prometheus does not scrape itself
curl -s localhost:19090/api/v1/status/tsdb | jq '.data.headStats'

# Alertmanager API & webhook receiver inspection
curl -s localhost:19093/api/v2/status | jq '.cluster.status'
curl -s localhost:19093/api/v2/status | jq -r '.config.original'      # config actually loaded
curl -s localhost:19093/api/v2/alerts | jq '.[] | {name: .labels.alertname, state: .status.state}'
curl -s localhost:19093/api/v2/silences | jq '.[] | {id, state: .status.state, matchers}'
curl -s localhost:18090/ | jq '.[0]'

# amtool ships in the Alertmanager image (not in mise.toml): no local install needed
AMT() { kubectl -n apollo-observability exec -i deploy/alertmanager -- amtool --alertmanager.url=http://127.0.0.1:9093 "$@"; }
AMT alert query
AMT silence add alertname=<name> --duration=30m --author=<you> --comment="<why>"
AMT silence query; AMT silence expire <ID>
kubectl -n apollo-observability exec -i deploy/alertmanager -- sh -c 'cat > /data/candidate.yml' < /tmp/alertmanager.yml
kubectl -n apollo-observability exec deploy/alertmanager -- amtool check-config /data/candidate.yml
kubectl -n apollo-observability exec deploy/alertmanager -- amtool config routes test --config.file=/data/candidate.yml severity=critical alertname=X

# Alertmanager has no config-reloader: after the ConfigMap changes (kubelet sync ~1 min), reload it
curl -sX POST localhost:19093/-/reload && echo reloaded
# Or from inside the Pod:
kubectl exec -n apollo-observability deploy/alertmanager -- wget -qO- --post-data= http://127.0.0.1:9093/-/reload

# Grafana API (admin / apollo-admin): health, datasources, dashboards
curl -s localhost:13000/api/health
curl -su admin:apollo-admin localhost:13000/api/datasources | jq -r '.[] | "\(.uid) \(.type) \(.url)"'
curl -su admin:apollo-admin 'localhost:13000/api/search?type=dash-db' | jq -r '.[] | "\(.uid)\t\(.title)"'

# Loki HTTP API (stream label is service="booking", JSON log field is "message")
curl -sG localhost:13100/loki/api/v1/label/service/values | jq '.data'
curl -sG localhost:13100/loki/api/v1/query_range \
  --data-urlencode 'query={namespace="apollo-airlines-apps", service="booking"} | json | level="ERROR"' \
  --data-urlencode 'limit=10' | jq '.data.result[].values[]'

# Loki: JSON lines only (skip [GIN] access lines); JSON field "service" becomes service_extracted
curl -sG localhost:13100/loki/api/v1/query_range \
  --data-urlencode 'query={namespace="apollo-airlines-apps"} != "[GIN]" | json | __error__="" | level=~"WARN|ERROR"' | jq '.data.result[].values[]'
curl -sG localhost:13100/loki/api/v1/query \
  --data-urlencode 'query=sum by (service) (count_over_time({namespace="apollo-airlines-apps"}[5m]))' | jq '.data.result'
curl -s localhost:13100/ready

# Tempo: TraceQL needs a scope (resource./span.) or a leading dot
curl -sG localhost:13200/api/search --data-urlencode 'q={ resource.service.name="booking" && kind = server && status = error }' | jq '.traces[:3]'
curl -s localhost:13200/api/search/tags | jq '.tagNames'
curl -s localhost:13200/api/traces/<trace_id> | jq '.batches | length'
curl -s localhost:13200/ready

# Alloy and OTel Collector
kubectl logs -n apollo-observability ds/alloy --tail=40
kubectl logs -n apollo-observability -l app.kubernetes.io/name=alloy --tail=40 --prefix
kubectl -n apollo-observability port-forward ds/alloy 12345:12345        # component graph UI
kubectl logs -n apollo-observability ds/otel-collector --tail=40
kubectl logs -n apollo-observability -l app.kubernetes.io/name=otel-collector --tail=40 --prefix
kubectl -n apollo-observability port-forward ds/otel-collector 13133:13133 # health_check
# Collector self-metrics (exporter sent vs failed spans)
kubectl -n apollo-observability port-forward <otel-collector-pod> 18888:8888 && \
  curl -s localhost:18888/metrics | grep -E 'otelcol_(receiver_accepted|exporter_sent|exporter_send_failed)_spans'   # unverified on 0.99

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
kubectl top nodes                                             # % of allocatable, not of requests
kubectl top pods -n apollo-airlines-apps --sort-by=cpu
kubectl top pods -n apollo-airlines-apps -l app=search --containers

# Inspect Horizontal Pod Autoscaler (HPA): columns, conditions + reasons, rescale events
kubectl get hpa -A
kubectl describe hpa search-hpa -n apollo-airlines-apps       # read through Events, do not cut at Events:
kubectl get hpa search-hpa -n apollo-airlines-apps -o yaml | grep -A 20 status:
kubectl describe hpa search-hpa -n apollo-airlines-apps | sed -n '/Conditions:/,$p'
kubectl get hpa search-hpa -n apollo-airlines-apps \
  -o jsonpath='{range .status.conditions[*]}{.type}={.status} {.reason}{"\n"}{end}'
kubectl get events -n apollo-airlines-apps --sort-by=.lastTimestamp \
  --field-selector involvedObject.kind=HorizontalPodAutoscaler,involvedObject.name=search-hpa

# Preview an HPA change from values before applying it
helm template apollo11 stages/stage7/helm/apollo11 -f stages/stage7/helm/apollo11/values-dev.yaml \
  --namespace apollo-airlines-apps --show-only templates/autoscaling/search-hpa.yaml | kubectl diff -f -

# Inspect Vertical Pod Autoscaler (VPA) components & recommendations
kubectl get deploy,pods -n kube-system | grep vpa
kubectl get vpa -A -o yaml
kubectl get vpa search-vpa -n apollo-airlines-apps     # columns MODE / CPU / MEM / PROVIDED
kubectl get vpa search-vpa -n apollo-airlines-apps \
  -o jsonpath='{range .status.recommendation.containerRecommendations[*]}{.containerName}: target={.target} lower={.lowerBound} upper={.upperBound}{"\n"}{end}'

# Stage 7 blind drills (post-pin script)
bash stages/stage7/scripts/fault-drill.sh --list

# Query the raw Metrics API endpoint
kubectl get --raw /apis/metrics.k8s.io/v1beta1/namespaces/apollo-airlines-apps/pods

# Redis operational inspection (avoid FLUSHALL/FLUSHDB: shares notifications:queue!)
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli PING
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli INFO stats | grep -E 'keyspace_hits|keyspace_misses|evicted_keys'
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli INFO memory | grep -E 'used_memory_human|maxmemory_human'
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli SCAN 0 MATCH 'search:*' COUNT 50
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli LLEN notifications:queue

# k6 load testing (Linux MetalLB vs. Docker Desktop port-forward without 127.0.0.1 IP SAN)
k6 inspect stages/stage7/k6/search.js | jq '.scenarios, .thresholds'     # scenarios, executors, thresholds without running
# search.js defaults to https://search.apollo.local; without the edge cert trusted, port-forward and use plain HTTP
kubectl port-forward -n apollo-airlines-apps svc/search 18083:8083 &
BASE_URL=http://localhost:18083 EXPECT_CACHE=on k6 run --summary-export=/tmp/k6-baseline.json stages/stage7/k6/search.js
# exit 0 pass | 99 threshold crossed | 107 script/setup error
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

# Stage 10 Optional Lab: CloudNativePG (namespace: apollo-data-lab; run from stages/stage10/missions/cloudnativepg)
export KUBECONFIG="$PWD/.kubeconfig"            # the mission uses a private kubeconfig
kubectl get cluster,pods -n apollo-data-lab -L cnpg.io/instanceRole
kubectl describe cluster booking-lab -n apollo-data-lab
PRIMARY=$(kubectl -n apollo-data-lab get cluster booking-lab -o jsonpath='{.status.currentPrimary}')   # changes after failover
kubectl exec -n apollo-data-lab "$PRIMARY" -c postgres -- psql -U postgres -c 'SELECT application_name, client_addr, state, sync_state FROM pg_stat_replication;'
# kubectl-cnpg plugin (install: see labs/cloudnativepg "Install the cnpg plugin")
kubectl cnpg status booking-lab -n apollo-data-lab
kubectl cnpg promote booking-lab <standby-pod> -n apollo-data-lab   # planned switchover

# Stage 10 Optional Lab: Falco (namespace: falco; mission cluster, KUBECONFIG=$PWD/.kubeconfig)
kubectl -n falco logs -l app.kubernetes.io/name=falco -c falco --tail=50
kubectl -n falco logs -l app.kubernetes.io/name=falco -c falco --since=5m | grep '"rule":"Apollo'
kubectl -n falco exec ds/falco -c falco -- falco --validate /etc/falco/rules.d/apollo.yaml
kubectl -n falco exec ds/falco -c falco -- falco --list=syscall | less
helm upgrade falco falco --repo https://falcosecurity.github.io/charts --version 9.2.1 -n falco -f values.yaml --wait
kubectl -n falco port-forward ds/falco 8765:8765 & curl -s localhost:8765/metrics | grep falcosecurity_   # needs --set metrics.enabled=true (not in the mission values; see labs/falco.md, sleep before curl; unverified)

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

Run from `stages/launchpad` (see [Operate Docker and Compose](./operate/docker-and-compose.md)).

```bash
# Render and validate the merged model (file + .env) before running anything
docker compose config --quiet && echo valid
docker compose config | yq '.services.search.environment'

# Build and launch Apollo Airlines in background
docker compose up --build -d

# Inspect running container status and health (--all includes stopped containers)
docker compose ps
docker compose ps --all

# Why is a service unhealthy? Read the healthcheck log
docker inspect --format '{{json .State.Health}}' "$(docker compose ps -q search)" | jq '{Status, FailingStreak, last: .Log[-1]}'

# Follow container logs; processes inside a service; run a command in it
docker compose logs -f --since 5m --timestamps booking
docker compose top search
docker compose exec search env

# Apply an edit to one service (restart does NOT re-read the file)
docker compose up -d search                  # config change: recreates only search
docker compose up -d --build booking         # code change: rebuild image, then recreate

# Optional services behind a profile (dozzle log viewer on :8085)
docker compose --profile tools up -d dozzle
docker compose --profile tools rm -sf dozzle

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
docker system df; docker compose down --rmi local
docker builder prune --filter until=72h; docker image prune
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

# Helm: fail loudly and roll back automatically (Helm 4; --atomic in Helm 3)
helm upgrade <rel> <chart> -f values.yaml --rollback-on-failure --timeout 60s

# Render without touching the cluster
helm template <rel> <chart> -f values.yaml | grep -E 'replicas|image:'
kubectl kustomize <overlay-dir>

# Cordon / uncordon to test volume-node pinning
kubectl cordon <node>; kubectl uncordon <node>

# Gateway API conditions
kubectl get httproute <name> -n <ns> -o jsonpath='{range .status.parents[0].conditions[*]}{.type}={.status}({.reason}) {end}{"\n"}'

# Diagnose a namespace stuck in Terminating (inspect conditions & remaining CRs before touching finalizers)
kubectl get ns <ns> -o jsonpath='{.status.conditions}{"\n"}'
kubectl api-resources --verbs=list --namespaced -o name | xargs -n 1 kubectl get --show-kind --ignore-not-found -n <ns>

# Control plane, etcd snapshots, and pre-upgrade deprecated API audit
docker exec <control-plane-node> kubeadm certs check-expiration
kubectl -n kube-system exec <etcd-pod> -- etcdctl --endpoints=https://127.0.0.1:2379 --cacert=/etc/kubernetes/pki/etcd/ca.crt --cert=/etc/kubernetes/pki/etcd/server.crt --key=/etc/kubernetes/pki/etcd/server.key snapshot save /var/lib/etcd/snapshot.db
kubectl -n kube-system exec <etcd-pod> -- etcdutl snapshot status /var/lib/etcd/snapshot.db --write-out=table
kubectl get --raw /metrics | grep '^apiserver_requested_deprecated_apis'
```
