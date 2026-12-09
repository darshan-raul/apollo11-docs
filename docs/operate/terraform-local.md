---
title: "Operate: Terraform on a local cluster"
description: "Standalone, zero-cloud Terraform lab: init, plan, apply, state, drift, replacement, import and destroy using the Kubernetes and random providers against a throwaway kind cluster."
---

# Operate: Terraform on a local cluster

:::info[Standalone mechanism lab, not an Apollo implementation]
- No AWS account is needed. Terraform manages Kubernetes objects in a throwaway kind cluster, `apollo11-tf`, through the `hashicorp/kubernetes` provider, and generates a password with `hashicorp/random`.
- It never touches `kind-apollo11` and never reads `~/.kube/config`.
- The Terraform workflow (state, plan, drift, ownership) is the same one the planned [Stage 9](../stage-9) uses for AWS. Only the provider differs.
- Do **not** run the `stages/eks/terraform` prototype as a substitute. Its root module does not validate ([EKS boundary](../eks)).
- Concepts: [Infrastructure and ownership](../learn/cloud/infrastructure-and-ownership).
:::

:::caution[Unverified]
Written against the pinned versions but not run live. Plan output is abbreviated, and attribute lists are longer in reality.
:::

**You will be able to:**
- explain what `init` downloads and what `.terraform.lock.hcl` pins;
- read a plan's `+`, `~`, `-/+` and `-` markers and the summary line before applying;
- detect drift made outside Terraform and decide whether to re-apply or import;
- explain why Terraform cannot clean up what is not in its state, and destroy everything it owns.

**Pinned tools:**
- Docker, `kind` (`kindest/node:v1.34.0`), `kubectl`;
- Terraform **≥ 1.9** (`import` blocks and `-generate-config-out` need ≥ 1.5);
- providers `hashicorp/kubernetes` **2.38.0** and `hashicorp/random` **3.7.2**.

Budget 30–40 minutes.

| Term | Meaning |
|---|---|
| **Provider** | A plugin that translates Terraform resources into API calls (here, Kubernetes API calls). |
| **State** | `terraform.tfstate`: Terraform's record of which real objects it created and their last known attributes. Terraform plans by comparing config, state and the live object. |
| **Module** | A directory of `.tf` files called from another with a `module` block. Terraform reads only the `.tf` files in the working directory, plus modules it is told about. |
| **Drift** | A difference between state and the live object caused by a change outside Terraform. |

## Task 1 (Build): cluster and configuration

```bash
bash
mkdir -p ~/apollo11-labs/tf/modules/app && cd ~/apollo11-labs/tf
export KUBECONFIG="$PWD/.kubeconfig"
kind create cluster --name apollo11-tf --image kindest/node:v1.34.0 --kubeconfig "$KUBECONFIG" --wait 120s

cat > main.tf <<'EOF'
terraform {
  required_version = ">= 1.9.0"
  required_providers {
    kubernetes = { source = "hashicorp/kubernetes", version = "2.38.0" }
    random     = { source = "hashicorp/random", version = "3.7.2" }
  }
}

provider "kubernetes" {
  config_path    = "${path.module}/.kubeconfig"   # private kubeconfig only
  config_context = "kind-apollo11-tf"
}

variable "namespace" {
  type    = string
  default = "tf-lab"
}

variable "replicas" {
  type    = number
  default = 1
}

module "app" {            # root module calls ./modules/app explicitly
  source    = "./modules/app"
  namespace = var.namespace
  replicas  = var.replicas
}

output "namespace" {
  value = module.app.namespace
}
EOF

cat > modules/app/main.tf <<'EOF'
variable "namespace" { type = string }
variable "replicas"  { type = number }

resource "random_password" "jwt" {
  length  = 32
  special = false
}

resource "kubernetes_namespace_v1" "app" {
  metadata { name = var.namespace }
}

resource "kubernetes_secret_v1" "app" {
  metadata {
    name      = "app-secrets"
    namespace = kubernetes_namespace_v1.app.metadata[0].name
  }
  data = { JWT_SECRET = random_password.jwt.result }
}

resource "kubernetes_config_map_v1" "app" {
  metadata {
    name      = "app-config"
    namespace = kubernetes_namespace_v1.app.metadata[0].name
  }
  data = { FLIGHT_URL = "http://flight:8081" }
}

resource "kubernetes_deployment_v1" "app" {
  metadata {
    name      = "app"
    namespace = kubernetes_namespace_v1.app.metadata[0].name
  }
  spec {
    replicas = var.replicas
    selector { match_labels = { app = "app" } }
    template {
      metadata { labels = { app = "app" } }
      spec {
        container {
          name    = "app"
          image   = "busybox:1.37.0"
          command = ["sh", "-c", "sleep 36000"]
          env_from {
            config_map_ref { name = kubernetes_config_map_v1.app.metadata[0].name }
          }
        }
      }
    }
  }
}

output "namespace" { value = kubernetes_namespace_v1.app.metadata[0].name }
EOF
```

- References such as `kubernetes_namespace_v1.app.metadata[0].name` create an implicit dependency, so Terraform creates the namespace before its contents and destroys it last.

## Task 2 (Build + Inspect): `init`, `validate`, `plan`

```bash
terraform init
ls -a .terraform .terraform.lock.hcl
terraform validate
terraform plan -out tfplan
```

Expected output (excerpt):

```text
Initializing modules...
- app in modules/app
Initializing provider plugins...
- Installing hashicorp/kubernetes v2.38.0...
- Installing hashicorp/random v3.7.2...
Terraform has been successfully initialized!
Success! The configuration is valid.

  # module.app.kubernetes_namespace_v1.app will be created
  + resource "kubernetes_namespace_v1" "app" {
  ...
  # module.app.random_password.jwt will be created
  + resource "random_password" "jwt" {
      + result = (sensitive value)
  ...
Plan: 5 to add, 0 to change, 0 to destroy.
Saved the plan to: tfplan
```

- `.terraform/` holds downloaded providers. `.terraform.lock.hcl` pins their exact versions and checksums; commit it in real projects.
- The **summary line** is the first thing to read in any plan. An unexpected `destroy` count is a stop sign.

## Task 3 (Build): `apply` the saved plan and read state

```bash
terraform apply tfplan
terraform state list
terraform state show module.app.kubernetes_secret_v1.app | grep -E 'data|JWT'
kubectl -n tf-lab get deploy,cm,secret
```

Expected output (excerpt):

```text
Apply complete! Resources: 5 added, 0 changed, 0 destroyed.
Outputs:
namespace = "tf-lab"
module.app.kubernetes_config_map_v1.app
module.app.kubernetes_deployment_v1.app
module.app.kubernetes_namespace_v1.app
module.app.kubernetes_secret_v1.app
module.app.random_password.jwt
    data = (sensitive value)
deployment.apps/app   1/1   1   1
configmap/app-config  1
secret/app-secrets    Opaque   1
```

Applying a **saved** plan guarantees you get exactly what you reviewed. `terraform apply` without a plan file computes a new plan and asks again.

**Sensitive does not mean secret.** `terraform.tfstate` stores the generated password in plain text: `grep -c result terraform.tfstate` finds it. Remote state needs encryption and access control.

## Task 4 (Inspect): in-place change vs replacement

```bash
terraform plan -var replicas=2 | grep -E '~|Plan:'
terraform plan -var namespace=tf-lab-2 | grep -E 'forces replacement|Plan:'
```

Expected output (excerpt):

```text
  ~ resource "kubernetes_deployment_v1" "app" {
          ~ replicas = "1" -> "2"
Plan: 0 to add, 1 to change, 0 to destroy.
      ~ name = "tf-lab" -> "tf-lab-2" # forces replacement
Plan: 4 to add, 0 to change, 4 to destroy.
```

A namespace name cannot be changed in place, so the namespace and everything in it is planned for destroy-then-create (`-/+`). Do **not** apply the second plan.

## Task 5 (Break → Recover): drift

```bash
kubectl -n tf-lab delete configmap app-config
terraform plan | grep -E 'changed outside|will be created|Plan:'
terraform apply -auto-approve | tail -1
kubectl -n tf-lab get cm app-config
```

Expected output (excerpt):

```text
Note: Objects have changed outside of Terraform
  # module.app.kubernetes_config_map_v1.app will be created
Plan: 1 to add, 0 to change, 0 to destroy.
Apply complete! Resources: 1 added, 0 changed, 0 destroyed.
app-config   1   2s
```

Terraform refreshes live state on each plan and proposes putting back what its configuration declares.

## Task 6 (Break → Recover): what Terraform does not own

```bash
kubectl -n tf-lab create configmap manual --from-literal=owner=kubectl
terraform plan | tail -1
```

Expected output: `No changes. Your infrastructure matches the configuration.`

Terraform cannot see objects it never created. `terraform destroy` will not *plan* to delete `manual`. In Kubernetes, deleting the namespace still removes it as a side effect. In AWS the equivalent is a load balancer or EBS volume created by a controller inside a Terraform-owned VPC: Terraform does not know about it, and it blocks or outlives `destroy` ([Infrastructure and ownership](../learn/cloud/infrastructure-and-ownership)).

Recover by adopting the object with an `import` block:

```bash
cat > import.tf <<'EOF'
import {
  to = kubernetes_config_map_v1.manual
  id = "tf-lab/manual"
}
EOF
terraform plan -generate-config-out=generated.tf | grep -E 'import|Plan:'
terraform apply -auto-approve | tail -1
terraform state list | grep manual
```

Expected output (excerpt):

```text
  # kubernetes_config_map_v1.manual will be imported
Plan: 1 to import, 0 to add, 0 to change, 0 to destroy.
Apply complete! Resources: 1 imported, 0 added, 0 changed, 0 destroyed.
kubernetes_config_map_v1.manual
```

## Task 7 (Break → Recover): lost state

```bash
mv terraform.tfstate state.bak
terraform plan | tail -1
terraform apply -auto-approve 2>&1 | grep -m1 -i 'already exists'
mv state.bak terraform.tfstate
terraform plan | tail -1
```

Expected output:

```text
Plan: 1 to import, 5 to add, 0 to change, 0 to destroy.
Error: namespaces "tf-lab" already exists
No changes. Your infrastructure matches the configuration.
```

Without state, Terraform believes nothing exists. It tries to create the five module resources again; only `manual` is found, because the `import` block names it explicitly. The real objects are now *orphans*. This is why teams keep state in a locked, versioned backend (for example S3 with locking) rather than on a laptop.

| If it fails | Likely cause | First check |
|---|---|---|
| `Error: Kubernetes cluster unreachable` / `context not found` | The context name differs | `kubectl config get-contexts` (expect `kind-apollo11-tf`) |
| `Failed to query available provider packages` | No access to `registry.terraform.io` | `curl -sI https://registry.terraform.io` |
| `import` is an unsupported block type | Terraform older than 1.5 | `terraform version` |

## Task 8 (Teardown): `destroy`, then audit

```bash
terraform plan -destroy | tail -1
terraform destroy -auto-approve | tail -1
kubectl get ns tf-lab
terraform state list | wc -l
kind delete cluster --name apollo11-tf --kubeconfig "$KUBECONFIG"
kind get clusters
exit
```

Expected output:

```text
Plan: 0 to add, 0 to change, 6 to destroy.
Destroy complete! Resources: 6 destroyed.
Error from server (NotFound): namespaces "tf-lab" not found
0
```

Read the destroy count before confirming. Then **check the platform itself** (`kubectl get ns`). On AWS, the equivalent is the residue audit in [Backup, restore and teardown](../learn/cloud/backup-restore-and-teardown).

## Explain

- Why does `plan` refresh live objects before diffing, and what would you miss if it did not?
- What makes a change in-place (`~`) rather than a replacement (`-/+`)?
- Name one object a Kubernetes controller creates that Terraform will never see.
- Why must `terraform.tfstate` be treated as a secret?

## Check yourself

<details>
<summary>`terraform -chdir=stages/eks/terraform validate` reports `Reference to undeclared module`. What is wrong?</summary>

The root directory's `outputs.tf` and `providers.tf` reference `module.eks` and `module.vpc`, but no `.tf` file in the root declares those `module` blocks. Terraform does not load sub-directories automatically. Compare with `module "app"` in this lab.
</details>

<details>
<summary>A plan shows `Plan: 0 to add, 0 to change, 12 to destroy` after you changed one variable. What do you do?</summary>

Stop. Look for `# forces replacement` (an immutable attribute changed) or a wrong workspace or state file. Never apply a plan whose summary you cannot explain.
</details>

**Next:** [Operate: Velero backup and restore](./velero-backup-restore).
