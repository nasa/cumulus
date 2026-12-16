# IAM role for Lambda execution
data "aws_iam_policy_document" "assume_role" {
  statement {
    effect = "Allow"

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }

    actions = ["sts:AssumeRole"]
  }
}
data "aws_iam_policy_document" "ec2_cleanup_policy" {
  statement {
    actions = [
      "ec2:TerminateInstances",
      "ec2:DescribeInstances"
    ]
    resources = ["*"]
  }

  statement {
    actions = [
      "logs:CreateLogGroup",
      "logs:CreateLogStream",
      "logs:DescribeLogStreams",
      "logs:PutLogEvents"
    ]
    resources = ["*"]
  }
}
resource "aws_iam_role" "ec2_cleanup" {
  name               = "ec2_cleanup_role"
  assume_role_policy = data.aws_iam_policy_document.assume_role.json
}

resource "aws_iam_role_policy" "ec2_cleanup" {
  name   = "lambda_ec2_access"
  role   = aws_iam_role.ec2_cleanup.id
  policy = data.aws_iam_policy_document.ec2_cleanup_policy.json
}

# Package the Lambda function code
data "archive_file" "ec2_cleanup" {
  type        = "zip"
  source_file = "${path.module}/index.py"
  output_path = "${path.module}/lambda/index.zip"
}

# Lambda function
resource "aws_lambda_function" "ec2_cleanup" {
  filename         = data.archive_file.ec2_cleanup.output_path
  function_name    = "ec2_cleanup"
  role             = aws_iam_role.ec2_cleanup.arn
  handler          = "index.handler"
  source_code_hash = data.archive_file.ec2_cleanup.output_base64sha256

  runtime = "python3.12"
  timeout = 150
  environment {
    variables = {
      ENVIRONMENT = "sandbox"
      LOG_LEVEL   = "INFO"
    }
  }

  tags = {
    Environment = "production"
    Application = "sandbox"
  }
}

resource "aws_iam_role" "daily_ec2_cleanup_scheduler" {
  name = "daily_ec2_cleanup_scheduler"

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
}

resource "aws_iam_role_policy" "daily_ec2_cleanup_scheduler" {
  name = "daily_ec2_cleanup_invoke_lambda"
  role = aws_iam_role.daily_ec2_cleanup_scheduler.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "lambda:InvokeFunction"
        Resource = aws_lambda_function.ec2_cleanup.arn
      }
    ]
  })
}

resource "aws_scheduler_schedule" "daily_ec2_cleanup" {
  name                = "daily_ec2_cleanup"
  schedule_expression = "cron(0 2 * * ? *)"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.ec2_cleanup.arn
    role_arn = aws_iam_role.daily_ec2_cleanup_scheduler.arn
  }
}
