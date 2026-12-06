const { addDays } = require('../../data/scenarios');

const RISK_THRESHOLDS = Object.freeze({
  CRITICAL_DAYS: 5,
  WARNING_DAYS: 10,
  WATCH_DAYS: 14
});

const FORECAST_WEIGHTS = Object.freeze({
  RECENT_7D: 0.5,
  MEDIUM_14D: 0.3,
  LONG_30D: 0.2,
  STD_MULTIPLIER: 0.8
});

const REDISTRIBUTION_DEFAULTS = Object.freeze({
  MIN_TRANSFER_QTY: 2,
  MIN_POST_TRANSIT_SHELF_DAYS: 3,
  RECIPIENT_BUFFER_DAYS: 6
});

const LIMITS = Object.freeze({
  MAX_SIMULATION_DAYS: 30,
  MAX_HISTORY_DAYS: 45,
  MAX_AUDIT_LOG_ENTRIES: 500,
  AUDIT_LOG_PREVIEW: 30
});

/**
 * Round a finite number to `decimals` decimal places.
 */
function round(val, decimals = 1) {
  if (!Number.isFinite(val)) return val;
  const factor = Math.pow(10, decimals);
  return Math.round(val * factor) / factor;
}

/**
 * Compute arithmetic mean of an array (or slice [start, end)).
 */
function mean(arr, start = 0, end = arr.length) {
  const count = end - start;
  if (count <= 0) return 0;
  let sum = 0;
  for (let i = start; i < end; i++) {
    sum += arr[i];
  }
  return sum / count;
}

/**
 * Compute population standard deviation over an array slice [start, end).
 */
function stdDev(arr, start = 0, end = arr.length) {
  const count = end - start;
  if (count < 2) return 0;
  const m = mean(arr, start, end);
  let variance = 0;
  for (let i = start; i < end; i++) {
    const diff = arr[i] - m;
    variance += diff * diff;
  }
  return Math.sqrt(variance / count);
}

/**
 * Ordinary least-squares slope over slice [start, end).
 */
function linearSlope(arr, start = 0, end = arr.length) {
  const n = end - start;
  if (n < 3) return 0;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (let i = 0; i < n; i++) {
    const y = arr[start + i];
    sumX += i;
    sumY += y;
    sumXY += i * y;
    sumXX += i * i;
  }
  const denom = n * sumXX - sumX * sumX;
  if (denom === 0) return 0;
  return (n * sumXY - sumX * sumY) / denom;
}

/**
 * Compute 30d/14d/7d averages, baseline mean, 14d slope, and 14d stdDev in minimal passes without slice allocations.
 */
function computeConsumptionStats(history) {
  const len = history.length;
  if (len === 0) {
    return { avg30: 0, avg14: 0, avg7: 0, baselineMean: 0, slope14: 0, dailyStd: 0 };
  }
  const start7 = Math.max(0, len - 7);
  const start14 = Math.max(0, len - 14);
  const baselineEnd = Math.max(1, len - 7);

  return {
    avg30: mean(history, 0, len),
    avg14: mean(history, start14, len),
    avg7: mean(history, start7, len),
    baselineMean: mean(history, 0, baselineEnd),
    slope14: linearSlope(history, start14, len),
    dailyStd: stdDev(history, start14, len)
  };
}

function getCurrentDate(state) {
  return addDays(state.baseDate, state.simulationDay || 0);
}

/**
 * Build an O(1) lookup table for 1-hop and shortest 2-hop routes between facilities.
 */
function buildRouteLookup(routes) {
  const lookup = new Map();
  const adj = new Map();

  for (const r of routes || []) {
    const direct = { ...r, hops: 1 };
    lookup.set(`${r.from}::${r.to}`, direct);
    lookup.set(`${r.to}::${r.from}`, direct);

    if (!adj.has(r.from)) adj.set(r.from, []);
    if (!adj.has(r.to)) adj.set(r.to, []);
    adj.get(r.from).push({ neighbor: r.to, route: r });
    adj.get(r.to).push({ neighbor: r.from, route: r });
  }

  for (const [fromId, firstHops] of adj.entries()) {
    for (const { neighbor: mid, route: r1 } of firstHops) {
      for (const { neighbor: toId, route: r2 } of adj.get(mid) || []) {
        if (toId === fromId) continue;
        const key = `${fromId}::${toId}`;
        if (lookup.has(key) && lookup.get(key).hops === 1) continue;

        const candidate = {
          distanceKm: r1.distanceKm + r2.distanceKm,
          transitHours: round(r1.transitHours + r2.transitHours + 0.5, 1),
          costPerTransfer: r1.costPerTransfer + r2.costPerTransfer,
          vehicleType: `${r1.vehicleType} (Relay via ${mid})`,
          hops: 2
        };
        const existing = lookup.get(key);
        if (!existing || candidate.distanceKm < existing.distanceKm) {
          lookup.set(key, candidate);
        }
      }
    }
  }

  return lookup;
}

function findRoute(routes, fromId, toId, routeLookup = null) {
  if (fromId === toId) {
    return { distanceKm: 0, transitHours: 0, costPerTransfer: 0, vehicleType: 'Internal', hops: 0 };
  }
  const map = routeLookup || buildRouteLookup(routes);
  return map.get(`${fromId}::${toId}`) || null;
}

/**
 * Append a structured audit entry while capping total log size to avoid unbounded growth.
 */
function appendAuditLog(state, type, message, hour = '12:00:00Z') {
  if (!Array.isArray(state.auditLog)) {
    state.auditLog = [];
  }
  const day = state.simulationDay || 0;
  const seq = (state._auditSeq = (state._auditSeq || state.auditLog.length) + 1);
  state.auditLog.push({
    id: `LOG-${seq}`,
    timestamp: `${getCurrentDate(state)}T${hour}`,
    day,
    type,
    message
  });
  if (state.auditLog.length > LIMITS.MAX_AUDIT_LOG_ENTRIES) {
    state.auditLog.splice(0, state.auditLog.length - LIMITS.MAX_AUDIT_LOG_ENTRIES);
  }
}

module.exports = {
  RISK_THRESHOLDS,
  FORECAST_WEIGHTS,
  REDISTRIBUTION_DEFAULTS,
  LIMITS,
  round,
  mean,
  stdDev,
  linearSlope,
  computeConsumptionStats,
  getCurrentDate,
  buildRouteLookup,
  findRoute,
  appendAuditLog
};
