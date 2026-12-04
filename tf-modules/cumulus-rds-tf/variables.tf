
variable "aws_db_subnet_group_prefix" {
  description = "Prefix for RDS database cluster subnet group"
  type        = string
  default     = "cumulus-rds-tf-subnet"
}

variable "apply_immediately" {
  description = "If true, RDS will apply updates to cluster immediately, instead of in the maintenance window"
  type        = bool
  default     = true
}

variable "backup_retention_period" {
  description = "Number of backup periods to retain"
  type        = number
  default     = 1
}

variable "backup_window" {
  description = "Preferred database backup window (UTC)"
  type        = string
  default     = "07:00-09:00"

  validation {
    condition     = var.backup_window == null || can(regex("^([01][0-9]|2[0-3]):[0-5][0-9]-([01][0-9]|2[0-3]):[0-5][0-9]$", var.backup_window))
    error_message = "backup_window must be in the format hh24:mi-hh24:mi (UTC), e.g. \"07:00-09:00\"."
  }
}

variable "preferred_maintenance_window" {
  description = "Preferred weekly maintenance window (UTC) for the RDS cluster and its instances, in the format ddd:hh24:mi-ddd:hh24:mi (e.g. \"Wed:04:00-Wed:06:00\"). Must be at least 30 minutes and must not overlap backup_window (enforced at plan time). If null, AWS assigns/retains the window."
  type        = string
  default     = null

  validation {
    condition = var.preferred_maintenance_window == null || can(regex(
      "^(sun|mon|tue|wed|thu|fri|sat):([01][0-9]|2[0-3]):[0-5][0-9]-(sun|mon|tue|wed|thu|fri|sat):([01][0-9]|2[0-3]):[0-5][0-9]$",
      lower(coalesce(var.preferred_maintenance_window, "-"))
    ))
    error_message = "preferred_maintenance_window must be in the format ddd:hh24:mi-ddd:hh24:mi (UTC), e.g. \"Wed:04:00-Wed:06:00\"."
  }
}

variable "copy_tags_to_snapshot" {
  description = "If true, copy all RDS cluster tags to cluster snapshots"
  type        = bool
  default     = true
}

variable "deletion_protection" {
  description = "Flag to prevent terraform from making changes that delete the database in CI"
  type        = bool
  default     = true
}

variable "cluster_identifier" {
  description = "DB Itentifier for the RDS cluster that will be created"
  type        = string
  default     = "cumulus-rds-serverless-default-cluster"
}

variable "db_admin_username" {
  description = "Username for RDS database administrator authentication"
  type        = string
  default     = "postgres"
}

variable "db_admin_password" {
  description = "Password for RDS database administrator authentication"
  type        = string
}

variable "input_security_group_id" {
  description = "Optional existing security group ID to use for the RDS cluster"
  type        = string
  default     = null
}

variable "profile" {
  description = "AWS profile to use for authentication"
  type        = string
  default     = null
}

variable "region" {
  description = "Region to deploy module to"
  type        = string
  default     = "us-east-1"
}

variable "security_group_name" {
  description = "Name for RDS access security group"
  type        = string
  default     = "cumulus_rds_cluster_acess_ingress"
}

variable "snapshot_identifier" {
  description = "Snapshot identifer for restore"
  default     = null
}

variable "subnets" {
  description = "Subnets for database cluster.  Requires at least 2 across multiple AZs"
  type        = list(string)
}

variable "tags" {
  description = "Tags to be applied to RDS cluster resources that support tags"
  type        = map(string)
  default     = {}
}

variable "vpc_id" {
  description = "VPC ID for the Cumulus Deployment"
  type        = string
}

variable "engine_version" {
  description = "Postgres engine version for serverless cluster"
  type        = string
  default     = "17.4"
}

variable "parameter_group_family_v13" {
  description = "Database family to use for creating database parameter group under postgres 13 upgrade conditions"
  type        = string
  default     = "aurora-postgresql13"
}

variable "enable_upgrade" {
  description = "Flag to enable use of updated parameter group for postgres v17"
  type        = bool
  default     = true
}

variable "parameter_group_family_v17" {
  description = "Database family to use for creating database parameter group under postgres 17 upgrade conditions"
  type        = string
  default     = "aurora-postgresql17"
}

variable "max_capacity" {
  type    = number
  default = 4
}

variable "min_capacity" {
  type    = number
  default = 2
}

variable "cluster_instance_count" {
  description = "Number of instances to create inside of the cluster"
  type        = number
  default     = 1
  validation {
    condition     = var.cluster_instance_count >= 1 && var.cluster_instance_count <= 16
    error_message = "Variable cluster_instance_count should be between 1 and 16."
  }
}

### Required for user/database provisioning
variable "prefix" {
  type = string
}
variable "provision_user_database" {
  description = "true/false flag to configure if the module should provision a user and database using default settings"
  type        = bool
  default     = false
}

variable "permissions_boundary_arn" {
  type    = string
  default = ""
}

variable "rds_user_password" {
  type    = string
  default = ""
}

variable "rds_connection_timing_configuration" {
  description = "Cumulus rds connection timeout retry timing object -- these values map to knex.js's internal use of  https://github.com/vincit/tarn.js/ for connection acquisition"
  type        = map(number)
  default = {
    acquireTimeoutMillis : 90000
    createRetryIntervalMillis : 30000,
    createTimeoutMillis : 20000,
    idleTimeoutMillis : 1000,
    reapIntervalMillis : 1000,
  }
}

variable "rds_scaling_timeout_action" {
  description = "Action to take when RDS cluster cannot find a scaling point after given timeout"
  type        = string
  default     = "ForceApplyCapacityChange"
}

variable "storage_type" {
  type        = string
  description = "The storage type for the Aurora cluster. Options: 'aurora' (Standard) or 'aurora-iopt1' (I/O-Optimized)."
  default     = "aurora"

  validation {
    condition     = contains(["aurora", "aurora-iopt1"], var.storage_type)
    error_message = "The storage_type variable must be either 'aurora' or 'aurora-iopt1'."
  }
}

variable "enabled_cloudwatch_logs_exports" {
  description = "Set of log types to export to CloudWatch Logs. For Amazon Aurora PostgreSQL, the only valid value is [\"postgresql\"]."
  type        = list(string)
  default     = []
}

variable "postgresql_log_retention_days" {
  description = "Log retention period (days) for RDS PostgreSQL logs. Valid values: [0 1 3 5 7 14 30 60 90 120 150 180 365 400 545 731 1096 1827 2192 2557 2922 3288 3653]"
  type        = number
  default     = 30
}

variable "db_log_min_duration_ms" {
  description = "The threshold (in ms) for logging slow queries in RDS. Default to -1 (disabled)"
  default     = -1
}

variable "db_parameters" {
  type = list(object({
    name         = string,
    value        = string,
    apply_method = string
  }))
  default = [
    {
      name         = "shared_preload_libraries"
      value        = "pg_stat_statements,auto_explain,pglogical"
      apply_method = "pending-reboot"
    },
    {
      name         = "auto_explain.log_format"
      value        = "json"
      apply_method = "pending-reboot"
    },
    {
      name         = "auto_explain.log_analyze"
      value        = 1
      apply_method = "pending-reboot"
    },
    {
      name         = "auto_explain.log_buffers"
      value        = 1
      apply_method = "pending-reboot"
    },
    {
      name         = "auto_explain.log_timing"
      value        = 0
      apply_method = "pending-reboot"
    },
    {
      name         = "auto_explain.log_triggers"
      value        = 1
      apply_method = "pending-reboot"
    },
    {
      name         = "auto_explain.log_verbose"
      value        = 1
      apply_method = "pending-reboot"
    },
    {
      name         = "auto_explain.log_nested_statements"
      value        = 1
      apply_method = "pending-reboot"
    },
    {
      name         = "auto_explain.sample_rate"
      value        = 1
      apply_method = "pending-reboot"
    },
    {
      name         = "rds.force_ssl"
      value        = 0
      apply_method = "pending-reboot"
    },
    {
      name         = "rds.logical_replication"
      value        = "1"
      apply_method = "pending-reboot" # Requires restart
    },
    {
      name         = "max_locks_per_transaction"
      value        = "256"
      apply_method = "pending-reboot" # Requires restart
    },
  ]
}

variable "disableSSL" {
  description = "If set to true, disable use of SSL with Core database connections."
  type        = bool
  default     = false
}

variable "rejectUnauthorized" {
  description = "If disableSSL is false or not set, set to false to allow self-signed certificates or non-supported CAs."
  type        = bool
  default     = false
}

variable "lambda_memory_sizes" {
  description = "Configurable map of memory sizes for lambdas"
  type        = map(number)
  default     = {}
}

variable "lambda_timeouts" {
  description = "Configurable map of timeouts for lambdas"
  type        = map(number)
  default     = {}
}
