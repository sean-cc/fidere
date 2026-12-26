import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { imageExtension, imageReferenceBlock, storeImage, storedImage } from '../image-store.js';
import { makePng } from './png-fixture.mjs';

test('supported image types map to an extension', () => {
  assert.equal(imageExtension('image/png'), '.png');
  assert.equal(imageExtension('image/jpeg'), '.jpg');
  assert.equal(imageExtension('image/webp'), '.webp');
  assert.equal(imageExtension('application/pdf'), null);
  assert.equal(imageExtension(undefined), null);
});

test('storing the same picture twice yields one file and one path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fidere-store-'));
  try {
    const png = makePng(40, 30);
    const first = storeImage(dir, png, 'image/png');
    const second = storeImage(dir, png, 'image/png');
    assert.ok(first && path.isAbsolute(first));
    assert.equal(first, second, 'content addressed, so the path is stable');
    assert.equal(fs.readdirSync(dir).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an unsupported type is not stored', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fidere-store-'));
  try {
    assert.equal(storeImage(dir, Buffer.from('hello'), 'text/plain'), null);
    assert.equal(storeImage(dir, Buffer.alloc(0), 'image/png'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the reference block carries a path, a size and an instruction to look', () => {
  const block = imageReferenceBlock([
    { file: '/tmp/a.png', width: 1080, height: 13516 },
    { file: '/tmp/b.jpg' },
  ]);
  assert.match(block, /\/tmp\/a\.png — 1080×13516/);
  assert.match(block, /\/tmp\/b\.jpg — image/);
  assert.match(block, /view_image/);
  assert.match(block, /!\[附件 1 · 1080×13516\]\(\/tmp\/a\.png\)/, 'markdown image for the reader');
  assert.match(block, /<\/fidere-images>/, 'closes the block the reader hides');
});

test('no pictures means no block', () => {
  assert.equal(imageReferenceBlock([]), '');
  assert.equal(imageReferenceBlock(undefined), '');
});

test('an inline image block becomes a stored file plus a URL', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fidere-store-'));
  try {
    const png = makePng(30, 20);
    const block = { type: 'image', mimeType: 'image/png', data: png.toString('base64') };
    const first = storedImage(block, dir);
    assert.equal(first.mimeType, 'image/png');
    assert.match(first.url, /^\/api\/local\?path=/);
    const file = decodeURIComponent(first.url.slice('/api/local?path='.length));
    assert.ok(fs.existsSync(file));
    assert.deepEqual(fs.readFileSync(file), png);
    // The base64 must not ride along: that duplication is what made a
    // 500-message session a 16.7 MB response.
    assert.equal(first.data, undefined);
    assert.equal(first.dataUrl, undefined);
    // Same bytes again: same URL, one file on disk.
    assert.deepEqual(storedImage(block, dir), first);
    assert.equal(fs.readdirSync(dir).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an image block with no usable data is dropped instead of throwing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fidere-store-'));
  try {
    assert.equal(storedImage({ type: 'image', mimeType: 'image/png', data: '' }, dir), null);
    assert.equal(storedImage({ type: 'image' }, dir), null);
    assert.equal(storedImage(null, dir), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
