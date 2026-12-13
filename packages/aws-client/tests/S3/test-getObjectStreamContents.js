'use strict';

const { Readable } = require('stream');
const test = require('ava');
const { getObjectStreamContents } = require('../../S3');

test('getObjectStreamContents preserves UTF-8 characters split across chunks', async (t) => {
  const text = 'Málaga 北 🌍';
  const chunks = Array.from(Buffer.from(text), (byte) => Buffer.from([byte]));

  t.is(await getObjectStreamContents(Readable.from(chunks)), text);
});

test('getObjectStreamContents accepts string chunks', async (t) => {
  t.is(await getObjectStreamContents(Readable.from(['Má', 'laga'])), 'Málaga');
});

test('getObjectStreamContents returns an empty string for an empty stream', async (t) => {
  t.is(await getObjectStreamContents(Readable.from([])), '');
});

test('getObjectStreamContents rejects when the stream fails', async (t) => {
  const error = new Error('Read failed');
  const stream = new Readable({
    read() {
      this.destroy(error);
    },
  });

  await t.throwsAsync(getObjectStreamContents(stream), { is: error });
});
