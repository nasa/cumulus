'use strict';

const EventEmitter = require('events');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { Readable } = require('stream');
const { S3 } = require('@aws-sdk/client-s3');
const test = require('ava');
const {
  getObjectReadStream,
  getObjectStreamContents,
} = require('../../S3');

const mod11a1FixturePath = path.resolve(
  __dirname,
  '../../../api/tests/lambdas/fixtures/ems-metadata-report/MOD11A1___006.json'
);

// Official Unicode granuleId fixture from packages/ingest/test/test-granule.js
const unicodeGranuleId = 'Az09- éñøæß œüç ΔΩЖЯ あア漢 数据셋 àé';

const sliceIntoFixedChunks = (buffer, chunkSize) => {
  const chunks = [];
  for (let offset = 0; offset < buffer.length; offset += chunkSize) {
    chunks.push(buffer.subarray(offset, offset + chunkSize));
  }
  return chunks;
};

test('getObjectStreamContents preserves UTF-8 across every 1-cut and 2-cut byte boundary', async (t) => {
  // Covers 1-byte ASCII, 2-byte (á, Δ, Ж), 3-byte (’, 北), and 4-byte (🌍) UTF-8 sequences
  const sample = JSON.stringify({
    granuleId: 'Málaga ΔЖ',
    note: 'MRTWeb’s 北 🌍',
  });
  const bytes = Buffer.from(sample, 'utf8');

  for (let i = 1; i < bytes.length; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const text = await getObjectStreamContents(
      Readable.from([bytes.subarray(0, i), bytes.subarray(i)])
    );
    t.is(text, sample, `Mismatch at single split index ${i}`);
  }

  for (let i = 1; i < bytes.length - 1; i += 3) {
    for (let j = i + 1; j < bytes.length; j += 2) {
      // eslint-disable-next-line no-await-in-loop
      const text = await getObjectStreamContents(
        Readable.from([
          bytes.subarray(0, i),
          bytes.subarray(i, j),
          bytes.subarray(j),
        ])
      );
      t.is(text, sample, `Mismatch at double split (${i}, ${j})`);
    }
  }
});

test('getObjectStreamContents preserves NASA MOD11A1 CMR collection metadata split inside UTF-8 sequences', async (t) => {
  const rawBytes = fs.readFileSync(mod11a1FixturePath);
  const expectedText = rawBytes.toString('utf8');
  const expectedJson = JSON.parse(expectedText);

  // Locate the 3-byte U+2019 (0xE2 0x80 0x99) sequence in "MRTWeb’s"
  const quoteOffset = rawBytes.indexOf(Buffer.from([0xE2, 0x80, 0x99]));
  t.true(quoteOffset > 0);

  // Test splits directly inside U+2019 and realistic TCP MSS (1460B) / 4KB chunk sizes
  const partitions = [
    [rawBytes.subarray(0, quoteOffset + 1), rawBytes.subarray(quoteOffset + 1)],
    [rawBytes.subarray(0, quoteOffset + 2), rawBytes.subarray(quoteOffset + 2)],
    sliceIntoFixedChunks(rawBytes, 1460),
    sliceIntoFixedChunks(rawBytes, 4096),
  ];

  for (const chunks of partitions) {
    // eslint-disable-next-line no-await-in-loop
    const actualText = await getObjectStreamContents(Readable.from(chunks));
    t.is(actualText, expectedText);
    t.deepEqual(JSON.parse(actualText), expectedJson);
  }
});

test('getObjectStreamContents preserves offloaded Cumulus workflow messages with Unicode granuleIds (>32 KB)', async (t) => {
  const workflowPayload = {
    cumulus_meta: {
      execution_name: 'unicode-granule-ingest',
      state_machine: 'arn:aws:states:us-east-1:123456789012:stateMachine:IngestGranule',
    },
    payload: {
      granules: Array.from({ length: 320 }, (_, index) => ({
        granuleId: `${unicodeGranuleId}_${index}`,
        dataType: 'MOD11A1',
        version: '006',
        status: 'completed',
      })),
    },
  };

  const serialized = JSON.stringify(workflowPayload);
  const bytes = Buffer.from(serialized, 'utf8');
  t.true(bytes.length > 32768);

  // Split across 1460-byte TCP MSS segments and 16384-byte TLS record boundaries
  for (const frameSize of [1460, 16384]) {
    // eslint-disable-next-line no-await-in-loop
    const decoded = await getObjectStreamContents(
      Readable.from(sliceIntoFixedChunks(bytes, frameSize))
    );
    t.is(decoded, serialized);
    t.deepEqual(JSON.parse(decoded), workflowPayload);
  }
});

test('getObjectStreamContents decodes multi-chunk HTTP GetObject streams from AWS SDK v3 S3 client', async (t) => {
  const payload = {
    granuleId: unicodeGranuleId,
    citation: 'MOD11A1 MRTWeb’s capabilities — 25.4 °C ± 0.1 µm 🌍',
  };
  const bodyBytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const splitOffset = bodyBytes.indexOf(Buffer.from('é', 'utf8')) + 1;
  t.true(splitOffset > 1 && splitOffset < bodyBytes.length);

  const server = http.createServer((req, res) => {
    req.socket.setNoDelay(true);
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Length': String(bodyBytes.length),
    });
    res.flushHeaders();
    res.write(bodyBytes.subarray(0, splitOffset));
    setTimeout(() => {
      res.end(bodyBytes.subarray(splitOffset));
    }, 25);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.teardown(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  const localS3 = new S3({
    endpoint: `http://127.0.0.1:${port}`,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: {
      accessKeyId: 'test-access-key',
      secretAccessKey: 'test-secret-key',
    },
  });

  const stream = await getObjectReadStream({
    s3: localS3,
    bucket: 'test-system-bucket',
    key: 'events/unicode-workflow-message.json',
  });

  let observedChunkCount = 0;
  stream.on('data', () => {
    observedChunkCount += 1;
  });

  const contents = await getObjectStreamContents(stream);
  t.true(observedChunkCount >= 2, `Expected >= 2 HTTP chunks, observed ${observedChunkCount}`);
  t.deepEqual(JSON.parse(contents), payload);
});

test('getObjectStreamContents is chunk-invariant on malformed UTF-8 byte sequences', async (t) => {
  // Includes lone continuation bytes, truncated 3-byte prefix (0xE2 0x80), and valid ASCII
  const malformed = Buffer.from([0x41, 0xE2, 0x80, 0x42, 0x80, 0xF0, 0x9F, 0x43]);
  const expected = malformed.toString('utf8');

  for (let i = 1; i < malformed.length; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const actual = await getObjectStreamContents(
      Readable.from([malformed.subarray(0, i), malformed.subarray(i)])
    );
    t.is(actual, expected);
  }
});

test('getObjectStreamContents supports Uint8Array subarray views, string chunks, and split UTF-16 surrogates', async (t) => {
  const backing = new Uint8Array([0xFF, ...Buffer.from('Málaga 北', 'utf8'), 0xFF]);
  const view1 = new Uint8Array(backing.buffer, 1, 2);
  const view2 = new Uint8Array(backing.buffer, 3, backing.byteLength - 4);

  t.is(await getObjectStreamContents(Readable.from([view1, view2])), 'Málaga 北');
  t.is(await getObjectStreamContents(Readable.from(['Má', 'laga'])), 'Málaga');
  t.is(await getObjectStreamContents(Readable.from(['\uD83C', '\uDF0D'])), '🌍');
});

test('getObjectStreamContents does not mutate readableEncoding and supports lightweight EventEmitter mocks', async (t) => {
  const readable = Readable.from([Buffer.from('cumulus')]);
  t.falsy(readable.readableEncoding);
  t.is(await getObjectStreamContents(readable), 'cumulus');
  t.falsy(readable.readableEncoding);

  // Minimal EventEmitter stub lacking .setEncoding() and Symbol.asyncIterator
  const stub = new EventEmitter();
  const promise = getObjectStreamContents(stub);
  const bytes = Buffer.from('MRTWeb’s');
  stub.emit('data', bytes.subarray(0, 7));
  stub.emit('data', bytes.subarray(7));
  stub.emit('end');

  t.is(await promise, 'MRTWeb’s');
});

test('getObjectStreamContents returns an empty string for an empty stream and rejects on stream errors', async (t) => {
  t.is(await getObjectStreamContents(Readable.from([])), '');

  const error = new Error('Simulated S3 socket read failure');
  const failingStream = new Readable({
    read() {
      this.destroy(error);
    },
  });

  await t.throwsAsync(getObjectStreamContents(failingStream), { is: error });
});
