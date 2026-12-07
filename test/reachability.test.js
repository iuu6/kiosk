'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');

const { checkHttp } = require('../src/main/lib/reachability');

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

test('可达服务器返回 ok 与状态码', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(204, { 'Content-Type': 'text/plain' });
    res.end();
  });
  const port = await listen(server);
  try {
    const result = await checkHttp(`http://127.0.0.1:${port}/health`, { timeoutMs: 2000 });
    assert.equal(result.ok, true);
    assert.equal(result.status, 204);
    assert.equal(result.error, null);
    assert.equal(typeof result.latencyMs, 'number');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('服务不可达时返回错误码', async () => {
  const probe = net.createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));

  const result = await checkHttp(`http://127.0.0.1:${port}/`, { timeoutMs: 1500 });
  assert.equal(result.ok, false);
  assert.equal(result.status, null);
  assert.equal(typeof result.error, 'string');
});

test('非法地址不会抛异常', async () => {
  assert.equal((await checkHttp('not-a-url')).ok, false);
  assert.equal((await checkHttp('file:///etc/passwd')).ok, false);
});
