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
  profile = var.aws_profile

  default_tags {
    tags = {
      Deployment = var.prefix
    }
  }
}

module "rds_cluster" {
  source                          = "../../tf-modules/cumulus-rds-tf"
  prefix                          = var.prefix
  db_admin_username               = var.db_admin_username
  db_admin_password               = var.db_admin_password
  region                          = var.region
  vpc_id                          = var.vpc_id != null ? var.vpc_id : data.aws_vpc.application_vpc[0].id
  subnets                         = var.subnets != null ? var.subnets : data.aws_subnets.subnet_ids[0].ids
  engine_version                  = var.engine_version
  deletion_protection             = true
  cluster_identifier              = var.cluster_identifier
  cluster_instance_count          = var.cluster_instance_count
  tags                            = merge(var.tags, { Deployment = var.prefix })
  snapshot_identifier             = var.snapshot_identifier
  lambda_timeouts                 = var.lambda_timeouts
  lambda_memory_sizes             = var.lambda_memory_sizes
  min_capacity                    = var.min_capacity
  max_capacity                    = var.max_capacity
  enable_upgrade                  = var.enable_upgrade
  storage_type                    = var.storage_type
  enabled_cloudwatch_logs_exports = var.enabled_cloudwatch_logs_exports
  postgresql_log_retention_days   = var.postgresql_log_retention_days
  db_log_min_duration_ms          = var.db_log_min_duration_ms
  parameter_group_family_v13      = var.parameter_group_family_v13
  parameter_group_family_v17      = var.parameter_group_family_v17
  preferred_maintenance_window    = var.preferred_maintenance_window
  copy_tags_to_snapshot           = var.copy_tags_to_snapshot
}
