resource "aws_lambda_function" "archive_records" {
  function_name    = "${var.prefix}-ArchiveRecords"
  filename         = "${path.module}/../../packages/api/dist/archiveRecords/lambda.zip"
  source_code_hash = filebase64sha256("${path.module}/../../packages/api/dist/archiveRecords/lambda.zip")
  handler          = "index.handler"
  role             = var.lambda_processing_role_arn
  runtime          = "nodejs22.x"
  timeout          = lookup(var.lambda_timeouts, "ArchiveRecords", 900)
  memory_size      = lookup(var.lambda_memory_sizes, "ArchiveRecords", 512)

  environment {
    variables = {
      stackName                   = var.prefix
      databaseCredentialSecretArn = var.rds_user_access_secret_arn
    }
  }
  tags = var.tags
  dynamic "vpc_config" {
    for_each = length(var.lambda_subnet_ids) == 0 ? [] : [1]
    content {
      subnet_ids         = var.lambda_subnet_ids
      security_group_ids = concat(local.lambda_security_group_ids, [var.rds_security_group])
    }
  }
}

locals {
  archive_targets = var.archive_records_config.deploy_rule ? {
    granules   = "/granules/bulkArchive"
    executions = "/executions/bulkArchive"
  } : {}
}

resource "aws_scheduler_schedule" "daily_archive" {
  for_each = local.archive_targets

  name                = "${var.prefix}-daily-archive-${each.key}"
  schedule_expression = var.archive_records_config.schedule_expression

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.private_api.arn
    role_arn = aws_iam_role.scheduler.arn

    input = jsonencode({
      httpMethod = "POST"
      resource   = "/{proxy+}"
      headers = {
        "Content-Type" = "application/json"
      }
      path = each.value
      body = jsonencode({
        updateLimit    = var.archive_records_config.update_limit
        batchSize      = var.archive_records_config.batch_size
        expirationDays = var.archive_records_config.expiration_days
      })
    })
  }
}
