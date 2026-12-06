const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { createRequestHandler } = require('../server');

function invokeRaw(handler, { method = 'GET', url = '/', rawBody = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = Readable.from(rawBody !== null ? [rawBody] : []);
    req.method = method;
    req.url = url;
    req.headers = { 'content-type': 'application/json', ...headers };

    let statusCode = 200;
    let resHeaders = {};
    const chunks = [];
    const res = {
      writeHead(code, hdrs = {}) {
        statusCode = code;
        resHeaders = hdrs;
      },
      end(data = '') {
        if (data !== undefined && data !== null && data !== '') {
          chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
        }
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: statusCode,
          headers: resHeaders,
          text: raw,
          json: () => JSON.parse(raw)
        });
      }
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

test('Security headers and ETag caching are enforced on static and API responses', async () => {
  const handler = createRequestHandler('triad');

  const htmlRes = await invokeRaw(handler, { method: 'GET', url: '/' });
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(htmlRes.headers['X-Frame-Options'], 'DENY');
  assert.equal(htmlRes.headers['Referrer-Policy'], 'no-referrer');
  assert.ok(htmlRes.headers['Content-Security-Policy'].includes("style-src 'self'"));
  assert.ok(!htmlRes.headers['Content-Security-Policy'].includes("'unsafe-inline'"));
  assert.ok(htmlRes.headers.ETag);

  const notModified = await invokeRaw(handler, {
    method: 'GET',
    url: '/',
    headers: { 'if-none-match': htmlRes.headers.ETag }
  });
  assert.equal(notModified.status, 304);

  const healthRes = await invokeRaw(handler, { method: 'GET', url: '/api/health' });
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(healthRes.json().status, 'ok');
});

test('Static file server blocks directory traversal, null bytes, and malformed encodings', async () => {
  const handler = createRequestHandler('triad');

  const traversal1 = await invokeRaw(handler, { method: 'GET', url: '/../package.json' });
  assert.ok([403, 404].includes(traversal1.status));

  const traversal2 = await invokeRaw(handler, { method: 'GET', url: '/%2e%2e/server.js' });
  assert.ok([403, 404].includes(traversal2.status));

  const traversalBackslash = await invokeRaw(handler, { method: 'GET', url: '/..%5cpackage.json' });
  assert.ok([403, 404].includes(traversalBackslash.status));

  const nullByte = await invokeRaw(handler, { method: 'GET', url: '/index.html%00.txt' });
  assert.equal(nullByte.status, 400);

  const badPercent = await invokeRaw(handler, { method: 'GET', url: '/%E0%A4%A' });
  assert.equal(badPercent.status, 400);

  const missing = await invokeRaw(handler, { method: 'GET', url: '/nonexistent.js' });
  assert.equal(missing.status, 404);
});

test('API rejects oversized payloads, malformed JSON, non-objects, and prototype pollution keys', async () => {
  const handler = createRequestHandler('triad');

  const oversized = await invokeRaw(handler, {
    method: 'POST',
    url: '/api/ai/query',
    rawBody: JSON.stringify({ query: 'x'.repeat(70 * 1024) })
  });
  assert.equal(oversized.status, 413);

  const badJson = await invokeRaw(handler, {
    method: 'POST',
    url: '/api/scenario',
    rawBody: '{invalid-json'
  });
  assert.equal(badJson.status, 400);

  const arrayBody = await invokeRaw(handler, {
    method: 'POST',
    url: '/api/scenario',
    rawBody: '["triad"]'
  });
  assert.equal(arrayBody.status, 400);

  const protoBody = await invokeRaw(handler, {
    method: 'POST',
    url: '/api/scenario',
    rawBody: '{"__proto__":{"polluted":true},"scenarioId":"triad"}'
  });
  assert.equal(protoBody.status, 400);
});

test('API enforces strict input validation and HTTP method rules', async () => {
  const handler = createRequestHandler('triad');

  const badMethod = await invokeRaw(handler, { method: 'DELETE', url: '/api/state' });
  assert.equal(badMethod.status, 405);

  const badScenario = await invokeRaw(handler, {
    method: 'POST',
    url: '/api/scenario',
    rawBody: JSON.stringify({ scenarioId: 'unknown' })
  });
  assert.equal(badScenario.status, 400);

  const badDays = await invokeRaw(handler, {
    method: 'POST',
    url: '/api/simulate/advance',
    rawBody: JSON.stringify({ days: 99 })
  });
  assert.equal(badDays.status, 400);

  const badSurge = await invokeRaw(handler, {
    method: 'POST',
    url: '/api/simulate/surge',
    rawBody: JSON.stringify({ facilityId: 'FAC-A', medicineId: 'MED-X', multiplier: 25 })
  });
  assert.equal(badSurge.status, 400);

  const adjOk = await invokeRaw(handler, {
    method: 'POST',
    url: '/api/inventory/adjust',
    rawBody: JSON.stringify({ facilityId: 'FAC-A', medicineId: 'MED-X', quantityDelta: 10 })
  });
  assert.equal(adjOk.status, 200);

  const adjNotFound = await invokeRaw(handler, {
    method: 'POST',
    url: '/api/inventory/adjust',
    rawBody: JSON.stringify({ facilityId: 'NONE', medicineId: 'MED-X', quantityDelta: 10 })
  });
  assert.equal(adjNotFound.status, 404);

  const unknownEndpoint = await invokeRaw(handler, { method: 'GET', url: '/api/unknown' });
  assert.equal(unknownEndpoint.status, 404);
});
