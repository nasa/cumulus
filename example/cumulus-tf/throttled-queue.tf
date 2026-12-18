resource "aws_sqs_queue" "throttled_queue" {
  name                       = "${var.prefix}-ThrottledQueue"
  receive_wait_time_seconds  = 20
  visibility_timeout_seconds = 60
}

resource "aws_iam_role" "throttled_queue_watcher_scheduler" {
  name = "${var.prefix}-throttled_queue_watcher_scheduler"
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

resource "aws_iam_role_policy" "throttled_queue_watcher_scheduler" {
  name = "${var.prefix}-throttled_queue_watcher_invoke_lambda"
  role = aws_iam_role.throttled_queue_watcher_scheduler.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "lambda:InvokeFunction"
        Resource = module.cumulus.sqs2sfThrottle_lambda_function_arn
      }
    ]
  })
}

resource "aws_scheduler_schedule" "throttled_queue_watcher" {
  name                = "${var.prefix}-throttled_queue_watcher"
  schedule_expression = "rate(1 minute)"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = module.cumulus.sqs2sfThrottle_lambda_function_arn
    role_arn = aws_iam_role.throttled_queue_watcher_scheduler.arn

    input = jsonencode({
      messageLimit = 500
      queueUrl     = aws_sqs_queue.throttled_queue.id
      timeLimit    = 60
    })
  }

  lifecycle {
    create_before_destroy = true
  }
}
