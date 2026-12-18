'use strict';

const test = require('ava');
const Mutex = require('../Mutex');

// In-memory stand-in for the DynamoDB document client. Items are stored by key,
// so a get returns whatever was last put under that key.
const makeFakeDocClient = () => {
  const items = new Map();
  return {
    items,
    get: ({ Key }) => Promise.resolve({ Item: items.get(Key.key) }),
    put: (params) => {
      items.set(params.Item.key, params.Item);
      return Promise.resolve(params);
    },
    delete: ({ Key }) => {
      items.delete(Key.key);
      return Promise.resolve(true);
    },
  };
};

test.beforeEach((t) => {
  t.context.sha = 'someSha';
  t.context.key = 'testKey';
  t.context.owner = 'testOwner';
  t.context.timeout = 123;
  t.context.tableName = 'sometable';
  t.context.stateFingerprint = 'fingerprintHash';
  t.context.getResults = {
    Item: {
      sha: t.context.sha,
      key: t.context.key,
      expire: t.context.timeout,
      owner: t.context.owner,
    },
  };
  t.context.docClient = makeFakeDocClient();
  // start with an existing lock so tests that read the lock find it
  t.context.docClient.items.set(t.context.key, t.context.getResults.Item);
  t.context.mutex = new Mutex(t.context.docClient, t.context.tableName);
});

test('Mutex.writeLock() passes correct params to dynamo docClient', async (t) => {
  const key = t.context.key;
  const timeout = t.context.timeout;
  const sha = t.context.sha;
  const owner = t.context.owner;

  const writeParams = {
    TableName: t.context.tableName,
    Item: {
      key: key,
      expire: 500 + timeout,
      sha: sha,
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
      ':expire': 500,
      ':owner': owner,
    },
  };

  const mutex = t.context.mutex;
  const result = await mutex.writeLock(key, timeout, sha, owner);
  writeParams.Item.expire = result.Item.expire;
  writeParams.ExpressionAttributeValues[':expire'] = result.ExpressionAttributeValues[':expire'];
  t.deepEqual(result, writeParams);
});

test('Mutex.unlock() returns result from docClient', async (t) => {
  const key = t.context.key;
  const gitSHA = t.context.sha;
  const mutex = t.context.mutex;
  const owner = t.context.owner;

  const result = await mutex.unlock(key, gitSHA, owner);
  t.is(result, true);
});

test('Mutex.unlock() throws a CumulusLockError if there is a SHA or owner mismatch', async (t) => {
  const key = t.context.key;
  const gitSha = t.context.sha;
  const owner = t.context.owner;
  const mismatchSha = 'someOtherSha';

  const docClient = { ...t.context.docClient };
  let errorMessage = 'Cannot unlock stack, lock already exists from another build '
                       + `with SHA: ${mismatchSha}, owner: ${owner}, error: Error: test error`;
  docClient.delete = () => {
    throw new Error('test error');
  };
  docClient.get = () => Promise.resolve({
    Item: { sha: 'someOtherSha', key: t.context.key, expire: t.context.timeout, owner: owner },
  });
  let mutex = new Mutex(docClient, 'sometable');
  await t.throwsAsync(
    () => mutex.unlock(key, gitSha, owner),
    { name: 'CumulusLockError', message: errorMessage }
  );

  // check logic path if we have an 'owner' mismatch
  const mismatchOwner = 'someOtherOwner';
  errorMessage = 'Cannot unlock stack, lock already exists from another build '
                       + `with SHA: ${gitSha}, owner: ${mismatchOwner}, error: Error: test error`;

  docClient.get = () => Promise.resolve({
    Item: { sha: gitSha, key: t.context.key, expire: t.context.timeout, owner: 'someOtherOwner' },
  });
  mutex = new Mutex(docClient, 'sometable');
  await t.throwsAsync(
    () => mutex.unlock(key, gitSha, owner),
    { name: 'CumulusLockError', message: errorMessage }
  );
});

test('Mutex.unlock() re-throws error from DynamoDb document client if checkMatchingParams returns a match or no lock', async (t) => {
  const key = t.context.key;
  const gitSha = t.context.sha;
  const owner = t.context.owner;
  const docClient = t.context.docClient;
  docClient.delete = () => {
    throw new Error('test error');
  };
  docClient.get = () => Promise.resolve({});
  const mutex = new Mutex(docClient, 'sometable');
  await t.throwsAsync(
    () => mutex.unlock(key, gitSha, owner),
    { name: 'Error', message: 'test error' }
  );
});

test('Mutex.checkMatchingParams() returns match on matching sha', async (t) => {
  const mutex = t.context.mutex;
  const result = await mutex.checkMatchingParams(t.context.key, t.context.sha, t.context.owner);
  t.is(result, 'match');
});

test('Mutex.checkMatchingParams() returns collision sha on wrong sha', async (t) => {
  const collisionSha = 'someOtherSha';
  const item = { sha: collisionSha };
  const getResults = () => ({ Item: item });
  const docClient = t.context.docClient;
  docClient.get = getResults;
  const mutex = new Mutex(docClient, 'someTable');

  const result = await mutex.checkMatchingParams(t.context.key, t.context.sha, t.context.owner);
  t.is(result, item);
});

test('Mutex.checkMatchingParams() returns noLock if no lock exists', async (t) => {
  const docClient = { ...t.context.docClient };
  const getResults = () => ({});
  docClient.get = getResults;
  const mutex = new Mutex(docClient, 'someTable');
  const result = await mutex.checkMatchingParams(t.context.key, t.context.sha, t.context.owner);
  t.is(result, 'noLock');
});

test('CheckDeployed Mismatch in sha, owner or fingerprint leads to no match and error', async (t) => {
  const docClient = t.context.docClient;
  const mutex = new Mutex(docClient, t.context.tableName);
  const deployedMarkerRecord = { Item: {
    key: `${t.context.key}#deployed`,
    sha: t.context.sha,
    owner: t.context.owner,
    stateFingerprint: t.context.stateFingerprint,
  } };
  await mutex.writeLock(t.context.key, t.context.timeout, t.context.sha, t.context.owner);
  await mutex.markDeployed(t.context.key,
    {
      gitSHA: t.context.sha,
      owner: t.context.owner,
      stateFingerprint: t.context.stateFingerprint,
    });

  const checkRecord = await mutex.checkDeployed(t.context.key,
    {
      gitSHA: t.context.sha,
      owner: t.context.owner,
      stateFingerprint: t.context.stateFingerprint,
    });
  t.deepEqual(deployedMarkerRecord, checkRecord);

  const badCheck = {
    gitSHA: 'differentSha',
    owner: 'differentowner',
    stateFingerprint: 'differentFingerprint',
  };
  await t.throwsAsync(
    () => mutex.checkDeployed(t.context.key, badCheck),
    { name: 'Error', message: `The ${t.context.key}#deployed record: ${JSON.stringify(checkRecord.Item)}, does not match one of the following: sha: ${badCheck.gitSHA}, owner: ${badCheck.owner}, stateFingerprint: ${badCheck.stateFingerprint}` }
  );
});

// validates that even after unlocking the market is still there for lookup
test('unlocking does not delete the marker', async (t) => {
  const mutex = t.context.mutex;
  const docClient = t.context.docClient;
  const deployedMarkerRecord = {
    key: `${t.context.key}#deployed`,
    sha: t.context.sha,
    owner: t.context.owner,
    stateFingerprint: t.context.stateFingerprint,
  };

  await mutex.writeLock(
    t.context.key, t.context.timeout, t.context.sha, t.context.owner
  );

  await mutex.markDeployed(t.context.key,
    { gitSHA: t.context.sha,
      owner: t.context.owner,
      stateFingerprint: t.context.stateFingerprint });

  await mutex.unlock(
    t.context.key, t.context.sha, t.context.owner
  );

  // the lock is gone but the marker is still there
  t.false(docClient.items.has(t.context.key));
  t.true(docClient.items.has(`${t.context.key}#deployed`));

  const checkRecord = await mutex.checkDeployed(
    t.context.key, {
      gitSHA: t.context.sha,
      owner: t.context.owner,
      stateFingerprint: t.context.stateFingerprint,
    }
  );
  t.deepEqual(checkRecord, { Item: deployedMarkerRecord });
});

test('deployed marker can be overwritten by the same owner and throws error if a different owner tries to write', async (t) => {
  const docClient = t.context.docClient;
  const owner = 'firstOwner';
  const mutex = new Mutex(docClient, t.context.tableName);
  const firstMarker = { gitSHA: 'firstSha', owner: owner, stateFingerprint: 'fingerprintOne' };
  await mutex.writeLock(t.context.key, t.context.timeout, firstMarker.gitSHA, firstMarker.owner);
  await mutex.markDeployed(t.context.key, firstMarker);

  t.true(docClient.items.has(`${t.context.key}#deployed`));
  const checkResultFirst = await mutex.checkDeployed(t.context.key, firstMarker);
  // check first record
  t.deepEqual(checkResultFirst, {
    Item: {
      key: `${t.context.key}#deployed`,
      sha: firstMarker.gitSHA,
      owner: firstMarker.owner,
      stateFingerprint: firstMarker.stateFingerprint,
    },
  });

  const secondMarker = { gitSHA: 'secondSha', owner: owner, stateFingerprint: 'fingerprintTwo' };
  await mutex.markDeployed(t.context.key, secondMarker);
  t.true(docClient.items.has(`${t.context.key}#deployed`));
  const checkResultSecond = await mutex.checkDeployed(t.context.key, secondMarker);

  t.deepEqual(checkResultSecond, {
    Item: {
      key: `${t.context.key}#deployed`,
      sha: secondMarker.gitSHA,
      owner: secondMarker.owner,
      stateFingerprint: secondMarker.stateFingerprint,
    },
  });

  // verify that a differet owner (different PR, new full branch run) can't overwrite a marker
  await t.throwsAsync(
    () => mutex.markDeployed(t.context.key, { gitSHA: t.context.sha, owner: t.context.owner, stateFingerprint: 'fingerprintThree' }),
    { name: 'Error', message: `The #deployed record has a different owner: ${owner}` }
  );
});
