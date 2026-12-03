terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.100, < 6.0.0"
    }
  }
}
provider "aws" {
  region  = var.region
  profile = var.profile
  ignore_tags {
    key_prefixes = ["gsfc-ngap"]
  }
}

locals {
  rds_security_group_id = try(
    var.input_security_group_id != null
    ? var.input_security_group_id
    : aws_security_group.rds_cluster_access.id,
    null
  )
}

# Detect overlap between the weekly maintenance window ("ddd:hh24:mi-ddd:hh24:mi") and the
# daily backup window ("hh24:mi-hh24:mi"), which RDS rejects at apply time. Both windows are
# converted to minutes since Sun 00:00 (either may wrap: midnight for backups, end of week for
# maintenance), and the backup window is repeated for every day the maintenance window could
# touch. Enforced by a precondition on aws_rds_cluster.cumulus; it can't be a variable
# validation because these locals depend on the variables being validated (cycle).
locals {
  day_minutes  = 24 * 60
  week_minutes = 7 * local.day_minutes
  day_index    = { sun = 0, mon = 1, tue = 2, wed = 3, thu = 4, fri = 5, sat = 6 }

  maintenance_window_parts = try(regex(
    "^(sun|mon|tue|wed|thu|fri|sat):([0-9]{2}):([0-9]{2})-(sun|mon|tue|wed|thu|fri|sat):([0-9]{2}):([0-9]{2})$",
    lower(var.preferred_maintenance_window)
  ), null)
  backup_window_parts = try(regex("^([0-9]{2}):([0-9]{2})-([0-9]{2}):([0-9]{2})$", var.backup_window), null)

  maintenance_window_start   = local.maintenance_window_parts == null ? null : local.day_index[local.maintenance_window_parts[0]] * local.day_minutes + tonumber(local.maintenance_window_parts[1]) * 60 + tonumber(local.maintenance_window_parts[2])
  maintenance_window_end_raw = local.maintenance_window_parts == null ? null : local.day_index[local.maintenance_window_parts[3]] * local.day_minutes + tonumber(local.maintenance_window_parts[4]) * 60 + tonumber(local.maintenance_window_parts[5])
  maintenance_window_end     = local.maintenance_window_parts == null ? null : (local.maintenance_window_end_raw > local.maintenance_window_start ? local.maintenance_window_end_raw : local.maintenance_window_end_raw + local.week_minutes)

  backup_window_start   = local.backup_window_parts == null ? null : tonumber(local.backup_window_parts[0]) * 60 + tonumber(local.backup_window_parts[1])
  backup_window_end_raw = local.backup_window_parts == null ? null : tonumber(local.backup_window_parts[2]) * 60 + tonumber(local.backup_window_parts[3])
  backup_window_end     = local.backup_window_parts == null ? null : (local.backup_window_end_raw > local.backup_window_start ? local.backup_window_end_raw : local.backup_window_end_raw + local.day_minutes)

  # Windows that only touch end-to-end (e.g. maintenance ending at 07:00, backup starting at 07:00) do not overlap.
  maintenance_window_overlaps_backup_window = (local.maintenance_window_parts == null || local.backup_window_parts == null) ? false : anytrue([
    for day in range(-1, 15) :
    local.maintenance_window_start < day * local.day_minutes + local.backup_window_end &&
    day * local.day_minutes + local.backup_window_start < local.maintenance_window_end
  ])
}

resource "aws_db_subnet_group" "default" {
  name_prefix = var.aws_db_subnet_group_prefix
  subnet_ids  = var.subnets
  tags        = var.tags
}

resource "aws_security_group" "rds_cluster_access" {
  name_prefix = var.security_group_name
  vpc_id      = var.vpc_id
  tags        = var.tags
}

resource "aws_secretsmanager_secret" "rds_login" {
  name_prefix = "cumulus_rds_db_cluster"
  tags        = var.tags
}

resource "aws_secretsmanager_secret_version" "rds_login" {
  secret_id = aws_secretsmanager_secret.rds_login.id
  secret_string = jsonencode({
    username            = var.db_admin_username
    password            = var.db_admin_password
    database            = "postgres"
    engine              = "postgres"
    host                = aws_rds_cluster.cumulus.endpoint
    hostReader          = aws_rds_cluster.cumulus.reader_endpoint
    port                = 5432
    dbClusterIdentifier = aws_rds_cluster.cumulus.id
    disableSSL          = var.disableSSL
    rejectUnauthorized  = var.rejectUnauthorized
  })
}

resource "aws_security_group_rule" "rds_security_group_allow_postgres" {
  type              = "ingress"
  from_port         = 5432
  to_port           = 5432
  protocol          = "tcp"
  security_group_id = aws_security_group.rds_cluster_access.id
  self              = true
}

resource "aws_rds_cluster_parameter_group" "rds_cluster_group_v17" {
  name   = "${var.prefix}-cluster-parameter-group-v17"
  family = var.parameter_group_family_v17

  # Log any database queries that take longer than the configured threshold
  parameter {
    name  = "log_min_duration_statement"
    value = var.db_log_min_duration_ms
  }

  parameter {
    apply_method = "pending-reboot"
    name         = "auto_explain.log_min_duration"
    value        = var.db_log_min_duration_ms
  }

  dynamic "parameter" {
    for_each = var.db_parameters
    content {
      apply_method = parameter.value["apply_method"]
      name         = parameter.value["name"]
      value        = parameter.value["value"]
    }
  }
}

resource "aws_rds_cluster_parameter_group" "rds_cluster_group_v13" {
  count  = var.enable_upgrade ? 0 : 1
  name   = "${var.prefix}-cluster-parameter-group-v13"
  family = var.parameter_group_family_v13

  dynamic "parameter" {
    for_each = var.db_parameters
    content {
      apply_method = parameter.value["apply_method"]
      name         = parameter.value["name"]
      value        = parameter.value["value"]
    }
  }
}

resource "aws_cloudwatch_log_group" "postgresql_logs" {
  name              = "/aws/rds/cluster/${var.cluster_identifier}/postgresql"
  retention_in_days = var.postgresql_log_retention_days
}

resource "aws_rds_cluster" "cumulus" {
  depends_on                      = [aws_db_subnet_group.default, aws_rds_cluster_parameter_group.rds_cluster_group_v17, aws_cloudwatch_log_group.postgresql_logs]
  cluster_identifier              = var.cluster_identifier
  engine_mode                     = "provisioned"
  engine                          = "aurora-postgresql"
  engine_version                  = var.engine_version
  database_name                   = "postgres"
  master_username                 = var.db_admin_username
  master_password                 = var.db_admin_password
  backup_retention_period         = var.backup_retention_period
  preferred_backup_window         = var.backup_window
  preferred_maintenance_window    = var.preferred_maintenance_window
  copy_tags_to_snapshot           = var.copy_tags_to_snapshot
  db_subnet_group_name            = aws_db_subnet_group.default.id
  apply_immediately               = var.apply_immediately
  storage_encrypted               = true
  storage_type                    = var.storage_type
  enabled_cloudwatch_logs_exports = var.enabled_cloudwatch_logs_exports

  serverlessv2_scaling_configuration {
    max_capacity = var.max_capacity
    min_capacity = var.min_capacity
  }

  vpc_security_group_ids = [local.rds_security_group_id]

  deletion_protection             = var.deletion_protection
  enable_http_endpoint            = true
  tags                            = var.tags
  final_snapshot_identifier       = "${var.cluster_identifier}-final-snapshot"
  snapshot_identifier             = var.snapshot_identifier
  db_cluster_parameter_group_name = var.enable_upgrade ? aws_rds_cluster_parameter_group.rds_cluster_group_v17.id : aws_rds_cluster_parameter_group.rds_cluster_group_v13[0].id

  lifecycle {
    ignore_changes = [engine_version]

    precondition {
      condition     = !local.maintenance_window_overlaps_backup_window
      error_message = "preferred_maintenance_window (${coalesce(var.preferred_maintenance_window, "null")}) overlaps backup_window (${var.backup_window}), which RDS does not allow. Both windows are UTC; the backup window recurs daily."
    }
  }
}

resource "aws_rds_cluster_instance" "cumulus" {
  cluster_identifier           = aws_rds_cluster.cumulus.id
  identifier                   = "${aws_rds_cluster.cumulus.id}-instance-${count.index + 1}"
  count                        = var.cluster_instance_count
  instance_class               = "db.serverless"
  engine                       = aws_rds_cluster.cumulus.engine
  engine_version               = aws_rds_cluster.cumulus.engine_version
  preferred_maintenance_window = var.preferred_maintenance_window
}
