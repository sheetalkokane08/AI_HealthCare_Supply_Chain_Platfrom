const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { createScenarioState } = require('../data/scenarios');
const {
  analyzeRecord,
  analyzeSupplyChain,
  executeTransferProposal,
  executeAllTransfers,
  approvePurchaseOrder,
  advanceSimulationDays,
  injectDemandSurge,
  adjustInventory,
  answerIntelligenceQuery,
  findRoute
} = require('../src/engine/intelligence');
const { appendAuditLog, LIMITS } = require('../src/engine/utils');
const { createRequestHandler } = require('../server');
const { queryHybridCopilot } = require('../src/engine/llmCopilot');

function invokeHandler(handler, { method = 'GET', url = '/', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : '';
    const req = Readable.from(payload ? [payload] : []);
    req.method = method;
    req.url = url;
    req.headers = { 'content-type': 'application/json' };

    let statusCode = 200;
    let headers = {};
    const chunks = [];
    const res = {
      writeHead(code, hdrs = {}) {
        statusCode = code;
        headers = hdrs;
      },
      end(data = '') {
        chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: statusCode,
          headers,
          text: raw,
          json: () => JSON.parse(raw)
        });
      }
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

test('Triad scenario matches exact prompt inventory and predicts Facility A Medicine X ~4-day stockout', () => {
  const state = createScenarioState('triad');
  const snapshot = analyzeSupplyChain(state);

  const medXRow = snapshot.matrix.find((m) => m.medicineId === 'MED-X');
  assert.equal(medXRow.cells['FAC-A'].usableStock, 5);
  assert.equal(medXRow.cells['FAC-B'].usableStock, 100);
  assert.equal(medXRow.cells['FAC-C'].usableStock, 20);

  const medYRow = snapshot.matrix.find((m) => m.medicineId === 'MED-Y');
  assert.equal(medYRow.cells['FAC-A'].usableStock, 80);
  assert.equal(medYRow.cells['FAC-B'].usableStock, 10);
  assert.equal(medYRow.cells['FAC-C'].usableStock, 15);

  const medZRow = snapshot.matrix.find((m) => m.medicineId === 'MED-Z');
  assert.equal(medZRow.cells['FAC-A'].usableStock, 20);
  assert.equal(medZRow.cells['FAC-B'].usableStock, 15);
  assert.equal(medZRow.cells['FAC-C'].usableStock, 120);

  const facAMedX = snapshot.analyses.find((a) => a.facilityId === 'FAC-A' && a.medicineId === 'MED-X');
  assert.equal(facAMedX.riskLevel, 'CRITICAL');
  assert.ok(facAMedX.daysUntilStockout >= 3.5 && facAMedX.daysUntilStockout <= 4.6, `Expected ~4 days, got ${facAMedX.daysUntilStockout}`);

  const facBMedX = snapshot.analyses.find((a) => a.facilityId === 'FAC-B' && a.medicineId === 'MED-X');
  assert.ok(facBMedX.totalProjectedWastageUnits > 0, 'Facility B should have projected expiry wastage on Medicine X');
});

test('Smart redistribution proposes Facility B -> Facility A transfer for Medicine X and preserves constraints', () => {
  const state = createScenarioState('triad');
  const snapshot = analyzeSupplyChain(state);

  const medXTransfer = snapshot.redistributionProposals.find(
    (p) => p.medicineId === 'MED-X' && p.fromFacilityId === 'FAC-B' && p.toFacilityId === 'FAC-A'
  );
  assert.ok(medXTransfer, 'Expected Medicine X transfer proposal from Facility B to Facility A');
  assert.ok(medXTransfer.quantity >= 10);
  assert.ok(medXTransfer.wastageUnitsSaved > 0);
  assert.ok(medXTransfer.recipientDosAfter > medXTransfer.recipientDosBefore);
  assert.equal(medXTransfer.constraintsVerified.coldChainCompatible, true);
  assert.equal(medXTransfer.constraintsVerified.shelfLifeViableOnArrival, true);
});

test('Executing transfer updates donor/recipient stock and eliminates critical Medicine X risk', () => {
  const state = createScenarioState('triad');
  const before = analyzeSupplyChain(state);
  const medXTransfer = before.redistributionProposals.find(
    (p) => p.medicineId === 'MED-X' && p.fromFacilityId === 'FAC-B' && p.toFacilityId === 'FAC-A'
  );

  const execRes = executeTransferProposal(state, medXTransfer.id);
  assert.equal(execRes.ok, true);

  const after = analyzeSupplyChain(state);
  const facAMedXAfter = after.analyses.find((a) => a.facilityId === 'FAC-A' && a.medicineId === 'MED-X');
  assert.ok(facAMedXAfter.usableStock > 5);
  assert.ok(facAMedXAfter.daysUntilStockout > 10);
  assert.notEqual(facAMedXAfter.riskLevel, 'CRITICAL');
});

test('Network scenario respects cold-chain constraints and computes procurement after redistribution', () => {
  const state = createScenarioState('network');
  const snapshot = analyzeSupplyChain(state);

  assert.equal(snapshot.facilities.length, 5);
  assert.equal(snapshot.medicines.length, 8);
  assert.ok(snapshot.redistributionProposals.length >= 3);
  assert.ok(snapshot.procurementRecommendations.length >= 1);

  // Riverbend PCU (FAC-4) has hasColdChain: false, so no cold-chain transfer should target FAC-4
  const illegalColdChain = snapshot.redistributionProposals.find(
    (p) => p.toFacilityId === 'FAC-4' && p.coldChainRequired
  );
  assert.equal(illegalColdChain, undefined);
});

test('Procurement PO and Simulation Day Advance deliver stock and update consumption', () => {
  const state = createScenarioState('triad');
  const snap1 = analyzeSupplyChain(state);
  const firstPo = snap1.procurementRecommendations[0];
  assert.ok(firstPo, 'Expected at least one procurement recommendation');

  const poRes = approvePurchaseOrder(state, firstPo.id);
  assert.equal(poRes.ok, true);

  const sim = advanceSimulationDays(state, firstPo.supplierLeadTimeDays + 1);
  assert.equal(sim.simulationDay, firstPo.supplierLeadTimeDays + 1);
  assert.ok(state.purchaseOrders.some((p) => p.status === 'DELIVERED'));
});

test('Demand surge and AI Decision Copilot return grounded intelligence', () => {
  const state = createScenarioState('triad');
  const surge = injectDemandSurge(state, { facilityId: 'FAC-C', medicineId: 'MED-X', multiplier: 2.5 });
  assert.equal(surge.ok, true);

  const reply = answerIntelligenceQuery(state, 'Why is Facility A running out of Medicine X?');
  assert.ok(reply.answer.includes('Facility A'));
  assert.ok(reply.answer.includes('Medicine X'));
});

test('HTTP REST API serves state, HTML UI, scenario switch, transfer approval, and AI query', async () => {
  const handler = createRequestHandler('triad');

  const htmlRes = await invokeHandler(handler, { method: 'GET', url: '/' });
  assert.equal(htmlRes.status, 200);
  assert.ok(htmlRes.text.includes('MedPulse AI'));

  const stateRes = await invokeHandler(handler, { method: 'GET', url: '/api/state' });
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.json().data.scenarioId, 'triad');

  const aiRes = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/ai/query',
    body: { query: 'expiry risk' }
  });
  assert.equal(aiRes.status, 200);
  assert.ok(aiRes.json().answer.length > 20);

  const approveAllRes = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/transfers/approve-all',
    body: {}
  });
  assert.equal(approveAllRes.status, 200);
  assert.ok(approveAllRes.json().executedCount >= 1);

  const switchRes = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/scenario',
    body: { scenarioId: 'network' }
  });
  assert.equal(switchRes.status, 200);
  assert.equal(switchRes.json().data.scenarioId, 'network');
});

test('Advanced local AI copilot handles facility-only, comparison, rankings, what-if, methodology, follow-ups, and out-of-scope', () => {
  const state = createScenarioState('triad');

  const facOnly = answerIntelligenceQuery(state, 'How is Facility B doing?');
  assert.equal(facOnly.intent, 'FACILITY_SUMMARY');
  assert.ok(facOnly.answer.includes('Facility B'));

  const cmp = answerIntelligenceQuery(state, 'Compare Facility A and Facility B');
  assert.equal(cmp.intent, 'FACILITY_COMPARISON');
  assert.ok(cmp.answer.includes('Facility A') && cmp.answer.includes('Facility B'));

  const rank = answerIntelligenceQuery(state, 'Which medicine runs out first?');
  assert.equal(rank.intent, 'RANKINGS');
  assert.ok(rank.answer.includes('Medicine X'));

  const whatIf = answerIntelligenceQuery(state, 'What if we approve all transfers?');
  assert.equal(whatIf.intent, 'WHAT_IF_IMPACT');
  assert.ok(whatIf.answer.includes('Net Benefit'));

  const method = answerIntelligenceQuery(state, 'How do you predict stockouts and FEFO?');
  assert.equal(method.intent, 'METHODOLOGY');
  assert.ok(method.answer.includes('First-Expired, First-Out'));

  const followUp = answerIntelligenceQuery(state, 'What about it?', [
    { role: 'user', text: 'Check Facility A Medicine X' }
  ]);
  assert.equal(followUp.intent, 'FACILITY_MEDICINE');
  assert.ok(followUp.answer.includes('Facility A') && followUp.answer.includes('Medicine X'));

  const outOfScope = answerIntelligenceQuery(state, 'Who won the cricket match yesterday?');
  assert.equal(outOfScope.intent, 'OUT_OF_SCOPE');
  assert.ok(Array.isArray(outOfScope.suggestions) && outOfScope.suggestions.length > 0);
});

test('Hybrid Gemini copilot uses live API when key is configured and falls back cleanly on error', async () => {
  const state = createScenarioState('triad');

  const mockSuccessFetch = async () => ({
    ok: true,
    json: async () => ({
      candidates: [{ content: { parts: [{ text: 'Facility A needs 19 units of Medicine X from Facility B.' }] } }]
    })
  });

  const liveRes = await queryHybridCopilot(state, 'Give a custom executive summary', [], {
    apiKey: 'test-key',
    fetchImpl: mockSuccessFetch
  });
  assert.equal(liveRes.mode, 'gemini-hybrid');
  assert.ok(liveRes.answer.includes('Facility A'));

  const mockFailFetch = async () => {
    throw new Error('Network unavailable');
  };

  const fallbackRes = await queryHybridCopilot(state, 'Which medicine runs out first?', [], {
    apiKey: 'test-key',
    fetchImpl: mockFailFetch
  });
  assert.equal(fallbackRes.mode, 'local-fallback');
  assert.equal(fallbackRes.intent, 'RANKINGS');
  assert.ok(fallbackRes.answer.includes('Medicine X'));
});

test('adjustInventory deducts in FEFO order, adds batches, and rejects invalid deltas', () => {
  const state = createScenarioState('triad');
  const facBMedX = state.inventory.find((r) => r.facilityId === 'FAC-B' && r.medicineId === 'MED-X');
  assert.equal(facBMedX.batches[0].batchId, 'BX-B201');

  const deduct = adjustInventory(state, { facilityId: 'FAC-B', medicineId: 'MED-X', quantityDelta: -20 });
  assert.equal(deduct.ok, true);
  assert.equal(facBMedX.batches.find((b) => b.batchId === 'BX-B201').quantity, 25);

  const addRes = adjustInventory(state, {
    facilityId: 'FAC-A',
    medicineId: 'MED-X',
    quantityDelta: 15,
    expiryOffsetDays: 45
  });
  assert.equal(addRes.ok, true);
  const after = analyzeSupplyChain(state);
  const facAMedX = after.analyses.find((a) => a.facilityId === 'FAC-A' && a.medicineId === 'MED-X');
  assert.equal(facAMedX.usableStock, 20);

  const badDelta = adjustInventory(state, { facilityId: 'FAC-A', medicineId: 'MED-X', quantityDelta: 0 });
  assert.equal(badDelta.ok, false);
  assert.equal(badDelta.status, 400);

  const missing = adjustInventory(state, { facilityId: 'FAC-NONE', medicineId: 'MED-X', quantityDelta: 5 });
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 404);
});

test('executeAllTransfers executes all valid proposals in one pass', () => {
  const state = createScenarioState('triad');
  const executed = executeAllTransfers(state);
  assert.ok(executed.length >= 2);
  const after = analyzeSupplyChain(state);
  assert.equal(after.intelligence.summary.criticalStockoutsCount, 0);
});

test('findRoute resolves self-routes, direct links, 2-hop relays, and unreachable pairs', () => {
  const routes = [
    { from: 'A', to: 'B', distanceKm: 10, transitHours: 1, costPerTransfer: 20, vehicleType: 'Van' },
    { from: 'B', to: 'C', distanceKm: 15, transitHours: 1.5, costPerTransfer: 25, vehicleType: 'Van' }
  ];
  assert.equal(findRoute(routes, 'A', 'A').hops, 0);
  assert.equal(findRoute(routes, 'B', 'A').hops, 1);
  const relay = findRoute(routes, 'A', 'C');
  assert.equal(relay.hops, 2);
  assert.equal(relay.distanceKm, 25);
  assert.equal(findRoute(routes, 'A', 'Z'), null);
});

test('analyzeRecord handles empty stock, expired batches, and zero history safely', () => {
  const facility = { id: 'F1', name: 'Test Clinic', shortName: 'Test', hasColdChain: true };
  const medicine = { id: 'M1', name: 'Med', unit: 'units', unitCost: 10, coldChainRequired: false, safetyStockDays: 7 };
  const rec = {
    facilityId: 'F1',
    medicineId: 'M1',
    batches: [{ batchId: 'EXP-1', quantity: 12, expiryOffsetDays: -2 }],
    consumptionHistory: []
  };
  const analyzed = analyzeRecord(rec, facility, medicine, 0, '2026-12-05');
  assert.equal(analyzed.usableStock, 0);
  assert.equal(analyzed.expiredStock, 12);
  assert.equal(analyzed.riskLevel, 'STOCKOUT');
  assert.equal(analyzed.batches[0].expiryStatus, 'EXPIRED');
});

test('appendAuditLog caps log entries at MAX_AUDIT_LOG_ENTRIES', () => {
  const state = createScenarioState('triad');
  for (let i = 0; i < LIMITS.MAX_AUDIT_LOG_ENTRIES + 50; i++) {
    appendAuditLog(state, 'TEST', `Entry ${i}`);
  }
  assert.equal(state.auditLog.length, LIMITS.MAX_AUDIT_LOG_ENTRIES);
});
