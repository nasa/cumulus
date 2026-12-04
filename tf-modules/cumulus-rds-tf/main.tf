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

# RDS rejects a maintenance window (weekly) that overlaps the backup window (daily). Check for that
# here so it fails at plan time, via the precondition on aws_rds_cluster.cumulus. (It can't be a
# variable validation: these locals depend on the variables being validated.)
locals {
  minutes_per_day  = 24 * 60
  minutes_per_week = 7 * local.minutes_per_day
  weekday_index    = { sun = 0, mon = 1, tue = 2, wed = 3, thu = 4, fri = 5, sat = 6 }

  # Split each window into its parts. Unset windows get a placeholder; the check is skipped for them.
  # "Wed:04:00-Wed:06:00" -> ["wed", "04", "00", "wed", "06", "00"]
  maintenance_parts = split(":", replace(lower(coalesce(var.preferred_maintenance_window, "sun:00:00-sun:00:00")), "-", ":"))
  # "07:00-09:00" -> ["07", "00", "09", "00"]
  backup_parts = split(":", replace(coalesce(var.backup_window, "00:00-00:00"), "-", ":"))

  # Maintenance window, in minutes since Sun 00:00. If it ends "before" it starts, it wraps into
  # the next week (e.g. Sat:23:00-Sun:01:00).
  maintenance_start     = local.weekday_index[local.maintenance_parts[0]] * local.minutes_per_day + local.maintenance_parts[1] * 60 + local.maintenance_parts[2]
  maintenance_end_input = local.weekday_index[local.maintenance_parts[3]] * local.minutes_per_day + local.maintenance_parts[4] * 60 + local.maintenance_parts[5]
  maintenance_end       = local.maintenance_end_input > local.maintenance_start ? local.maintenance_end_input : local.maintenance_end_input + local.minutes_per_week

  # Backup window, in minutes since midnight. It runs every day and may cross midnight (e.g. 23:00-01:00).
  backup_start_time = local.backup_parts[0] * 60 + local.backup_parts[1]
  backup_end_time   = local.backup_parts[2] * 60 + local.backup_parts[3]
  backup_length     = local.backup_end_time > local.backup_start_time ? local.backup_end_time - local.backup_start_time : local.backup_end_time - local.backup_start_time + local.minutes_per_day

  # The two backups around the start of maintenance: the last one to start at or before it,
  # and the next one after it.
  backup_on_maintenance_day = floor(local.maintenance_start / local.minutes_per_day) * local.minutes_per_day + local.backup_start_time
  previous_backup_start     = local.backup_on_maintenance_day <= local.maintenance_start ? local.backup_on_maintenance_day : local.backup_on_maintenance_day - local.minutes_per_day
  next_backup_start         = local.previous_backup_start + local.minutes_per_day

  # Overlap if the previous backup is still running when maintenance starts, or the next backup
  # starts before maintenance ends. Windows that only touch end-to-end don't overlap.
  maintenance_window_overlaps_backup_window = (var.preferred_maintenance_window == null || var.backup_window == null) ? false : (
    local.maintenance_start < local.previous_backup_start + local.backup_length ||
    local.next_backup_start < local.maintenance_end
  )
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
