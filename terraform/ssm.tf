# JWT secret — SecureString so it's encrypted at rest and never in Lambda env vars as plaintext
resource "aws_ssm_parameter" "jwt_secret" {
  name        = "/${local.name_prefix}/jwt-secret"
  type        = "SecureString"
  value       = var.jwt_secret
  description = "JWT signing secret for Dork Mail"
}

resource "aws_ssm_parameter" "vapid_private_key" {
  count = nonsensitive(var.web_push != null) ? 1 : 0
  name  = "/${local.name_prefix}/vapid-private-key"
  type  = "SecureString"
  value = var.web_push.privateKey
}
