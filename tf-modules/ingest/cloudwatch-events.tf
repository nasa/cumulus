# Background Processing Watcher
resource "aws_scheduler_schedule" "background_processing_watcher" {
  name                = "${var.prefix}-background_processing_watcher"
  schedule_expression = "rate(1 minute)"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.sqs2sfThrottle.arn
    role_arn = aws_iam_role.scheduler.arn

    input = jsonencode({
      messageLimit = var.sf_start_rate == null ? 500 : var.sf_start_rate
      queueUrl     = aws_sqs_queue.background_processing.id
      timeLimit    = 60
    })
  }
}

# sqsMessageConsumer Watcher
resource "aws_scheduler_schedule" "sqs_message_consumer_watcher" {
  name                = "${var.prefix}-sqs_message_consumer_watcher"
  schedule_expression = "rate(1 minute)"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.sqs_message_consumer.arn
    role_arn = aws_iam_role.scheduler.arn

    input = jsonencode({
      messageLimit = var.sqs_message_consumer_watcher_message_limit
      timeLimit    = var.sqs_message_consumer_watcher_time_limit
    })
  }
}
