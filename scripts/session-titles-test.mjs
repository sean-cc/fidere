import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { cleanTitle, createSessionTitles } from '../session-titles.js';

function storePath() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fidere-titles-')), 'titles.json');
}

const silent = { warn() {} };

test('a title is tidied: one line, no quotes, no prefix, no trailing stop', () => {
  assert.equal(cleanTitle('  "会话标题自动生成"  '), '会话标题自动生成');
  assert.equal(cleanTitle('标题：排查 Nginx 502 错误。'), '排查 Nginx 502 错误');
  assert.equal(cleanTitle('Title: Fix the login redirect\nHere is why…'), 'Fix the login redirect');
  assert.equal(cleanTitle('《奇安信白皮书》'), '奇安信白皮书');
  assert.equal(cleanTitle(''), '');
  assert.equal(cleanTitle(undefined), '');
});

test('a generated title is stored, returned, and survives a restart', async () => {
  const file = storePath();
  const titles = createSessionTitles({
    file,
    generate: async () => '「排查登录跳转问题」',
    logger: silent,
  });

  assert.equal(titles.get('s1'), '');
  titles.ensureQueued({ id: 's1', file: '/tmp/s1.jsonl' });
  assert.equal(titles.isPending('s1'), true);
  await titles.idle();

  assert.equal(titles.get('s1'), '排查登录跳转问题');
  assert.equal(titles.isPending('s1'), false);

  const reopened = createSessionTitles({ file, generate: async () => '别的标题', logger: silent });
  assert.equal(reopened.get('s1'), '排查登录跳转问题');
});

test('asking twice for the same session generates once', async () => {
  const file = storePath();
  let calls = 0;
  const titles = createSessionTitles({
    file,
    generate: async () => {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 10));
      return '只调用一次';
    },
    logger: silent,
  });

  titles.ensureQueued({ id: 's1' });
  titles.ensureQueued({ id: 's1' });
  titles.ensureQueued({ id: 's1' });
  await titles.idle();
  titles.ensureQueued({ id: 's1' });
  await titles.idle();

  assert.equal(calls, 1);
  assert.equal(titles.get('s1'), '只调用一次');
});

test('a failed or empty generation is not retried on every refresh', async () => {
  const file = storePath();
  let calls = 0;
  const titles = createSessionTitles({
    file,
    generate: async () => {
      calls += 1;
      if (calls === 1) throw new Error('provider down');
      return '';
    },
    logger: silent,
  });

  titles.ensureQueued({ id: 'boom' });
  await titles.idle();
  titles.ensureQueued({ id: 'boom' });
  await titles.idle();
  titles.ensureQueued({ id: 'empty' });
  await titles.idle();
  titles.ensureQueued({ id: 'empty' });
  await titles.idle();

  assert.equal(calls, 2, 'one attempt per session inside the retry window');
  assert.equal(titles.get('boom'), '');
  assert.equal(titles.get('empty'), '');
});

test('a manual name drops the generated one and clearing it asks again', async () => {
  const file = storePath();
  let next = '第一次生成';
  const titles = createSessionTitles({ file, generate: async () => next, logger: silent });

  titles.ensureQueued({ id: 's1' });
  await titles.idle();
  assert.equal(titles.get('s1'), '第一次生成');

  titles.clearGenerated('s1'); // what the rename API does when a name is saved
  assert.equal(titles.get('s1'), '');

  next = '第二次生成';
  titles.ensureQueued({ id: 's1' }); // name cleared: generate a fresh one
  await titles.idle();
  assert.equal(titles.get('s1'), '第二次生成');
});

test('a session whose name was just cleared jumps the backlog', async () => {
  const file = storePath();
  const order = [];
  const titles = createSessionTitles({
    file,
    generate: async ({ id }) => {
      order.push(id);
      await new Promise(resolve => setTimeout(resolve, 5));
      return `标题 ${id}`;
    },
    logger: silent,
  });

  titles.ensureQueued({ id: 'a' });
  titles.ensureQueued({ id: 'b' });
  titles.ensureQueued({ id: 'c' });
  // 'a' is already running; 'urgent' is asked for now, ahead of b and c.
  titles.ensureQueued({ id: 'urgent' }, { front: true });
  await titles.idle();

  assert.deepEqual(order.slice(0, 2), ['a', 'urgent']);
  assert.equal(titles.get('urgent'), '标题 urgent');
});

test('a deleted session is forgotten', async () => {
  const file = storePath();
  const titles = createSessionTitles({ file, generate: async () => '要删掉的标题', logger: silent });
  titles.ensureQueued({ id: 'gone' });
  await titles.idle();
  assert.equal(titles.get('gone'), '要删掉的标题');

  titles.forget('gone');
  assert.equal(titles.get('gone'), '');
  const reopened = createSessionTitles({ file, generate: async () => '', logger: silent });
  assert.equal(reopened.get('gone'), '');
});

test('an unreadable store does not take the sidebar down', async () => {
  const file = storePath();
  fs.writeFileSync(file, '{not json');
  const titles = createSessionTitles({ file, generate: async () => '新标题', logger: silent });
  assert.equal(titles.get('s1'), '');
  titles.ensureQueued({ id: 's1' });
  await titles.idle();
  assert.equal(titles.get('s1'), '新标题');
});
