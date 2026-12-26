import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { restartRunningServer } from './start.mjs';

function mockFidere({ initialPid = 111, nextPid = 222, restartStatus = 200, restartBody = { ok: true, restarting: true } } = {}) {
  let pid = initialPid;
  let restarts = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/api/version' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ pid, version: '1.2.4', startedAt: pid === initialPid ? 't0' : 't1' }));
      return;
    }
    if (req.url === '/api/restart' && req.method === 'POST') {
      restarts += 1;
      if (restartStatus !== 200) {
        res.writeHead(restartStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(restartBody));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, restarting: true }));
      // The old process exits and the replacement takes over.
      pid = nextPid;
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      restarts: () => restarts,
    }));
  });
}

test('restartRunningServer asks the server to restart and waits for the new pid', async () => {
  const judge = await mockFidere();
  try {
    const code = await restartRunningServer({ baseUrl: judge.baseUrl, token: 'secret' });
    assert.equal(code, 0);
    assert.equal(judge.restarts(), 1);
  } finally {
    judge.server.close();
  }
});

test('a generating turn (409) is reported as a failure, not retried', async () => {
  const judge = await mockFidere({
    restartStatus: 409,
    restartBody: { error: 'A turn is still generating.' },
  });
  try {
    const code = await restartRunningServer({ baseUrl: judge.baseUrl, token: 'secret' });
    assert.equal(code, 1);
    assert.equal(judge.restarts(), 1);
  } finally {
    judge.server.close();
  }
});

test('restartRunningServer fails clearly when nothing is listening', async () => {
  const judge = await mockFidere();
  const baseUrl = judge.baseUrl;
  judge.server.close();
  const code = await restartRunningServer({ baseUrl, token: 'secret' });
  assert.equal(code, 1);
});
