'use strict';

const pMap = require('p-map');
const {
  granulesToCmrFileObjects,
  metadataObjectFromCMRFile,
  publish2CMR,
  removeFromCMR,
} = require('@cumulus/cmrjs');
const { getCmrSettings, getS3UrlOfFile } = require('@cumulus/cmrjs/cmr-utils');
const { CMRMetaFileNotFound } = require('@cumulus/errors');
const Logger = require('@cumulus/logger');

const { updateGranuleFromApi } = require('./writeRecords/write-granules');

const log = new Logger({ sender: '@cumulus/api/lib/granule-republish-to-cmr' });

// NOTE: Mirrors the republish flow in tasks/post-to-cmr/index.js.
// Keep the CMR file selection and "is published" condition in sync.

/**
 * Validate that the granule has at least one CMR metadata file
 * (mirrors checkForMetadata in the post-to-cmr task, but for a single granule)
 *
 * @param {Object} apiGranule - API granule record
 * @param {Array<Object>} cmrFiles - CMR file objects for the granule
 * @throws {CMRMetaFileNotFound} if no CMR metadata file exists for the granule
 */
function _checkForMetadata(apiGranule, cmrFiles) {
  if (cmrFiles.length === 0) {
    throw new CMRMetaFileNotFound(
      `CMR Meta file not found for granule ${apiGranule.granuleId}`
    );
  }
}

/**
 * Attach the parsed CMR metadata object (read from S3) to each CMR file object
 * (mirrors addMetadataObjects in the post-to-cmr task)
 *
 * @param {Array<Object>} cmrFiles - CMR file objects
 * @param {number} s3Concurrency - max concurrent S3 reads
 * @returns {Promise<Array<Object>>} CMR file objects with `metadataObject` added
 */
async function _addMetadataObjects(cmrFiles, s3Concurrency) {
  return await pMap(
    cmrFiles,
    async (cmrFile) => ({
      ...cmrFile,
      // etag is normally undefined here, so the latest S3 object version is read
      metadataObject: await metadataObjectFromCMRFile(
        getS3UrlOfFile(cmrFile),
        cmrFile.etag
      ),
    }),
    { concurrency: s3Concurrency }
  );
}

/**
 * Republish a single granule to CMR, the same way post-to-cmr does when
 * `republish: true`, then persist the new CMR state to the granule record.
 *
 * @param {Object} params
 * @param {Object} params.apiGranule - translated API granule (must include files
 *   and producerGranuleId)
 * @param {Object} params.knex - knex client
 * @param {string} [params.cmrRevisionId] - optional CMR revision id
 * @param {string} [params.cmrProvider] - optional CMR provider override;
 *   otherwise env var `cmr_provider` is used by getCmrSettings
 * @param {number} [params.s3Concurrency=10] - concurrent S3 metadata reads
 * @param {number} [params.cmrConcurrency=5] - concurrent CMR publish requests
 * @param {Function} [params.updateGranuleFromApiMethod] - injectable for tests
 * @param {Function} [params.getCmrSettingsMethod] - injectable for tests
 * @param {Function} [params.publish2CMRMethod] - injectable for tests
 * @param {Function} [params.removeFromCMRMethod] - injectable for tests
 * @returns {Promise<Object>} { granuleId, collectionId, cmrLink, cmrConceptId,
 *   cmrMetadataFormat, published }
 */
async function republishGranuleToCmr({
  apiGranule,
  knex,
  cmrRevisionId,
  cmrProvider,
  s3Concurrency = 10,
  cmrConcurrency = 5,
  updateGranuleFromApiMethod = updateGranuleFromApi,
  getCmrSettingsMethod = getCmrSettings,
  publish2CMRMethod = publish2CMR,
  removeFromCMRMethod = removeFromCMR,
}) {
  const { granuleId, collectionId, producerGranuleId, status } = apiGranule;

  /**
   * Build a partial granule update. The granule write path validates
   * producerGranuleId on every write (not just creates), so it is always
   * passed through along with the record identifiers.
   *
   * @param {Object} fields - CMR-related fields to update
   * @returns {Object} partial API granule for updateGranuleFromApi
   */
  const buildUpdate = (fields) => ({
    granuleId,
    collectionId,
    producerGranuleId,
    status,
    updatedAt: Date.now(),
    ...fields,
  });

  // With no args, getCmrSettings reads the CMR/Launchpad settings from the API
  // Lambda env vars (cmr_client_id, cmr_username, cmr_password_secret_name,
  // cmr_provider, cmr_oauth_provider, launchpad_*). Only provider is overridden.
  const cmrSettings = await getCmrSettingsMethod(
    cmrProvider ? { provider: cmrProvider } : {}
  );

  // 1. Find the CMR metadata file(s) for the granule and validate they exist
  const cmrFiles = granulesToCmrFileObjects([apiGranule]);
  _checkForMetadata(apiGranule, cmrFiles);

  // 2. Read metadata from S3 BEFORE touching CMR, so a missing or unreadable
  //    metadata file does not leave the granule removed from CMR
  const updatedCmrFiles = await _addMetadataObjects(cmrFiles, s3Concurrency);

  // 3. If the granule is currently published, remove it from CMR first
  //    (same condition the task uses in removeGranuleFromCmr)
  const wasPublished = apiGranule.published || !!apiGranule.cmrLink;
  if (wasPublished) {
    log.info(`Removing granule ${granuleId} from CMR for republishing`);
    await removeFromCMRMethod(granuleId, cmrSettings);
  }

  // 4. Publish all metadata files to CMR
  let results;
  try {
    results = await pMap(
      updatedCmrFiles,
      (cmrFile) => publish2CMRMethod(cmrFile, cmrSettings, cmrRevisionId),
      { concurrency: cmrConcurrency }
    );
  } catch (error) {
    // Removal succeeded but publish failed: mark the record unpublished so
    // the database matches CMR, then rethrow the original error
    if (wasPublished) {
      log.error(`Republish of ${granuleId} failed after CMR removal; marking unpublished`, error);
      await updateGranuleFromApiMethod(
        buildUpdate({ published: false, cmrLink: null }),
        knex
      );
    }
    throw error;
  }

  // Each granule should yield one publish result; use the one for this granule
  const result = results.find((r) => r.granuleId === granuleId) || results[0];

  // 5. Persist the new CMR state (partial update, same as the PATCH body flow)
  await updateGranuleFromApiMethod(
    buildUpdate({ published: true, cmrLink: result.link }),
    knex
  );

  log.info(`Republished granule ${granuleId} to CMR: ${result.conceptId}`);

  return {
    granuleId,
    collectionId,
    published: true,
    cmrLink: result.link,
    cmrConceptId: result.conceptId,
    cmrMetadataFormat: result.metadataFormat,
  };
}

module.exports = { republishGranuleToCmr };
