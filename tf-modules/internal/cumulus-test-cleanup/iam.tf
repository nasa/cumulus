data "aws_iam_policy_document" "assume_lambda_role" {
  statement {
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
    actions = ["sts:AssumeRole"]
  }
}

resource "aws_iam_role" "test_cleanup_lambda_role" {
  name                 = "test_cleanup_lambda_role"
  assume_role_policy   = data.aws_iam_policy_document.assume_lambda_role.json
  permissions_boundary = var.permissions_boundary_arn
  tags                 = var.tags
}

data "aws_iam_policy_document" "test_cleanup_policy_document" {
  statement {
    actions = [
      "ec2:CreateNetworkInterface",
      "ec2:DescribeNetworkInterfaces",
      "ec2:DeleteNetworkInterface"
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
  statement {
    actions = [
      "kinesis:ListStreams",
      "kinesis:DeleteStream"
    ]
    resources = ["*"]
  }
  statement {
    actions = [
      "s3:ListAllMyBuckets",
      "s3:GetBucket*",
      "s3:GetObject*",
      "s3:ListBucket*",
      "s3:DeleteObject",
      "s3:DeleteObjectVersion",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "test_cleanup_lambda_role_policy" {
  name   = "test_cleanup_lambda_role_policy"
  role   = aws_iam_role.test_cleanup_lambda_role.id
  policy = data.aws_iam_policy_document.test_cleanup_policy_document.json
}

resource "aws_iam_role" "cumulus_test_cleanup_scheduler" {
  name = "cumulus_test_cleanup_scheduler"
  tags = var.tags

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

resource "aws_iam_role_policy" "cumulus_test_cleanup_scheduler" {
  name = "cumulus_test_cleanup_invoke_lambda"
  role = aws_iam_role.cumulus_test_cleanup_scheduler.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "lambda:InvokeFunction"
        Resource = aws_lambda_function.cumulus_test_cleanup.arn
      }
    ]
  })
}
