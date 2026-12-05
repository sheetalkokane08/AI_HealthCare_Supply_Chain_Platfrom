import { renderNetworkMapSvg, renderForecastChartSvg } from './charts.js';

let snapshot = null;
let selectedCell = { facilityId: null, medicineId: null };
let copilotHistory = [];

const $ = (id) => document.getElementById(id);

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function showToast(message) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  $('toastContainer').appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

async function apiCall(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options
  });
  const json = await res.json();
  if (!res.ok) {
    throw new Error(json.error || 'Request failed');
  }
  return json;
}

function renderKpis() {
  const s = snapshot.intelligence.summary;
  const kpis = [
    {
      cls: s.criticalStockoutsCount > 0 ? 'critical' : 'healthy',
      label: 'Critical Stockout Risks (<=5d)',
      value: s.criticalStockoutsCount,
      sub: `${s.stockoutsMitigatedByAi} mitigable immediately via AI transfers`
    },
    {
      cls: s.totalWastageUnitsBefore > 0 ? 'warning' : 'healthy',
      label: 'Expiring Stock at Risk',
      value: `${s.totalWastageUnitsBefore} units`,
      sub: `$${s.totalWastageValueBefore.toFixed(0)} potential wastage if unallocated`
    },
    {
      cls: 'healthy',
      label: 'AI Redistribution Savings',
      value: `$${s.wastageValueSavedByAi.toFixed(0)}`,
      sub: `${s.wastageUnitsSavedByAi} near-expiry units rescued (${s.proposedTransfersCount} routes)`
    },
    {
      cls: s.procurementOrdersCount > 0 ? 'warning' : 'healthy',
      label: 'Supplier POs Recommended',
      value: s.procurementOrdersCount,
      sub: 'Lead-time aware net of internal transfers'
    },
    {
      cls: 'healthy',
      label: 'Net Economic Benefit',
      value: `$${s.netEconomicBenefit.toFixed(0)}`,
      sub: `After $${s.estimatedTransferCost.toFixed(0)} transit cost`
    }
  ];

  $('kpiGrid').innerHTML = kpis
    .map(
      (k) => `
    <div class="kpi-card ${k.cls}">
      <div class="kpi-label">${esc(k.label)}</div>
      <div class="kpi-value">${esc(k.value)}</div>
      <div class="kpi-sub">${esc(k.sub)}</div>
    </div>`
    )
    .join('');
}

function renderMatrix() {
  const facilities = snapshot.facilities;
  let html = `<table><thead><tr><th>Medicine</th>`;
  for (const f of facilities) {
    html += `<th>${esc(f.shortName)}<br><span style="font-weight:400;text-transform:none;">${esc(f.type)}</span></th>`;
  }
  html += `</tr></thead><tbody>`;

  for (const row of snapshot.matrix) {
    html += `<tr><td><strong>${esc(row.medicineName)}</strong><br><span style="font-size:0.75rem;color:#64748b;">${row.coldChainRequired ? 'Cold-Chain (2-8°C)' : 'Ambient'}</span></td>`;
    for (const f of facilities) {
      const cell = row.cells[f.id];
      if (!cell) {
        html += `<td style="color:#94a3b8;">—</td>`;
        continue;
      }
      const isSelected = selectedCell.facilityId === f.id && selectedCell.medicineId === row.medicineId;
      html += `<td>
        <div class="matrix-cell ${isSelected ? 'selected' : ''}" data-fac="${esc(f.id)}" data-med="${esc(row.medicineId)}">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
            <span class="matrix-qty">${cell.usableStock} ${esc(row.unit)}</span>
            <span class="badge badge-${esc(cell.riskLevel)}">${cell.daysUntilStockout < 99 ? `${cell.daysUntilStockout}d` : 'OK'}</span>
          </div>
          <div class="matrix-sub">
            Burn: ${cell.forecastedDailyDemand}/d
            ${cell.projectedWastageUnits > 0 ? ` • <strong style="color:#b45309;">${cell.projectedWastageUnits} exp risk</strong>` : ''}
          </div>
        </div>
      </td>`;
    }
    html += `</tr>`;
  }
  html += `</tbody></table>`;
  $('matrixContainer').innerHTML = html;

  $('matrixContainer').querySelectorAll('.matrix-cell').forEach((el) => {
    el.addEventListener('click', () => {
      selectedCell = {
        facilityId: el.getAttribute('data-fac'),
        medicineId: el.getAttribute('data-med')
      };
      renderMatrix();
      renderDetailChart();
    });
  });
}

function renderDetailChart() {
  let rec = snapshot.analyses.find(
    (a) => a.facilityId === selectedCell.facilityId && a.medicineId === selectedCell.medicineId
  );
  if (!rec) {
    // Default to most urgent record
    rec = snapshot.analyses.slice().sort((a, b) => a.daysUntilStockout - b.daysUntilStockout)[0];
    if (rec) {
      selectedCell = { facilityId: rec.facilityId, medicineId: rec.medicineId };
    }
  }

  if (rec) {
    $('detailChartTitle').textContent = `${rec.facilityShortName} — ${rec.medicineName}`;
    $('detailChartSubtitle').textContent = `Stock: ${rec.usableStock} ${rec.unit} | Forecast: ${rec.forecastedDailyDemand}/day | Cover: ${rec.daysUntilStockout}d (CI: ${rec.pessimisticDos}–${rec.optimisticDos}d)`;
    renderForecastChartSvg($('forecastChartContainer'), rec);

    $('detailBatchMeta').innerHTML = rec.batches
      .map(
        (b) => `<div class="batch-pill">
          <strong>${esc(b.batchId)}</strong>: ${b.quantity} ${esc(rec.unit)} • Exp ${esc(b.expiryDate)} (${b.daysToExpiry}d)
          ${b.projectedUnusedUnits > 0 ? `<span class="badge badge-AT_RISK">${b.projectedUnusedUnits} unused risk</span>` : ''}
        </div>`
      )
      .join('');
  }
}

function renderInsights() {
  const insights = snapshot.intelligence.insights;
  if (!insights.length) {
    $('insightsList').innerHTML = `<div class="empty-state">All facilities are operating within healthy stock and expiry parameters.</div>`;
    return;
  }

  $('insightsList').innerHTML = insights
    .map(
      (ins) => `
    <article class="insight-card ${esc(ins.severity)}">
      <div class="insight-head">
        <div class="insight-title">${esc(ins.headline)}</div>
        <span class="badge badge-${esc(ins.severity)}">${esc(ins.severity)}</span>
      </div>
      <div class="insight-body">
        <p><strong>Why:</strong> ${esc(ins.why)}</p>
        <p><strong>Impact:</strong> ${esc(ins.impact)}</p>
        <p><strong>Recommended Action:</strong> ${esc(ins.recommendedAction)}</p>
      </div>
    </article>`
    )
    .join('');
}

function renderStockoutsTab() {
  const filter = $('stockoutRiskFilter').value;
  let rows = snapshot.analyses.slice().sort((a, b) => a.daysUntilStockout - b.daysUntilStockout);
  if (filter === 'CRITICAL') rows = rows.filter((r) => r.riskLevel === 'CRITICAL' || r.riskLevel === 'STOCKOUT');
  if (filter === 'WARNING') rows = rows.filter((r) => r.riskLevel === 'WARNING');
  if (filter === 'HEALTHY') rows = rows.filter((r) => r.riskLevel === 'HEALTHY');

  let html = `<table><thead><tr>
    <th>Facility</th><th>Medicine</th><th>Usable Stock</th><th>7d / 30d Burn</th><th>Forecast Rate</th><th>Surge</th><th>Predicted Cover</th><th>Confidence</th><th>Risk</th>
  </tr></thead><tbody>`;

  for (const r of rows) {
    html += `<tr>
      <td><strong>${esc(r.facilityShortName)}</strong></td>
      <td>${esc(r.medicineName)}</td>
      <td><strong>${r.usableStock}</strong> ${esc(r.unit)}</td>
      <td>${r.avg7} / ${r.avg30}</td>
      <td><strong>${r.forecastedDailyDemand}/d</strong></td>
      <td>${r.surgePct >= 10 ? `<span style="color:#d97706;font-weight:700;">+${r.surgePct}%</span>` : `${r.surgePct >= 0 ? '+' : ''}${r.surgePct}%`}</td>
      <td><strong>${r.daysUntilStockout}d</strong>${r.stockoutDate ? `<br><span style="font-size:0.74rem;color:#64748b;">${esc(r.stockoutDate)}</span>` : ''}</td>
      <td>${r.pessimisticDos}–${r.optimisticDos}d</td>
      <td><span class="badge badge-${esc(r.riskLevel)}">${esc(r.riskLevel)}</span></td>
    </tr>`;
  }
  html += `</tbody></table>`;
  $('stockoutTableContainer').innerHTML = html;
}

function renderExpiryTab() {
  const allBatches = [];
  for (const a of snapshot.analyses) {
    for (const b of a.batches) {
      allBatches.push({ ...b, facilityShortName: a.facilityShortName, medicineName: a.medicineName, unit: a.unit, dailyRate: a.forecastedDailyDemand });
    }
  }
  allBatches.sort((a, b) => b.projectedUnusedUnits - a.projectedUnusedUnits || a.daysToExpiry - b.daysToExpiry);

  let html = `<table><thead><tr>
    <th>Batch ID</th><th>Facility</th><th>Medicine</th><th>Batch Qty</th><th>Expiry Date</th><th>Days Left</th><th>Projected Unused</th><th>Wastage Risk ($)</th><th>Status &amp; Action</th>
  </tr></thead><tbody>`;

  for (const b of allBatches) {
    const action =
      b.expiryStatus === 'EXPIRED'
        ? 'Quarantine & Dispose'
        : b.projectedUnusedUnits > 0
        ? 'Redistribute Surplus + FEFO'
        : b.expiryStatus === 'PRIORITY_FEFO'
        ? 'Priority FEFO Dispense'
        : 'Normal Consumption';

    html += `<tr>
      <td><code>${esc(b.batchId)}</code></td>
      <td><strong>${esc(b.facilityShortName)}</strong></td>
      <td>${esc(b.medicineName)}</td>
      <td>${b.quantity} ${esc(b.unit)}</td>
      <td>${esc(b.expiryDate)}</td>
      <td>${b.daysToExpiry}d</td>
      <td><strong>${b.projectedUnusedUnits}</strong> ${esc(b.unit)}</td>
      <td>${b.projectedWastageValue > 0 ? `<strong style="color:#dc2626;">$${b.projectedWastageValue.toFixed(2)}</strong>` : '$0.00'}</td>
      <td><span class="badge badge-${esc(b.expiryStatus)}">${esc(action)}</span></td>
    </tr>`;
  }
  html += `</tbody></table>`;
  $('expiryTableContainer').innerHTML = html;
}

function renderRedistributionTab() {
  const proposals = snapshot.redistributionProposals;
  $('redistributionBadge').textContent = proposals.length;

  if (!proposals.length) {
    $('proposalsContainer').innerHTML = `<div class="empty-state">No pending redistribution proposals. Network balances are within safety buffers.</div>`;
  } else {
    $('proposalsContainer').innerHTML = proposals
      .map(
        (p) => `
      <div class="proposal-card">
        <div>
          <div class="proposal-route">
            <span class="badge badge-${esc(p.priority)}">${esc(p.priority)}</span>
            <span>${esc(p.fromFacilityName)} &rarr; ${esc(p.toFacilityName)}</span>
            <span style="color:#2563eb;">${p.quantity} ${esc(p.unit)} of ${esc(p.medicineName)}</span>
          </div>
          <div class="proposal-metrics">
            <span>Batch: <code>${esc(p.batchId)}</code> (exp ${p.batchDaysToExpiry}d)</span>
            <span>Route: ${p.distanceKm} km • ${p.transitHours}h (${esc(p.vehicleType)})</span>
            <span>Recipient Cover: <strong>${p.recipientDosBefore}d &rarr; ${p.recipientDosAfter}d</strong></span>
            <span>Donor Safe Cover: <strong>${p.donorDosAfter}d</strong></span>
            <span>Wastage Rescued: <strong style="color:#059669;">$${p.wastageValueSaved.toFixed(2)}</strong> (Transit $${p.transferCost})</span>
          </div>
          <p style="font-size:0.8rem;color:#475569;margin-top:6px;">${esc(p.rationale)}</p>
          <div class="constraint-chips">
            ${p.constraintsVerified.coldChainCompatible ? '<span class="constraint-ok">Cold-Chain Verified</span>' : ''}
            ${p.constraintsVerified.shelfLifeViableOnArrival ? '<span class="constraint-ok">Shelf-Life Viable</span>' : ''}
            ${p.constraintsVerified.donorSafetyPreserved ? '<span class="constraint-ok">Donor Safety Buffer Kept</span>' : ''}
          </div>
        </div>
        <div>
          <button class="btn btn-primary approve-transfer-btn" data-id="${esc(p.id)}">Authorize &amp; Dispatch</button>
        </div>
      </div>`
      )
      .join('');

    $('proposalsContainer').querySelectorAll('.approve-transfer-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const res = await apiCall('/api/transfers/approve', {
            method: 'POST',
            body: JSON.stringify({ proposalId: btn.getAttribute('data-id') })
          });
          snapshot = res.data;
          renderAll();
          showToast('Transfer authorized and inventory updated.');
        } catch (err) {
          showToast(err.message);
        }
      });
    });
  }

  // Blocked routes
  if (!snapshot.blockedRoutes.length) {
    $('blockedRoutesContainer').innerHTML = `<div class="empty-state">No constraint blocks detected.</div>`;
  } else {
    $('blockedRoutesContainer').innerHTML = snapshot.blockedRoutes
      .map((b) => `<div class="audit-item" style="margin-bottom:8px;border-left:3px solid #dc2626;"><strong>${esc(b.medicineName)}</strong>: ${esc(b.reason)}</div>`)
      .join('');
  }

  // Executed transfers
  if (!snapshot.approvedTransfers.length) {
    $('approvedTransfersContainer').innerHTML = `<div class="empty-state">No transfers dispatched yet in this simulation.</div>`;
  } else {
    $('approvedTransfersContainer').innerHTML = snapshot.approvedTransfers
      .map(
        (t) => `<div class="audit-item" style="margin-bottom:8px;">
          <span class="badge badge-AUTHORIZED_DISPATCHED">DISPATCHED</span>
          <strong>${t.quantity} ${esc(t.unit)} ${esc(t.medicineName)}</strong> (${esc(t.fromFacilityName)} &rarr; ${esc(t.toFacilityName)}) on ${esc(t.executedDate)}
        </div>`
      )
      .join('');
  }
}

function renderProcurementTab() {
  const pos = snapshot.procurementRecommendations;
  $('procurementBadge').textContent = pos.length;

  if (!pos.length) {
    $('procurementContainer').innerHTML = `<div class="empty-state">All facilities are above reorder thresholds after planned redistributions.</div>`;
  } else {
    let html = `<table><thead><tr>
      <th>Urgency</th><th>Facility</th><th>Medicine</th><th>Current Stock</th><th>Net Transfer Adj</th><th>Effective Cover</th><th>Reorder Pt</th><th>Order Qty</th><th>Est. Cost</th><th>ETA</th><th>Action</th>
    </tr></thead><tbody>`;

    for (const po of pos) {
      html += `<tr>
        <td><span class="badge badge-${esc(po.urgency)}">${esc(po.urgency)}</span></td>
        <td><strong>${esc(po.facilityName)}</strong></td>
        <td>${esc(po.medicineName)}</td>
        <td>${po.currentStock} ${esc(po.unit)}</td>
        <td>${po.netTransferAdjustment >= 0 ? `+${po.netTransferAdjustment}` : po.netTransferAdjustment}</td>
        <td>${po.effectiveDos}d</td>
        <td>${po.reorderPointUnits}</td>
        <td><strong>${po.recommendedQty}</strong> ${esc(po.unit)}</td>
        <td>$${po.estimatedCost.toFixed(2)}</td>
        <td>${esc(po.expectedArrivalDate)} (${po.supplierLeadTimeDays}d)</td>
        <td><button class="btn btn-primary btn-sm approve-po-btn" data-id="${esc(po.id)}">Issue PO</button></td>
      </tr>`;
    }
    html += `</tbody></table>`;
    $('procurementContainer').innerHTML = html;

    $('procurementContainer').querySelectorAll('.approve-po-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const res = await apiCall('/api/procurement/approve', {
            method: 'POST',
            body: JSON.stringify({ poId: btn.getAttribute('data-id') })
          });
          snapshot = res.data;
          renderAll();
          showToast(`Purchase order issued (${res.purchaseOrder.id}).`);
        } catch (err) {
          showToast(err.message);
        }
      });
    });
  }

  const history = snapshot.purchaseOrders;
  if (!history.length) {
    $('poHistoryContainer').innerHTML = `<div class="empty-state">No supplier purchase orders issued yet.</div>`;
  } else {
    let html = `<table><thead><tr><th>PO ID</th><th>Facility</th><th>Medicine</th><th>Qty</th><th>Cost</th><th>Ordered</th><th>ETA</th><th>Status</th></tr></thead><tbody>`;
    for (const h of history) {
      html += `<tr>
        <td><code>${esc(h.id)}</code></td>
        <td>${esc(h.facilityName)}</td>
        <td>${esc(h.medicineName)}</td>
        <td>${h.quantity} ${esc(h.unit)}</td>
        <td>$${h.estimatedCost.toFixed(2)}</td>
        <td>${esc(h.orderedDate)}</td>
        <td>${esc(h.expectedArrivalDate)}</td>
        <td><span class="badge badge-${esc(h.status)}">${esc(h.status)}</span></td>
      </tr>`;
    }
    html += `</tbody></table>`;
    $('poHistoryContainer').innerHTML = html;
  }
}

function renderAuditLog() {
  $('auditLogContainer').innerHTML = snapshot.auditLog
    .map(
      (item) => `<div class="audit-item">
        <div class="audit-time">Day ${item.day} • ${esc(item.type)}</div>
        <div>${esc(item.message)}</div>
      </div>`
    )
    .join('');
}

function populateModalSelects() {
  const facOptions = snapshot.facilities
    .map((f) => `<option value="${esc(f.id)}">${esc(f.shortName)}</option>`)
    .join('');
  const medOptions = snapshot.medicines
    .map((m) => `<option value="${esc(m.id)}">${esc(m.name)}</option>`)
    .join('');
  $('surgeFacilitySelect').innerHTML = facOptions;
  $('adjFacilitySelect').innerHTML = facOptions;
  $('surgeMedicineSelect').innerHTML = medOptions;
  $('adjMedicineSelect').innerHTML = medOptions;
}

function handleSelectFacility(facId) {
  const firstRec = snapshot.analyses
    .filter((a) => a.facilityId === facId)
    .sort((a, b) => a.daysUntilStockout - b.daysUntilStockout)[0];
  if (firstRec) {
    selectedCell = { facilityId: firstRec.facilityId, medicineId: firstRec.medicineId };
    renderMatrix();
    renderDetailChart();
    renderNetworkMapSvg($('networkMapContainer'), snapshot, selectedCell.facilityId, handleSelectFacility);
  }
}

function renderAll() {
  $('scenarioSelect').value = snapshot.scenarioId;
  $('simDateText').textContent = snapshot.currentDate;
  $('simDayText').textContent = `Day ${snapshot.simulationDay}`;

  renderKpis();
  renderMatrix();
  renderDetailChart();
  renderNetworkMapSvg($('networkMapContainer'), snapshot, selectedCell.facilityId, handleSelectFacility);
  renderInsights();
  renderStockoutsTab();
  renderExpiryTab();
  renderRedistributionTab();
  renderProcurementTab();
  renderAuditLog();
  populateModalSelects();
}

function appendCopilotMessage(role, text) {
  const box = $('copilotMessages');
  const div = document.createElement('div');
  div.className = `msg ${role}`;
  div.textContent = text.replaceAll('**', '');
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
  copilotHistory.push({ role, text });
  if (copilotHistory.length > 12) {
    copilotHistory = copilotHistory.slice(-12);
  }
}

function renderCopilotSuggestions(suggestions = []) {
  if (!Array.isArray(suggestions) || !suggestions.length) return;
  const box = $('quickPromptsContainer');
  if (!box) return;
  box.innerHTML = suggestions
    .slice(0, 4)
    .map((q) => `<button class="chip-btn" data-query="${esc(q)}">${esc(q)}</button>`)
    .join('');
  box.querySelectorAll('.chip-btn').forEach((btn) => {
    btn.addEventListener('click', () => askCopilot(btn.getAttribute('data-query')));
  });
}

async function askCopilot(queryText) {
  if (!queryText.trim()) return;
  const priorHistory = [...copilotHistory];
  appendCopilotMessage('user', queryText);
  try {
    const res = await apiCall('/api/ai/query', {
      method: 'POST',
      body: JSON.stringify({ query: queryText, history: priorHistory })
    });
    appendCopilotMessage('ai', res.answer);
    const badge = $('copilotModeBadge');
    if (badge) {
      badge.textContent = res.mode === 'gemini-hybrid' ? 'Gemini Hybrid AI' : 'Local AI Engine';
    }
    if (res.suggestions) {
      renderCopilotSuggestions(res.suggestions);
    }
  } catch (err) {
    appendCopilotMessage('ai', `Error: ${err.message}`);
  }
}

async function approveAllTransfers() {
  try {
    const res = await apiCall('/api/transfers/approve-all', { method: 'POST', body: '{}' });
    snapshot = res.data;
    renderAll();
    showToast(`Authorized ${res.executedCount} AI redistribution transfer(s).`);
  } catch (err) {
    showToast(err.message);
  }
}

function wireEvents() {
  // Tabs
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
      tab.classList.add('active');
      $(`tab-${tab.getAttribute('data-tab')}`).classList.add('active');
    });
  });

  $('scenarioSelect').addEventListener('change', async (e) => {
    const res = await apiCall('/api/scenario', {
      method: 'POST',
      body: JSON.stringify({ scenarioId: e.target.value })
    });
    snapshot = res.data;
    selectedCell = { facilityId: null, medicineId: null };
    copilotHistory = [];
    renderAll();
    $('copilotMessages').innerHTML = '';
    await askCopilot('Executive briefing');
  });

  $('resetScenarioBtn').addEventListener('click', async () => {
    const res = await apiCall('/api/scenario', {
      method: 'POST',
      body: JSON.stringify({ scenarioId: snapshot.scenarioId })
    });
    snapshot = res.data;
    selectedCell = { facilityId: null, medicineId: null };
    renderAll();
    showToast('Scenario reset to Day 0.');
  });

  $('advance1Btn').addEventListener('click', async () => {
    const res = await apiCall('/api/simulate/advance', {
      method: 'POST',
      body: JSON.stringify({ days: 1 })
    });
    snapshot = res.data;
    renderAll();
    showToast(`Advanced simulation to Day ${snapshot.simulationDay}.`);
  });

  $('advance3Btn').addEventListener('click', async () => {
    const res = await apiCall('/api/simulate/advance', {
      method: 'POST',
      body: JSON.stringify({ days: 3 })
    });
    snapshot = res.data;
    renderAll();
    showToast(`Advanced simulation 3 days to Day ${snapshot.simulationDay}.`);
  });

  $('approveAllTopBtn').addEventListener('click', approveAllTransfers);
  $('approveAllTabBtn').addEventListener('click', approveAllTransfers);
  $('stockoutRiskFilter').addEventListener('change', renderStockoutsTab);

  // Copilot
  $('copilotForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = $('copilotInput').value;
    $('copilotInput').value = '';
    await askCopilot(q);
  });

  document.querySelectorAll('.chip-btn').forEach((btn) => {
    btn.addEventListener('click', () => askCopilot(btn.getAttribute('data-query')));
  });

  // Simulation Modal
  $('openSimModalBtn').addEventListener('click', () => $('simModal').classList.remove('hidden'));
  $('closeSimModalBtn').addEventListener('click', () => $('simModal').classList.add('hidden'));

  $('triggerSurgeBtn').addEventListener('click', async () => {
    try {
      const res = await apiCall('/api/simulate/surge', {
        method: 'POST',
        body: JSON.stringify({
          facilityId: $('surgeFacilitySelect').value,
          medicineId: $('surgeMedicineSelect').value,
          multiplier: Number($('surgeMultiplierSelect').value)
        })
      });
      snapshot = res.data;
      $('simModal').classList.add('hidden');
      renderAll();
      showToast('Demand surge simulated — predictions updated.');
    } catch (err) {
      showToast(err.message);
    }
  });

  $('triggerAdjustBtn').addEventListener('click', async () => {
    try {
      const res = await apiCall('/api/inventory/adjust', {
        method: 'POST',
        body: JSON.stringify({
          facilityId: $('adjFacilitySelect').value,
          medicineId: $('adjMedicineSelect').value,
          quantityDelta: Number($('adjQtyInput').value)
        })
      });
      snapshot = res.data;
      $('simModal').classList.add('hidden');
      renderAll();
      showToast('Inventory adjusted and AI intelligence recalculated.');
    } catch (err) {
      showToast(err.message);
    }
  });
}

async function init() {
  wireEvents();
  const res = await apiCall('/api/state');
  snapshot = res.data;
  renderAll();
  await askCopilot('Executive briefing');
}

init().catch((err) => {
  console.error(err);
  showToast(`Failed to initialize: ${err.message}`);
});
