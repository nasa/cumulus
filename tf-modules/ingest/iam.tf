data "aws_iam_policy_document" "application_autoscaling_assume_role_policy" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["application-autoscaling.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "states_assume_role_policy" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["states.${data.aws_region.current.name}.amazonaws.com"]
    }
  }
}

# Scaling role

resource "aws_iam_role" "scaling" {
  name                 = "${var.prefix}-scaling-role"
  assume_role_policy   = data.aws_iam_policy_document.application_autoscaling_assume_role_policy.json
  permissions_boundary = var.permissions_boundary_arn
  tags                 = var.tags
}

data "aws_iam_policy_document" "scaling_policy" {
  statement {
    actions = [
      "application-autoscaling:*",
      "cloudwatch:DeleteAlarms",
      "cloudwatch:DescribeAlarms",
      "cloudwatch:GetMetricStatistics",
      "cloudwatch:PutMetricAlarm",
      "cloudwatch:SetAlarmState",
      "dynamodb:DescribeTable",
      "dynamodb:UpdateTable",
      "ecs:DescribeServices",
      "ecs:UpdateService",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "scaling" {
  name   = "${var.prefix}_scaling_policy"
  role   = aws_iam_role.scaling.id
  policy = data.aws_iam_policy_document.scaling_policy.json
}

# Step role

resource "aws_iam_role" "step" {
  name                 = "${var.prefix}-steprole"
  assume_role_policy   = data.aws_iam_policy_document.states_assume_role_policy.json
  permissions_boundary = var.permissions_boundary_arn
  tags                 = var.tags
}

data "aws_iam_policy_document" "step_policy" {
  statement {
    actions = [
      "lambda:InvokeFunction",
      "ecr:*",
      "cloudtrail:LookupEvents",
      "ecs:RunTask",
      "ecs:StopTask",
      "ecs:DescribeTasks",
      "events:PutEvents",
      "events:PutTargets",
      "events:PutRule",
      "events:DescribeRule",
      "autoscaling:Describe*",
      "cloudwatch:*",
      "logs:*",
      "sns:*",
      "iam:GetPolicy",
      "iam:GetPolicyVersion",
      "iam:GetRole",
      "iam:PassRole",
      "states:StartExecution"
    ]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "step" {
  name   = "${var.prefix}_step_policy"
  role   = aws_iam_role.step.id
  policy = data.aws_iam_policy_document.step_policy.json
}

resource "aws_iam_role" "scheduler" {
  name = "${var.prefix}-cumulus-ingest-scheduler"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Service = "scheduler.amazonaws.com"
        }
        Action = "sts:AssumeRole"
      }
    ]
  })

  tags = var.tags
}

resource "aws_iam_role_policy" "scheduler" {
  name = "${var.prefix}-cumulus-ingest-scheduler"
  role = aws_iam_role.scheduler.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = "lambda:InvokeFunction"
        Resource = [
          aws_lambda_function.sqs2sfThrottle.arn,
          aws_lambda_function.sqs_message_consumer.arn,
        ]
      }
    ]
  })
}
