# Shared IAM Role for Watcher Schedules
resource "aws_iam_role" "watchers_scheduler" {
  name = "${var.prefix}_watchers_scheduler"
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

resource "aws_iam_role_policy" "watchers_scheduler" {
  name = "${var.prefix}_watchers_scheduler_invoke_lambda"
  role = aws_iam_role.watchers_scheduler.id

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

# Background Processing Watcher
resource "aws_scheduler_schedule" "background_processing_watcher" {
  name                = "${var.prefix}_background_processing_watcher"
  schedule_expression = "rate(1 minute)"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.sqs2sfThrottle.arn
    role_arn = aws_iam_role.watchers_scheduler.arn

    input = jsonencode({
      messageLimit = var.sf_start_rate == null ? 500 : var.sf_start_rate
      queueUrl     = aws_sqs_queue.background_processing.id
      timeLimit    = 60
    })
  }
}

# sqsMessageConsumer Watcher
resource "aws_scheduler_schedule" "sqs_message_consumer_watcher" {
  name                = "${var.prefix}_sqs_message_consumer_watcher"
  schedule_expression = "rate(1 minute)"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.sqs_message_consumer.arn
    role_arn = aws_iam_role.watchers_scheduler.arn

    input = jsonencode({
      messageLimit = var.sqs_message_consumer_watcher_message_limit
      timeLimit    = var.sqs_message_consumer_watcher_time_limit
    })
  }
}
