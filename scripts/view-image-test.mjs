import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { viewImageTool } from '../view-image.js';
import { makePng } from './png-fixture.mjs';

function tool(){
  let definition;
  viewImageTool({ registerTool: (spec) => { definition = spec; } });
  assert.ok(definition, 'the tool is registered');
  return definition;
}

async function withImage(width, height, fn){
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fidere-view-'));
  const file = path.join(dir, 'shot.png');
  try {
    fs.writeFileSync(file, makePng(width, height));
    // Await the body: a bare return would run the cleanup before the tool read
    // the file, and every test would then fail for the wrong reason.
    return await fn(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const run = (params) => tool().execute('call-1', params, null, null, null);
const imageSizeOf = (result) => {
  const image = result.content.find((block) => block.type === 'image');
  return image ? Buffer.from(image.data, 'base64').length : 0;
};

test('the tool has a name the model can call', () => {
  const definition = tool();
  assert.equal(definition.name, 'view_image');
  assert.match(definition.description, /crop/i);
});

test('a relative path is refused', async () => {
  const result = await run({ path: 'shots/a.png' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /absolute/i);
});

test('a non-image file is refused', async () => {
  const result = await run({ path: '/tmp/notes.txt' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Not an image/);
});

test('a missing file is an error, not a crash', async () => {
  const result = await run({ path: '/tmp/definitely-not-here-12345.png' });
  assert.equal(result.isError, true);
});

test('the whole picture is scaled to fit the edge limit', async () => {
  await withImage(600, 400, async (file) => {
    const result = await run({ path: file, maxWidth: 300, maxHeight: 300 });
    assert.equal(result.isError, undefined);
    assert.match(result.content[0].text, /original 600×400/);
    assert.match(result.content[0].text, /shown at 300×200/);
    assert.ok(imageSizeOf(result) > 0, 'an image came back');
  });
});

test('a crop keeps the requested region at full width', async () => {
  await withImage(600, 1200, async (file) => {
    const result = await run({ path: file, y: 600, height: 300 });
    assert.match(result.content[0].text, /cropped at 0,600/);
    // 600x300 is inside the default limit, so nothing is scaled down.
    assert.match(result.content[0].text, /shown at 600×300/);
  });
});

test('a crop past the edge is clamped instead of failing', async () => {
  await withImage(600, 1200, async (file) => {
    const result = await run({ path: file, y: 1100, height: 5000 });
    assert.equal(result.isError, undefined);
    const shown = /shown at (\d+)×(\d+)/.exec(result.content[0].text);
    assert.ok(shown, 'it reports a size');
    assert.ok(Number(shown[2]) <= 100, `height clamped, got ${shown[2]}`);
  });
});

test('cropping a tall screenshot beats scaling the whole page', async () => {
  await withImage(540, 5400, async (file) => {
    const whole = await run({ path: file });
    const piece = await run({ path: file, y: 2000, height: 1350 });
    const wholeWidth = Number(/shown at (\d+)×/.exec(whole.content[0].text)[1]);
    const pieceWidth = Number(/shown at (\d+)×/.exec(piece.content[0].text)[1]);
    assert.ok(pieceWidth > wholeWidth * 3, `crop ${pieceWidth}px wide vs whole ${wholeWidth}px`);
  });
});
