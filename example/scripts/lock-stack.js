// *** Note - updates to dynamodbDocClient may not be reflected in this script in CI
// see: https://github.com/nasa/cumulus/blob/master/bamboo/cleanup-integration-tests.sh
/* eslint no-console: "off" */

'use strict';

/**
 * Functionality for locking stacks with expiration and SHA tracking
 *
 * To use this, a DynamoDB table is required with the primary partition key being
 * a string - 'key' and no sort key. The table name should be set in LOCK_TABLE_NAME
 */

const { dynamodbDocClient } = require('@cumulus/aws-client/services');
const Mutex = require('./lib/Mutex');
const usage = 'lock-stack.js lock SHA stackname/deployment true/false \n lock-stack.js confirmLock SHA stackname/deployment\n\n';

class CumulusNoLockError extends Error {
  constructor(message) {
    super(message);
    this.name = this.constructor.name;
    this.code = this.name;
  }
}

const LOCK_TABLE_NAME = 'cumulus-int-test-lock';
const STACK_EXPIRATION_MS = 120 * 60 * 1000; // 2 hours
const owner = process.env.STACK_LOCK_OWNER;

/**
 * lockOperation
 *
 * @param {string} operation           - confirmLock or lock
 * @param {string} gitSHA              - git SHA to add to sha lock column
 * @param {string} deployment          - Deployment/stack name
 * @param {string} shouldLock          - true/false flag to add or remove the lock when used with
 * lock operation.  Only used in locking operations
 * @param {string} fingerprint         - a simple string has of S3 terraform state files
 * used to help create unique identifiers for a given stack state
 * @param stateFingerprint
 * @returns {Promise}                  - On success, returns resolved promise
 * @throws {CumulusLockCollisionError} - On 'confirmLock' missing a lock
 * @throws {CumulusNoLockError}        - on 'lock' locking collision
 */
async function lockOperation(operation, gitSHA, deployment, shouldLock, stateFingerprint) {
  const mutex = new Mutex(dynamodbDocClient({
    marshallOptions: { convertEmptyValues: true },
  }), LOCK_TABLE_NAME);

  if (operation === 'confirmLock') {
    const lockSHA = await mutex.checkMatchingParams(deployment, gitSHA, owner);
    if (lockSHA === 'noLock') {
      throw new CumulusNoLockError(`No lock exists: ${deployment} - ${gitSHA}`);
    } else if (lockSHA !== 'match') {
      throw new Error(`Build with SHA ${JSON.stringify(lockSHA)} has provisioned this stack - you must re-run the full build`);
    }
    return Promise.resolve();
  }

  if (operation === 'lock') {
    if (shouldLock === 'true') {
      return mutex.writeLock(deployment, STACK_EXPIRATION_MS, gitSHA, owner);
    }
    if (shouldLock === 'false') {
      return mutex.unlock(deployment, gitSHA, owner);
    }
    throw new Error(`Invalid lock status ${shouldLock}, it must be true or false`);
  }

  if (operation === 'checkDeployed') {
    return mutex.checkDeployed(deployment, { gitSHA, owner, stateFingerprint });
  }

  if (operation === 'markDeployed') {
    return mutex.markDeployed(deployment, { gitSHA, owner, stateFingerprint });
  }

  if (operation === 'clearDeployed') {
    return mutex.clearDeployed(deployment);
  }
  throw new Error(`Invalid operation ${operation} selected.   Please choose 'lock' or 'confirmLock'. \n Usage:\n\n ${usage}`);
}

/**
 * Usage
 * --------
 * node lock-stack.js lock SHA stackname/deployment true/false
 *   Set stack lock status to true/false with SHA key.
 *   Exits code 1 if an unknown error occurs, error code 100 if a insert collision due to
 *   write constraints.
 *
 * `node lock-stack.js confirmLock SHA stackname/deployment`
 *   Check lock status for a stack.
 *   Exits code 1 if another stack has provisioned a lock for this SHA or
 *   if a general error is thrown, and 101 if no lock exists.
 */
lockOperation(...process.argv.slice(2, 7)).catch((error) => {
  console.dir(error);
  process.exitCode = 100;
  if (error.code === 'CumulusNoLockError') {
    process.exitCode = 101;
  } else if (!(error.name === 'ConditionalCheckFailedException' || error.code === 'CumulusLockError')) {
    process.exitCode = 1;
  }
});
