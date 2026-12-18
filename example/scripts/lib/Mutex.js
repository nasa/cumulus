'use strict';

const CumulusLockError = require('./CumulusLockError');

class Mutex {
  constructor(docClient, tableName) {
    this.docClient = docClient;
    this.tableName = tableName;
  }

  /**
   * Pulls a lock record, checks if sha match
   *
   * @param {string} key - Key
   * @param {string} gitSHA - SHA to check against lock
   * @param owner
   * @returns {string} - 'noLock' if no lock present, 'match' if the lock matches,
   *                      else return SHA of lock conflict
   * @memberof Mutex
   */
  async checkMatchingParams(key, gitSHA, owner) {
    const params = {
      TableName: this.tableName,
      Key: {
        key: key,
      },
    };
    const record = await this.docClient.get(params);
    if (record.Item) {
      return (gitSHA === record.Item.sha && owner === record.Item.owner ? 'match' : record.Item);
    }
    return 'noLock';
  }

  /**
   * Writes a lockfile entry to dynamodb
   *
   * @param {string} key - stack name to write lock for
   * @param {integer} timeoutMs - lock timeout in ms
   * @param {string} gitSHA - sha to write to lock entry
   * @param {string} owner - the unique identifier of a plan run - planKey + buildNumber
   * @returns {Promise<object>} - doc client write result
   * @memberof Mutex
   */
  async writeLock(key, timeoutMs, gitSHA, owner) {
    const now = Date.now();
    const params = {
      TableName: this.tableName,
      Item: {
        key: key,
        expire: now + timeoutMs,
        sha: gitSHA,
        owner: owner,
      },
      ConditionExpression: '#key <> :key OR (#key = :key AND #expire < :expire) OR (#key = :key AND #owner = :owner)',
      ExpressionAttributeNames: {
        '#key': 'key',
        '#expire': 'expire',
        '#owner': 'owner',
      },
      ExpressionAttributeValues: {
        ':key': key,
        ':expire': now,
        ':owner': owner,
      },
    };
    return await this.docClient.put(params);
  }

  /**
   * Remove lock entry
   *
   * @param {string} key - name to unlock
   * @param {string} gitSHA - sha to validate against
   * @param {string} owner - unique identifier for owner of run planKey+buildNumber
   * @returns {Promise<object>} - returns doc client write result
   * @memberof Mutex
   * @throws {CumulusLockError} - Throws lock error if lock collision occurs
   */
  async unlock(key, gitSHA, owner) {
    const params = {
      TableName: this.tableName,
      Key: { key: key },
      ConditionExpression: 'attribute_not_exists(sha) OR (#sha = :sha AND #owner = :owner)',
      ExpressionAttributeNames: {
        '#sha': 'sha',
        '#owner': 'owner',
      },
      ExpressionAttributeValues: {
        ':sha': gitSHA,
        ':owner': owner,
      },
    };

    let deleteResult;
    try {
      deleteResult = await this.docClient.delete(params);
    } catch (error) {
      const paramCheck = await this.checkMatchingParams(key, gitSHA, owner);
      if (!['match', 'noLock'].includes(paramCheck)) {
        throw new CumulusLockError(`Cannot unlock stack, lock already exists from another build with SHA: ${paramCheck.sha}, owner: ${paramCheck.owner}, error: ${error}`);
      }
      throw error;
    }
    return deleteResult;
  }

  /**
   * Put a deployment market into dynamodb that is used as a unique marker
   * for a specific deployment from a specific commit on a specific build build number
   * This is marker used to identify if a given stack state has already been deployed
   * and if we need to redeploy if there have been changes
   *
   * @param {string} key - deployment key
   * @param {object} deployment - details of deployment
   * @param {string} deployment.sha - git commit sha
   * @param {string} deployment.owner - build owner - planKey + buildNumber
   * @param {string} deployment.stateFingerprint - unique fingerprint of stack
   * state calculated from the hash of terraform state files in S3
   */
  async markDeployed(key, { gitSHA, owner, stateFingerprint }) {
    if (!gitSHA || !owner || !stateFingerprint) {
      throw new Error('Unable to mark the stack as deployed, a value for sha, owner, or stateFingerprint is missing');
    }

    // check if the current build owns the lock, preventing another build on same stack taking it
    const safeCheckParams = {
      TableName: this.tableName,
      Key: { key: key },
    };
    const record = await this.docClient.get(safeCheckParams);
    if (!record.Item) {
      throw new Error(`Not marking ${key} as deployed: no lock exists`);
    }
    if (record.Item.owner !== owner) {
      throw new Error(`The #deployed record has a different owner: ${record.Item.owner}`);
    }
    return await this.docClient.put({
      TableName: this.tableName,
      Item: {
        key: `${key}#deployed`,
        sha: gitSHA,
        owner: owner,
        stateFingerprint: stateFingerprint,
      },
    });
  }

  /**
   * Delete an existing deploy marker before another
   * fresh deploy of a new commit
   *
   * @param {*} key - deployment key
   */
  async clearDeployed(key) {
    const params = {
      TableName: this.tableName,
      Key: { key: `${key}#deployed` },
    };
    await this.docClient.delete(params);
  }

  /**
   * Check to see if a given stack already is deployed with the relevant state
   * fingerprint, commit sha, and build owner.   If a conflict is found and error is
   * thrown and will trigger a redeploy
   *
   * @param {string} key - the deployment key we
   * @param {string} sha - the most recent commit sha
   * @param {string} owner - the 'owner' of the current deployment - the planKey + buildNumber to
   * mark a given build as tied to a specific build plan and run number
   * @param {string} stateFingerprint - a deployment fingerprint calculated from the hash of the
   * terraform state objects in s3
   */
  async checkDeployed(key, { gitSHA, owner, stateFingerprint }) {
    const params = {
      TableName: this.tableName,
      Key: { key: `${key}#deployed` },
    };
    const record = await this.docClient.get(params);
    if (!record.Item) {
      throw new Error(`No ${key}#deployed record exists`);
    }
    if (record.Item) {
      if (
        record.Item.sha !== gitSHA
        || record.Item.owner !== owner
        || record.Item.stateFingerprint !== stateFingerprint
      ) {
        throw new Error(`The ${key}#deployed record: ${JSON.stringify(record.Item)}, does not match one of the following: sha: ${gitSHA}, owner: ${owner}, stateFingerprint: ${stateFingerprint}`);
      }
    }
    return record;
  }
}

module.exports = Mutex;
