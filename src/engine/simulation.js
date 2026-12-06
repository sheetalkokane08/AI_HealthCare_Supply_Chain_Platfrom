const { addDays } = require('../../data/scenarios');
const { analyzeSupplyChain } = require('./analytics');
const { LIMITS, round, mean, getCurrentDate, appendAuditLog } = require('./utils');

/**
 * Execute an approved transfer proposal on the mutable scenario state.
 * Accepts an optional precomputed snapshot to avoid redundant O(N) re-analysis during batch approvals.
 */
function executeTransferProposal(state, proposalId, precomputedSnapshot = null) {
  const snapshot = precomputedSnapshot || analyzeSupplyChain(state);
  const proposal = snapshot.redistributionProposals.find((p) => p.id === proposalId);
  if (!proposal) {
    return { ok: false, error: `Transfer proposal ${proposalId} not found or no longer applicable.` };
  }

  const donorRec = state.inventory.find(
    (r) => r.facilityId === proposal.fromFacilityId && r.medicineId === proposal.medicineId
  );
  if (!donorRec) {
    return { ok: false, error: 'Donor inventory record not found.' };
  }

  const donorBatch = donorRec.batches.find((b) => b.batchId === proposal.batchId);
  if (!donorBatch || donorBatch.quantity < proposal.quantity) {
    return { ok: false, error: `Insufficient quantity in donor batch ${proposal.batchId}.` };
  }

  const expiryOffsetDays = donorBatch.expiryOffsetDays;
  const expiryDate = donorBatch.expiryDate;

  donorBatch.quantity = round(donorBatch.quantity - proposal.quantity, 2);
  if (donorBatch.quantity <= 0) {
    donorRec.batches = donorRec.batches.filter((b) => b.batchId !== proposal.batchId);
  }

  let recRecord = state.inventory.find(
    (r) => r.facilityId === proposal.toFacilityId && r.medicineId === proposal.medicineId
  );
  if (!recRecord) {
    recRecord = {
      facilityId: proposal.toFacilityId,
      medicineId: proposal.medicineId,
      batches: [],
      consumptionHistory: [1.5, 1.5, 1.5, 1.5, 1.5, 1.5, 1.5]
    };
    state.inventory.push(recRecord);
  }

  state.transfers = state.transfers || [];
  recRecord.batches.push({
    batchId: `${proposal.batchId}-T${state.transfers.length + 1}`,
    quantity: proposal.quantity,
    expiryOffsetDays,
    expiryDate
  });

  const transferRecord = {
    ...proposal,
    status: 'AUTHORIZED_DISPATCHED',
    executedDay: state.simulationDay || 0,
    executedDate: getCurrentDate(state)
  };
  state.transfers.push(transferRecord);

  appendAuditLog(
    state,
    'TRANSFER_APPROVED',
    `Authorized transfer of ${proposal.quantity} ${proposal.unit} of ${proposal.medicineName} (${proposal.batchId}) from ${proposal.fromFacilityName} to ${proposal.toFacilityName}.`,
    '10:00:00Z'
  );

  return { ok: true, transfer: transferRecord };
}

/**
 * Execute all valid redistribution proposals in a single pass using one snapshot computation.
 */
function executeAllTransfers(state) {
  const snapshot = analyzeSupplyChain(state);
  const executed = [];
  for (const proposal of snapshot.redistributionProposals) {
    const result = executeTransferProposal(state, proposal.id, snapshot);
    if (result.ok) {
      executed.push(result.transfer);
    }
  }
  return executed;
}

/**
 * Approve a recommended purchase order.
 */
function approvePurchaseOrder(state, poId, precomputedSnapshot = null) {
  const snapshot = precomputedSnapshot || analyzeSupplyChain(state);
  const rec = snapshot.procurementRecommendations.find((p) => p.id === poId);
  if (!rec) {
    return { ok: false, error: `Purchase order recommendation ${poId} not found.` };
  }

  const currentDay = state.simulationDay || 0;
  const arrivalDay = currentDay + rec.supplierLeadTimeDays;
  state.purchaseOrders = state.purchaseOrders || [];

  const po = {
    ...rec,
    id: `PO-${state.purchaseOrders.length + 1}-${rec.facilityId}-${rec.medicineId}`,
    quantity: rec.recommendedQty,
    orderedDay: currentDay,
    orderedDate: getCurrentDate(state),
    arrivalDay,
    status: 'ORDERED'
  };

  state.purchaseOrders.push(po);

  appendAuditLog(
    state,
    'PO_ORDERED',
    `Issued PO ${po.id}: ${po.quantity} ${po.unit} of ${po.medicineName} for ${po.facilityName} ($${po.estimatedCost}, ETA ${po.expectedArrivalDate}).`,
    '11:00:00Z'
  );

  return { ok: true, purchaseOrder: po };
}

/**
 * Advance simulation forward by N days, applying FEFO daily consumption,
 * expiring old batches, and delivering arriving POs.
 */
function advanceSimulationDays(state, days = 1) {
  const steps = Math.max(1, Math.min(LIMITS.MAX_SIMULATION_DAYS, Math.round(days)));
  const events = [];

  const inventoryMap = new Map(state.inventory.map((r) => [`${r.facilityId}::${r.medicineId}`, r]));
  const medicineMap = new Map(state.medicines.map((m) => [m.id, m]));
  const facilityMap = new Map(state.facilities.map((f) => [f.id, f]));

  for (let s = 0; s < steps; s++) {
    state.simulationDay = (state.simulationDay || 0) + 1;
    const currentDay = state.simulationDay;

    for (const po of state.purchaseOrders || []) {
      if (po.status === 'ORDERED' && po.arrivalDay <= currentDay) {
        po.status = 'DELIVERED';
        const rec = inventoryMap.get(`${po.facilityId}::${po.medicineId}`);
        if (rec) {
          rec.batches.push({
            batchId: `POB-${currentDay}-${rec.batches.length + 1}`,
            quantity: po.quantity,
            expiryOffsetDays: currentDay + 180,
            expiryDate: addDays(state.baseDate, currentDay + 180)
          });
        }
        const msg = `PO ${po.id} delivered: +${po.quantity} ${po.unit} of ${po.medicineName} at ${po.facilityName}.`;
        events.push(msg);
        appendAuditLog(state, 'PO_DELIVERED', msg, '09:00:00Z');
      }
    }

    for (const rec of state.inventory) {
      const history = rec.consumptionHistory || [];
      const start7 = Math.max(0, history.length - 7);
      const recentAvg = mean(history, start7, history.length);
      const wave = 1 + Math.sin((currentDay + rec.facilityId.length) * 1.1) * 0.08;
      let demandToday = Math.max(0.2, round(recentAvg * wave, 2));

      rec.batches.sort((a, b) => a.expiryOffsetDays - b.expiryOffsetDays);
      let consumed = 0;

      for (const batch of rec.batches) {
        const remainingLife = batch.expiryOffsetDays - currentDay;
        if (remainingLife <= 0 || demandToday <= 0) continue;
        const take = Math.min(batch.quantity, demandToday);
        batch.quantity = round(batch.quantity - take, 2);
        demandToday = round(demandToday - take, 2);
        consumed = round(consumed + take, 2);
      }

      rec.batches = rec.batches.filter((b) => b.quantity > 0.05);
      history.push(consumed > 0 ? consumed : round(recentAvg, 2));
      if (history.length > LIMITS.MAX_HISTORY_DAYS) {
        history.shift();
      }

      if (demandToday > 0.1) {
        const med = medicineMap.get(rec.medicineId);
        const fac = facilityMap.get(rec.facilityId);
        const msg = `STOCKOUT EVENT on Day ${currentDay}: ${fac?.shortName} had unmet demand of ${round(demandToday, 1)} ${med?.unit} for ${med?.name}.`;
        events.push(msg);
        appendAuditLog(state, 'STOCKOUT_ALERT', msg, '17:00:00Z');
      }
    }
  }

  return { simulationDay: state.simulationDay, currentDate: getCurrentDate(state), events };
}

/**
 * Simulate an unexpected demand surge on a specific facility & medicine.
 */
function injectDemandSurge(state, { facilityId, medicineId, multiplier = 1.6 }) {
  const rec = state.inventory.find(
    (r) => r.facilityId === facilityId && r.medicineId === medicineId
  );
  if (!rec) return { ok: false, error: 'Inventory record not found.' };

  const factor = Math.max(1.1, Math.min(4.0, Number(multiplier) || 1.6));
  const len = rec.consumptionHistory.length;
  for (let i = Math.max(0, len - 5); i < len; i++) {
    rec.consumptionHistory[i] = round(rec.consumptionHistory[i] * factor, 2);
  }

  const med = state.medicines.find((m) => m.id === medicineId);
  const fac = state.facilities.find((f) => f.id === facilityId);
  appendAuditLog(
    state,
    'SURGE_SIMULATED',
    `Simulated ${Math.round((factor - 1) * 100)}% demand surge for ${med?.name} at ${fac?.shortName}.`,
    '12:00:00Z'
  );

  return { ok: true };
}

/**
 * Manually add emergency stock or deduct damaged/lost units in FEFO order.
 */
function adjustInventory(state, { facilityId, medicineId, quantityDelta, expiryOffsetDays = 60 }) {
  const rec = state.inventory.find(
    (r) => r.facilityId === facilityId && r.medicineId === medicineId
  );
  if (!rec) {
    return { ok: false, status: 404, error: 'Facility/medicine inventory record not found.' };
  }

  const delta = Number(quantityDelta);
  if (!Number.isFinite(delta) || delta === 0 || Math.abs(delta) > 10000) {
    return { ok: false, status: 400, error: 'Provide a non-zero quantityDelta between -10000 and 10000.' };
  }

  const currentDay = state.simulationDay || 0;
  if (delta > 0) {
    const safeOffsetDays = Math.max(5, Math.min(730, Number(expiryOffsetDays) || 60));
    const offset = currentDay + safeOffsetDays;
    rec.batches.push({
      batchId: `MAN-${currentDay}-${rec.batches.length + 1}`,
      quantity: round(delta, 2),
      expiryOffsetDays: offset,
      expiryDate: addDays(state.baseDate, offset)
    });
  } else {
    let toDeduct = Math.abs(delta);
    rec.batches.sort((a, b) => a.expiryOffsetDays - b.expiryOffsetDays);
    for (const b of rec.batches) {
      if (toDeduct <= 0) break;
      const take = Math.min(b.quantity, toDeduct);
      b.quantity = round(b.quantity - take, 2);
      toDeduct = round(toDeduct - take, 2);
    }
    rec.batches = rec.batches.filter((b) => b.quantity > 0);
  }

  const med = state.medicines.find((m) => m.id === medicineId);
  const fac = state.facilities.find((f) => f.id === facilityId);
  appendAuditLog(
    state,
    'INVENTORY_ADJUSTED',
    `Manual inventory adjustment (${delta > 0 ? '+' : ''}${round(delta, 2)} units) for ${med?.name || medicineId} at ${fac?.shortName || facilityId}.`,
    '14:00:00Z'
  );

  return { ok: true };
}

module.exports = {
  executeTransferProposal,
  executeAllTransfers,
  approvePurchaseOrder,
  advanceSimulationDays,
  injectDemandSurge,
  adjustInventory
};
