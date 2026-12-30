# Install Dork Mail

Run the commands from the Dork Mail checkout. For a new installation, the included [Terraform configuration](terraform/) can manage its own state. If you already manage Dork Mail from another Terraform root, [keep using that root](#using-an-existing-terraform-root). Switching roots without migrating state makes Terraform try to create the resources again.

## Before you start

- Use an AWS account with a public Route 53 hosted zone for the mail domain. The default region is `us-east-1`. If you change it, check [SES receiving availability](https://docs.aws.amazon.com/general/latest/gr/ses.html) first.
- Configure local AWS credentials for Terraform and the deploy scripts. The Lambda functions use their own IAM roles.
- Install Node.js 22 or later, pnpm, Terraform, OpenSSL and `unzip`. If your Terraform root pins the AWS provider, use 6.37 or later for the DynamoDB index definitions.

**Check existing mail routing before applying.** [The module](terraform/ses.tf) creates the domain's MX and TXT records and activates an SES receipt rule set for the region. Existing records can conflict, and switching the active rule set can stop mail delivery for other domains. Plan the cutover before using a domain that already receives mail.

## Configure the first mailbox

```sh
pnpm install
pnpm build
openssl rand -base64 48
pnpm gen-password-hash
```

Save the OpenSSL output as `jwt_secret` and the bcrypt hash as `admin_password_hash`. The password prompt echoes what you type. Keep the original password for sign-in.

For a new standalone installation, copy the [example](terraform/terraform.tfvars.example) once and edit the copy. If you use a separate root, [configure the module](#using-an-existing-terraform-root) instead.

```sh
tf_dir=terraform
cp -n terraform/terraform.tfvars.example terraform/terraform.tfvars
```

Set `domain` to the hosted zone name and `admin_email` to a lowercase address on that domain. Set the two secrets above. Leave `web_push` unset until you have tested mail delivery.

This repo ignores `terraform/terraform.tfvars` and local state. Protect and back up the state separately. [Terraform stores sensitive values in state](https://developer.hashicorp.com/terraform/language/state/sensitive-data), including the JWT secret and any VAPID private key.

## Deploy

Keep using the same shell so `tf_dir` points to the right root. Review the plan Terraform shows before approving it. The commands below stop at the first failure.

Terraform creates mail routing and placeholder Lambda functions. Mail received before the ingest code deploys can land in S3 without appearing in the inbox. Wait for the deployment to finish before testing delivery.

```sh
terraform -chdir="$tf_dir" init &&
  terraform -chdir="$tf_dir" apply &&
  pnpm deploy:init --tf-dir "$tf_dir" &&
  pnpm deploy:all
```

`deploy:init` reads the root's `deploy_config` output into the ignored `deploy.json`. `deploy:all` publishes the built Lambda packages and web app. The first web deploy downloads the [pinned Bulwark Lite release](scripts/bulwark-lite.json) and verifies its checksum.

## Verify delivery

1. Sign in at `https://mail.example.com` with the admin address and password. Substitute your domain and any custom `web_subdomain`.
2. Open `/admin` and select **Setup / DNS**. Check the domain, DKIM and DNS records. If you set `alert_email`, confirm the SNS subscription at that address.
3. Send a message from an external address to your admin mailbox. Confirm it arrives and reply to it. In the [SES sandbox](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html), verify the external recipient under **Verified Email Addresses** before replying. Use **Request production access** to send to unverified recipients.

## Enable Web Push

This step is optional. For an existing installation, deploy the push-capable Lambda and web code before enabling it. If you already have VAPID keys, keep them. Replacing the key pair requires devices to subscribe again.

Generate one pair per installation from the Dork Mail checkout.

```sh
pnpm --filter @dork-mail/functions exec web-push generate-vapid-keys --json
```

Copy the returned values into the same private variables file as the JWT secret.

```hcl
web_push = {
  publicKey  = "YOUR_PUBLIC_KEY"
  privateKey = "YOUR_PRIVATE_KEY"
}
```

Apply the keys, refresh the local deploy config and publish the sidebar setting. The existing Lambda code reads its new configuration from Terraform.

```sh
terraform -chdir="$tf_dir" apply &&
  pnpm deploy:init --tf-dir "$tf_dir" &&
  pnpm deploy:web
```

Open **Notifications** in the sidebar on each device. On iPhone or iPad, open Dork Mail from the Home Screen first. Enable notifications, close the app and send a test message. See [notification settings](README.md#new-mail-notifications) for what appears on the lock screen.

## Using an existing Terraform root

This example assumes the Dork Mail checkout and your Terraform root are sibling directories. Adjust the module source to match your directory layout. If the module already exists, keep its name and source.

```hcl
variable "jwt_secret" {
  type      = string
  sensitive = true
}

variable "admin_password_hash" {
  type      = string
  sensitive = true
}

variable "web_push" {
  type      = object({ publicKey = string, privateKey = string })
  sensitive = true
  default   = null
}

module "dork_mail" {
  source = "../dork_mail/terraform"

  domain              = "example.com"
  admin_email         = "you@example.com"
  admin_display_name  = "Your Name"
  jwt_secret          = var.jwt_secret
  admin_password_hash = var.admin_password_hash
  web_push            = var.web_push
}

output "deploy_config" {
  value = module.dork_mail.deploy_config
}
```

Add `secrets.auto.tfvars` to that repo's ignore rules before saving the values from [the first mailbox setup](#configure-the-first-mailbox) in that file.

```hcl
jwt_secret          = "YOUR_OPENSSL_OUTPUT"
admin_password_hash = "YOUR_BCRYPT_HASH"
```

Set `tf_dir` in the Dork Mail checkout and continue with [deployment](#deploy).

```sh
tf_dir=../terraform
```

If your root already exports the JSON under a different name, keep it. For example, replace each `pnpm deploy:init --tf-dir "$tf_dir"` above with this command for an output named `dork_mail_deploy_config`.

```sh
terraform -chdir="$tf_dir" output -raw dork_mail_deploy_config > deploy.json
```

## Module reference

### Inputs

| Variable | Required | Default | Description |
|---|---|---|---|
| `domain` | yes | | Mail domain, e.g. `example.com` |
| `jwt_secret` | yes | | JWT signing secret stored in SSM as a SecureString |
| `web_push` | no | `null` | [VAPID keys for new mail notifications](#enable-web-push) |
| `admin_email` | yes | | Initial admin user email |
| `admin_password_hash` | yes | | bcrypt hash of the initial admin password. Change it in the app after creation. |
| `admin_display_name` | no | `Admin` | Display name for admin user |
| `max_aliases_per_user` | no | `0` | Most aliases a user can own. `0` means no limit. |
| `alias_custom_names` | no | `everyone` | Who can choose alias names. With `admins`, other users get generated names. |
| `reserved_alias_names` | no | `[]` | Names only admins can use for aliases, on top of the built-in list. |
| `web_subdomain` | no | `mail` | Subdomain prefix for the UI |
| `aws_region` | no | `us-east-1` | Deployment region |
| `ses_rule_set_name` | no | `dork-mail` | SES receipt rule set name |
| `alert_email` | no | `""` | Address subscribed to alarms, such as mail that failed to ingest. Confirm the SNS subscription email it receives. |
| `dmarc_report_email` | no | `""` | Address for DMARC aggregate reports. Empty publishes DMARC without reports. |
| `tags` | no | `{}` | Tags applied to all resources |

### Outputs

| Output | Description |
|---|---|
| `deploy_config` | JSON used by `pnpm deploy:init` to write `deploy.json`. |
| `web_url` | URL of the web UI |
| `ses_verification_status` | Helper command to check SES domain verification status |

---

For later changes, see [updating Dork Mail](README.md#updating-dork-mail).
