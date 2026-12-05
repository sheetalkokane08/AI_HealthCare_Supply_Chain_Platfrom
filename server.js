const http = require('http');
const fs = require('fs');
const path = require('path');
const { createScenarioState, listScenarioMeta, addDays } = require('./data/scenarios');
const {
  analyzeSupplyChain,
  executeTransferProposal,
  approvePurchaseOrder,
  advanceSimulationDays,
  injectDemandSurge
} = require('./src/engine/intelligence');
const { queryHybridCopilot } = require('./src/engine/llmCopilot');

const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(reqPath, res) {
  const cleanPath = reqPath === '/' ? '/index.html' : reqPath;
  const resolved = path.resolve(PUBLIC_DIR, `.${cleanPath}`);
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(resolved, (err, content) => {
    if (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404);
        return res.end('Not found');
      }
      res.writeHead(500);
      return res.end('Internal server error');
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(content);
  });
}

function createRequestHandler(initialScenario = 'triad') {
  let state = createScenarioState(initialScenario);

  return async (req, res) => {
    const parsedUrl = new URL(req.url, 'http://localhost');
    const pathname = parsedUrl.pathname;

    try {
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
          data: analyzeSupplyChain(state)
        });
      }

      if (req.method === 'POST' && pathname === '/api/scenario') {
        const body = await readJsonBody(req);
        const scenarioId = body.scenarioId === 'network' ? 'network' : 'triad';
        state = createScenarioState(scenarioId);
        return sendJson(res, 200, {
          scenarios: listScenarioMeta(),
          data: analyzeSupplyChain(state)
        });
      }

      if (req.method === 'POST' && pathname === '/api/transfers/approve') {
        const body = await readJsonBody(req);
        const result = executeTransferProposal(state, body.proposalId);
        if (!result.ok) return sendJson(res, 400, { error: result.error });
        return sendJson(res, 200, {
          transfer: result.transfer,
          data: analyzeSupplyChain(state)
        });
      }

      if (req.method === 'POST' && pathname === '/api/transfers/approve-all') {
        const snapshot = analyzeSupplyChain(state);
        const executed = [];
        for (const p of snapshot.redistributionProposals) {
          const resTransfer = executeTransferProposal(state, p.id);
          if (resTransfer.ok) executed.push(resTransfer.transfer);
        }
        return sendJson(res, 200, {
          executedCount: executed.length,
          data: analyzeSupplyChain(state)
        });
      }

      if (req.method === 'POST' && pathname === '/api/procurement/approve') {
        const body = await readJsonBody(req);
        const result = approvePurchaseOrder(state, body.poId);
        if (!result.ok) return sendJson(res, 400, { error: result.error });
        return sendJson(res, 200, {
          purchaseOrder: result.purchaseOrder,
          data: analyzeSupplyChain(state)
        });
      }

      if (req.method === 'POST' && pathname === '/api/simulate/advance') {
        const body = await readJsonBody(req);
        const simResult = advanceSimulationDays(state, body.days || 1);
        return sendJson(res, 200, {
          simulation: simResult,
          data: analyzeSupplyChain(state)
        });
      }

      if (req.method === 'POST' && pathname === '/api/simulate/surge') {
        const body = await readJsonBody(req);
        const result = injectDemandSurge(state, body);
        if (!result.ok) return sendJson(res, 400, { error: result.error });
        return sendJson(res, 200, { data: analyzeSupplyChain(state) });
      }

      if (req.method === 'POST' && pathname === '/api/inventory/adjust') {
        const body = await readJsonBody(req);
        const rec = state.inventory.find(
          (r) => r.facilityId === body.facilityId && r.medicineId === body.medicineId
        );
        if (!rec) return sendJson(res, 404, { error: 'Facility/medicine inventory record not found.' });
        const delta = Number(body.quantityDelta);
        if (!Number.isFinite(delta) || delta === 0) {
          return sendJson(res, 400, { error: 'Provide a non-zero quantityDelta.' });
        }
        if (delta > 0) {
          const offset = (state.simulationDay || 0) + Math.max(5, Number(body.expiryOffsetDays) || 60);
          rec.batches.push({
            batchId: `MAN-${Date.now().toString().slice(-4)}`,
            quantity: delta,
            expiryOffsetDays: offset,
            expiryDate: addDays(state.baseDate, offset)
          });
        } else {
          let toDeduct = Math.abs(delta);
          rec.batches.sort((a, b) => a.expiryOffsetDays - b.expiryOffsetDays);
          for (const b of rec.batches) {
            if (toDeduct <= 0) break;
            const take = Math.min(b.quantity, toDeduct);
            b.quantity = Math.round((b.quantity - take) * 10) / 10;
            toDeduct -= take;
          }
          rec.batches = rec.batches.filter((b) => b.quantity > 0);
        }
        state.auditLog.push({
          id: `LOG-${state.auditLog.length + 1}`,
          timestamp: `${addDays(state.baseDate, state.simulationDay || 0)}T14:00:00Z`,
          day: state.simulationDay || 0,
          type: 'INVENTORY_ADJUSTED',
          message: `Manual inventory adjustment (${delta > 0 ? '+' : ''}${delta} units) for ${body.medicineId} at ${body.facilityId}.`
        });
        return sendJson(res, 200, { data: analyzeSupplyChain(state) });
      }

      if (req.method === 'POST' && pathname === '/api/ai/query') {
        const body = await readJsonBody(req);
        const reply = await queryHybridCopilot(state, body.query, body.history);
        return sendJson(res, 200, reply);
      }

      if (req.method === 'GET' && !pathname.startsWith('/api/')) {
        return serveStatic(pathname, res);
      }

      return sendJson(res, 404, { error: 'Endpoint not found' });
    } catch (err) {
      return sendJson(res, 500, { error: err.message || 'Internal error' });
    }
  };
}

function createAppServer(initialScenario = 'triad') {
  return http.createServer(createRequestHandler(initialScenario));
}

if (require.main === module) {
  const explicitPort = process.env.PORT ? Number(process.env.PORT) : null;
  const startPort = explicitPort || 3456;
  const bindHost = process.env.HOST || '0.0.0.0';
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
      console.log(`MedPulse AI Supply Intelligence Server running at http://127.0.0.1:${addr.port}`);
    });
  }

  listenWithFallback(startPort, 10);
}

module.exports = { createAppServer, createRequestHandler };
