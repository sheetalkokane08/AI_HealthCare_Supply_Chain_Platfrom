const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { createScenarioState } = require('../data/scenarios');
const {
  analyzeSupplyChain,
  executeTransferProposal,
  approvePurchaseOrder,
  advanceSimulationDays,
  injectDemandSurge,
  answerIntelligenceQuery
} = require('../src/engine/intelligence');
const { createRequestHandler } = require('../server');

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
