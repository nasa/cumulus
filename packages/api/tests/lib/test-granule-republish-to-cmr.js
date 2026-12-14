'use strict';

const fs = require('fs');
const path = require('path');
const test = require('ava');
const sinon = require('sinon');
const proxyquire = require('proxyquire');

const cmrClient = require('@cumulus/cmr-client');
const awsServices = require('@cumulus/aws-client/services');
const {
  createBucket,
  recursivelyDeleteS3Bucket,
  s3PutObject,
} = require('@cumulus/aws-client/S3');
const { randomString } = require('@cumulus/common/test-utils');
const { CMRMetaFileNotFound, CMRInternalError } = require('@cumulus/errors');

const { republishGranuleToCmr } = require('../../lib/granule-republish-to-cmr');

// Shared test data copied from the post-to-cmr task
const dataDir = path.join(__dirname, '..', 'data');
const payload = JSON.parse(fs.readFileSync(path.join(dataDir, 'payload.json'), 'utf8'));
const granuleId = payload.input.granules[0].granuleId;
const cmrFileKey = `${granuleId}.cmr.xml`;

const conceptId = 'G1222482316-CUMULUS';
const expectedUatLink = `https://cmr.uat.earthdata.nasa.gov/search/concepts/${conceptId}.echo10`;

// What a stubbed publish2CMR returns (same shape as the real function)
const fakePublishResult = {
  granuleId,
  conceptId,
  link: expectedUatLink,
  metadataFormat: 'echo10',
};
const fakeCmrSettings = { provider: 'CUMULUS', clientId: 'test', username: 'u', password: 'p' };
const fakeKnex = { fake: 'knex' };

/**
 * Build an API granule whose files point at the test bucket
 */
const buildApiGranule = (t, overrides = {}) => ({
  granuleId,
  producerGranuleId: granuleId,
  status: 'completed',
  collectionId: 'MOD11A1___006',
  published: false,
  files: [
    { bucket: t.context.bucket, key: `${granuleId}.hdf`, fileName: `${granuleId}.hdf` },
    { bucket: t.context.bucket, key: cmrFileKey, fileName: cmrFileKey },
  ],
  ...overrides,
});

/**
 * Build fresh injectable stubs for each test (keeps concurrent tests isolated)
 */
const buildStubs = () => ({
  getCmrSettingsMethod: sinon.stub().resolves(fakeCmrSettings),
  publish2CMRMethod: sinon.stub().resolves(fakePublishResult),
  removeFromCMRMethod: sinon.stub().resolves(),
  updateGranuleFromApiMethod: sinon.stub().resolves(),
});

test.before(async (t) => {
  // Bucket holding the real echo10 metadata file
  t.context.bucket = randomString();
  await createBucket(t.context.bucket);
  await s3PutObject({
    Bucket: t.context.bucket,
    Key: cmrFileKey,
    Body: fs.createReadStream(path.join(dataDir, 'meta.xml')),
  });

  // CMR password secret, used only by the real getCmrSettings in integration tests
  t.context.cmrPasswordSecretName = randomString();
  await awsServices.secretsManager().createSecret({
    Name: t.context.cmrPasswordSecretName,
    SecretString: randomString(),
  });

  // Env vars getCmrSettings() reads when called without a config object
  t.context.originalEnv = { ...process.env };
  process.env.CMR_ENVIRONMENT = 'UAT';
  process.env.cmr_provider = 'CUMULUS';
  process.env.cmr_client_id = 'cumulus-test-client';
  process.env.cmr_username = 'cumulus-test-user';
  process.env.cmr_oauth_provider = 'earthdata';
  process.env.cmr_password_secret_name = t.context.cmrPasswordSecretName;
});

test.after.always(async (t) => {
  process.env = t.context.originalEnv;
  await recursivelyDeleteS3Bucket(t.context.bucket);
  await awsServices.secretsManager().deleteSecret({
    SecretId: t.context.cmrPasswordSecretName,
    ForceDeleteWithoutRecovery: true,
  });
});

test('republishGranuleToCmr publishes an unpublished granule without removing it from CMR', async (t) => {
  const stubs = buildStubs();
  const apiGranule = buildApiGranule(t);

  const result = await republishGranuleToCmr({ apiGranule, knex: fakeKnex, ...stubs });

  t.deepEqual(result, {
    granuleId,
    collectionId: apiGranule.collectionId,
    published: true,
    cmrLink: expectedUatLink,
    cmrConceptId: conceptId,
    cmrMetadataFormat: 'echo10',
  });

  t.true(stubs.removeFromCMRMethod.notCalled);
  t.true(stubs.publish2CMRMethod.calledOnce);

  // publish2CMR receives the CMR file object with parsed metadata from S3
  const [cmrFileArg, settingsArg] = stubs.publish2CMRMethod.firstCall.args;
  t.is(cmrFileArg.granuleId, granuleId);
  t.is(cmrFileArg.key, cmrFileKey);
  t.truthy(cmrFileArg.metadataObject, 'metadataObject should be read from S3');
  t.deepEqual(settingsArg, fakeCmrSettings);

  // The DB record is updated with the new CMR state
  t.true(stubs.updateGranuleFromApiMethod.calledOnce);
  const [updateArg, knexArg] = stubs.updateGranuleFromApiMethod.firstCall.args;
  t.like(updateArg, {
    granuleId,
    collectionId: apiGranule.collectionId,
    published: true,
    cmrLink: expectedUatLink,
  });
  t.true(Number.isInteger(updateArg.updatedAt));
  t.is(knexArg, fakeKnex);
});

test('republishGranuleToCmr removes a published granule from CMR before publishing it again', async (t) => {
  const stubs = buildStubs();
  const apiGranule = buildApiGranule(t, { published: true, cmrLink: 'https://old-link' });

  await republishGranuleToCmr({ apiGranule, knex: fakeKnex, ...stubs });

  t.true(stubs.removeFromCMRMethod.calledOnceWithExactly(granuleId, fakeCmrSettings));
  t.true(stubs.publish2CMRMethod.calledOnce);
  t.true(stubs.removeFromCMRMethod.calledBefore(stubs.publish2CMRMethod));
  t.like(stubs.updateGranuleFromApiMethod.firstCall.args[0], {
    published: true,
    cmrLink: expectedUatLink,
  });
});

test('republishGranuleToCmr removes from CMR when only cmrLink is set (same condition as the task)', async (t) => {
  const stubs = buildStubs();
  const apiGranule = buildApiGranule(t, { published: false, cmrLink: 'https://old-link' });

  await republishGranuleToCmr({ apiGranule, knex: fakeKnex, ...stubs });

  t.true(stubs.removeFromCMRMethod.calledOnce);
  t.true(stubs.publish2CMRMethod.calledOnce);
});

test('republishGranuleToCmr throws CMRMetaFileNotFound and makes no CMR or DB calls when there is no metadata file', async (t) => {
  const stubs = buildStubs();
  const apiGranule = buildApiGranule(t, {
    published: true,
    cmrLink: 'https://old-link',
    files: [{ bucket: t.context.bucket, key: `${granuleId}.hdf`, fileName: `${granuleId}.hdf` }],
  });

  await t.throwsAsync(
    republishGranuleToCmr({ apiGranule, knex: fakeKnex, ...stubs }),
    {
      instanceOf: CMRMetaFileNotFound,
      message: `CMR Meta file not found for granule ${granuleId}`,
    }
  );

  // A published granule must not be removed if it cannot be republished
  t.true(stubs.removeFromCMRMethod.notCalled);
  t.true(stubs.publish2CMRMethod.notCalled);
  t.true(stubs.updateGranuleFromApiMethod.notCalled);
});

test('republishGranuleToCmr does not remove the granule from CMR if the metadata file cannot be read', async (t) => {
  const stubs = buildStubs();
  const apiGranule = buildApiGranule(t, { published: true, cmrLink: 'https://old-link' });

  // Simulate an S3 read failure (e.g. PreconditionFailed / NoSuchKey), as the task tests do
  const errorSelector = { code: 'PreconditionFailed', statusCode: 412 };
  const { republishGranuleToCmr: republishWithBadS3 } = proxyquire(
    '../../lib/granule-republish-to-cmr',
    {
      '@cumulus/cmrjs': {
        metadataObjectFromCMRFile: () => {
          throw Object.assign(new Error('S3 read failed'), errorSelector);
        },
      },
    }
  );

  const error = await t.throwsAsync(
    republishWithBadS3({ apiGranule, knex: fakeKnex, ...stubs })
  );

  t.is(error.code, errorSelector.code);
  t.is(error.statusCode, errorSelector.statusCode);
  t.true(stubs.removeFromCMRMethod.notCalled);
  t.true(stubs.publish2CMRMethod.notCalled);
  t.true(stubs.updateGranuleFromApiMethod.notCalled);
});

test('republishGranuleToCmr marks the granule unpublished and rethrows if publish fails after removal', async (t) => {
  const stubs = buildStubs();
  stubs.publish2CMRMethod.rejects(new CMRInternalError('CMR is down'));
  const apiGranule = buildApiGranule(t, { published: true, cmrLink: 'https://old-link' });

  await t.throwsAsync(
    republishGranuleToCmr({ apiGranule, knex: fakeKnex, ...stubs }),
    { instanceOf: CMRInternalError }
  );

  t.true(stubs.removeFromCMRMethod.calledOnce);
  // The DB record now matches CMR (removed, not republished)
  t.true(stubs.updateGranuleFromApiMethod.calledOnce);
  t.like(stubs.updateGranuleFromApiMethod.firstCall.args[0], {
    granuleId,
    collectionId: apiGranule.collectionId,
    published: false,
    cmrLink: null,
  });
});

test('republishGranuleToCmr does not modify the record if publish fails for an unpublished granule', async (t) => {
  const stubs = buildStubs();
  stubs.publish2CMRMethod.rejects(new CMRInternalError('CMR is down'));
  const apiGranule = buildApiGranule(t);

  await t.throwsAsync(
    republishGranuleToCmr({ apiGranule, knex: fakeKnex, ...stubs }),
    { instanceOf: CMRInternalError }
  );

  t.true(stubs.removeFromCMRMethod.notCalled);
  t.true(stubs.updateGranuleFromApiMethod.notCalled);
});

test('republishGranuleToCmr does not publish or update the record if removal from CMR fails', async (t) => {
  const stubs = buildStubs();
  stubs.removeFromCMRMethod.rejects(new CMRInternalError('CMR is down'));
  const apiGranule = buildApiGranule(t, { published: true, cmrLink: 'https://old-link' });

  await t.throwsAsync(
    republishGranuleToCmr({ apiGranule, knex: fakeKnex, ...stubs }),
    { instanceOf: CMRInternalError }
  );

  t.true(stubs.publish2CMRMethod.notCalled);
  t.true(stubs.updateGranuleFromApiMethod.notCalled);
});

test('republishGranuleToCmr passes a cmrProvider override to getCmrSettings', async (t) => {
  const stubs = buildStubs();

  await republishGranuleToCmr({
    apiGranule: buildApiGranule(t),
    knex: fakeKnex,
    cmrProvider: 'MY_PROVIDER',
    ...stubs,
  });

  t.true(stubs.getCmrSettingsMethod.calledOnceWithExactly({ provider: 'MY_PROVIDER' }));
});

test('republishGranuleToCmr calls getCmrSettings with an empty config when no provider is given', async (t) => {
  const stubs = buildStubs();

  await republishGranuleToCmr({ apiGranule: buildApiGranule(t), knex: fakeKnex, ...stubs });

  t.true(stubs.getCmrSettingsMethod.calledOnceWithExactly({}));
});

test('republishGranuleToCmr passes cmrRevisionId to publish2CMR', async (t) => {
  const stubs = buildStubs();

  await republishGranuleToCmr({
    apiGranule: buildApiGranule(t),
    knex: fakeKnex,
    cmrRevisionId: '42',
    ...stubs,
  });

  t.is(stubs.publish2CMRMethod.firstCall.args[2], '42');
});

// ---------------------------------------------------------------------------
// Integration tests (real getCmrSettings/publish2CMR/removeFromCMR,
// CMR client stubbed). Serial because they stub the shared CMR prototype.
// ---------------------------------------------------------------------------

test.serial('republishGranuleToCmr republishes through the real cmrjs functions', async (t) => {
  const ingestStub = sinon.stub(cmrClient.CMR.prototype, 'ingestGranule')
    .callsFake(() => ({ result: { 'concept-id': conceptId } }));
  const deleteStub = sinon.stub(cmrClient.CMR.prototype, 'deleteGranule').resolves();
  t.teardown(() => {
    ingestStub.restore();
    deleteStub.restore();
  });

  const updateGranuleFromApiMethod = sinon.stub().resolves();
  const apiGranule = buildApiGranule(t, { published: true, cmrLink: 'https://old-link' });

  const result = await republishGranuleToCmr({
    apiGranule,
    knex: fakeKnex,
    updateGranuleFromApiMethod,
  });

  t.true(deleteStub.calledOnce);
  t.is(deleteStub.firstCall.args[0], granuleId);
  t.true(ingestStub.calledOnce);
  t.true(deleteStub.calledBefore(ingestStub));

  t.is(result.cmrLink, expectedUatLink);
  t.is(result.cmrConceptId, conceptId);
  t.is(result.cmrMetadataFormat, 'echo10');
  t.like(updateGranuleFromApiMethod.firstCall.args[0], {
    published: true,
    cmrLink: expectedUatLink,
  });
});

test.serial('republishGranuleToCmr fails to republish when CMR is down', async (t) => {
  const ingestStub = sinon.stub(cmrClient.CMR.prototype, 'ingestGranule');
  const deleteStub = sinon.stub(cmrClient.CMR.prototype, 'deleteGranule')
    .throws(new CMRInternalError());
  t.teardown(() => {
    ingestStub.restore();
    deleteStub.restore();
  });

  const updateGranuleFromApiMethod = sinon.stub().resolves();

  await t.throwsAsync(
    republishGranuleToCmr({
      apiGranule: buildApiGranule(t, { published: true, cmrLink: 'https://old-link' }),
      knex: fakeKnex,
      updateGranuleFromApiMethod,
    }),
    { instanceOf: CMRInternalError }
  );

  t.true(ingestStub.notCalled);
  t.true(updateGranuleFromApiMethod.notCalled);
});
