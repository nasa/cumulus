//@ts-check

'use strict';

const cloneDeep = require('lodash/cloneDeep');
const get = require('lodash/get');
const isNil = require('lodash/isNil');
const set = require('lodash/set');
const omit = require('lodash/omit');

const {
  AddPermissionCommand,
  DeleteEventSourceMappingCommand,
  GetPolicyCommand,
  RemovePermissionCommand,
  ListEventSourceMappingsCommand,
  UpdateEventSourceMappingCommand,
  CreateEventSourceMappingCommand,
  EventSourcePosition,
} = require('@aws-sdk/client-lambda');
const {
  CreateScheduleCommand,
  FlexibleTimeWindowMode,
  UpdateScheduleCommand,
} = require('@aws-sdk/client-scheduler');

const awsServices = require('@cumulus/aws-client/services');
const { lambda, scheduler } = require('@cumulus/aws-client/services');
const CloudwatchEvents = require('@cumulus/aws-client/CloudwatchEvents');
const Logger = require('@cumulus/logger');
const s3Utils = require('@cumulus/aws-client/S3');
const workflows = require('@cumulus/common/workflows');
const { sqsQueueExists } = require('@cumulus/aws-client/SQS');
const { invoke } = require('@cumulus/aws-client/Lambda');
const { RulePgModel } = require('@cumulus/db');
const { ValidationError } = require('@cumulus/errors');
const { getRequiredEnvVar } = require('@cumulus/common/env');

const { listRules } = require('@cumulus/api-client/rules');
const { omitDeepBy, removeNilProperties } = require('@cumulus/common/util');

const {
  SubscribeCommand,
  UnsubscribeCommand,
  ListSubscriptionsByTopicCommand,
} = require('@aws-sdk/client-sns');

const { handleScheduleEvent } = require('../lambdas/sf-scheduler');
const { isResourceNotFoundException, ResourceNotFoundError } = require('./errors');
const { getSnsTriggerPermissionId } = require('./snsRuleHelpers');
const { recordIsValid } = require('./schema');
const ruleSchema = require('./schemas').rule;

/**
 * @typedef {import('@cumulus/types/api/rules').PayloadRuleRecord} PayloadRuleRecord
 * @typedef {import('@cumulus/types/api/rules').RuleRecord} RuleRecord

 * @typedef {import('knex').Knex} Knex
 */

const log = new Logger({ sender: '@cumulus/rulesHelpers' });

/**
 * Builds the parameter object required to create or update an AWS EventBridge Scheduler schedule.
 *
 * @param {RuleRecord} item - The rule item.
 * @param {Object} payload - The payload data to be sent to the target.
 * @returns {import('@aws-sdk/client-scheduler').CreateScheduleCommandInput}
 *   The formatted EventBridge Scheduler parameters.
 */
const buildScheduleParams = (item, payload) => ({
  Name: `${process.env.stackName}-${item.name}`,
  ScheduleExpression: item.rule.value,
  State: item.state,
  Description: 'Schedule created by cumulus-api',
  FlexibleTimeWindow: {
    Mode: FlexibleTimeWindowMode.OFF,
  },
  Target: {
    Arn: process.env.invokeArn,
    RoleArn: process.env.schedulerRoleArn,
    Input: JSON.stringify(omit(payload, 'template')),
  },
});

/**
 * Deletes a legacy CloudWatch Events rule and its associated Lambda target,
 * ignoring errors if either resource does not exist.
 *
 * @param {string} name - The name of the legacy CloudWatch Events rule to delete.
 * @returns {Promise<void>} Resolves when the target and rule have been deleted or verified absent.
 */
const deleteLegacyCloudWatchRule = async (name) => {
  try {
    await CloudwatchEvents.deleteTarget('lambdaTarget', name);
  } catch (error) {
    if (error.name !== 'ResourceNotFoundException') {
      throw error;
    }
  }

  try {
    await CloudwatchEvents.deleteEvent(name);
  } catch (error) {
    if (error.name !== 'ResourceNotFoundException') {
      throw error;
    }
  }
};

/**
 * fetch all rules in the Cumulus API
 *
 * @param {Object} params - function params
 * @param {number} [params.pageNumber] - current page of API results
 * @param {number} [params.pageSize] - database query page size used when calling listRules
 * @param {Array<Object>} [params.rules] - partial rules Array
 * @param {Object} [params.queryParams] - API query params, empty query returns all rules
 * @returns {Promise<Array<Object>>} all matching rules
 */
async function fetchRules({ pageNumber = 1, pageSize = 100, rules = [], queryParams = {} }) {
  const query = { ...queryParams, page: pageNumber, limit: pageSize };
  const apiResponse = await listRules({
    prefix: process.env.stackName,
    query,
  });
  const responseBody = JSON.parse(apiResponse.body);
  if (responseBody.results.length > 0) {
    return fetchRules({
      pageNumber: (pageNumber + 1),
      pageSize,
      rules: rules.concat(responseBody.results),
      queryParams,
    });
  }
  return rules;
}

async function fetchEnabledRules() {
  return await fetchRules({ queryParams: { state: 'ENABLED' } });
}

const collectionRuleMatcher = (rule, collection, logger = log) => {
  // Match as much collection info as we found in the message
  const ruleCollectionName = get(rule, 'collection.name');
  const ruleCollectionVersion = get(rule, 'collection.version');

  const nameMatch = collection.name
    ? ruleCollectionName === collection.name
    : true;
  const versionMatch = collection.version
    ? ruleCollectionVersion === collection.version
    : true;

  if (!nameMatch || !versionMatch) {
    logger.info(`Rule collection name - ${ruleCollectionName} - or Rule collection version - ${ruleCollectionVersion} - does not match collection - ${JSON.stringify(collection)}`);
  }

  return nameMatch && versionMatch;
};

const filterRulesbyCollection = (rules, collection = {}, logger = log) => rules.filter(
  (rule) => collectionRuleMatcher(rule, collection, logger)
);

const filterRulesByRuleParams = (rules, ruleParams) => rules.filter(
  (rule) => {
    const typeMatch = ruleParams.type ? get(ruleParams, 'type') === rule.rule.type : true;
    const collectionMatch = collectionRuleMatcher(rule, ruleParams);
    const skipMismatch = ruleParams?.allowProviderMismatchOnRuleFilter
      || rule.meta?.allowProviderMismatchOnRuleFilter || false;
    const providerMatch = rule.provider && ruleParams.provider && !skipMismatch
      ? ruleParams.provider === rule.provider
      : true;
    if (!providerMatch) {
      log.info(`Rule provider name - ${rule.provider} - does not match provider - ${ruleParams.provider}`);
    }
    const sourceArnMatch = ruleParams.sourceArn
      ? get(ruleParams, 'sourceArn') === rule.rule.value
      : true;
    return typeMatch && collectionMatch && providerMatch && sourceArnMatch;
  }
);

const getMaxTimeoutForRules = (rules) => rules.reduce(
  (prevMax, rule) => {
    const ruleTimeout = get(rule, 'meta.visibilityTimeout');
    if (!ruleTimeout) return prevMax;
    return Math.max(
      prevMax || 0,
      ruleTimeout
    );
  },
  undefined
);

function lookupCollectionInEvent(eventObject) {
  // standard case (collection object), or CNM case
  return removeNilProperties({
    name: get(eventObject, 'collection.name', get(eventObject, 'collection')),
    version: get(eventObject, 'collection.version', get(eventObject, 'product.dataVersion')),
    dataType: get(eventObject, 'collection.dataType'),
  });
}

const lookupProviderInEvent = (eventObject) =>
  get(eventObject, 'provider.id', get(eventObject, 'provider'));

/**
 * Build payload from rule for lambda invocation
 *
 * @param {PayloadRuleRecord} rule - API rule with possible cumulus_metadata object
 *
 * @returns lambda invocation payload
 */
async function buildPayload(rule) {
  // makes sure the workflow exists
  const bucket = getRequiredEnvVar('system_bucket');
  const stack = getRequiredEnvVar('stackName');
  if (!rule?.workflow) {
    throw new Error(`Rule ${rule} does not have a workflow defined, and cannot generate a workflow payload`);
  }
  const workflowFileKey = workflows.getWorkflowFileKey(stack, rule.workflow);

  const exists = await s3Utils.fileExists(bucket, workflowFileKey);
  if (!exists) throw new Error(`Workflow doesn\'t exist: s3://${bucket}/${workflowFileKey} for ${rule.name}`);

  const fullDefinition = await s3Utils.getJsonS3Object(
    bucket,
    workflowFileKey
  );
  const template = await s3Utils.getJsonS3Object(bucket, workflows.templateKey(stack));

  return {
    template,
    definition: {
      name: fullDefinition.name,
      arn: fullDefinition.arn,
    },
    provider: rule.provider,
    collection: rule.collection,
    meta: get(rule, 'meta', {}),
    cumulus_meta: get(rule, 'cumulus_meta', {}),
    payload: get(rule, 'payload', {}),
    queueUrl: rule.queueUrl,
    executionNamePrefix: rule.executionNamePrefix,
    asyncOperationId: rule.asyncOperationId,
  };
}

/**
 * Queue a workflow message for the kinesis/sqs rule with the message passed
 * to stream/queue as the payload
 *
 * @param {RuleRecord} rule - rule to queue the message for
 * @param {Object} eventObject - message passed to stream/queue
 * @param {Object} eventSource - source information of the event
 * @returns {Promise} promise resolved when the message is queued
 */
async function queueMessageForRule(rule, eventObject, eventSource) {
  const collectionInNotification = lookupCollectionInEvent(eventObject);
  const collection = (collectionInNotification.name && collectionInNotification.version)
    ? collectionInNotification
    : rule.collection;
  const item = {
    ...rule,
    collection,
    meta: eventSource ? { ...rule.meta, eventSource } : rule.meta,
    payload: eventObject,
  };

  const payload = await buildPayload(item);
  return handleScheduleEvent(payload);
}

/**
 * Check if a rule's event source mapping is shared with other rules
 *
 * @param {Knex}    knex      - DB client
 * @param {RuleRecord} rule   - the rule item
 * @param {Object}  eventType - the rule's event type
 * @returns {Promise<boolean>} return true if other rules share the same event source mapping
 */
async function isEventSourceMappingShared(knex, rule, eventType) {
  const rulePgModel = new RulePgModel();
  // Query for count of any other rule that has the same type and arn
  const params = {
    type: rule.rule.type,
    ...eventType,
  };
  const [result] = await rulePgModel.count(knex, [[params]]);

  return (result.count > 1);
}

/**
 * Deletes an event source from an event lambda function
 *
 * @param {Knex}    knex      - DB client
 * @param {RuleRecord} rule   - the rule item
 * @param {string}  eventType - kinesisSourceEvent type ['arn', 'log_event_arn']
 * @param {{log_event_arn?: string, arn?: string}} id        - event source id
 * @returns {Promise} the response from event source delete
 */
async function deleteKinesisEventSource(knex, rule, eventType, id) {
  if (!(await isEventSourceMappingShared(knex, rule, id))) {
    const params = {
      UUID: id[eventType],
    };
    log.info(`Deleting event source with UUID ${id[eventType]}`);
    return lambda().send(new DeleteEventSourceMappingCommand(params));
  }
  log.info(`Event source mapping is shared with another rule. Will not delete kinesis event source for ${rule.name}`);
  return undefined;
}

// @typedef { typeof deleteKinesisEventSource } deleteKinesisEventSource

/**
 * Determine whether an event source mapping belongs to this deployment, i.e. is the
 * mapping between the given Kinesis stream and this stack's Lambda function
 *
 * @param {string} uuid           - event source mapping UUID
 * @param {string} functionName   - this stack's Lambda function name
 * @param {string} eventSourceArn - Kinesis stream ARN
 * @returns {Promise<boolean>} true if the mapping belongs to this deployment
 */
async function isEventSourceMappingOwnedByStack(uuid, functionName, eventSourceArn) {
  // A function can have at most one mapping per Kinesis stream, so no pagination is needed
  const { EventSourceMappings = [] } = await lambda().send(
    new ListEventSourceMappingsCommand({
      FunctionName: functionName,
      EventSourceArn: eventSourceArn,
    })
  );
  return EventSourceMappings.some((mapping) => mapping.UUID === uuid);
}

/**
 * Delete event source mappings for all mappings in the kinesisSourceEvents
 *
 * A mapping that no longer exists (ResourceNotFoundException) is skipped.
 *
 * A mapping that Lambda refuses to delete with AccessDeniedException is skipped if it does
 * not belong to this deployment. This happens when a rules database is migrated from a
 * Cumulus deployment in another AWS account: migrated Kinesis rules keep the source
 * deployment's `rule.arn`/`rule.logEventArn` mapping UUIDs, which this account cannot
 * delete. Skipping them lets those rules be updated and deleted. Ingestion is unaffected,
 * since incoming records are matched to rules by stream ARN, not by mapping UUID.
 * AccessDeniedException for one of this deployment's own mappings is a genuine IAM
 * permission problem and is rethrown.
 *
 * @param {Knex} knex       - DB client
 * @param {RuleRecord} rule - the rule item
 * @param {{deleteKinesisEventSourceMethod: deleteKinesisEventSource}} testContext -
 * @returns {Promise<Array>} array of responses from the event source deletion
 */
async function deleteKinesisEventSources(knex, rule, testContext = {
  deleteKinesisEventSourceMethod: deleteKinesisEventSource,
}) {
  const deleteKinesisEventSourceMethod = testContext.deleteKinesisEventSourceMethod;
  const kinesisSourceEvents = [
    {
      name: process.env.messageConsumer,
      eventType: 'arn',
      type: {
        arn: rule.rule.arn,
      },
    },
    {
      name: process.env.KinesisInboundEventLogger,
      eventType: 'log_event_arn',
      type: {
        log_event_arn: rule.rule.logEventArn,
      },
    },
  ];
  const deleteEventPromises = kinesisSourceEvents.map((kinesisLambda) =>
    deleteKinesisEventSourceMethod(
      knex,
      rule,
      kinesisLambda.eventType,
      kinesisLambda.type
    ).catch(async (error) => {
      log.error(`Error deleting eventSourceMapping for ${rule.name}: ${error}`);
      if (error.name === 'ResourceNotFoundException') return;

      // Skip a mapping owned by another AWS account; rethrow a genuine IAM denial
      if (error.name === 'AccessDeniedException') {
        const uuid = kinesisLambda.type[kinesisLambda.eventType];
        const isOwned = await isEventSourceMappingOwnedByStack(
          uuid,
          kinesisLambda.name,
          rule.rule.value
        );
        if (!isOwned) {
          log.warn(`Skipping deletion of eventSourceMapping ${uuid} for ${rule.name}: it does not belong to function ${kinesisLambda.name}`);
          return;
        }
      }
      throw error;
    }));
  return await Promise.all(deleteEventPromises);
}

/**
 * Delete a rule's SNS trigger
 * @param {Knex} knex       - DB client
 * @param {RuleRecord} rule - the rule item
 * @returns {Promise} the response from SNS unsubscribe
 */
async function deleteSnsTrigger(knex, rule) {
  // If event source mapping is shared by other rules, don't delete it
  if (await isEventSourceMappingShared(knex, rule, { arn: rule.rule.arn })) {
    log.info(`Event source mapping for ${JSON.stringify(rule)} with type 'arn' is shared by multiple rules, so it will not be deleted.`);
    return Promise.resolve();
  }
  // delete permission statement
  const permissionParams = {
    FunctionName: process.env.messageConsumer,
    StatementId: getSnsTriggerPermissionId(rule),
  };
  try {
    await lambda().send(new RemovePermissionCommand(permissionParams));
  } catch (error) {
    if (isResourceNotFoundException(error)) {
      throw new ResourceNotFoundError(error);
    }
    log.info(`Error attempting to delete permission statement ${JSON.stringify(error)}`);
    throw error;
  }
  // delete sns subscription
  const subscriptionParams = {
    SubscriptionArn: rule.rule.arn,
  };
  log.info(`Successfully deleted SNS subscription for ARN ${rule.rule.arn}.`);
  return awsServices.sns().send(new UnsubscribeCommand(subscriptionParams));
}

/**
 * Delete rule resources by rule type
 * @param {Knex}    knex - DB client
 * @param {RuleRecord} rule - Rule
 */
async function deleteRuleResources(knex, rule) {
  const type = rule.rule.type;
  log.info(`Initiating deletion of rule ${JSON.stringify(rule)}`);
  switch (type) {
  case 'scheduled': {
    // Delete legacy CloudWatch Event target and rule (ignore if already migrated/not found)
    const name = `${process.env.stackName}-${rule.name}`;
    await deleteLegacyCloudWatchRule(name);

    // Delete EventBridge Scheduler schedule (ignore if it's a legacy rule that hasn't migrated)
    try {
      await scheduler().deleteSchedule({ Name: name });
    } catch (error) {
      if (error.name !== 'ResourceNotFoundException') {
        throw error;
      }
    }
    break;
  }
  case 'kinesis': {
    await deleteKinesisEventSources(knex, rule);
    break;
  }
  case 'sns': {
    if (rule.rule.arn) {
      await deleteSnsTrigger(knex, rule);
    }
    break;
  }
  case 'sqs':
  default:
    break;
  }
}

/**
 * Update the event source mapping for SNS type rules.
 *
 * Avoids object mutation by cloning the original rule item.
 *
 * @param {RuleRecord} ruleItem - A rule item
 * @param {string} snsSubscriptionArn
 *   UUID for event source mapping from SNS topic to messageConsumer Lambda
 * @returns {RuleRecord} - Updated rule item
 */
function updateSnsRuleArn(ruleItem, snsSubscriptionArn) {
  const updatedRuleItem = cloneDeep(ruleItem);
  updatedRuleItem.rule.arn = snsSubscriptionArn;
  return updatedRuleItem;
}

/**
   * Validate and update sqs rule with queue property
   *
   * @param {RuleRecord} rule -  the sqs rule
   * @returns {Promise<RuleRecord>} the updated sqs rule
   */
async function validateAndUpdateSqsRule(rule) {
  const queueUrl = rule.rule.value;
  if (!(await sqsQueueExists(queueUrl))) {
    throw new Error(`SQS queue ${queueUrl} does not exist or your account does not have permissions to access it`);
  }

  const qAttrParams = {
    QueueUrl: queueUrl,
    AttributeNames: ['All'],
  };
  const attributes = await awsServices.sqs().getQueueAttributes(qAttrParams);
  if (!attributes.Attributes.RedrivePolicy) {
    throw new Error(`SQS queue ${queueUrl} does not have a dead-letter queue configured`);
  }

  // update rule meta
  if (isNil(get(rule, 'meta.visibilityTimeout'))) {
    set(rule, 'meta.visibilityTimeout', Number.parseInt(attributes.Attributes.VisibilityTimeout, 10));
  }

  if (isNil(get(rule, 'meta.retries'))) set(rule, 'meta.retries', 3);

  return rule;
}

/**
   * Add an event source to a target lambda function
   *
   * @param {RuleRecord} item   - The rule item
   * @param {{ name: string | undefined}}  lambda - The name of the target lambda
   * @returns {Promise}
   */
async function addKinesisEventSource(item, kinesisLambda) {
  // use the existing event source mapping if it already exists and is enabled
  const listParams = {
    FunctionName: kinesisLambda.name,
    EventSourceArn: item.rule.value,
  };
  const mappingInput = new ListEventSourceMappingsCommand(listParams);
  const listData = await awsServices.lambda().send(mappingInput);
  if (listData.EventSourceMappings && listData.EventSourceMappings.length > 0) {
    const currentMapping = listData.EventSourceMappings[0];

    // This is for backwards compatibility. Mappings should no longer be disabled.
    if (currentMapping.State === 'Enabled') {
      return currentMapping;
    }
    return awsServices.lambda().send(
      new UpdateEventSourceMappingCommand({
        UUID: currentMapping.UUID,
        Enabled: true,
      })
    );
  }

  // create event source mapping
  const params = {
    EventSourceArn: item.rule.value,
    FunctionName: kinesisLambda.name,
    StartingPosition: EventSourcePosition.TRIM_HORIZON,
    Enabled: true,
  };
  return awsServices.lambda().send(new CreateEventSourceMappingCommand(params));
}

/**
 * Add event sources for all mappings in the kinesisSourceEvents
 * @param {RuleRecord} rule - The rule item
 * @returns {Promise<Object>}     - Returns arn and logEventArn
 */
async function addKinesisEventSources(rule) {
  const kinesisSourceEvents = [
    {
      name: process.env.messageConsumer,
    },
    {
      name: process.env.KinesisInboundEventLogger,
    },
  ];

  const sourceEventPromises = kinesisSourceEvents.map(
    (kinesisLambda) => addKinesisEventSource(rule, kinesisLambda).catch(
      (error) => {
        log.error(`Error adding eventSourceMapping for ${rule.name}: ${error}`);
        if (error.name !== 'ResourceNotFoundException') throw error;
      }
    )
  );
  const eventAdd = await Promise.all(sourceEventPromises);
  const arn = eventAdd[0].UUID;
  const logEventArn = eventAdd[1].UUID;
  return { arn, logEventArn };
}

/**
 * Checks for existing SNS subscriptions
 *
 * @param {RuleRecord} ruleItem - Rule to check
 *
 * @returns {Promise<Object>}
 *  subExists - boolean
 *  existingSubscriptionArn - ARN of subscription
 *  hasLambdaPermission - boolean
 */
async function checkForSnsSubscriptions(ruleItem) {
  let token;
  let subExists = false;
  let subscriptionArn;
  /* eslint-disable no-await-in-loop */
  do {
    const subsResponse = await awsServices.sns().send(new ListSubscriptionsByTopicCommand({
      TopicArn: ruleItem.rule.value,
      NextToken: token,
    }));
    token = subsResponse.NextToken;
    if (subsResponse.Subscriptions) {
      /* eslint-disable no-loop-func */
      subsResponse.Subscriptions.forEach((sub) => {
        if (sub.Endpoint === process.env.messageConsumer) {
          subExists = true;
          subscriptionArn = sub.SubscriptionArn;
        }
      });
    }
    /* eslint-enable no-loop-func */
    if (subExists) break;
  }
  while (token);

  let hasLambdaPermission = false;
  try {
    const policy = await lambda().send(
      new GetPolicyCommand({ FunctionName: process.env.messageConsumer })
    );
    const statement = JSON.parse(policy.Policy).Statement;
    hasLambdaPermission = statement.some(
      (stmt) => stmt.Sid === getSnsTriggerPermissionId(ruleItem)
    );
  } catch (error) {
    // Ignore ResourceNotFoundException which means the Lambda has NO resource policy at all
    if (!isResourceNotFoundException(error)) {
      log.info(`Error attempting to get permission statement ${JSON.stringify(error)}`);
      throw error;
    }
  }

  return {
    subExists,
    existingSubscriptionArn: subscriptionArn,
    hasLambdaPermission,
  };
}

/**
 * Add SNS event sources
 *
 * @param {RuleRecord} item - The rule item
 * @returns {Promise<string>} - Returns snsSubscriptionArn
 */
async function addSnsTrigger(item) {
  const {
    subExists,
    existingSubscriptionArn,
    hasLambdaPermission,
  } = await checkForSnsSubscriptions(item);
  let subscriptionArn = existingSubscriptionArn;

  /* eslint-enable no-await-in-loop */
  if (!subExists) {
    // create sns subscription
    const subscriptionParams = {
      TopicArn: item.rule.value,
      Protocol: 'lambda',
      Endpoint: process.env.messageConsumer,
      ReturnSubscriptionArn: true,
    };
    const r = await awsServices.sns().send(new SubscribeCommand(subscriptionParams));
    subscriptionArn = r.SubscriptionArn;
  }

  if (!hasLambdaPermission) {
    // create permission to invoke lambda
    const permissionParams = {
      Action: 'lambda:InvokeFunction',
      FunctionName: process.env.messageConsumer,
      Principal: 'sns.amazonaws.com',
      SourceArn: item.rule.value,
      StatementId: getSnsTriggerPermissionId(item),
    };
    await lambda().send(new AddPermissionCommand(permissionParams));
  }
  return subscriptionArn;
}

/**
 * Update the event source mappings for Kinesis type rules.
 *
 * Avoids object mutation by cloning the original rule item.
 *
 * @param {RuleRecord} ruleItem
 *   A rule item
 * @param {Object} ruleArns
 *   An object containing arn and logEventArn values
 * @param {string} ruleArns.arn
 *   UUID for event source mapping from Kinesis stream for messageConsumer Lambda
 * @param {string} ruleArns.logEventArn
 *   UUID for event source mapping from Kinesis stream to KinesisInboundEventLogger Lambda
 * @returns {RuleRecord}
 *   Updated rule item
 */
function updateKinesisRuleArns(ruleItem, ruleArns) {
  const updatedRuleItem = cloneDeep(ruleItem);
  updatedRuleItem.rule.arn = ruleArns.arn;
  updatedRuleItem.rule.logEventArn = ruleArns.logEventArn;
  return updatedRuleItem;
}

/**
 * Adds EventBridge Scheduler schedule and target
 *
 * @param {RuleRecord} item - The rule item
 * @param {unknown} payload - The payload input of the schedule
 * @returns {Promise<void>}
 */
async function addRule(item, payload) {
  const command = new CreateScheduleCommand(buildScheduleParams(item, payload));
  await scheduler().send(command);
}
/**
 * Checks if record is valid
 *
 * @param {any} rule - Object to validate as a Rule Record validation
 * @param {any} rule     - Object to validate as a Rule Record validation
 * @returns {RuleRecord} - Returns if record is valid, throws error otherwise
 */
function validateRecord(rule) {
  const error = new Error('The record has validation errors. ');
  error.name = 'SchemaValidationError';
  if (!rule.name) {
    error.message += 'Rule name is undefined.';
    throw error;
  }
  if (!rule.workflow) {
    error.message += 'Rule workflow is undefined.';
    throw error;
  }
  if (!rule.rule || !rule.rule.type) {
    error.message += 'Rule type is undefined.';
    throw error;
  }

  recordIsValid(rule, ruleSchema, false);

  if (rule.rule.type !== 'onetime' && !rule.rule.value) {
    error.message += `Rule value is undefined for ${rule.rule.type} rule`;
    throw error;
  }
  return rule;
}

/**
 * Invokes lambda for rule rerun
 *
 * @param {RuleRecord} rule
 *
 * @returns {Promise} lambda invocation response
 */
async function invokeRerun(rule) {
  if (rule.state !== 'DISABLED') {
    const payload = await buildPayload(rule);
    await invoke(process.env.invoke, payload);
  } else {
    log.error(`Cannot re-run rule ${rule.name} with a ${rule.state} state, please enable the rule and re-run.`);
    throw new Error(`Cannot re-run rule ${rule.name} with a ${rule.state} state, please enable the rule and re-run.`);
  }
}

/**
 * Updates an existing EventBridge Scheduler schedule, or creates a new one and
 * removes any legacy CloudWatch Events rule if the schedule is not found.
 *
 * @param {RuleRecord} item - The rule item
 * @param {Object} payload - The payload data to be sent to the target.
 * @returns {Promise<void>} Resolves when the schedule is updated or created.
 */
const updateSchedule = async (item, payload) => {
  const params = buildScheduleParams(item, payload);

  try {
    await scheduler().send(new UpdateScheduleCommand(params));
  } catch (error) {
    if (error.name === 'ResourceNotFoundException') {
      await scheduler().send(new CreateScheduleCommand(params));
      await deleteLegacyCloudWatchRule(params.Name);
      return;
    }
    throw error;
  }
};

/**
 * Updates rule trigger for rule object
 *
 * @param {RuleRecord} original - Rule to update trigger for
 * @param {Object} updated  - Updated rule for rule trigger
 * @returns {Promise<RuleRecord>}        - Returns new rule object
 */
async function updateRuleTrigger(original, updated) {
  let resultRule = validateRecord(omitDeepBy(updated, isNil));

  const stateChanged = updated.state && updated.state !== original.state;
  const valueUpdated = updated.rule && updated.rule.value !== original.rule.value;
  const enabled = resultRule.state === 'ENABLED';

  switch (resultRule.rule.type) {
  case 'scheduled': {
    const payload = await buildPayload(resultRule);
    await updateSchedule(resultRule, payload);
    break;
  }
  case 'kinesis':
    if (valueUpdated) {
      const updatedRuleItemArns = await addKinesisEventSources(resultRule);
      resultRule = updateKinesisRuleArns(resultRule,
        updatedRuleItemArns);
    }
    break;
  case 'sns': {
    if (valueUpdated || stateChanged) {
      if (enabled && stateChanged && resultRule.rule.arn) {
        throw new Error('Including rule.arn is not allowed when enabling a disabled rule');
      }

      let snsSubscriptionArn;
      if (enabled) {
        snsSubscriptionArn = await addSnsTrigger(resultRule);
      }
      resultRule = updateSnsRuleArn(resultRule, snsSubscriptionArn);
    }
    break;
  }
  case 'sqs':
    resultRule = await validateAndUpdateSqsRule(resultRule);
    break;
  case 'onetime':
    break;
  default:
    throw new ValidationError(`Rule type \'${resultRule.rule.type}\' not supported.`);
  }

  return resultRule;
}

/**
 * Creates rule trigger for rule
 *
 * @param {Object} ruleItem - Rule to create trigger for
 * @param {Object} testParams - Function to determine to use actual invoke or testInvoke
 * @returns {Promise<RuleRecord>} - Returns new rule object
 */
async function createRuleTrigger(ruleItem, testParams = {}) {
  const candidateRuleItem = omitDeepBy(ruleItem, isNil);

  // the default value for enabled is true
  if (candidateRuleItem.state === undefined) {
    candidateRuleItem.state = 'ENABLED';
  }

  const enabled = candidateRuleItem.state === 'ENABLED';
  const invokeMethod = testParams.invokeMethod || invoke;
  // make sure the name only has word characters
  const re = /\W/;
  if (re.test(ruleItem.name)) {
    throw new ValidationError('Rule name may only contain letters, numbers, and underscores.');
  }

  // Validate rule before kicking off workflows or adding event source mappings
  let newRuleItem = validateRecord(candidateRuleItem);

  const payload = await buildPayload(newRuleItem);
  switch (newRuleItem.rule.type) {
  case 'onetime': {
    if (enabled) {
      await invokeMethod(process.env.invoke, payload);
    }
    break;
  }
  case 'scheduled': {
    await addRule(newRuleItem, payload);
    break;
  }
  case 'kinesis': {
    const ruleArns = await addKinesisEventSources(newRuleItem);
    newRuleItem = updateKinesisRuleArns(newRuleItem, ruleArns);
    break;
  }
  case 'sns': {
    if (enabled) {
      const snsSubscriptionArn = await addSnsTrigger(newRuleItem);
      newRuleItem = updateSnsRuleArn(newRuleItem, snsSubscriptionArn);
    }
    break;
  }
  case 'sqs':
    newRuleItem = await validateAndUpdateSqsRule(newRuleItem);
    break;
  default:
    throw new ValidationError(`Rule type \'${newRuleItem.rule.type}\' not supported.`);
  }
  return newRuleItem;
}

module.exports = {
  buildPayload,
  checkForSnsSubscriptions,
  createRuleTrigger,
  deleteKinesisEventSource,
  deleteKinesisEventSources,
  deleteRuleResources,
  deleteSnsTrigger,
  fetchEnabledRules,
  fetchRules,
  filterRulesbyCollection,
  filterRulesByRuleParams,
  getMaxTimeoutForRules,
  invokeRerun,
  isEventSourceMappingShared,
  lookupCollectionInEvent,
  lookupProviderInEvent,
  queueMessageForRule,
  updateRuleTrigger,
};
