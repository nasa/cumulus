import { APIGatewayClient } from '@aws-sdk/client-api-gateway';
import { AthenaClient } from '@aws-sdk/client-athena';
import { CloudFormation } from '@aws-sdk/client-cloudformation';
import { DynamoDB } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocument, TranslateConfig } from '@aws-sdk/lib-dynamodb';
import { DynamoDBStreamsClient } from '@aws-sdk/client-dynamodb-streams';
import { Kinesis } from '@aws-sdk/client-kinesis';
import { KMS } from '@aws-sdk/client-kms';
import { Lambda } from '@aws-sdk/client-lambda';
import { CloudWatchEvents } from '@aws-sdk/client-cloudwatch-events';
import { Scheduler } from '@aws-sdk/client-scheduler';
import { S3, S3ClientConfig } from '@aws-sdk/client-s3';
import { SecretsManager } from '@aws-sdk/client-secrets-manager';
import { SFN } from '@aws-sdk/client-sfn';
import { SQS } from '@aws-sdk/client-sqs';
import { SNS } from '@aws-sdk/client-sns';
import { SSM } from '@aws-sdk/client-ssm';
import { STS } from '@aws-sdk/client-sts';
import { ECS } from '@aws-sdk/client-ecs';
import { EC2 } from '@aws-sdk/client-ec2';

import awsClient from './client';

export const apigateway = awsClient(APIGatewayClient, '2015-07-09');
export const athena = awsClient(AthenaClient, '2017-05-18');
export const ecs = awsClient(ECS, '2014-11-13');
export const ec2 = awsClient(EC2, '2016-11-15');
export const cloudwatchevents = awsClient(CloudWatchEvents, '2015-10-07');
export const scheduler = awsClient(Scheduler, '2021-06-30');
export const dynamodb = awsClient(DynamoDB, '2012-08-10');
export const dynamodbstreams = awsClient(DynamoDBStreamsClient, '2012-08-10');
export const dynamodbDocClient = (docClientOptions?: TranslateConfig, dynamoOptions?: object) =>
  DynamoDBDocument.from(
    awsClient(DynamoDB, '2012-08-10')(dynamoOptions),
    docClientOptions
  );
export const cf = awsClient(CloudFormation, '2010-05-15');
export const kinesis = awsClient(Kinesis, '2013-12-02');
export const kms = awsClient(KMS, '2014-11-01');
export const lambda = awsClient(Lambda, '2015-03-31');
export const s3 = (serviceOptions?: S3ClientConfig) => awsClient(S3, '2006-03-01', serviceOptions)();
export const secretsManager = awsClient(SecretsManager, '2017-10-17');
export const sfn = awsClient(SFN, '2016-11-23');
export const sns = awsClient(SNS, '2010-03-31');
export const sqs = awsClient(SQS, '2012-11-05');
export const ssm = awsClient(SSM, '2014-11-06');
export const sts = awsClient(STS, '2011-06-15');
