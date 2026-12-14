/**
 * @module S3
 */

import fs from 'fs';
import isBoolean from 'lodash/isBoolean';
import path from 'path';
import pMap from 'p-map';
import pRetry from 'p-retry';
import pWaitFor from 'p-wait-for';
import TimeoutError from 'p-timeout';
import pump from 'pump';
import { Readable, TransformOptions } from 'stream';
import { deprecate } from 'util';

import {
  CopyObjectCommandInput,
  CreateMultipartUploadRequest,
  DeleteObjectRequest,
  DeleteBucketCommandOutput,
  GetObjectCommandInput,
  GetObjectOutput,
  HeadObjectOutput,
  ListObjectsRequest,
  ListObjectsV2Request,
  ObjectCannedACL,
  PutObjectCommandInput,
  PutObjectRequest,
  S3,
  Tag,
  Tagging,
  ListObjectsCommandOutput,
  DeleteObjectCommandOutput,
  PutObjectCommandOutput,
  CopyObjectCommandOutput,
  CompleteMultipartUploadCommandOutput,
  GetObjectTaggingCommandOutput,
} from '@aws-sdk/client-s3';
import { Upload, Options as UploadOptions } from '@aws-sdk/lib-storage';

import {
  generateChecksumFromStream,
  validateChecksumFromStream,
} from '@cumulus/checksum';
import {
  InvalidChecksum,
  UnparsableFileLocationError,
} from '@cumulus/errors';
import Logger from '@cumulus/logger';

import * as S3MultipartUploads from './lib/S3MultipartUploads';
import { applyS3Jitter } from './s3-jitter';
import { s3 } from './services';
import { inTestMode } from './test-utils';
import { improveStackTrace } from './utils';

const log = new Logger({ sender: 'aws-client/s3' });

// S3 jitter configuration from environment variable
const s3JitterMaxMs = Number(process.env.S3_JITTER_MAX_MS || 0);

export type GetObjectMethod = (params: GetObjectCommandInput) => Promise<GetObjectOutput>;

const parseRequesterPays = (
  requesterPays?: boolean
): 'requester' | undefined => {
  if (requesterPays) {
    return 'requester';
  }
  return undefined;
};

const buildDeprecationMessage = (
  name: string,
  version: string,
  alternative?: string
) => {
  let message = `${name} is deprecated after version ${version} and will be removed in a future release.`;
  if (alternative) message += ` Use ${alternative} instead.`;

  return log.buildMessage('warn', message);
};

const S3_RATE_LIMIT = inTestMode() ? 1 : 20;

/**
 * Join strings into an S3 key without a leading slash
 *
 * @param {...string|Array<string>} args - the strings to join
 * @returns {string} the full S3 key
 */
export const s3Join = (...args: [string | string[], ...string[]]) => {
  let tokens: string[];
  if (typeof args[0] === 'string') tokens = <string[]>args;
  else tokens = args[0];

  const removeLeadingSlash = (token: string) => token.replace(/^\//, '');
  const removeTrailingSlash = (token: string) => token.replace(/\/$/, '');
  const isNotEmptyString = (token: string) => token.length > 0;

  const key = tokens
    .map(removeLeadingSlash)
    .map(removeTrailingSlash)
    .filter(isNotEmptyString)
    .join('/');

  if (tokens[tokens.length - 1].endsWith('/')) return `${key}/`;
  return key;
};

/**
* parse an s3 uri to get the bucket and key
*
* @param {string} uri - must be a uri with the `s3://` protocol
* @returns {Object} Returns an object with `Bucket` and `Key` properties
**/
export const parseS3Uri = (uri: string) => {
  const match = uri.match('^s3://([^/]+)/(.*)$');

  if (match === null) {
    throw new TypeError(`Unable to parse S3 URI: ${uri}`);
  }

  return {
    Bucket: match[1],
    Key: match[2],
  };
};

/**
 * Given a bucket and key, return an S3 URI
 *
 * @param {string} bucket - an S3 bucket name
 * @param {string} key - an S3 key
 * @returns {string} an S3 URI
 */
export const buildS3Uri = (bucket: string, key: string) =>
  `s3://${bucket}/${key.replace(/^\/+/, '')}`;

/**
* Convert S3 TagSet Object to query string
* e.g. [{ Key: 'tag', Value: 'value }] to 'tag=value'
*
* @param {Array<Object>} tagset - S3 TagSet array
* @returns {string} tags query string
*/
export const s3TagSetToQueryString = (tagset: Tagging['TagSet']) =>
  tagset?.map(({ Key, Value }) => `${Key}=${Value}`).join('&');

/**
 * Delete an object from S3
 *
 * @param {string} bucket - bucket where the object exists
 * @param {string} key - key of the object to be deleted
 * @returns {Promise} promise of the object being deleted
 */
export const deleteS3Object = (bucket: string, key: string, requesterPays: boolean = true) =>
  s3().deleteObject({ Bucket: bucket, Key: key, RequestPayer: parseRequesterPays(requesterPays) });

export const deleteS3Objects = (params: {
  client: S3,
  bucket: string,
  keys: string[],
  requesterPays?: boolean,
}) => {
  const { bucket, client, keys, requesterPays = true } = params;
  const objects = {
    Bucket: bucket,
    Delete: {
      Objects: keys.map((key) => ({ Key: key })),
    },
    RequestPayer: parseRequesterPays(requesterPays),
  };
  return client.deleteObjects(objects);
};

/**
* Get an object header from S3
*
* @param Bucket - name of bucket
* @param Key - key for object (filepath + filename)
* @param retryOptions - options to control retry behavior when an
*   object does not exist. See https://github.com/tim-kos/node-retry#retryoperationoptions
*   By default, retries will not be performed
* @returns  returns response from `S3.headObject` as a promise
**/
export const headObject = (
  Bucket: string,
  Key: string,
  retryOptions: pRetry.Options = { retries: 0 },
  requesterPays: boolean = true
): Promise<HeadObjectOutput> =>
  pRetry(
    async () => {
      await applyS3Jitter(s3JitterMaxMs, `headObject(${Bucket}/${Key})`);
      try {
        return await s3().headObject({
          Bucket,
          Key,
          RequestPayer: parseRequesterPays(requesterPays),
        });
      } catch (error) {
        if (error.name === 'NotFound') throw error;
        throw new pRetry.AbortError(error);
      }
    },
    { maxTimeout: 10000, ...retryOptions }
  );

/**
 * Test if an object exists in S3
 *
 * @param params - same params as https://docs.aws.amazon.com/AWSJavaScriptSDK/latest/AWS/S3.html#headObject-property
 * @returns {Promise<boolean>} a Promise that will resolve to a boolean indicating
 *                             if the object exists
 */
export const s3ObjectExists = (params: {
  Bucket: string,
  Key: string,
  requesterPays?: boolean
}) =>
  headObject(params.Bucket, params.Key, { retries: 0 }, params.requesterPays)
    .then(() => true)
    .catch((error) => {
      if (error.name === 'NotFound') return false;
      throw error;
    });

/**
 * Asynchronously waits for an S3 object to exist at a specified location.
 *
 * This function uses `p-wait-for` to repeatedly check for the object's existence
 * until it's found or a timeout is reached. It provides configurable `interval`
 * between checks and a total `timeout` duration.
 *
 * @param params - The parameters for waiting for the object.
 * @param params.bucket - The name of the S3 bucket where the object is expected.
 * @param params.key - The key (path) of the S3 object within the bucket.
 * @param params.interval - The time in milliseconds to wait between checks.
 * Defaults to 1000ms (1 second).
 * @param params.timeout - The maximum time in milliseconds to wait before
 * giving up and throwing a `TimeoutError`. Defaults to 30000ms (30 seconds).
 * @returns A Promise that resolves when the S3 object is found.
 * @throws {TimeoutError} If the object does not exist within the specified `timeout` period.
 * @throws {Error} If an unexpected error occurs during the S3 existence check.
 */
export const waitForObjectToExist = async (params: {
  bucket: string,
  key: string,
  interval?: number,
  timeout?: number,
  requesterPays?: boolean
}) => {
  const {
    bucket,
    key,
    interval = 1000,
    timeout = 30 * 1000,
    requesterPays = true,
  } = params;

  try {
    await pWaitFor(
      () => s3ObjectExists({ Bucket: bucket, Key: key, requesterPays }),
      { interval, timeout }
    );
  } catch (error) {
    if (error instanceof TimeoutError) {
      log.error(`Timed out after ${timeout}ms waiting for existence of s3://${bucket}/${key}`);
    } else {
      log.error(`Unexpected error while waiting for existence of s3://${bucket}/${key}: ${error}`);
    }
    throw error;
  }
};

/**
* Put an object on S3
*
* @param params - same params as https://docs.aws.amazon.com/AWSJavaScriptSDK/latest/AWS/S3.html#putObject-property
**/
export const s3PutObject = async (
  params: Omit<PutObjectCommandInput, 'RequestPayer'>,
  requesterPays: boolean = true
): Promise<PutObjectCommandOutput> => {
  const RequestPayer = parseRequesterPays(
    requesterPays
  );
  await applyS3Jitter(s3JitterMaxMs, `putObject(${params.Bucket}/${params.Key})`);
  return s3().putObject({ ...params, RequestPayer });
};

/**
 * Upload a file to S3
 *
 */
export const putFile = (
  bucket: string,
  key: string,
  filename: string,
  requesterPays: boolean = true
): Promise<PutObjectCommandOutput> => s3PutObject(
  {
    Bucket: bucket,
    Key: key,
    Body: fs.createReadStream(filename),
  },
  requesterPays
);

/**
* Copy an object from one location on S3 to another
**/
export const s3CopyObject = async (
  params: Omit<CopyObjectCommandInput, 'RequestPayer'>,
  requesterPays: boolean = true
): Promise<CopyObjectCommandOutput> => {
  await applyS3Jitter(s3JitterMaxMs, `copyObject(${params.Bucket}/${params.Key})`);
  return s3().copyObject({
    TaggingDirective: 'COPY',
    RequestPayer: parseRequesterPays(requesterPays),
    ...params,
  });
};

/**
 * Upload data to S3
 *
 * see https://github.com/aws/aws-sdk-js-v3/tree/main/lib/lib-storage
 */
export const promiseS3Upload = async (
  params: Omit<UploadOptions, 'client'>,
  requesterPays: boolean = true
): Promise<{ ETag?: string, [key: string]: any }> => {
  await applyS3Jitter(s3JitterMaxMs, `upload(${params.params?.Bucket}/${params.params?.Key})`);
  const parallelUploads = new Upload({
    ...params,
    params: {
      ...params.params,
      RequestPayer: parseRequesterPays(requesterPays),
    },
    client: s3(),
  });

  parallelUploads.on('httpUploadProgress', (progress) => {
    log.info(progress);
  });

  return parallelUploads.done();
};

/**
 * Upload data to S3 using a stream
 */
export const streamS3Upload = (
  uploadStream: Readable,
  uploadParams: UploadOptions
): Promise<CompleteMultipartUploadCommandOutput> => {
  const parallelUploads3 = new Upload({
    ...uploadParams,
    params: {
      ...uploadParams.params,
      Body: uploadStream,
    },
    client: s3(),
  });

  parallelUploads3.on('httpUploadProgress', (progress) => {
    log.info(progress);
  });

  return parallelUploads3.done();
};

/**
 * Get a readable stream for an S3 object
 */
export const getObjectReadStream = async (params: {
  s3: { getObject: GetObjectMethod },
  bucket: string,
  key: string,
  requesterPays?: boolean,
}): Promise<Readable> => {
  // eslint-disable-next-line no-shadow
  const { s3: s3Client, bucket, key, requesterPays = true } = params;
  const response = await s3Client.getObject({
    Bucket: bucket,
    Key: key,
    RequestPayer: parseRequesterPays(requesterPays),
  });
  if (!response.Body) {
    throw new Error(`Could not get object for bucket ${bucket} and key ${key}`);
  }

  if (!(response.Body instanceof Readable)) {
    throw new TypeError('Unknown object stream type.');
  }

  return response.Body;
};

/**
 * Downloads the given s3Obj to the given filename in a streaming manner
 */
export const downloadS3File = async (
  s3Obj: Omit<GetObjectCommandInput, 'RequestPayer'>,
  filepath: string,
  requesterPays: boolean = true
): Promise<string> => {
  if (!s3Obj.Bucket || !s3Obj.Key) {
    throw new Error('Bucket and Key are required');
  }

  await applyS3Jitter(s3JitterMaxMs, `downloadS3File(${s3Obj.Bucket}/${s3Obj.Key})`);

  const fileWriteStream = fs.createWriteStream(filepath);

  const objectStream = await getObjectReadStream({
    bucket: s3Obj.Bucket,
    key: s3Obj.Key,
    s3: s3(),
    requesterPays: requesterPays,
  });

  return new Promise(
    (resolve, reject) => pump(objectStream, fileWriteStream, (err) => {
      if (err) reject(err);
      else resolve(filepath);
    })
  );
};

/**
 * Get the size of an S3 object
 */
export const getObjectSize = async (
  params: {
    s3: S3,
    bucket: string,
    key: string,
    requesterPays?: boolean,
  }
): Promise<number | undefined> => {
  // eslint-disable-next-line no-shadow

  await applyS3Jitter(s3JitterMaxMs, `getObjectSize(${params.bucket}/${params.key})`);

  const { s3: s3Client, bucket, key, requesterPays = true } = params;

  const headObjectResponse = await s3Client.headObject({
    Bucket: bucket,
    Key: key,
    RequestPayer: parseRequesterPays(requesterPays),
  });

  return headObjectResponse.ContentLength;
};

/**
* Get object Tagging from S3
**/
export const s3GetObjectTagging = (
  bucket: string, key: string, requesterPays: boolean = true
): Promise<GetObjectTaggingCommandOutput> => s3().getObjectTagging({
  Bucket: bucket,
  Key: key,
  RequestPayer: parseRequesterPays(requesterPays),
});

const getObjectTags = async (
  bucket: string,
  key: string,
  requesterPays: boolean = true
) => {
  const taggingResponse = await s3GetObjectTagging(bucket, key, requesterPays);

  return taggingResponse?.TagSet?.reduce(
    (accumulator, { Key, Value }: Tag) => {
      if (Key && Value) {
        return { ...accumulator, [Key]: Value };
      }
      return accumulator;
    },
    {}
  );
};

const getObjectTaggingString = async (
  bucket: string,
  key: string,
  requesterPays: boolean = true
): Promise<string> => {
  const tags = await getObjectTags(bucket, key, requesterPays);

  return new URLSearchParams(tags).toString();
};

/**
* Puts object Tagging in S3
* https://docs.aws.amazon.com/AWSJavaScriptSDK/latest/AWS/S3.html#putObjectTagging-property
**/
export const s3PutObjectTagging = (
  Bucket: string,
  Key: string,
  ObjectTagging: Tagging,
  requesterPays: boolean = true
): Promise<PutObjectCommandOutput> =>
  s3().putObjectTagging({
    Bucket,
    Key,
    Tagging: ObjectTagging,
    RequestPayer: parseRequesterPays(requesterPays),
  });

/**
 * Gets an object from S3.
 */
export const getObject = async (
  s3Client: S3,
  params: Omit<GetObjectCommandInput, 'RequestPayer'>,
  requesterPays: boolean = true
): Promise<GetObjectOutput> => {
  const RequestPayer = parseRequesterPays(requesterPays);
  await applyS3Jitter(s3JitterMaxMs, `getObject(${params.Bucket}/${params.Key})`);
  return s3Client.getObject({ ...params, RequestPayer });
};

/**
 * Get an object from S3, waiting for it to exist and, if specified, have the
 * correct ETag.
 */
export const waitForObject = (
  s3Client: S3,
  params: Omit<GetObjectCommandInput, 'RequestPayer'>,
  retryOptions: pRetry.Options = {},
  requesterPays: boolean = true
): Promise<GetObjectOutput> =>
  pRetry(
    async () => {
      try {
        return await getObject(s3Client, params, requesterPays);
      } catch (error) {
        // Retry if the object does not exist
        if (error.name === 'NoSuchKey') throw error;

        // Retry if the etag did not match
        if (params.IfMatch && error.name === 'PreconditionFailed') throw error;

        // For any other error, fail without retrying
        throw new pRetry.AbortError(error);
      }
    },
    retryOptions
  );

/**
 * Gets an object from S3.
 * @deprecated
 */
export const getS3Object = deprecate(
  (
    Bucket: string,
    Key: string,
    retryOptions: pRetry.Options = { retries: 0 },
    requesterPays: boolean = true
  ) =>
    waitForObject(
      s3(),
      { Bucket, Key },
      {
        maxTimeout: 10000,
        onFailedAttempt: (err) => log.debug(`getS3Object('${Bucket}', '${Key}') failed with ${err.retriesLeft} retries left: ${err.message}`),
        ...retryOptions,
      },
      requesterPays
    ),
  buildDeprecationMessage(
    '@cumulus/aws-client/S3.getS3Object',
    '2.0.1',
    '@cumulus/aws-client/S3.getObject or @cumulus/aws-client/S3.waitForObject'
  )
);

export const getObjectStreamBuffers = (
  objectReadStream: Readable
): Promise<Buffer[]> => new Promise(
  (resolve, reject) => {
    try {
      const responseDataChunks: Buffer[] = [];

      objectReadStream.once('error', (error) => reject(error));
      objectReadStream.on('data', (chunk) => responseDataChunks.push(chunk));

      // Once the stream has no more data, join the chunks into a string and
      // return the string
      objectReadStream.once('end', () => resolve(responseDataChunks));
    } catch (error) {
      reject(error);
    }
  }
);

/**
 * Transform streaming response from S3 object to text content
 */
export const getObjectStreamContents = async (
  objectReadStream: Readable
): Promise<string> => {
  const buffers = await getObjectStreamBuffers(objectReadStream);
  if (buffers.every((chunk: unknown) => typeof chunk === 'string')) {
    return buffers.join('');
  }
  return Buffer.concat(
    buffers.map((chunk: Buffer | Uint8Array | string) =>
      (typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk))
  ).toString('utf8');
};

/**
 * Fetch the contents of an S3 object
 */
export const getTextObject = (
  bucket: string,
  key: string,
  requesterPays: boolean = true
): Promise<string> =>
  getObjectReadStream({ s3: s3(), bucket, key, requesterPays })
    .then((objectReadStream) => getObjectStreamContents(objectReadStream));

/**
 * Fetch JSON stored in an S3 object
 */
export const getJsonS3Object = (bucket: string, key: string, requesterPays: boolean = true) =>
  getTextObject(bucket, key, requesterPays)
    .then((text) => {
      if (text === undefined) return undefined;
      return JSON.parse(text);
    });

export const putJsonS3Object = (
  bucket: string,
  key: string,
  data: any,
  requesterPays: boolean = true
): Promise<PutObjectCommandOutput> => s3PutObject(
  {
    Bucket: bucket,
    Key: key,
    Body: JSON.stringify(data),
  },
  requesterPays
);

/**
* Check if a file exists in an S3 object
**/
export const fileExists = async (
  bucket: string,
  key: string,
  requesterPays: boolean = true
): Promise<HeadObjectOutput | false> => {
  try {
    return await s3().headObject({
      Key: key,
      Bucket: bucket,
      RequestPayer: parseRequesterPays(requesterPays),
    });
  } catch (error) {
    // if file is not return false
    if (error.stack.match(/(NotFound)/) || error.stack.match(/(NoSuchBucket)/)) {
      return false;
    }
    throw error;
  }
};

/**
 * Delete files from S3
 *
 * @param s3Objs - An array of objects containing keys 'Bucket' and 'Key'
 */
export const deleteS3Files = async (
  s3Objs: Omit<DeleteObjectRequest, 'RequestPayer'>[],
  requesterPays: boolean = true
): Promise<DeleteObjectCommandOutput[]> => await pMap(
  s3Objs,
  (s3Obj) => s3().deleteObject({ ...s3Obj, RequestPayer: parseRequesterPays(requesterPays) }),
  { concurrency: S3_RATE_LIMIT }
);

type FileInfo = {
  filename: string,
  key: string,
  bucket: string
};

export const uploadS3Files = async (
  files: Array<string | FileInfo>,
  defaultBucket: string,
  keyPath: string | ((x: string) => string),
  s3opts: Partial<PutObjectRequest> = {},
  requesterPays: boolean = true
) => {
  let i = 0;
  const n = files.length;
  if (n > 1) {
    log.info(`Starting upload of ${n} keys`);
  }
  const promiseUpload = async (file: string | FileInfo) => {
    let bucket: string;
    let filename: string;
    let key: string;

    if (typeof file === 'string') {
      bucket = defaultBucket;
      filename = file;

      if (typeof keyPath === 'string') {
        key = s3Join(keyPath, path.basename(file));
      } else {
        key = keyPath(file);
      }
    } else {
      bucket = file.bucket || defaultBucket;
      filename = file.filename;
      key = file.key;
    }

    await promiseS3Upload({
      ...s3opts,
      params: {
        Bucket: bucket,
        Key: key,
        Body: fs.createReadStream(filename),
        RequestPayer: parseRequesterPays(requesterPays),
      },
    });

    i += 1;

    log.info(`Progress: [${i} of ${n}] ${filename} -> s3://${bucket}/${key}`);

    return { key, bucket };
  };

  return await pMap(files, promiseUpload, { concurrency: S3_RATE_LIMIT });
};

/**
 * Upload the file associated with the given stream to an S3 bucket
 *
 * @param {ReadableStream} fileStream - The stream for the file's contents
 * @param {string} bucket - The S3 bucket to which the file is to be uploaded
 * @param {string} key - The key to the file in the bucket
 * @param {Object} s3opts - Options to pass to the AWS sdk call (defaults to `{}`)
 * @returns {Promise} A promise
 */
export const uploadS3FileStream = (
  fileStream: Readable,
  bucket: string,
  key: string,
  s3opts: Partial<PutObjectRequest> = {},
  requesterPays: boolean = true
) =>
  promiseS3Upload({
    params: {
      ...s3opts,
      Bucket: bucket,
      Key: key,
      Body: fileStream,
      RequestPayer: parseRequesterPays(requesterPays),
    },
  });

/**
 * List the objects in an S3 bucket
 */
export const listS3Objects = async (
  bucket: string,
  prefix?: string,
  skipFolders: boolean = true,
  requesterPays: boolean = true
): Promise<ListObjectsCommandOutput['Contents']> => {
  log.info(`Listing objects in s3://${bucket}`);
  const params: ListObjectsRequest = {
    Bucket: bucket,
    RequestPayer: parseRequesterPays(requesterPays),
  };
  if (prefix) params.Prefix = prefix;

  const data = await s3().listObjects(params);
  if (!data.Contents) {
    return [];
  }
  let contents = data.Contents.filter((obj) => obj.Key !== undefined);
  if (skipFolders) {
    // Filter out any references to folders
    contents = contents.filter((obj) => obj.Key && !obj.Key.endsWith('/'));
  }
  return contents;
};

/**
 * Fetch complete list of S3 objects
 *
 * listObjectsV2 is limited to 1,000 results per call.  This function continues
 * listing objects until there are no more to be fetched.
 *
 * The passed params must be compatible with the listObjectsV2 call.
 *
 * https://docs.aws.amazon.com/AWSJavaScriptSDK/latest/AWS/S3.html#listObjectsV2-property
 *
 * @param {Object} params - params for the s3.listObjectsV2 call
 * @returns {Promise<Array>} resolves to an array of objects corresponding to
 *   the Contents property of the listObjectsV2 response
 *
 * @static
 */
export const listS3ObjectsV2 = async (
  params: Omit<ListObjectsV2Request, 'RequestPayer'>,
  requesterPays: boolean = true
): Promise<ListObjectsCommandOutput['Contents']> => {
  // Fetch the first list of objects from S3
  const RequestPayer = parseRequesterPays(requesterPays);
  let listObjectsResponse = await s3().listObjectsV2({ ...params, RequestPayer });

  let discoveredObjects = listObjectsResponse.Contents ?? [];

  // Keep listing more objects from S3 until we have all of them
  while (listObjectsResponse.IsTruncated) {
    // eslint-disable-next-line no-await-in-loop
    listObjectsResponse = (await s3().listObjectsV2(
      // Update the params with a Continuation Token
      {

        ...params,
        RequestPayer,
        ContinuationToken: listObjectsResponse.NextContinuationToken,
      }
    ));
    discoveredObjects = discoveredObjects.concat(listObjectsResponse.Contents ?? []);
  }

  return discoveredObjects.filter((obj) => obj.Key);
};

/**
 * Fetch lazy list of S3 objects
 *
 * listObjectsV2 is limited to 1,000 results per call.  This function continues
 * listing objects until there are no more to be fetched.
 *
 * The passed params must be compatible with the listObjectsV2 call.
 *
 * https://docs.aws.amazon.com/AWSJavaScriptSDK/latest/AWS/S3.html#listObjectsV2-property
 *
 * @param params - params for the s3.listObjectsV2 call
 * @yields a series of objects corresponding to
 *   the Contents property of the listObjectsV2 response
 *   batched to allow processing of one chunk at a time
 *
 * @static
 */
export async function* listS3ObjectsV2Batch(
  params: Omit<ListObjectsV2Request, 'RequestPayer'>,
  requesterPays: boolean = true
): AsyncIterable<ListObjectsCommandOutput['Contents']> {
  const RequestPayer = parseRequesterPays(requesterPays);
  let listObjectsResponse = await s3().listObjectsV2({ ...params, RequestPayer });

  let discoveredObjects = listObjectsResponse.Contents ?? [];
  yield discoveredObjects.filter((obj) => 'Key' in obj);
  // Keep listing more objects from S3 until we have all of them
  while (listObjectsResponse.IsTruncated) {
    // eslint-disable-next-line no-await-in-loop
    listObjectsResponse = (await s3().listObjectsV2(
      // Update the params with a Continuation Token
      {

        ...params,
        RequestPayer,
        ContinuationToken: listObjectsResponse.NextContinuationToken,
      }
    ));
    discoveredObjects = listObjectsResponse.Contents ?? [];
    yield discoveredObjects.filter((obj) => 'Key' in obj);
  }
}
/**
* Delete a bucket and all of its objects from S3
*
* @param bucket - name of the bucket
* @returns the promised result of `S3.deleteBucket`
**/
export const recursivelyDeleteS3Bucket = improveStackTrace(
  async (bucket: string, requesterPays: boolean = true): Promise<DeleteBucketCommandOutput> => {
    for await (
      const objectBatch of listS3ObjectsV2Batch(
        {
          Bucket: bucket,
        },
        requesterPays
      )
    ) {
      if (objectBatch) {
        const deleteRequests = objectBatch.filter(
          (obj) => obj.Key
        ).map((obj) => ({ Bucket: bucket, Key: obj.Key }));
        await deleteS3Files(deleteRequests, requesterPays);
      }
    }
    return await s3().deleteBucket({ Bucket: bucket });
  }
);

/**
* Delete a list of buckets and all of their objects from S3
*
* @param {Array} buckets - list of bucket names
* @returns {Promise} the promised result of `S3.deleteBucket`
**/
export const deleteS3Buckets = async (
  buckets: Array<string>,
  requesterPays: boolean = true
): Promise<any> => await Promise.all(
  buckets.map((bucket) => recursivelyDeleteS3Bucket(bucket, requesterPays))
);

/**
 * Calculate the cryptographic hash of an S3 object
 *
 * @param {Object} params
 * @param {S3} params.s3 - an S3 instance
 * @param {string} params.algorithm - `cksum`, or an algorithm listed in
 *   `openssl list -digest-algorithms`
 * @param {string} params.bucket
 * @param {string} params.key
 */
export const calculateObjectHash = async (
  params: {
    s3: { getObject: GetObjectMethod },
    algorithm: string,
    bucket: string,
    key: string
    requesterPays?: boolean
  }
) => {
  // eslint-disable-next-line no-shadow
  const { algorithm, bucket, key, s3: s3Client, requesterPays = true } = params;

  const stream = await getObjectReadStream({
    s3: s3Client,
    bucket,
    key,
    requesterPays,
  });

  return await generateChecksumFromStream(algorithm, stream);
};

/**
 * Validate S3 object checksum against expected sum
 *
 * @param {Object} params - params
 * @param {string} params.algorithm - checksum algorithm
 * @param {string} params.bucket - S3 bucket
 * @param {string} params.key - S3 key
 * @param {number|string} params.expectedSum - expected checksum
 * @param {Object} [params.options] - crypto.createHash options
 *
 * @throws {InvalidChecksum} - Throws error if validation fails
 * @returns {Promise<boolean>} returns true for success
 */
export const validateS3ObjectChecksum = async (params: {
  algorithm: string,
  bucket: string,
  key: string,
  expectedSum: string,
  options: TransformOptions
  requesterPays?: boolean
}) => {
  const { algorithm, bucket, key, expectedSum, options, requesterPays = true } = params;
  const fileStream = await getObjectReadStream({ s3: s3(), bucket, key, requesterPays });
  if (await validateChecksumFromStream(algorithm, fileStream, expectedSum, options)) {
    return true;
  }
  const msg = `Invalid checksum for S3 object s3://${bucket}/${key} with type ${algorithm} and expected sum ${expectedSum}`;
  throw new InvalidChecksum(msg);
};

/**
 * Extract the S3 bucket and key from the URL path parameters
 *
 * @param {string} pathParams - path parameters from the URL
 * bucket/key in the form of
 * @returns {Array<string>} `[Bucket, Key]`
 */
export const getFileBucketAndKey = (pathParams: string): [string, string] => {
  const [Bucket, ...fields] = pathParams.split('/');

  const Key = fields.join('/');

  if (Bucket.length === 0 || Key.length === 0) {
    throw new UnparsableFileLocationError(`File location "${pathParams}" could not be parsed`);
  }

  return [Bucket, Key];
};

/**
 * Create an S3 bucket
 *
 * @param {string} Bucket - the name of the S3 bucket to create
 * @returns {Promise}
 */
export const createBucket = (Bucket: string) =>
  s3().createBucket({ Bucket });

/**
 * Create multiple S3 buckets
 *
 * @param {Array<string>} buckets - the names of the S3 buckets to create
 * @returns {Promise}
 */
export const createS3Buckets = async (
  buckets: Array<string>
): Promise<any> => await Promise.all(buckets.map(createBucket));

const createMultipartUpload = async (
  params: {
    sourceBucket: string,
    sourceKey: string,
    destinationBucket: CreateMultipartUploadRequest['Bucket'],
    destinationKey: CreateMultipartUploadRequest['Key'],
    ACL?: ObjectCannedACL,
    copyTags?: boolean,
    contentType?: CreateMultipartUploadRequest['ContentType'],
    requesterPays?: boolean
  }
) => {
  const { requesterPays = true } = params;
  const uploadParams: CreateMultipartUploadRequest = {
    Bucket: params.destinationBucket,
    Key: params.destinationKey,
    ACL: params.ACL,
    ContentType: params.contentType,
    RequestPayer: parseRequesterPays(requesterPays),
  };

  if (params.copyTags) {
    uploadParams.Tagging = await getObjectTaggingString(
      params.sourceBucket,
      params.sourceKey
    );
  }

  // Create a multi-part upload (copy) and get its UploadId
  const { UploadId } = await S3MultipartUploads.createMultipartUpload(
    uploadParams
  );

  if (UploadId === undefined) {
    throw new Error('Unable to create multipart upload');
  }

  return UploadId;
};

// This performs an S3 `uploadPartCopy` call. That response includes an `ETag`
// value specific to the part that was uploaded. When `completeMultipartUpload`
// is called later, it needs that `ETag` value, as well as the `PartNumber` for
// each part. Since the `PartNumber` is not included in the `uploadPartCopy`
// response, we are adding it here to make our lives easier when we eventually
// call `completeMultipartUpload`.
const uploadPartCopy = async (
  params: {
    partNumber: number,
    start: number,
    end: number,
    destinationBucket: string,
    destinationKey: string,
    sourceBucket: string,
    sourceKey: string,
    uploadId: string,
    requesterPays?: boolean,
  }
) => {
  const { requesterPays = true } = params;
  const response = await S3MultipartUploads.uploadPartCopy({
    UploadId: params.uploadId,
    Bucket: params.destinationBucket,
    Key: params.destinationKey,
    PartNumber: params.partNumber,
    CopySource: `/${params.sourceBucket}/${params.sourceKey}`,
    CopySourceRange: `bytes=${params.start}-${params.end}`,
    RequestPayer: parseRequesterPays(requesterPays),
  });

  if (response.CopyPartResult === undefined) {
    throw new Error('Did not get ETag from uploadPartCopy');
  }

  return {
    ETag: response.CopyPartResult.ETag,
    PartNumber: params.partNumber,
  };
};

/**
 * Copy an S3 object to another location in S3 using a multipart copy
 *
 * @param {Object} params
 * @param {string} params.sourceBucket
 * @param {string} params.sourceKey
 * @param {string} params.destinationBucket
 * @param {string} params.destinationKey
 * @param {S3.HeadObjectOutput} [params.sourceObject]
 *   Output from https://docs.aws.amazon.com/AWSJavaScriptSDK/latest/AWS/S3.html#headObject-property
 * @param {string} [params.ACL] - an [S3 Canned ACL](https://docs.aws.amazon.com/AmazonS3/latest/dev/acl-overview.html#canned-acl)
 * @param {boolean} [params.copyTags=false]
 * @param {number} [params.chunkSize] - chunk size of the S3 multipart uploads
 * @returns {Promise.<{ etag: string }>} object containing the ETag of the
 *    destination object
 *
 * note: this method may error if used with zero byte files. see CUMULUS-2557 and https://github.com/nasa/cumulus/pull/2117.
 */
export const multipartCopyObject = async (
  params: {
    sourceBucket: string,
    sourceKey: string,
    destinationBucket: string,
    destinationKey: string,
    sourceObject?: HeadObjectOutput,
    ACL?: ObjectCannedACL | string,
    copyTags?: boolean,
    chunkSize?: number,
    requesterPays?: boolean,
  }
): Promise<{ etag: string }> => {
  const {
    sourceBucket,
    sourceKey,
    destinationBucket,
    destinationKey,
    ACL,
    copyTags = false,
    requesterPays = true,
    chunkSize,
  } = params;

  await applyS3Jitter(s3JitterMaxMs, `multipartCopyObject(${destinationBucket}/${destinationKey})`);

  const sourceObject = params.sourceObject ?? await headObject(
    sourceBucket,
    sourceKey,
    { retries: 0 },
    requesterPays
  );

  // Create a multi-part upload (copy) and get its UploadId
  const uploadId = await createMultipartUpload({
    sourceBucket,
    sourceKey,
    destinationBucket,
    destinationKey,
    ACL: <ObjectCannedACL>ACL,
    copyTags,
    contentType: sourceObject.ContentType,
    requesterPays,
  });

  try {
    // Build the separate parts of the multi-part upload (copy)
    const objectSize = sourceObject.ContentLength;

    if (objectSize === undefined) {
      throw new Error(`Unable to determine size of s3://${sourceBucket}/${sourceKey}`);
    }

    const chunks = S3MultipartUploads.createMultipartChunks(objectSize, chunkSize);

    // Submit all of the upload (copy) parts to S3
    const uploadPartCopyResponses = await Promise.all(
      chunks.map(
        ({ start, end }, index) =>
          uploadPartCopy({
            uploadId,
            partNumber: index + 1,
            start,
            end,
            sourceBucket,
            sourceKey,
            destinationBucket,
            destinationKey,
            requesterPays,
          })
      )
    );

    // Let S3 know that the multi-part upload (copy) is completed
    const { ETag: etag } = await S3MultipartUploads.completeMultipartUpload({
      UploadId: uploadId,
      Bucket: destinationBucket,
      Key: destinationKey,
      MultipartUpload: {
        Parts: uploadPartCopyResponses,
      },
      RequestPayer: parseRequesterPays(requesterPays),
    });

    return { etag };
  } catch (error) {
    // If anything went wrong, make sure that the multi-part upload (copy)
    // is aborted.
    await S3MultipartUploads.abortMultipartUpload({
      Bucket: destinationBucket,
      Key: destinationKey,
      UploadId: uploadId,
      RequestPayer: parseRequesterPays(requesterPays),
    });

    throw error;
  }
};

/**
 * Copy an S3 object to another location in S3
 *
 * @param params.ACL - an [S3 Canned ACL](https://docs.aws.amazon.com/AmazonS3/latest/dev/acl-overview.html#canned-acl)
 * @param params.copyTags=false
 * @param params.chunkSize - chunk size of the S3 multipart uploads
 */
export const copyObject = async ({
  sourceBucket,
  sourceKey,
  destinationBucket,
  destinationKey,
  ACL,
  copyTags,
  chunkSize,
  requesterPays,
}: {
  sourceBucket: string,
  sourceKey: string,
  destinationBucket: string,
  destinationKey: string,
  ACL?: string,
  copyTags?: boolean,
  chunkSize?: number,
  requesterPays?: boolean,
}): Promise<void> => {
  const sourceObject = await headObject(sourceBucket, sourceKey);

  if (sourceObject.ContentLength === 0) {
    // 0 byte files cannot be copied with multipart upload,
    // so use a regular S3 PUT
    const s3uri = buildS3Uri(destinationBucket, destinationKey);

    const { CopyObjectResult } = await s3CopyObject(
      {
        CopySource: path.join(sourceBucket, sourceKey),
        Bucket: destinationBucket,
        Key: destinationKey,
      },
      requesterPays
    );
    // This error should never actually be reached in practice. It's a
    // necessary workaround for bad typings in the AWS SDK.
    // https://github.com/aws/aws-sdk-js/issues/1719
    if (!CopyObjectResult?.ETag) {
      throw new Error(
        `ETag could not be determined for copy of ${buildS3Uri(sourceBucket, sourceKey)} to ${s3uri}`
      );
    }
  } else {
    await multipartCopyObject({
      sourceBucket: sourceBucket,
      sourceKey: sourceKey,
      destinationBucket: destinationBucket,
      destinationKey: destinationKey,
      sourceObject: sourceObject,
      ACL: <ObjectCannedACL>ACL,
      copyTags: isBoolean(copyTags) ? copyTags : true,
      requesterPays,
      chunkSize: chunkSize,
    });
  }
};

/**
 * Move an S3 object to another location in S3
 *
 * @param {string} [params.ACL] - an [S3 Canned ACL](https://docs.aws.amazon.com/AmazonS3/latest/dev/acl-overview.html#canned-acl)
 * @param {boolean} [params.copyTags=false]
 * @param {number} [params.chunkSize] - chunk size of the S3 multipart uploads
 * @returns {Promise<undefined>}
 */
export const moveObject = async (
  params: {
    sourceBucket: string,
    sourceKey: string,
    destinationBucket: string,
    destinationKey: string,
    ACL?: string,
    copyTags?: boolean,
    chunkSize?: number,
    requesterPays?: boolean
  }
): Promise<DeleteObjectCommandOutput> => {
  const {
    sourceBucket,
    sourceKey,
    requesterPays = true,
  } = params;

  await copyObject(params);
  return deleteS3Object(sourceBucket, sourceKey, requesterPays);
};
