const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  SCENARIO_DEFINITIONS,
  createScenarioState,
  listScenarioMeta
} = require('./data/scenarios');
const {
  analyzeSupplyChain,
  executeTransferProposal,
  executeAllTransfers,
  approvePurchaseOrder,
  advanceSimulationDays,
  injectDemandSurge,
  adjustInventory
} = require('./src/engine/intelligence');
const { queryHybridCopilot } = require('./src/engine/llmCopilot');

const PUBLIC_DIR = path.resolve(__dirname, 'public');
const MAX_JSON_BYTES = 64 * 1024;

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
});

const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
});

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function sendText(res, statusCode, text) {
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(text);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasUnsafeKeys(obj) {
  return (
    Object.prototype.hasOwnProperty.call(obj, '__proto__') ||
    Object.prototype.hasOwnProperty.call(obj, 'constructor') ||
    Object.prototype.hasOwnProperty.call(obj, 'prototype')
  );
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_JSON_BYTES) {
        if (typeof req.destroy === 'function') req.destroy();
        fail(new HttpError(413, 'Payload too large'));
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!isPlainObject(parsed) || hasUnsafeKeys(parsed)) {
          return reject(new HttpError(400, 'JSON body must be a valid object'));
        }
        resolve(parsed);
      } catch {
        reject(new HttpError(400, 'Invalid JSON payload'));
      }
    });

    req.on('error', (err) => fail(err));
  });
}

function requireString(value, fieldName, maxLen = 100) {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLen) {
    throw new HttpError(400, `Invalid ${fieldName}`);
  }
  return value.trim();
}

const staticCache = new Map();

async function serveStatic(req, reqPath, res) {
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(reqPath);
  } catch {
    return sendText(res, 400, 'Bad request');
  }

  if (decodedPath.includes('\0')) {
    return sendText(res, 400, 'Bad request');
  }

  const relativeInput = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  const resolved = path.resolve(PUBLIC_DIR, relativeInput);
  const rel = path.relative(PUBLIC_DIR, resolved);

  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return sendText(res, 403, 'Forbidden');
  }

  let entry = staticCache.get(resolved);
  if (!entry) {
    let stat;
    try {
      stat = await fs.promises.stat(resolved);
    } catch (err) {
      if (err.code === 'ENOENT') return sendText(res, 404, 'Not found');
      return sendText(res, 500, 'Internal server error');
    }

    if (!stat.isFile()) {
      return sendText(res, 404, 'Not found');
    }

    const content = await fs.promises.readFile(resolved);
    const ext = path.extname(resolved).toLowerCase();
    const etag = `"${crypto.createHash('sha256').update(content).digest('hex').slice(0, 16)}"`;
    entry = {
      content,
      contentType: MIME_TYPES[ext] || 'application/octet-stream',
      etag
    };
    staticCache.set(resolved, entry);
  }

  const ifNoneMatch = req.headers && req.headers['if-none-match'];
  if (ifNoneMatch === entry.etag) {
    res.writeHead(304, {
      ...SECURITY_HEADERS,
      ETag: entry.etag,
      'Cache-Control': 'public, max-age=300'
    });
    return res.end();
  }

  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': entry.contentType,
    ETag: entry.etag,
    'Cache-Control': 'public, max-age=300'
  });
  res.end(entry.content);
}

function createRequestHandler(initialScenario = 'triad') {
  let state = createScenarioState(initialScenario);
  let cachedSnapshot = null;

  const getSnapshot = () => {
    if (!cachedSnapshot) {
      cachedSnapshot = analyzeSupplyChain(state);
    }
    return cachedSnapshot;
  };

  const invalidateSnapshot = () => {
    cachedSnapshot = null;
  };

  return async (req, res) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', 'http://localhost');
    } catch {
      return sendText(res, 400, 'Bad request');
    }
    const pathname = parsedUrl.pathname;

    try {
      if (req.method !== 'GET' && req.method !== 'POST') {
        res.writeHead(405, {
          ...SECURITY_HEADERS,
          Allow: 'GET, POST',
          'Content-Type': 'application/json; charset=utf-8'
        });
        return res.end(JSON.stringify({ error: 'Method not allowed' }));
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          status: 'ok',
          scenarioId: state.id,
          simulationDay: state.simulationDay,
          copilotMode: process.env.GEMINI_API_KEY ? 'gemini-hybrid' : 'local-engine'
        });
      }

      if (req.method === 'GET' && pathname === '/api/scenarios') {
        return sendJson(res, 200, { scenarios: listScenarioMeta() });
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        return sendJson(res, 200, {
          scenarios: listScenarioMeta(),
          data: getSnapshot()
        });
      }

      if (req.method === 'POST' && pathname === '/api/scenario') {
        const body = await readJsonBody(req);
        const scenarioId = requireString(body.scenarioId, 'scenarioId', 40);
        if (!Object.prototype.hasOwnProperty.call(SCENARIO_DEFINITIONS, scenarioId)) {
          throw new HttpError(400, `Unknown scenarioId: ${scenarioId}`);
        }
        state = createScenarioState(scenarioId);
        invalidateSnapshot();
        return sendJson(res, 200, {
          scenarios: listScenarioMeta(),
          data: getSnapshot()
        });
      }

      if (req.method === 'POST' && pathname === '/api/transfers/approve') {
        const body = await readJsonBody(req);
        const proposalId = requireString(body.proposalId, 'proposalId', 120);
        const result = executeTransferProposal(state, proposalId, getSnapshot());
        if (!result.ok) return sendJson(res, 400, { error: result.error });
        invalidateSnapshot();
        return sendJson(res, 200, {
          transfer: result.transfer,
          data: getSnapshot()
        });
      }

      if (req.method === 'POST' && pathname === '/api/transfers/approve-all') {
        await readJsonBody(req);
        const executed = executeAllTransfers(state);
        invalidateSnapshot();
        return sendJson(res, 200, {
          executedCount: executed.length,
          data: getSnapshot()
        });
      }

      if (req.method === 'POST' && pathname === '/api/procurement/approve') {
        const body = await readJsonBody(req);
        const poId = requireString(body.poId, 'poId', 120);
        const result = approvePurchaseOrder(state, poId, getSnapshot());
        if (!result.ok) return sendJson(res, 400, { error: result.error });
        invalidateSnapshot();
        return sendJson(res, 200, {
          purchaseOrder: result.purchaseOrder,
          data: getSnapshot()
        });
      }

      if (req.method === 'POST' && pathname === '/api/simulate/advance') {
        const body = await readJsonBody(req);
        const rawDays = body.days === undefined ? 1 : Number(body.days);
        if (!Number.isFinite(rawDays) || rawDays < 1 || rawDays > 30) {
          throw new HttpError(400, 'days must be a number between 1 and 30');
        }
        const simResult = advanceSimulationDays(state, rawDays);
        invalidateSnapshot();
        return sendJson(res, 200, {
          simulation: simResult,
          data: getSnapshot()
        });
      }

      if (req.method === 'POST' && pathname === '/api/simulate/surge') {
        const body = await readJsonBody(req);
        const facilityId = requireString(body.facilityId, 'facilityId', 60);
        const medicineId = requireString(body.medicineId, 'medicineId', 60);
        const multiplier = body.multiplier === undefined ? 1.6 : Number(body.multiplier);
        if (!Number.isFinite(multiplier) || multiplier < 1.1 || multiplier > 4.0) {
          throw new HttpError(400, 'multiplier must be between 1.1 and 4.0');
        }
        const result = injectDemandSurge(state, { facilityId, medicineId, multiplier });
        if (!result.ok) return sendJson(res, 400, { error: result.error });
        invalidateSnapshot();
        return sendJson(res, 200, { data: getSnapshot() });
      }

      if (req.method === 'POST' && pathname === '/api/inventory/adjust') {
        const body = await readJsonBody(req);
        const facilityId = requireString(body.facilityId, 'facilityId', 60);
        const medicineId = requireString(body.medicineId, 'medicineId', 60);
        const quantityDelta = Number(body.quantityDelta);
        const expiryOffsetDays =
          body.expiryOffsetDays === undefined ? 60 : Number(body.expiryOffsetDays);
        if (!Number.isFinite(expiryOffsetDays) || expiryOffsetDays < 1 || expiryOffsetDays > 730) {
          throw new HttpError(400, 'expiryOffsetDays must be between 1 and 730');
        }
        const result = adjustInventory(state, {
          facilityId,
          medicineId,
          quantityDelta,
          expiryOffsetDays
        });
        if (!result.ok) {
          return sendJson(res, result.status || 400, { error: result.error });
        }
        invalidateSnapshot();
        return sendJson(res, 200, { data: getSnapshot() });
      }

      if (req.method === 'POST' && pathname === '/api/ai/query') {
        const body = await readJsonBody(req);
        const query = typeof body.query === 'string' ? body.query.slice(0, 1000) : '';
        const rawHistory = Array.isArray(body.history) ? body.history.slice(-12) : [];
        const safeHistory = rawHistory
          .filter((item) => isPlainObject(item) && typeof item.text === 'string')
          .map((item) => ({
            role: item.role === 'user' ? 'user' : 'ai',
            text: item.text.slice(0, 1000)
          }));
        const reply = await queryHybridCopilot(state, query, safeHistory, {
          snapshot: getSnapshot()
        });
        return sendJson(res, 200, reply);
      }

      if (req.method === 'GET' && !pathname.startsWith('/api/')) {
        return await serveStatic(req, pathname, res);
      }

      return sendJson(res, 404, { error: 'Endpoint not found' });
    } catch (err) {
      if (err instanceof HttpError) {
        return sendJson(res, err.statusCode, { error: err.message });
      }
      return sendJson(res, 500, { error: 'Internal server error' });
    }
  };
}

function createAppServer(initialScenario = 'triad') {
  const server = http.createServer(createRequestHandler(initialScenario));
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  return server;
}

if (require.main === module) {
  const explicitPort = process.env.PORT ? Number(process.env.PORT) : null;
  const startPort = explicitPort || 3456;
  const bindHost = process.env.HOST || '127.0.0.1';
  const server = createAppServer('triad');

  function listenWithFallback(port, remainingAttempts) {
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE' && !explicitPort && remainingAttempts > 0) {
        console.warn(`Port ${port} is already in use; trying port ${port + 1}...`);
        return listenWithFallback(port + 1, remainingAttempts - 1);
      }
      console.error(`Failed to start server on ${bindHost}:${port}: ${err.message}`);
      process.exit(1);
    });

    server.listen(port, bindHost, () => {
      const addr = server.address();
      console.log(`MedPulse AI Supply Intelligence Server running at http://${bindHost}:${addr.port}`);
    });
  }

  listenWithFallback(startPort, 10);
}

module.exports = { createAppServer, createRequestHandler, HttpError };
