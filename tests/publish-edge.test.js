import { it } from 'node:test';
import assert from 'node:assert/strict';
import { publishEdge } from '../tools/publish-edge.js';

const env = { EDGE_PRODUCT_ID: 'test', EDGE_CLIENT_ID: 'client', EDGE_API_KEY: 'test-key' };
const base = 'https://api.addons.microsoftedge.microsoft.com/v1/products/test/submissions';
const uploaded = () => new Response(null, { status: 202, headers: { Location: 'op-1' } });
const skip = async () => {};

it('checks the upload before submitting and polls the publishing operation', async () => {
  const calls = [];
  const states = ['InProgress', 'Succeeded', 'Succeeded'];
  await publishEdge(Buffer.from('zip'), env, async (url, init) => {
    assert.equal(init.headers.Authorization, 'ApiKey test-key');
    assert.equal(init.headers['X-ClientID'], 'client');
    assert.equal(init.redirect, 'error');
    calls.push([init.method, url]);
    if (init.method === 'POST') return uploaded();
    return Response.json({ status: states.shift() });
  }, skip);
  assert.deepEqual(calls, [
    ['POST', base + '/draft/package'],
    ['GET', base + '/draft/package/operations/op-1'],
    ['GET', base + '/draft/package/operations/op-1'],
    ['POST', base],
    ['GET', base + '/operations/op-1'],
  ]);
});

it('never publishes a rejected upload or makes requests without credentials', async () => {
  let requests = 0;
  const reject = async () => ++requests === 1 ? uploaded() : Response.json({ status: 'Failed' });
  await assert.rejects(publishEdge(null, {}, reject, skip), /configuration/);
  assert.equal(requests, 0);
  await assert.rejects(publishEdge(null, env, reject, skip), /failed/);
  assert.equal(requests, 2);
});
