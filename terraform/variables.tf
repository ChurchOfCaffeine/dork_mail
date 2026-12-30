variable "domain" {
  description = "The mail domain, e.g. example.com. A Route 53 hosted zone for this domain must already exist."
  type        = string
}

variable "web_subdomain" {
  description = "Subdomain for the web UI, e.g. 'mail' → mail.example.com."
  type        = string
  default     = "mail"
}

variable "aws_region" {
  description = "AWS region to deploy into. SES email receiving is only available in us-east-1, us-west-2, and eu-west-1."
  type        = string
  default     = "us-east-1"
}

variable "ses_rule_set_name" {
  description = "Name for the SES receipt rule set. Only one rule set can be active per region."
  type        = string
  default     = "dork-mail"
}

variable "jwt_secret" {
  description = "Secret used to sign JWTs. Stored in SSM Parameter Store (SecureString). Generate with: openssl rand -base64 48"
  type        = string
  sensitive   = true
}

variable "web_push" {
  description = "VAPID keys from pnpm --filter @dork-mail/functions exec web-push generate-vapid-keys --json. Leave null to disable notifications."
  type        = object({ publicKey = string, privateKey = string })
  sensitive   = true
  default     = null
}

variable "admin_email" {
  description = "Email address of the initial admin user. Must match a mailbox on var.domain."
  type        = string
}

variable "admin_password_hash" {
  description = "bcrypt hash of the initial admin password. Generate with: pnpm gen-password-hash"
  type        = string
  sensitive   = true
}

variable "admin_display_name" {
  description = "Display name for the initial admin user."
  type        = string
  default     = "Admin"
}

variable "max_aliases_per_user" {
  description = "Most aliases a user can own. 0 means no limit."
  type        = number
  default     = 0

  validation {
    condition     = var.max_aliases_per_user >= 0 && floor(var.max_aliases_per_user) == var.max_aliases_per_user
    error_message = "max_aliases_per_user must be a whole number, 0 or more."
  }
}

variable "alias_custom_names" {
  description = "Who can choose an alias's name: \"everyone\", or \"admins\" (everyone else gets generated names)."
  type        = string
  default     = "everyone"

  validation {
    condition     = contains(["everyone", "admins"], var.alias_custom_names)
    error_message = "alias_custom_names must be \"everyone\" or \"admins\"."
  }
}

variable "reserved_alias_names" {
  description = "Names only admins can use for aliases, on top of the built-in list (support, billing, postmaster, ...). The local part of dmarc_report_email is always reserved."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for n in var.reserved_alias_names : can(regex("^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$", n))])
    error_message = "reserved_alias_names must be lowercase local parts, without @ or the domain."
  }
}

variable "alert_email" {
  description = "Email address subscribed to alarms, such as inbound mail that failed to ingest. Empty skips the subscription; the alarms still show in CloudWatch."
  type        = string
  default     = ""
}

variable "dmarc_report_email" {
  description = "Address that receives DMARC aggregate reports (rua). Empty publishes DMARC without reports. Use a mailbox that exists, or reports are dropped."
  type        = string
  default     = ""
}

variable "tags" {
  description = "Tags to apply to all resources."
  type        = map(string)
  default     = {}
}
