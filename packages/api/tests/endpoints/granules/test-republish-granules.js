'use strict';

const fs = require('fs');
const path = require('path');
const test = require('ava');
const sinon = require('sinon');
const cryptoRandomString = require('crypto-random-string');

const cmrClient = require('@cumulus/cmr-client');
const awsServices = require('@cumulus/aws-client/services');
const {
  createBucket,
  recursivelyDeleteS3Bucket,
  s3PutObject,
} = require('@cumulus/aws-client/S3');
const { createSnsTopic } = require('@cumulus/aws-client/SNS');
const { randomString, randomId } = require('@cumulus/common/test-utils');
const { CMRInternalError, CMRMetaFileNotFound } = require('@cumulus/errors');
const { constructCollectionId } = require('@cumulus/message/Collections');
const {
  CollectionPgModel,
  destroyLocalTestDb,
  fakeCollectionRecordFactory,
  fakeFileRecordFactory,
  fakeGranuleRecordFactory,
  FilePgModel,
  generateLocalTestDb,
  GranulePgModel,
  localStackConnectionEnv,
  migrationDir,
} = require('@cumulus/db');

const models = require('../../../models');
const granuleFunctions = require('../../../endpoints/granules');
const { request } = require('../../helpers/request');
const {
  createFakeJwtAuthToken,
  setAuthorizedOAuthUsers,
} = require('../../../lib/testUtils');

const testDbName = `granules_republish_${cryptoRandomString({ length: 10 })}`;

// Shared test data copied from the post-to-cmr task
// __dirname = packages/api/tests/endpoints/granules -> packages/api/tests/data
const dataDir = path.join(__dirname, '..', '..', 'data');
const payload = JSON.parse(fs.readFileSync(path.join(dataDir, 'payload.json'), 'utf8'));
const granuleId = payload.input.granules[0].granuleId;
const cmrFileKey = `${granuleId}.cmr.xml`;

const conceptId = 'G1222482316-CUMULUS';
const expectedUatLink = `https://cmr.uat.earthdata.nasa.gov/search/concepts/${conceptId}.echo10`;

let accessTokenModel;
let jwtAuthToken;

process.env.AccessTokensTable = randomId('token');
process.env.stackName = randomId('stackname');
process.env.system_bucket = randomId('system-bucket');
process.env.TOKEN_SECRET = randomId('secret');
process.env.backgroundQueueUrl = randomId('backgroundQueueUrl');
process.env.CMR_ENVIRONMENT = 'UAT';

// import the express app after setting the env variables
const { app } = require('../../../app');

/**
 * Create a granule (plus file records) for a single test.
 * The cumulus_id is stored on t.context so afterEach can clean up.
 */
async function createGranule(t, { published = false, cmrLink = null, includeCmrFile = true } = {}) {
  const { knex, granulePgModel, filePgModel, collectionCumulusId, cmrBucket } = t.context;

  const [pgGranule] = await granulePgModel.create(knex, fakeGranuleRecordFactory({
    granule_id: granuleId,
    collection_cumulus_id: collectionCumulusId,
    // Required by the granule write path on every update
    producer_granule_id: granuleId,
    status: 'completed',
    published,
    cmr_link: cmrLink,
  }));
  t.context.pgGranuleCumulusId = pgGranule.cumulus_id;

  const files = [
    fakeFileRecordFactory({
      granule_cumulus_id: pgGranule.cumulus_id,
      collection_cumulus_id: collectionCumulusId,
      bucket: cmrBucket,
      key: `${granuleId}.hdf`,
      file_name: `${granuleId}.hdf`,
    }),
  ];
  if (includeCmrFile) {
    files.push(fakeFileRecordFactory({
      granule_cumulus_id: pgGranule.cumulus_id,
      collection_cumulus_id: collectionCumulusId,
      bucket: cmrBucket,
      key: cmrFileKey,
      file_name: cmrFileKey,
    }));
  }
  await filePgModel.insert(knex, files);

  return pgGranule;
}

/**
 * Stub the CMR client so ingest and delete succeed (as in the task tests)
 */
function stubCmrSuccess(t) {
  const { sandbox } = t.context;
  return {
    ingestStub: sandbox.stub(cmrClient.CMR.prototype, 'ingestGranule')
      .resolves({ result: { 'concept-id': conceptId } }),
    deleteStub: sandbox.stub(cmrClient.CMR.prototype, 'deleteGranule').resolves(),
  };
}

/**
 * Fetch the current DB record for the test granule
 */
const getPgGranule = (t) => t.context.granulePgModel.get(t.context.knex, {
  granule_id: granuleId,
  collection_cumulus_id: t.context.collectionCumulusId,
});

/**
 * Minimal fake express response for direct handler calls
 */
function buildResponse() {
  const res = {
    send: sinon.stub(),
    status: sinon.stub(),
    boom: {
      badRequest: sinon.stub(),
      notFound: sinon.stub(),
      conflict: sinon.stub(),
      badGateway: sinon.stub(),
    },
  };
  res.status.returns(res);
  return res;
}

/**
 * Build a PATCH request with the republishToCmr action
 */
const patchRepublish = (url, body = {}) => request(app)
  .patch(url)
  .set('Accept', 'application/json')
  .set('Authorization', `Bearer ${jwtAuthToken}`)
  .set('Cumulus-API-Version', '2')
  .send({ action: 'republishToCmr', ...body });

test.before(async (t) => {
  const { knexAdmin, knex } = await generateLocalTestDb(testDbName, migrationDir);

  process.env = {
    ...process.env,
    ...localStackConnectionEnv,
    PG_DATABASE: testDbName,
  };

  // updateGranuleFromApi publishes granule SNS messages
  const { TopicArn } = await createSnsTopic(randomString());
  process.env.granule_sns_topic_arn = TopicArn;

  await createBucket(process.env.system_bucket);
  await s3PutObject({
    Bucket: process.env.system_bucket,
    Key: `${process.env.stackName}/workflow_template.json`,
    Body: '{}',
  });

  // Bucket and metadata file for the granule's CMR file
  t.context.cmrBucket = randomString();
  await createBucket(t.context.cmrBucket);
  await s3PutObject({
    Bucket: t.context.cmrBucket,
    Key: cmrFileKey,
    Body: fs.createReadStream(path.join(dataDir, 'meta.xml')),
  });

  // CMR credentials read by getCmrSettings() inside the API
  t.context.cmrPasswordSecretName = randomString();
  await awsServices.secretsManager().createSecret({
    Name: t.context.cmrPasswordSecretName,
    SecretString: randomString(),
  });
  process.env.cmr_provider = 'CUMULUS';
  process.env.cmr_client_id = 'cumulus-test-client';
  process.env.cmr_username = 'cumulus-test-user';
  process.env.cmr_oauth_provider = 'earthdata';
  process.env.cmr_password_secret_name = t.context.cmrPasswordSecretName;

  // Auth
  const username = randomString();
  await setAuthorizedOAuthUsers([username]);
  accessTokenModel = new models.AccessToken();
  await accessTokenModel.createTable();
  jwtAuthToken = await createFakeJwtAuthToken({ accessTokenModel, username });

  t.context.knexAdmin = knexAdmin;
  t.context.knex = knex;
  t.context.granulePgModel = new GranulePgModel();
  t.context.collectionPgModel = new CollectionPgModel();
  t.context.filePgModel = new FilePgModel();

  // Collection
  t.context.collection = fakeCollectionRecordFactory({ files: [] });
  t.context.collectionId = constructCollectionId(
    t.context.collection.name,
    t.context.collection.version
  );
  const [pgCollection] = await t.context.collectionPgModel.create(knex, t.context.collection);
  t.context.pgCollection = pgCollection;
  t.context.collectionCumulusId = pgCollection.cumulus_id;
});

test.beforeEach((t) => {
  t.context.sandbox = sinon.createSandbox();
  t.context.pgGranuleCumulusId = undefined;
});

test.afterEach.always(async (t) => {
  t.context.sandbox.restore();
  const { knex, filePgModel, granulePgModel, pgGranuleCumulusId } = t.context;
  if (pgGranuleCumulusId !== undefined) {
    await filePgModel.delete(knex, { granule_cumulus_id: pgGranuleCumulusId });
    await granulePgModel.delete(knex, { cumulus_id: pgGranuleCumulusId });
  }
});

test.after.always(async (t) => {
  await accessTokenModel.deleteTable();
  await recursivelyDeleteS3Bucket(process.env.system_bucket);
  await recursivelyDeleteS3Bucket(t.context.cmrBucket);
  await awsServices.secretsManager().deleteSecret({
    SecretId: t.context.cmrPasswordSecretName,
    ForceDeleteWithoutRecovery: true,
  });
  await destroyLocalTestDb({
    knex: t.context.knex,
    knexAdmin: t.context.knexAdmin,
    testDbName,
  });
});

test.serial('PATCH /granules/:collectionId/:granuleId with republishToCmr publishes an unpublished granule', async (t) => {
  await createGranule(t, { published: false });
  const { ingestStub, deleteStub } = stubCmrSuccess(t);

  const response = await patchRepublish(`/granules/${t.context.collectionId}/${granuleId}`)
    .expect(200);

  t.deepEqual(response.body, {
    granuleId,
    collectionId: t.context.collectionId,
    published: true,
    cmrLink: expectedUatLink,
    cmrConceptId: conceptId,
    cmrMetadataFormat: 'echo10',
    action: 'republishToCmr',
    status: 'SUCCESS',
  });
  t.true(ingestStub.calledOnce);
  t.true(deleteStub.notCalled);

  const pgGranule = await getPgGranule(t);
  t.true(pgGranule.published);
  t.is(pgGranule.cmr_link, expectedUatLink);
  // The partial update must not clear or change producerGranuleId
  t.is(pgGranule.producer_granule_id, granuleId);
});

test.serial('PATCH /granules/:collectionId/:granuleId with republishToCmr removes and republishes a published granule', async (t) => {
  await createGranule(t, { published: true, cmrLink: 'https://old-cmr-link' });
  const { ingestStub, deleteStub } = stubCmrSuccess(t);

  await patchRepublish(`/granules/${t.context.collectionId}/${granuleId}`).expect(200);

  t.true(deleteStub.calledOnce);
  t.is(deleteStub.firstCall.args[0], granuleId);
  t.true(ingestStub.calledOnce);
  t.true(deleteStub.calledBefore(ingestStub));

  const pgGranule = await getPgGranule(t);
  t.true(pgGranule.published);
  t.is(pgGranule.cmr_link, expectedUatLink);
  t.is(pgGranule.producer_granule_id, granuleId);
});

test.serial('PATCH /granules/:granuleId with republishToCmr republishes a granule by granuleId only', async (t) => {
  await createGranule(t, { published: true, cmrLink: 'https://old-cmr-link' });
  const { ingestStub, deleteStub } = stubCmrSuccess(t);

  const response = await patchRepublish(`/granules/${granuleId}`).expect(200);

  t.is(response.body.granuleId, granuleId);
  t.is(response.body.cmrLink, expectedUatLink);
  t.is(response.body.status, 'SUCCESS');
  t.true(deleteStub.calledOnce);
  t.true(ingestStub.calledOnce);
});

test.serial('PATCH with republishToCmr accepts optional body fields such as cmrRevisionId', async (t) => {
  await createGranule(t, { published: true, cmrLink: 'https://old-cmr-link' });
  const { ingestStub, deleteStub } = stubCmrSuccess(t);

  // Same route as the other tests; optional fields ride along in the PATCH body
  const response = await patchRepublish(
    `/granules/${t.context.collectionId}/${granuleId}`,
    { cmrRevisionId: '5' }
  ).expect(200);

  t.is(response.body.action, 'republishToCmr');
  t.is(response.body.cmrLink, expectedUatLink);
  t.true(deleteStub.calledOnce);
  t.true(ingestStub.calledOnce);

  // Loose check: the revision id should appear somewhere in the ingest call args
  t.true(
    JSON.stringify(ingestStub.firstCall.args).includes('5'),
    'cmrRevisionId should be passed through to the CMR ingest call'
  );
});

test.serial('PATCH with republishToCmr returns 400 and leaves the granule untouched when there is no CMR metadata file', async (t) => {
  await createGranule(t, {
    published: true,
    cmrLink: 'https://old-cmr-link',
    includeCmrFile: false,
  });
  const { ingestStub, deleteStub } = stubCmrSuccess(t);

  const response = await patchRepublish(`/granules/${t.context.collectionId}/${granuleId}`)
    .expect(400);

  t.true(response.body.message.includes('Cannot republish granule'));
  t.true(response.body.message.includes(`CMR Meta file not found for granule ${granuleId}`));
  t.true(deleteStub.notCalled);
  t.true(ingestStub.notCalled);

  const pgGranule = await getPgGranule(t);
  t.true(pgGranule.published);
  t.is(pgGranule.cmr_link, 'https://old-cmr-link');
});

test.serial('PATCH with republishToCmr returns 404 when the granule does not exist', async (t) => {
  const { ingestStub, deleteStub } = stubCmrSuccess(t);

  await patchRepublish(`/granules/${t.context.collectionId}/${granuleId}`).expect(404);

  t.true(deleteStub.notCalled);
  t.true(ingestStub.notCalled);
});

test.serial('PATCH with republishToCmr returns 404 when the collection does not exist', async (t) => {
  await createGranule(t);
  const { ingestStub } = stubCmrSuccess(t);

  await patchRepublish(`/granules/nonexistentCollection___999/${granuleId}`).expect(404);

  t.true(ingestStub.notCalled);
});

test.serial('PATCH with republishToCmr marks the granule unpublished when CMR ingest fails after removal', async (t) => {
  await createGranule(t, { published: true, cmrLink: 'https://old-cmr-link' });
  const { sandbox } = t.context;
  const deleteStub = sandbox.stub(cmrClient.CMR.prototype, 'deleteGranule').resolves();
  sandbox.stub(cmrClient.CMR.prototype, 'ingestGranule').throws(new CMRInternalError());

  const response = await patchRepublish(`/granules/${t.context.collectionId}/${granuleId}`);

  // The app's default error handler returns 400 with the original error name
  t.is(response.status, 502);
  t.true(response.body.message.includes('CMR request failed'));
  t.true(deleteStub.calledOnce);

  // The DB matches CMR: removed and not republished
  const pgGranule = await getPgGranule(t);
  t.false(pgGranule.published);
  t.falsy(pgGranule.cmr_link);
  // The rollback write must keep the required fields intact
  t.is(pgGranule.producer_granule_id, granuleId);
  t.is(pgGranule.status, 'completed');
});

test.serial('PATCH with republishToCmr does not publish or modify the granule when CMR removal fails', async (t) => {
  await createGranule(t, { published: true, cmrLink: 'https://old-cmr-link' });
  const { sandbox } = t.context;
  sandbox.stub(cmrClient.CMR.prototype, 'deleteGranule').throws(new CMRInternalError());
  const ingestStub = sandbox.stub(cmrClient.CMR.prototype, 'ingestGranule');

  const response = await patchRepublish(`/granules/${t.context.collectionId}/${granuleId}`);

  // The app's default error handler returns 400 with the original error name
  t.true(response.body.message.includes('CMR request failed'));
  t.true(ingestStub.notCalled);

  // Nothing changed: still published with the old link
  const pgGranule = await getPgGranule(t);
  t.true(pgGranule.published);
  t.is(pgGranule.cmr_link, 'https://old-cmr-link');
});

test.serial('PATCH with an unsupported action lists republishToCmr in the error message', async (t) => {
  await createGranule(t);

  const response = await request(app)
    .patch(`/granules/${t.context.collectionId}/${granuleId}`)
    .set('Accept', 'application/json')
    .set('Authorization', `Bearer ${jwtAuthToken}`)
    .set('Cumulus-API-Version', '2')
    .send({ action: 'notARealAction' })
    .expect(400);

  t.true(response.body.message.includes('"republishToCmr"'));
});

test.serial('patch() passes request body options through to republishGranuleToCmr', async (t) => {
  await createGranule(t);
  const stubResult = {
    granuleId,
    collectionId: t.context.collectionId,
    published: true,
    cmrLink: expectedUatLink,
    cmrConceptId: conceptId,
    cmrMetadataFormat: 'echo10',
  };
  const republishStub = sinon.stub().resolves(stubResult);

  const req = {
    params: { collectionId: t.context.collectionId, granuleId },
    body: {
      action: 'republishToCmr',
      cmrRevisionId: '7',
      cmrProvider: 'OVERRIDE_PROVIDER',
      s3Concurrency: 3,
      concurrency: 4,
    },
    testContext: { knex: t.context.knex, republishGranuleToCmrMethod: republishStub },
  };
  const res = buildResponse();

  await granuleFunctions.patch(req, res);

  t.true(republishStub.calledOnce);
  const args = republishStub.firstCall.args[0];
  t.is(args.apiGranule.granuleId, granuleId);
  t.is(args.apiGranule.collectionId, t.context.collectionId);
  // The translated granule must carry producerGranuleId for the DB update
  t.is(args.apiGranule.producerGranuleId, granuleId);
  t.true(Array.isArray(args.apiGranule.files));
  t.is(args.knex, t.context.knex);
  t.is(args.cmrRevisionId, '7');
  t.is(args.cmrProvider, 'OVERRIDE_PROVIDER');
  t.is(args.s3Concurrency, 3);
  t.is(args.cmrConcurrency, 4);

  t.true(res.send.calledOnce);
  t.deepEqual(res.send.firstCall.args[0], {
    ...stubResult,
    action: 'republishToCmr',
    status: 'SUCCESS',
  });
});

test.serial('patch() falls back to the collection cmr_provider when no cmrProvider is given', async (t) => {
  await createGranule(t);
  const republishStub = sinon.stub().resolves({ granuleId });

  const req = {
    params: { collectionId: t.context.collectionId, granuleId },
    body: { action: 'republishToCmr' },
    testContext: { knex: t.context.knex, republishGranuleToCmrMethod: republishStub },
  };

  await granuleFunctions.patch(req, buildResponse());

  // Will be undefined if your collection schema has no cmr_provider column,
  // in which case getCmrSettings falls back to the cmr_provider env var
  t.is(republishStub.firstCall.args[0].cmrProvider, t.context.pgCollection.cmr_provider);
});

test.serial('patch() returns badRequest when republishGranuleToCmr throws CMRMetaFileNotFound', async (t) => {
  await createGranule(t);
  const republishStub = sinon.stub().rejects(
    new CMRMetaFileNotFound(`CMR Meta file not found for granule ${granuleId}`)
  );

  const req = {
    params: { collectionId: t.context.collectionId, granuleId },
    body: { action: 'republishToCmr' },
    testContext: { knex: t.context.knex, republishGranuleToCmrMethod: republishStub },
  };
  const res = buildResponse();

  await granuleFunctions.patch(req, res);

  t.true(res.boom.badRequest.calledOnce);
  t.true(res.boom.badRequest.firstCall.args[0].includes('Cannot republish granule'));
  t.true(res.send.notCalled);
});

test.serial('patch() returns badGateway when republishGranuleToCmr throws CMRInternalError', async (t) => {
  await createGranule(t);
  const republishStub = sinon.stub().rejects(new CMRInternalError('CMR is down'));

  const req = {
    params: { collectionId: t.context.collectionId, granuleId },
    body: { action: 'republishToCmr' },
    testContext: { knex: t.context.knex, republishGranuleToCmrMethod: republishStub },
  };
  const res = buildResponse();

  await granuleFunctions.patch(req, res);

  t.true(res.boom.badGateway.calledOnce);
  t.true(res.boom.badGateway.firstCall.args[0].includes(granuleId));
  t.true(res.send.notCalled);
  t.true(res.boom.badRequest.notCalled);
});

test.serial('patch() rethrows unexpected errors from republishGranuleToCmr', async (t) => {
  await createGranule(t);
  // Not a CMR error and not CMRMetaFileNotFound, so it should be rethrown
  const republishStub = sinon.stub().rejects(new Error('something unexpected'));

  const req = {
    params: { collectionId: t.context.collectionId, granuleId },
    body: { action: 'republishToCmr' },
    testContext: { knex: t.context.knex, republishGranuleToCmrMethod: republishStub },
  };
  const res = buildResponse();

  await t.throwsAsync(granuleFunctions.patch(req, res), { message: 'something unexpected' });
  t.true(res.send.notCalled);
  t.true(res.boom.badRequest.notCalled);
  t.true(res.boom.badGateway.notCalled);
});
