export function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const RISK_COLOR = {
  STOCKOUT: '#b91c1c',
  CRITICAL: '#b91c1c',
  WARNING: '#92400e',
  WATCH: '#0369a1',
  HEALTHY: '#065f46'
};

function worstRisk(records) {
  const order = { STOCKOUT: 0, CRITICAL: 1, WARNING: 2, WATCH: 3, HEALTHY: 4 };
  let best = 'HEALTHY';
  for (const r of records) {
    if ((order[r.riskLevel] ?? 4) < (order[best] ?? 4)) {
      best = r.riskLevel;
    }
  }
  return best;
}

export function renderNetworkMapSvg(container, snapshot, selectedFacilityId, onSelectFacility) {
  const width = 640;
  const height = 290;
  const padX = 65;
  const padY = 44;

  const pos = (f) => ({
    x: padX + (f.coords.x / 100) * (width - padX * 2),
    y: padY + (f.coords.y / 100) * (height - padY * 2)
  });

  const facPos = new Map(snapshot.facilities.map((f) => [f.id, pos(f)]));

  // Pre-group analyses by facility in one O(F*M) pass
  const analysesByFac = new Map();
  for (const a of snapshot.analyses) {
    if (!analysesByFac.has(a.facilityId)) {
      analysesByFac.set(a.facilityId, []);
    }
    analysesByFac.get(a.facilityId).push(a);
  }

  // Group proposals by directed pair
  const proposalRoutes = new Map();
  for (const p of snapshot.redistributionProposals) {
    const key = `${p.fromFacilityId}->${p.toFacilityId}`;
    const existing = proposalRoutes.get(key) || [];
    existing.push(p);
    proposalRoutes.set(key, existing);
  }

  let svg = `<svg viewBox="0 0 ${width} ${height}" width="100%" height="275" role="img" aria-label="Facility Redistribution Network Map">
    <title>Facility Redistribution Network Map</title>
    <defs>
      <marker id="arrowBlue" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
        <path d="M0,1 L7,4 L0,7 Z" fill="#1d4ed8"></path>
      </marker>
    </defs>`;

  // Base static routes
  for (const r of snapshot.routes) {
    const a = facPos.get(r.from);
    const b = facPos.get(r.to);
    if (!a || !b) continue;
    svg += `<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="#cbd5e1" stroke-width="1.8" stroke-dasharray="4 4" />`;
  }

  // Active AI redistribution corridors
  for (const [key, list] of proposalRoutes.entries()) {
    const [fromId, toId] = key.split('->');
    const a = facPos.get(fromId);
    const b = facPos.get(toId);
    if (!a || !b) continue;

    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    const nx = -uy * 8;
    const ny = ux * 8;

    const x1 = a.x + ux * 26 + nx;
    const y1 = a.y + uy * 26 + ny;
    const x2 = b.x - ux * 28 + nx;
    const y2 = b.y - uy * 28 + ny;

    const midX = (x1 + x2) / 2;
    const midY = (y1 + y2) / 2;
    const totalQty = list.reduce((s, item) => s + item.quantity, 0);
    const label = list.length === 1 ? `${totalQty} ${list[0].medicineName.split(' ')[0]}` : `${list.length} transfers (${totalQty}u)`;

    svg += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#1d4ed8" stroke-width="2.6" marker-end="url(#arrowBlue)" />`;
    svg += `<rect x="${midX - 44}" y="${midY - 10}" width="88" height="20" rx="10" fill="#eff6ff" stroke="#93c5fd" />`;
    svg += `<text x="${midX}" y="${midY + 4}" text-anchor="middle" font-size="10.5" font-weight="700" fill="#1e40af">${esc(label)}</text>`;
  }

  // Facility nodes (keyboard & screen-reader accessible)
  for (const fac of snapshot.facilities) {
    const p = facPos.get(fac.id);
    const facRecords = analysesByFac.get(fac.id) || [];
    const risk = worstRisk(facRecords);
    const color = RISK_COLOR[risk] || '#065f46';
    const isSelected = fac.id === selectedFacilityId;
    const minDos = facRecords.length ? Math.min(...facRecords.map((r) => r.daysUntilStockout)) : 999;
    const nodeLabel = `${fac.shortName}: ${minDos < 99 ? `${minDos} days minimum stock cover` : 'Healthy stock'}, status ${risk}, ${fac.hasColdChain ? 'Cold-Chain available' : 'Ambient only'}`;

    svg += `<g class="map-node" data-facility-id="${esc(fac.id)}" tabindex="0" role="button" aria-pressed="${isSelected}" aria-label="${esc(nodeLabel)}">`;
    if (isSelected) {
      svg += `<circle cx="${p.x}" cy="${p.y}" r="27" fill="none" stroke="#1d4ed8" stroke-width="2.5" stroke-dasharray="4 3" />`;
    }
    svg += `<circle cx="${p.x}" cy="${p.y}" r="21" fill="#ffffff" stroke="${color}" stroke-width="3.5" />`;
    svg += `<text x="${p.x}" y="${p.y + 4}" text-anchor="middle" font-size="11" font-weight="800" fill="${color}">${minDos < 99 ? `${minDos}d` : 'OK'}</text>`;
    svg += `<text x="${p.x}" y="${p.y + 36}" text-anchor="middle" font-size="11.5" font-weight="700" fill="#0f172a">${esc(fac.shortName)}</text>`;
    svg += `<text x="${p.x}" y="${p.y + 49}" text-anchor="middle" font-size="9.5" fill="#475569">${esc(fac.hasColdChain ? 'Cold-Chain OK' : 'Ambient Only')}</text>`;
    svg += `</g>`;
  }

  svg += `</svg>`;
  container.innerHTML = svg;

  container.querySelectorAll('.map-node').forEach((node) => {
    const activate = () => onSelectFacility(node.getAttribute('data-facility-id'));
    node.addEventListener('click', activate);
    node.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        activate();
      }
    });
  });
}

export function renderForecastChartSvg(container, record) {
  if (!record) {
    container.innerHTML = `<div class="empty-state">Select a facility-medicine cell below to inspect consumption &amp; stockout forecast.</div>`;
    return;
  }

  const width = 620;
  const height = 240;
  const history = record.consumptionHistory.slice(-20);
  const traj = record.forecastTrajectory;

  const splitX = 295;
  const padL = 36;
  const padR = 20;
  const padT = 26;
  const padB = 34;
  const plotH = height - padT - padB;

  const maxDaily = Math.max(1, ...history, record.forecastedDailyDemand) * 1.25;
  const maxStock = Math.max(10, record.usableStock, record.safetyStockUnits) * 1.15;

  let svg = `<svg viewBox="0 0 ${width} ${height}" width="100%" height="235" role="img" aria-label="${esc(`${record.facilityShortName} ${record.medicineName} consumption and 14-day stockout forecast`)}">
    <title>${esc(`${record.facilityShortName} — ${record.medicineName} Consumption & Stockout Forecast`)}</title>`;

  svg += `<line x1="${splitX}" y1="${padT - 8}" x2="${splitX}" y2="${height - padB}" stroke="#cbd5e1" stroke-dasharray="3 3" />`;
  svg += `<text x="${padL}" y="16" font-size="10.5" font-weight="700" fill="#334155">Last 20 Days Daily Burn (${esc(record.unit)}/day)</text>`;
  svg += `<text x="${splitX + 12}" y="16" font-size="10.5" font-weight="700" fill="#1d4ed8">14-Day Stock Depletion Forecast (${esc(record.unit)})</text>`;

  const leftW = splitX - padL - 14;
  const barW = Math.max(4, leftW / history.length - 3);
  history.forEach((val, idx) => {
    const x = padL + idx * (leftW / history.length);
    const barH = (val / maxDaily) * plotH;
    const y = padT + plotH - barH;
    const isRecent = idx >= history.length - 5 && record.surgePct >= 10;
    svg += `<rect x="${x}" y="${y}" width="${barW}" height="${barH}" rx="2" fill="${isRecent ? '#d97706' : '#64748b'}" />`;
  });

  const rateY = padT + plotH - (record.forecastedDailyDemand / maxDaily) * plotH;
  svg += `<line x1="${padL}" y1="${rateY}" x2="${splitX - 10}" y2="${rateY}" stroke="#0f172a" stroke-width="1.5" stroke-dasharray="4 3" />`;
  svg += `<text x="${padL + 4}" y="${Math.max(padT + 10, rateY - 4)}" font-size="9.5" font-weight="700" fill="#0f172a">Forecast: ${record.forecastedDailyDemand}/d</text>`;

  const rightX0 = splitX + 18;
  const rightW = width - rightX0 - padR;

  const yForStock = (qty) => padT + plotH - (qty / maxStock) * plotH;
  const xForDay = (d) => rightX0 + (d / 14) * rightW;

  const safetyY = yForStock(record.safetyStockUnits);
  svg += `<line x1="${rightX0}" y1="${safetyY}" x2="${rightX0 + rightW}" y2="${safetyY}" stroke="#92400e" stroke-width="1.3" stroke-dasharray="4 3" />`;
  svg += `<text x="${rightX0 + rightW}" y="${safetyY - 4}" text-anchor="end" font-size="9" font-weight="700" fill="#92400e">Safety Buffer (${record.safetyStockUnits})</text>`;

  const pts = traj.map((t) => `${xForDay(t.dayOffset)},${yForStock(t.projectedStock)}`).join(' ');
  const areaPts = `${xForDay(0)},${padT + plotH} ${pts} ${xForDay(14)},${padT + plotH}`;
  const lineColor = RISK_COLOR[record.riskLevel] || '#1d4ed8';

  svg += `<polygon points="${areaPts}" fill="${lineColor}" fill-opacity="0.12" />`;
  svg += `<polyline points="${pts}" fill="none" stroke="${lineColor}" stroke-width="2.6" stroke-linecap="round" />`;

  if (record.daysUntilStockout <= 14) {
    const zeroX = xForDay(Math.min(14, record.daysUntilStockout));
    const zeroY = yForStock(0);
    svg += `<circle cx="${zeroX}" cy="${zeroY}" r="5" fill="#b91c1c" stroke="#ffffff" stroke-width="1.5" />`;
    svg += `<text x="${Math.min(width - 48, zeroX)}" y="${zeroY - 10}" text-anchor="middle" font-size="10" font-weight="800" fill="#b91c1c">Out: ${record.daysUntilStockout}d</text>`;
  }

  svg += `<line x1="${padL}" y1="${padT + plotH}" x2="${width - padR}" y2="${padT + plotH}" stroke="#64748b" />`;
  svg += `<text x="${padL}" y="${height - 12}" font-size="9.5" fill="#475569">-20d</text>`;
  svg += `<text x="${splitX - 16}" y="${height - 12}" font-size="9.5" fill="#475569">Today</text>`;
  svg += `<text x="${rightX0}" y="${height - 12}" font-size="9.5" fill="#475569">Day 0</text>`;
  svg += `<text x="${rightX0 + rightW}" y="${height - 12}" text-anchor="end" font-size="9.5" fill="#475569">+14d</text>`;

  svg += `</svg>`;
  container.innerHTML = svg;
}
