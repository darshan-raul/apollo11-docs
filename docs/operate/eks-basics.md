---
title: "Operate: EKS basics (cost-guarded reference)"
description: "Conceptual-plus-commands reference for a minimal, billable EKS cluster: account guard, eksctl config with Pod Identity, EBS CSI storage, an NLB Service, ordered teardown and a tag-scoped residue audit."
---

# Operate: EKS basics (cost-guarded reference)

:::danger[Billable: real AWS resources, real money]
- Everything on this page creates resources that **bill by the hour** in your AWS account: the EKS control plane, EC2 nodes, a NAT gateway, an NLB, EBS volumes and public IPv4 addresses.
- The estimate for `us-east-1` is roughly **$0.30–0.40 per hour** while the cluster is up. Creation takes about 15–20 minutes, and so does deletion.
- A Kubernetes version in **extended support** costs about six times more per cluster hour. Use a version in standard support.
- Use a sandbox account you are allowed to spend in, set a budget alarm first, and finish the teardown in the same session.
- Nothing on this page has been run live for Apollo11, and it is **not** the planned Stage 9 lifecycle. Do **not** use `stages/eks/` scripts instead; they are a prototype with known defects ([EKS boundary](../eks)).
:::

:::caution[Unverified]
Commands follow the eksctl, AWS CLI and AWS Load Balancer Controller documentation for the pinned versions, but were not executed here. Check AWS's current documentation before running them.
:::

**You will be able to:**
- explain which AWS resources a minimal EKS cluster creates and which of them Kubernetes controllers create later;
- read an eksctl config that uses EKS Pod Identity for the EBS CSI driver and the AWS Load Balancer Controller;
- prove dynamic EBS provisioning and an NLB-backed Service, if you choose to spend the money;
- tear down in ownership order and audit residue by **tag**, not by name.

**Pinned tools:** AWS CLI v2, eksctl **0.210.0** or later, `kubectl` within one minor version of the cluster, Helm 3.17 or later, and AWS Load Balancer Controller chart **1.13.0**. If you only want the concepts, read the tasks without running them; every one has its expected output.

## Concepts first

| AWS piece | Who creates it | Kubernetes equivalent on kind | Bills? |
|---|---|---|---|
| VPC, subnets, NAT gateway | eksctl (CloudFormation) or Terraform | Docker bridge network | NAT: yes |
| EKS control plane | eksctl / Terraform | `kind` control-plane container | Yes |
| Managed node group (EC2) | eksctl / Terraform | `kind` worker containers | Yes |
| EBS volume | **EBS CSI driver**, when a PVC binds | `local-path` directory | Yes |
| NLB | **AWS Load Balancer Controller**, for a `LoadBalancer` Service | MetalLB address | Yes |

The last two rows are the teardown trap. They are created by controllers *inside* the cluster, so neither CloudFormation nor Terraform knows about them.

**Workload identity.** Pods need AWS permissions to create volumes and load balancers. EKS offers two mechanisms:

| | IRSA (IAM Roles for Service Accounts) | EKS Pod Identity |
|---|---|---|
| Trust | Per-cluster OIDC provider. The role trusts `sts:AssumeRoleWithWebIdentity` for a specific `system:serviceaccount:<ns>:<sa>` | The role trusts the service principal `pods.eks.amazonaws.com`. The binding is an EKS API association `(cluster, namespace, ServiceAccount) → role` |
| Pod side | ServiceAccount annotation `eks.amazonaws.com/role-arn` | No annotation. The `eks-pod-identity-agent` DaemonSet serves credentials on the node |
| Where it works | EKS, Fargate, and self-managed clusters with OIDC | EKS on EC2 nodes only (not Fargate) |
| Status | Supported, widely used | Supported, newer; simpler role reuse across clusters |

Neither is "legacy". This page uses Pod Identity because it needs no OIDC provider. The Pod Identity agent itself uses the **node** role's permissions; it does not get a Pod Identity association of its own.

## Task 1: guard the account and isolate kubeconfig

```bash
bash
mkdir -p ~/apollo11-labs/eks && cd ~/apollo11-labs/eks
export KUBECONFIG="$PWD/.kubeconfig"
export AWS_REGION=us-east-1
export APOLLO11_AWS_ACCOUNT=<your-sandbox-account-id>
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
[ "$ACCOUNT" = "$APOLLO11_AWS_ACCOUNT" ] && echo "account OK: $ACCOUNT" || { echo "WRONG ACCOUNT $ACCOUNT"; exit 1; }
aws eks describe-cluster-versions --query 'clusterVersions[?versionStatus==`STANDARD_SUPPORT`].clusterVersion' --output text
```

Expected output: `account OK: 1234...`, then a list of versions such as `1.34 1.33`. Pick one from this list for `version:` below. If `describe-cluster-versions` is unknown, your AWS CLI is too old.

Create a budget alarm in the console (Billing → Budgets) before continuing.

## Task 2: cluster config with Pod Identity

```bash
cat > cluster.yaml <<'EOF'
apiVersion: eksctl.io/v1alpha5
kind: ClusterConfig
metadata:
  name: apollo11-eks-lab
  region: us-east-1
  version: "1.34"                 # must be in STANDARD_SUPPORT (Task 1)
  tags:
    owner: apollo11-eks-lab       # every taggable resource gets this tag
iam:
  podIdentityAssociations:
    - namespace: kube-system
      serviceAccountName: aws-load-balancer-controller
      createServiceAccount: true
      wellKnownPolicies:
        awsLoadBalancerController: true
addons:
  - name: eks-pod-identity-agent
  - name: aws-ebs-csi-driver
    useDefaultPodIdentityAssociations: true
managedNodeGroups:
  - name: spot
    instanceTypes: ["t3.small", "t3a.small"]
    spot: true
    minSize: 2
    maxSize: 2
    desiredCapacity: 2
    volumeSize: 20
    tags:
      owner: apollo11-eks-lab
EOF
eksctl create cluster -f cluster.yaml --kubeconfig "$KUBECONFIG"
kubectl get nodes -o custom-columns=NAME:.metadata.name,ZONE:.metadata.labels.topology\\.kubernetes\\.io/zone
eksctl get podidentityassociation --cluster apollo11-eks-lab
kubectl get storageclass
```

Expected output (excerpt):

```text
[✔]  EKS cluster "apollo11-eks-lab" in "us-east-1" region is ready
NAME                           ZONE
ip-192-168-12-34.ec2.internal  us-east-1a
ip-192-168-56-78.ec2.internal  us-east-1b
NAMESPACE     SERVICE ACCOUNT NAME             IAM ROLE ARN
kube-system   aws-load-balancer-controller     arn:aws:iam::...:role/eksctl-...
kube-system   ebs-csi-controller-sa            arn:aws:iam::...:role/eksctl-...
NAME   PROVISIONER             RECLAIMPOLICY   VOLUMEBINDINGMODE      ...
gp2    kubernetes.io/aws-ebs   Delete          WaitForFirstConsumer   ...
```

There may be a legacy `gp2` StorageClass, but on recent versions it is **not marked default**, and it does not use the CSI driver. Create a CSI-backed default class:

```bash
cat > gp3.yaml <<'EOF'
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: ebs-gp3
  annotations: {storageclass.kubernetes.io/is-default-class: "true"}
provisioner: ebs.csi.aws.com
volumeBindingMode: WaitForFirstConsumer
reclaimPolicy: Delete
parameters: {type: gp3, encrypted: "true"}
EOF
kubectl apply -f gp3.yaml
```

## Task 3: a zonal EBS volume appears when a Pod needs it

```bash
kubectl create namespace eks-lab
kubectl -n eks-lab apply -f - <<'EOF'
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: data}
spec:
  accessModes: ["ReadWriteOnce"]
  resources: {requests: {storage: 1Gi}}
---
apiVersion: v1
kind: Pod
metadata: {name: writer}
spec:
  containers:
    - name: w
      image: busybox:1.37.0
      command: ["sh", "-c", "echo hello > /data/f; sleep 36000"]
      volumeMounts: [{name: d, mountPath: /data}]
  volumes: [{name: d, persistentVolumeClaim: {claimName: data}}]
EOF
kubectl -n eks-lab get pvc data -w      # Pending until the Pod schedules, then Bound
VOL=$(kubectl get pv $(kubectl -n eks-lab get pvc data -o jsonpath='{.spec.volumeName}') -o jsonpath='{.spec.csi.volumeHandle}')
aws ec2 describe-volumes --volume-ids "$VOL" --query 'Volumes[0].[AvailabilityZone,State,Size]' --output text
kubectl -n eks-lab get pod writer -o jsonpath='{.spec.nodeName}'; echo
```

Expected output: the PVC goes `Pending` → `Bound` only after the scheduler places `writer`. Then `us-east-1a  in-use  1`, in the same zone as `writer`'s node. That is `WaitForFirstConsumer` doing its job. It is placement, not replication.

## Task 4: an NLB-backed Service via the AWS Load Balancer Controller

```bash
VPC=$(aws eks describe-cluster --name apollo11-eks-lab --query cluster.resourcesVpcConfig.vpcId --output text)
helm install aws-load-balancer-controller aws-load-balancer-controller \
  --repo https://aws.github.io/eks-charts --version 1.13.0 -n kube-system \
  --set clusterName=apollo11-eks-lab --set serviceAccount.create=false \
  --set serviceAccount.name=aws-load-balancer-controller --set region=$AWS_REGION --set vpcId=$VPC --wait
kubectl -n eks-lab create deployment web --image=nginx:1.29.1
kubectl -n eks-lab apply -f - <<'EOF'
apiVersion: v1
kind: Service
metadata:
  name: web
  annotations:
    service.beta.kubernetes.io/aws-load-balancer-type: external
    service.beta.kubernetes.io/aws-load-balancer-nlb-target-type: ip
    service.beta.kubernetes.io/aws-load-balancer-scheme: internet-facing
spec:
  type: LoadBalancer
  selector: {app: web}
  ports: [{port: 80, targetPort: 80}]
EOF
kubectl -n eks-lab get svc web -w           # wait for EXTERNAL-IP (a DNS name)
curl -sI http://$(kubectl -n eks-lab get svc web -o jsonpath='{.status.loadBalancer.ingress[0].hostname}') | head -1
```

Expected output: `EXTERNAL-IP` becomes `k8s-ekslab-web-xxxx.elb.us-east-1.amazonaws.com` after 1–3 minutes. Once the NLB's targets pass health checks, `curl` prints `HTTP/1.1 200 OK`. With `nlb-target-type: ip`, the NLB sends traffic straight to Pod IPs in the VPC.

| If it fails | Likely cause | First check |
|---|---|---|
| `EXTERNAL-IP` stays `<pending>` | The controller lacks permissions or cannot find subnets | `kubectl -n kube-system logs deploy/aws-load-balancer-controller --tail=30` |
| `curl` cannot resolve the name or times out | DNS propagation, or targets still unhealthy | Wait two minutes; check target health in the EC2 console |

## Task 5: teardown in ownership order, then audit by tag

```bash
kubectl -n eks-lab delete svc web            # controller deletes the NLB
kubectl -n eks-lab delete pod writer && kubectl -n eks-lab delete pvc data   # CSI deletes the volume
sleep 120
aws elbv2 describe-load-balancers --query 'LoadBalancers[?contains(DNSName,`k8s-ekslab-web`)].LoadBalancerArn' --output text
aws ec2 describe-volumes --volume-ids "$VOL" --query 'Volumes[0].State' --output text 2>&1 | tail -1
eksctl delete cluster -f cluster.yaml --wait
```

Expected output: the load-balancer query prints nothing. The volume query prints `InvalidVolume.NotFound`. eksctl ends with `all cluster resources were deleted`.

Then audit by **ownership tag**, not by a name substring that could match someone else's resources:

```bash
aws resourcegroupstaggingapi get-resources --tag-filters Key=owner,Values=apollo11-eks-lab \
  --query 'ResourceTagMappingList[].ResourceARN' --output text
aws resourcegroupstaggingapi get-resources --tag-filters Key=elbv2.k8s.aws/cluster,Values=apollo11-eks-lab \
  --query 'ResourceTagMappingList[].ResourceARN' --output text
aws ec2 describe-volumes --filters Name=tag:kubernetes.io/created-for/pvc/namespace,Values=eks-lab \
  --query 'Volumes[].VolumeId' --output text
aws ec2 describe-nat-gateways --filter Name=tag:alpha.eksctl.io/cluster-name,Values=apollo11-eks-lab \
  Name=state,Values=available --query 'NatGateways[].NatGatewayId' --output text
```

Expected output: all four print nothing. The first covers what eksctl created, the second load balancers the controller created, the third volumes the EBS CSI driver created for PVCs in `eks-lab`, and the fourth NAT gateways. Anything they print is still billing. Investigate it before deleting, and delete only what these tags prove you created.

## Explain

- Which two resources in this page did neither eksctl nor CloudFormation create? What happens if you skip the first part of Task 5?
- Why did the PVC stay `Pending` until the Pod was scheduled?
- When would you choose IRSA over Pod Identity?

## Check yourself

<details>
<summary>`eksctl delete cluster` hangs on deleting the VPC stack. What is the likely cause?</summary>

A controller-created resource still holds network interfaces or security-group references in the VPC, usually a load balancer from a `LoadBalancer` Service or Ingress you did not delete first. Delete it, wait for it to disappear, then retry.
</details>

<details>
<summary>Why is a name-substring query (`contains(LoadBalancerName, 'apollo11')`) a bad deletion filter?</summary>

It can match resources that another person or cluster created. Audits may use it as a hint, but deletion must be scoped by tags or state that prove ownership.
</details>

**Next:** [Operate: Control plane, etcd, and upgrades](./control-plane-and-upgrades) or return to the [Stage 9 plan](../stage-9).
