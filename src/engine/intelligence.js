const { addDays } = require('../../data/scenarios');

function round(val, decimals = 1) {
  if (!Number.isFinite(val)) return val;
  const factor = Math.pow(10, decimals);
  return Math.round(val * factor) / factor;
}

function mean(arr) {
  if (!arr.length) return 0;
  return arr.reduce((sum, v) => sum + v, 0) / arr.length;
}

function stdDev(arr) {
  if (arr.length < 2) return 0;
  const m = mean(arr);
  const variance = arr.reduce((sum, v) => sum + Math.pow(v - m, 2), 0) / arr.length;
  return Math.sqrt(variance);
}

/**
 * Simple ordinary least-squares slope over an array [y0, y1, ..., yn-1].
 */
function linearSlope(arr) {
  const n = arr.length;
  if (n < 3) return 0;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (let i = 0; i < n; i++) {
    sumX += i;
    sumY += arr[i];
    sumXY += i * arr[i];
    sumXX += i * i;
  }
  const denom = n * sumXX - sumX * sumX;
  if (denom === 0) return 0;
  return (n * sumXY - sumX * sumY) / denom;
}

function getCurrentDate(state) {
  return addDays(state.baseDate, state.simulationDay || 0);
}

function findRoute(routes, fromId, toId) {
  if (fromId === toId) {
    return { distanceKm: 0, transitHours: 0, costPerTransfer: 0, vehicleType: 'Internal', hops: 0 };
  }
  const direct = routes.find(
    (r) => (r.from === fromId && r.to === toId) || (r.to === fromId && r.from === toId)
  );
  if (direct) {
    return { ...direct, hops: 1 };
  }
  // 2-hop fallback through an intermediate hub
  let best = null;
  for (const r1 of routes) {
    const mid = r1.from === fromId ? r1.to : r1.to === fromId ? r1.from : null;
    if (!mid) continue;
    const r2 = routes.find(
      (r) => (r.from === mid && r.to === toId) || (r.to === mid && r.from === toId)
    );
    if (!r2) continue;
    const candidate = {
      distanceKm: r1.distanceKm + r2.distanceKm,
      transitHours: round(r1.transitHours + r2.transitHours + 0.5, 1),
      costPerTransfer: r1.costPerTransfer + r2.costPerTransfer,
      vehicleType: `${r1.vehicleType} (Relay via ${mid})`,
      hops: 2
    };
    if (!best || candidate.distanceKm < best.distanceKm) {
      best = candidate;
    }
  }
  return best;
}

/**
 * Core per-(facility, medicine) analytics:
 * 1. Demand forecasting (recency-weighted + slope + surge detection)
 * 2. Stockout horizon & risk tier
 * 3. FEFO batch expiry simulation & wastage projection
 */
function analyzeRecord(record, facility, medicine, currentDay, currentDate) {
  const history = record.consumptionHistory || [];
  const last7 = history.slice(-7);
  const last14 = history.slice(-14);
  const prevBaseline = history.slice(0, Math.max(1, history.length - 7));

  const avg30 = mean(history);
  const avg14 = mean(last14);
  const avg7 = mean(last7);
  const baselineMean = mean(prevBaseline);
  const slope14 = linearSlope(last14);
  const dailyStd = stdDev(last14);

  // Recency-weighted demand forecast with bounded upward trend projection
  const weightedBase = avg7 * 0.5 + avg14 * 0.3 + avg30 * 0.2;
  const trendAdjustment = Math.max(-0.15 * weightedBase, Math.min(0.25 * weightedBase, slope14 * 3));
  const forecastedDailyDemand = Math.max(0.1, round(weightedBase + trendAdjustment, 2));

  const surgePct = baselineMean > 0 ? round(((avg7 - baselineMean) / baselineMean) * 100, 1) : 0;

  // Evaluate batches relative to current simulation day
  const batchesWithExpiry = (record.batches || [])
    .filter((b) => b.quantity > 0)
    .map((b) => {
      const daysToExpiry = b.expiryOffsetDays - currentDay;
      return {
        ...b,
        daysToExpiry,
        expiryDate: addDays(currentDate, daysToExpiry)
      };
    })
    .sort((a, b) => a.daysToExpiry - b.daysToExpiry);

  const validBatches = batchesWithExpiry.filter((b) => b.daysToExpiry > 0);
  const expiredBatches = batchesWithExpiry.filter((b) => b.daysToExpiry <= 0);

  const usableStock = round(validBatches.reduce((s, b) => s + b.quantity, 0), 1);
  const expiredStock = round(expiredBatches.reduce((s, b) => s + b.quantity, 0), 1);

  const daysUntilStockout =
    forecastedDailyDemand > 0 ? round(usableStock / forecastedDailyDemand, 1) : 999;

  // Confidence bounds using +/- 1 std dev on demand
  const highDemand = forecastedDailyDemand + dailyStd * 0.8;
  const lowDemand = Math.max(0.1, forecastedDailyDemand - dailyStd * 0.8);
  const pessimisticDos = round(usableStock / highDemand, 1);
  const optimisticDos = round(usableStock / lowDemand, 1);

  const stockoutDate =
    daysUntilStockout < 365 ? addDays(currentDate, Math.max(0, Math.floor(daysUntilStockout))) : null;

  let riskLevel = 'HEALTHY';
  if (usableStock <= 0) {
    riskLevel = 'STOCKOUT';
  } else if (daysUntilStockout <= 5) {
    riskLevel = 'CRITICAL';
  } else if (daysUntilStockout <= 10) {
    riskLevel = 'WARNING';
  } else if (daysUntilStockout <= 14) {
    riskLevel = 'WATCH';
  }

  // FEFO Expiry Intelligence simulation
  let cumulativeDaysConsumed = 0;
  let totalProjectedWastageUnits = 0;
  const batchInsights = validBatches.map((b) => {
    const startDay = cumulativeDaysConsumed;
    const daysToConsumeBatch = b.quantity / forecastedDailyDemand;
    const endDay = startDay + daysToConsumeBatch;
    cumulativeDaysConsumed = endDay;

    let projectedUnused = 0;
    if (endDay > b.daysToExpiry) {
      const consumableDays = Math.max(0, b.daysToExpiry - startDay);
      const consumableUnits = consumableDays * forecastedDailyDemand;
      projectedUnused = Math.max(0, round(b.quantity - consumableUnits, 1));
    }

    totalProjectedWastageUnits = round(totalProjectedWastageUnits + projectedUnused, 1);

    let expiryStatus = 'SAFE';
    if (projectedUnused > 0 && b.daysToExpiry <= 25) {
      expiryStatus = 'AT_RISK';
    } else if (projectedUnused > 0) {
      expiryStatus = 'PROJECTED_SURPLUS_EXPIRY';
    } else if (b.daysToExpiry <= 21) {
      expiryStatus = 'PRIORITY_FEFO';
    }

    return {
      ...b,
      projectedConsumeStartDay: round(startDay, 1),
      projectedConsumeEndDay: round(endDay, 1),
      projectedUnusedUnits: projectedUnused,
      projectedWastageValue: round(projectedUnused * medicine.unitCost, 2),
      expiryStatus
    };
  });

  for (const exp of expiredBatches) {
    batchInsights.push({
      ...exp,
      projectedConsumeStartDay: 0,
      projectedConsumeEndDay: 0,
      projectedUnusedUnits: exp.quantity,
      projectedWastageValue: round(exp.quantity * medicine.unitCost, 2),
      expiryStatus: 'EXPIRED'
    });
  }

  const safetyStockUnits = round(forecastedDailyDemand * medicine.safetyStockDays, 1);
  const surplusAboveSafety = round(Math.max(0, usableStock - safetyStockUnits), 1);

  // Build 14-day projected trajectory for charts
  const forecastTrajectory = [];
  for (let d = 0; d <= 14; d++) {
    const projectedQty = Math.max(0, round(usableStock - forecastedDailyDemand * d, 1));
    forecastTrajectory.push({
      dayOffset: d,
      date: addDays(currentDate, d),
      projectedStock: projectedQty,
      safetyThreshold: safetyStockUnits
    });
  }

  return {
    facilityId: facility.id,
    facilityName: facility.name,
    facilityShortName: facility.shortName,
    medicineId: medicine.id,
    medicineName: medicine.name,
    unit: medicine.unit,
    unitCost: medicine.unitCost,
    coldChainRequired: medicine.coldChainRequired,
    facilityColdChain: facility.hasColdChain,
    usableStock,
    expiredStock,
    avg7: round(avg7, 2),
    avg30: round(avg30, 2),
    forecastedDailyDemand,
    dailyStd: round(dailyStd, 2),
    surgePct,
    trendSlope: round(slope14, 3),
    daysUntilStockout,
    pessimisticDos,
    optimisticDos,
    stockoutDate,
    riskLevel,
    safetyStockDays: medicine.safetyStockDays,
    safetyStockUnits,
    surplusAboveSafety,
    totalProjectedWastageUnits,
    totalProjectedWastageValue: round(totalProjectedWastageUnits * medicine.unitCost, 2),
    batches: batchInsights,
    consumptionHistory: history,
    forecastTrajectory
  };
}

/**
 * Smart Resource Redistribution Optimizer
 * Matches shortage facilities with surplus / expiry-at-risk donors while enforcing:
 * - Donor retains safety stock (unless donating near-expiry units that would otherwise expire)
 * - Cold-chain compatibility
 * - Batch shelf-life remains viable after transit and through recipient consumption
 */
function generateRedistributionProposals(state, analyses) {
  const facilityMap = new Map(state.facilities.map((f) => [f.id, f]));
  const medicineMap = new Map(state.medicines.map((m) => [m.id, m]));
  const proposals = [];
  const blockedRoutes = [];

  // Track virtual remaining available stock per batch across proposals
  const remainingBatchQty = new Map();
  const virtualRecipientAdded = new Map();
  const virtualDonorRemoved = new Map();

  for (const a of analyses) {
    for (const b of a.batches) {
      if (b.daysToExpiry > 0) {
        remainingBatchQty.set(`${a.facilityId}::${a.medicineId}::${b.batchId}`, b.quantity);
      }
    }
  }

  for (const med of state.medicines) {
    const medRecords = analyses.filter((a) => a.medicineId === med.id);

    const recipients = medRecords
      .filter((a) => a.daysUntilStockout < med.safetyStockDays + 4 || a.riskLevel !== 'HEALTHY')
      .sort((a, b) => a.daysUntilStockout - b.daysUntilStockout);

    const donors = medRecords
      .filter((a) => a.surplusAboveSafety > 2 || a.totalProjectedWastageUnits > 1)
      .sort((a, b) => b.totalProjectedWastageUnits - a.totalProjectedWastageUnits || b.surplusAboveSafety - a.surplusAboveSafety);

    for (const rec of recipients) {
      const recFacility = facilityMap.get(rec.facilityId);
      const alreadyAdded = virtualRecipientAdded.get(`${rec.facilityId}::${med.id}`) || 0;
      const targetUnits = Math.ceil(rec.forecastedDailyDemand * (med.safetyStockDays + 6));
      let needed = Math.max(0, Math.round(targetUnits - (rec.usableStock + alreadyAdded)));

      if (needed < 2) continue;

      for (const donor of donors) {
        if (donor.facilityId === rec.facilityId || needed <= 0) continue;

        const donorFacility = facilityMap.get(donor.facilityId);
        const route = findRoute(state.routes, donor.facilityId, rec.facilityId);
        if (!route) continue;

        // Cold-chain constraint check
        if (med.coldChainRequired && !recFacility.hasColdChain) {
          blockedRoutes.push({
            medicineId: med.id,
            medicineName: med.name,
            fromFacilityId: donor.facilityId,
            toFacilityId: rec.facilityId,
            reason: `Cold-chain constraint: ${recFacility.shortName} lacks cold-chain storage for ${med.name}.`
          });
          continue;
        }

        const donorRemoved = virtualDonorRemoved.get(`${donor.facilityId}::${med.id}`) || 0;
        const donorRemainingTotal = donor.usableStock - donorRemoved;
        const donorSafeReserve = donor.forecastedDailyDemand * med.safetyStockDays;
        const donorFreeSurplus = Math.max(0, Math.floor(donorRemainingTotal - donorSafeReserve));

        // Consider batches in FEFO order; near-expiry batches with projected wastage can be donated preferentially
        const candidateBatches = donor.batches
          .filter((b) => b.daysToExpiry > Math.ceil(route.transitHours / 24) + 3)
          .sort((a, b) => b.projectedUnusedUnits - a.projectedUnusedUnits || a.daysToExpiry - b.daysToExpiry);

        for (const batch of candidateBatches) {
          if (needed <= 0) break;
          const batchKey = `${donor.facilityId}::${med.id}::${batch.batchId}`;
          const batchAvail = remainingBatchQty.get(batchKey) || 0;
          if (batchAvail < 2) continue;

          // Max units recipient can safely consume before this batch expires
          const transitDays = route.transitHours / 24;
          const effectiveShelfDays = Math.max(0, batch.daysToExpiry - transitDays - 1);
          const maxConsumableByRecipient = Math.floor(rec.forecastedDailyDemand * effectiveShelfDays);

          // Donor can give up to free surplus OR projected wastage units of this batch
          const donatableFromPool = Math.max(donorFreeSurplus, Math.floor(batch.projectedUnusedUnits));
          const transferQty = Math.min(needed, batchAvail, donatableFromPool, maxConsumableByRecipient);

          if (transferQty < 2) continue;

          const wastageUnitsSaved = Math.min(transferQty, Math.round(batch.projectedUnusedUnits));
          const wastageValueSaved = round(wastageUnitsSaved * med.unitCost, 2);
          const recipientDosBefore = rec.daysUntilStockout;
          const recipientDosAfter = round(
            (rec.usableStock + alreadyAdded + transferQty) / rec.forecastedDailyDemand,
            1
          );
          const donorDosAfter = round(
            (donorRemainingTotal - transferQty) / donor.forecastedDailyDemand,
            1
          );

          const priority =
            recipientDosBefore <= 5 ? 'URGENT' : recipientDosBefore <= 10 ? 'HIGH' : 'RECOMMENDED';

          const rationaleParts = [
            `${recFacility.shortName} faces ${
              recipientDosBefore <= 0 ? 'an active stockout' : `stockout in ${recipientDosBefore} days`
            } (${rec.usableStock} ${med.unit} left at ${rec.forecastedDailyDemand}/day).`
          ];
          if (wastageUnitsSaved > 0) {
            rationaleParts.push(
              `${donorFacility.shortName} has batch ${batch.batchId} expiring in ${batch.daysToExpiry} days with ~${batch.projectedUnusedUnits} unused ${med.unit} projected to expire.`
            );
          } else {
            rationaleParts.push(
              `${donorFacility.shortName} holds ${donorRemainingTotal} ${med.unit} (${round(
                donorRemainingTotal / donor.forecastedDailyDemand,
                1
              )} days cover), exceeding its ${med.safetyStockDays}-day safety buffer.`
            );
          }
          rationaleParts.push(
            `Transferring ${transferQty} ${med.unit} via ${route.vehicleType} (${route.distanceKm} km, ${route.transitHours}h) restores ${recFacility.shortName} to ${recipientDosAfter} days of stock while keeping ${donorFacility.shortName} at ${donorDosAfter} days.`
          );

          proposals.push({
            id: `TRF-${med.id}-${donor.facilityId}-${rec.facilityId}-${batch.batchId}`,
            medicineId: med.id,
            medicineName: med.name,
            unit: med.unit,
            unitCost: med.unitCost,
            coldChainRequired: med.coldChainRequired,
            fromFacilityId: donor.facilityId,
            fromFacilityName: donorFacility.shortName,
            toFacilityId: rec.facilityId,
            toFacilityName: recFacility.shortName,
            batchId: batch.batchId,
            batchDaysToExpiry: batch.daysToExpiry,
            batchExpiryDate: batch.expiryDate,
            quantity: transferQty,
            distanceKm: route.distanceKm,
            transitHours: route.transitHours,
            vehicleType: route.vehicleType,
            transferCost: route.costPerTransfer,
            wastageUnitsSaved,
            wastageValueSaved,
            stockValueTransferred: round(transferQty * med.unitCost, 2),
            recipientDosBefore,
            recipientDosAfter,
            donorDosAfter,
            priority,
            constraintsVerified: {
              donorSafetyPreserved: donorDosAfter >= med.safetyStockDays || wastageUnitsSaved > 0,
              coldChainCompatible: !med.coldChainRequired || (donorFacility.hasColdChain && recFacility.hasColdChain),
              shelfLifeViableOnArrival: batch.daysToExpiry > transitDays + 3,
              recipientAbsorbsBeforeExpiry: transferQty <= maxConsumableByRecipient
            },
            rationale: rationaleParts.join(' ')
          });

          remainingBatchQty.set(batchKey, batchAvail - transferQty);
          virtualRecipientAdded.set(`${rec.facilityId}::${med.id}`, (virtualRecipientAdded.get(`${rec.facilityId}::${med.id}`) || 0) + transferQty);
          virtualDonorRemoved.set(`${donor.facilityId}::${med.id}`, donorRemoved + transferQty);
          needed -= transferQty;
        }
      }
    }
  }

  proposals.sort((a, b) => {
    const pOrder = { URGENT: 0, HIGH: 1, RECOMMENDED: 2 };
    return (pOrder[a.priority] ?? 3) - (pOrder[b.priority] ?? 3) || b.wastageValueSaved - a.wastageValueSaved;
  });

  return { proposals, blockedRoutes };
}

/**
 * Intelligent Procurement Planning
 * Computes reorder points and purchase quantities AFTER accounting for
 * smart redistribution proposals & in-flight POs so facilities don't over-order.
 */
function generateProcurementPlan(state, analyses, proposals) {
  const facilityMap = new Map(state.facilities.map((f) => [f.id, f]));
  const medicineMap = new Map(state.medicines.map((m) => [m.id, m]));
  const currentDay = state.simulationDay || 0;
  const currentDate = getCurrentDate(state);

  const inboundByKey = new Map();
  const outboundByKey = new Map();
  for (const p of proposals) {
    const toKey = `${p.toFacilityId}::${p.medicineId}`;
    const fromKey = `${p.fromFacilityId}::${p.medicineId}`;
    inboundByKey.set(toKey, (inboundByKey.get(toKey) || 0) + p.quantity);
    outboundByKey.set(fromKey, (outboundByKey.get(fromKey) || 0) + p.quantity);
  }

  // Pending POs already ordered
  const pendingPoByKey = new Map();
  for (const po of state.purchaseOrders || []) {
    if (po.status === 'ORDERED' && po.arrivalDay > currentDay) {
      const k = `${po.facilityId}::${po.medicineId}`;
      pendingPoByKey.set(k, (pendingPoByKey.get(k) || 0) + po.quantity);
    }
  }

  const recommendations = [];

  for (const a of analyses) {
    const med = medicineMap.get(a.medicineId);
    const fac = facilityMap.get(a.facilityId);
    const key = `${a.facilityId}::${a.medicineId}`;

    const inboundTransfer = inboundByKey.get(key) || 0;
    const outboundTransfer = outboundByKey.get(key) || 0;
    const pendingPoQty = pendingPoByKey.get(key) || 0;

    const effectiveStock = Math.max(0, a.usableStock + inboundTransfer - outboundTransfer + pendingPoQty);
    const effectiveDos = round(effectiveStock / a.forecastedDailyDemand, 1);

    const reorderPointUnits = Math.ceil(
      a.forecastedDailyDemand * (med.supplierLeadTimeDays + med.safetyStockDays)
    );

    if (effectiveStock <= reorderPointUnits) {
      const rawTarget = Math.ceil(a.forecastedDailyDemand * med.targetCoverageDays - effectiveStock);
      const recommendedQty = Math.max(med.minOrderQty, rawTarget);
      const estimatedCost = round(recommendedQty * med.unitCost, 2);
      const urgency =
        effectiveDos <= med.supplierLeadTimeDays
          ? 'IMMEDIATE'
          : effectiveDos <= med.supplierLeadTimeDays + 5
          ? 'SOON'
          : 'PLANNED';

      const expectedArrivalDate = addDays(currentDate, med.supplierLeadTimeDays);

      recommendations.push({
        id: `PO-${a.facilityId}-${a.medicineId}`,
        facilityId: a.facilityId,
        facilityName: fac.shortName,
        medicineId: a.medicineId,
        medicineName: med.name,
        unit: med.unit,
        currentStock: a.usableStock,
        netTransferAdjustment: inboundTransfer - outboundTransfer,
        pendingPoQty,
        effectiveStockAfterTransfers: round(effectiveStock, 1),
        effectiveDos,
        reorderPointUnits,
        supplierLeadTimeDays: med.supplierLeadTimeDays,
        recommendedQty,
        estimatedCost,
        expectedArrivalDate,
        urgency,
        rationale:
          inboundTransfer > 0
            ? `Even after receiving ${inboundTransfer} ${med.unit} via redistribution, ${fac.shortName}'s effective stock (${round(effectiveStock, 1)} ${med.unit}, ${effectiveDos}d cover) sits below its ${reorderPointUnits}-${med.unit} reorder point (${med.supplierLeadTimeDays}d lead time + ${med.safetyStockDays}d safety stock).`
            : `${fac.shortName}'s stock (${a.usableStock} ${med.unit}, ${a.daysUntilStockout}d cover) is below the ${reorderPointUnits}-${med.unit} reorder threshold for a ${med.supplierLeadTimeDays}-day supplier lead time.`
      });
    }
  }

  recommendations.sort((a, b) => {
    const uOrder = { IMMEDIATE: 0, SOON: 1, PLANNED: 2 };
    return (uOrder[a.urgency] ?? 3) - (uOrder[b.urgency] ?? 3) || a.effectiveDos - b.effectiveDos;
  });

  return recommendations;
}

/**
 * AI Decision Intelligence Briefing
 * Synthesizes causal explanations, cross-facility impact, and Before-vs-After projections.
 */
function buildDecisionIntelligence(state, analyses, redistribution, procurement) {
  const criticalAlerts = analyses.filter((a) => a.riskLevel === 'CRITICAL' || a.riskLevel === 'STOCKOUT');
  const warningAlerts = analyses.filter((a) => a.riskLevel === 'WARNING');
  const expiryRisks = analyses.filter((a) => a.totalProjectedWastageUnits > 0);

  const totalWastageUnitsBefore = round(
    analyses.reduce((s, a) => s + a.totalProjectedWastageUnits, 0),
    1
  );
  const totalWastageValueBefore = round(
    analyses.reduce((s, a) => s + a.totalProjectedWastageValue, 0),
    2
  );
  const wastageUnitsSaved = round(
    redistribution.proposals.reduce((s, p) => s + p.wastageUnitsSaved, 0),
    1
  );
  const wastageValueSaved = round(
    redistribution.proposals.reduce((s, p) => s + p.wastageValueSaved, 0),
    2
  );
  const transferCostTotal = round(
    redistribution.proposals.reduce((s, p) => s + p.transferCost, 0),
    2
  );

  // Check how many critical/warning stockouts are resolved by proposed transfers
  const coveredFacilities = new Set(
    redistribution.proposals
      .filter((p) => p.recipientDosAfter > 5)
      .map((p) => `${p.toFacilityId}::${p.medicineId}`)
  );
  const stockoutsMitigated = criticalAlerts.filter((a) =>
    coveredFacilities.has(`${a.facilityId}::${a.medicineId}`)
  ).length;

  const insights = [];

  for (const alert of [...criticalAlerts, ...warningAlerts]) {
    const matchingProposals = redistribution.proposals.filter(
      (p) => p.toFacilityId === alert.facilityId && p.medicineId === alert.medicineId
    );
    const matchingPo = procurement.find(
      (po) => po.facilityId === alert.facilityId && po.medicineId === alert.medicineId
    );
    const blocked = redistribution.blockedRoutes.find(
      (b) => b.toFacilityId === alert.facilityId && b.medicineId === alert.medicineId
    );

    const drivers = [];
    if (alert.surgePct >= 10) {
      drivers.push(`demand surged +${alert.surgePct}% over the last 7 days (${alert.avg7}/day vs ${alert.avg30}/day 30d avg)`);
    } else if (alert.trendSlope > 0.01) {
      drivers.push(`steady upward consumption trend (+${round(alert.trendSlope * 7, 2)} ${alert.unit}/week)`);
    } else {
      drivers.push(`baseline consumption of ${alert.forecastedDailyDemand} ${alert.unit}/day outpaces remaining ${alert.usableStock} ${alert.unit}`);
    }

    const actions = [];
    if (matchingProposals.length > 0) {
      const totalIncoming = matchingProposals.reduce((s, p) => s + p.quantity, 0);
      const bestDosAfter = Math.max(...matchingProposals.map((p) => p.recipientDosAfter));
      actions.push(
        `Approve redistribution of ${totalIncoming} ${alert.unit} from ${matchingProposals
          .map((p) => p.fromFacilityName)
          .join(' & ')} to extend coverage from ${alert.daysUntilStockout}d to ${bestDosAfter}d.`
      );
    }
    if (blocked) {
      actions.push(`Constraint alert: ${blocked.reason}`);
    }
    if (matchingPo) {
      actions.push(
        `Issue ${matchingPo.urgency} purchase order for ${matchingPo.recommendedQty} ${alert.unit} (lead time ${matchingPo.supplierLeadTimeDays}d, arrives ${matchingPo.expectedArrivalDate}).`
      );
    }

    insights.push({
      id: `INS-${alert.facilityId}-${alert.medicineId}`,
      severity: alert.riskLevel,
      facilityId: alert.facilityId,
      facilityName: alert.facilityShortName,
      medicineId: alert.medicineId,
      medicineName: alert.medicineName,
      headline:
        alert.riskLevel === 'STOCKOUT'
          ? `${alert.facilityShortName} is out of ${alert.medicineName}`
          : `${alert.facilityShortName} projected to run out of ${alert.medicineName} in ${alert.daysUntilStockout} days`,
      why: `Driven by ${drivers.join(' and ')}. Confidence window: ${alert.pessimisticDos}–${alert.optimisticDos} days.`,
      impact: `Affects ${alert.facilityName} (${alert.medicineName}, ${alert.daysUntilStockout <= 5 ? 'immediate patient-care disruption risk' : 'safety buffer breach'}).`,
      recommendedAction: actions.join(' ')
    });
  }

  for (const exp of expiryRisks) {
    const alreadyCovered = redistribution.proposals.some(
      (p) => p.fromFacilityId === exp.facilityId && p.medicineId === exp.medicineId
    );
    const atRiskBatch = exp.batches.find((b) => b.projectedUnusedUnits > 0);
    if (!atRiskBatch) continue;

    insights.push({
      id: `EXP-${exp.facilityId}-${exp.medicineId}`,
      severity: 'EXPIRY_RISK',
      facilityId: exp.facilityId,
      facilityName: exp.facilityShortName,
      medicineId: exp.medicineId,
      medicineName: exp.medicineName,
      headline: `${exp.totalProjectedWastageUnits} ${exp.unit} of ${exp.medicineName} at ${exp.facilityShortName} risk expiring unused ($${exp.totalProjectedWastageValue})`,
      why: `Batch ${atRiskBatch.batchId} (${atRiskBatch.quantity} ${exp.unit}) expires in ${atRiskBatch.daysToExpiry} days (${atRiskBatch.expiryDate}), but local consumption (${exp.forecastedDailyDemand}/day) will only absorb ${round(atRiskBatch.quantity - atRiskBatch.projectedUnusedUnits, 1)} ${exp.unit}.`,
      impact: `Potential avoidable wastage of $${exp.totalProjectedWastageValue} across ${exp.totalProjectedWastageUnits} ${exp.unit}.`,
      recommendedAction: alreadyCovered
        ? `Redistribution proposal queued to reallocate near-expiry units to shortage facilities before ${atRiskBatch.expiryDate}. Enforce strict FEFO dispensing locally.`
        : `Prioritize FEFO dispensing at ${exp.facilityShortName} and monitor regional demand for redistribution.`
    });
  }

  return {
    summary: {
      totalFacilities: state.facilities.length,
      totalMedicines: state.medicines.length,
      criticalStockoutsCount: criticalAlerts.length,
      warningAlertsCount: warningAlerts.length,
      expiryRiskCount: expiryRisks.length,
      proposedTransfersCount: redistribution.proposals.length,
      procurementOrdersCount: procurement.length,
      stockoutsMitigatedByAi: stockoutsMitigated,
      totalWastageUnitsBefore,
      totalWastageValueBefore,
      wastageUnitsSavedByAi: wastageUnitsSaved,
      wastageValueSavedByAi: wastageValueSaved,
      estimatedTransferCost: transferCostTotal,
      netEconomicBenefit: round(wastageValueSaved - transferCostTotal, 2)
    },
    insights
  };
}

/**
 * Full pipeline snapshot for the API & UI
 */
function analyzeSupplyChain(state) {
  const currentDay = state.simulationDay || 0;
  const currentDate = getCurrentDate(state);
  const facilityMap = new Map(state.facilities.map((f) => [f.id, f]));
  const medicineMap = new Map(state.medicines.map((m) => [m.id, m]));

  const analyses = state.inventory.map((rec) =>
    analyzeRecord(
      rec,
      facilityMap.get(rec.facilityId),
      medicineMap.get(rec.medicineId),
      currentDay,
      currentDate
    )
  );

  const redistribution = generateRedistributionProposals(state, analyses);
  const procurement = generateProcurementPlan(state, analyses, redistribution.proposals);
  const intelligence = buildDecisionIntelligence(state, analyses, redistribution, procurement);

  // Build facility-by-medicine matrix for quick comparison view
  const matrix = state.medicines.map((med) => {
    const row = {
      medicineId: med.id,
      medicineName: med.name,
      unit: med.unit,
      coldChainRequired: med.coldChainRequired,
      cells: {}
    };
    for (const fac of state.facilities) {
      const match = analyses.find((a) => a.facilityId === fac.id && a.medicineId === med.id);
      row.cells[fac.id] = match
        ? {
            usableStock: match.usableStock,
            daysUntilStockout: match.daysUntilStockout,
            riskLevel: match.riskLevel,
            forecastedDailyDemand: match.forecastedDailyDemand,
            projectedWastageUnits: match.totalProjectedWastageUnits
          }
        : null;
    }
    return row;
  });

  return {
    scenarioId: state.id,
    scenarioName: state.name,
    scenarioDescription: state.description,
    simulationDay: currentDay,
    currentDate,
    facilities: state.facilities,
    medicines: state.medicines,
    routes: state.routes,
    analyses,
    matrix,
    redistributionProposals: redistribution.proposals,
    blockedRoutes: redistribution.blockedRoutes,
    procurementRecommendations: procurement,
    intelligence,
    approvedTransfers: state.transfers || [],
    purchaseOrders: state.purchaseOrders || [],
    auditLog: (state.auditLog || []).slice().reverse().slice(0, 30)
  };
}

/**
 * Interactive AI Decision Intelligence Query Engine
 * Answers natural-language operational questions grounded in live simulation metrics.
 */
function answerIntelligenceQuery(state, rawQuery) {
  const snapshot = analyzeSupplyChain(state);
  const query = String(rawQuery || '').toLowerCase().trim();

  if (!query) {
    return {
      answer: 'Ask about any facility, medicine, stockout forecast, expiry risk, redistribution proposal, or procurement plan.',
      highlights: []
    };
  }

  // Match facility or medicine mentioned in question
  const matchedFacility = state.facilities.find(
    (f) =>
      query.includes(f.shortName.toLowerCase()) ||
      query.includes(f.name.toLowerCase()) ||
      query.includes(f.id.toLowerCase())
  );
  const matchedMedicine = state.medicines.find(
    (m) =>
      query.includes(m.name.toLowerCase()) ||
      query.includes(m.id.toLowerCase()) ||
      m.name.toLowerCase().split(' ').some((tok) => tok.length > 2 && query.includes(tok))
  );

  // Specific facility + medicine question
  if (matchedFacility && matchedMedicine) {
    const rec = snapshot.analyses.find(
      (a) => a.facilityId === matchedFacility.id && a.medicineId === matchedMedicine.id
    );
    if (!rec) {
      return {
        answer: `${matchedFacility.shortName} does not currently carry ${matchedMedicine.name} in its digital inventory.`,
        highlights: []
      };
    }
    const inbound = snapshot.redistributionProposals.filter(
      (p) => p.toFacilityId === matchedFacility.id && p.medicineId === matchedMedicine.id
    );
    const outbound = snapshot.redistributionProposals.filter(
      (p) => p.fromFacilityId === matchedFacility.id && p.medicineId === matchedMedicine.id
    );
    const po = snapshot.procurementRecommendations.find(
      (p) => p.facilityId === matchedFacility.id && p.medicineId === matchedMedicine.id
    );

    const lines = [
      `**${matchedFacility.shortName} — ${matchedMedicine.name} (${rec.riskLevel})**`,
      `• Current stock: ${rec.usableStock} ${rec.unit} | Forecasted burn rate: ${rec.forecastedDailyDemand}/day (7d avg ${rec.avg7}, surge ${rec.surgePct >= 0 ? '+' : ''}${rec.surgePct}%).`,
      `• Predicted coverage: ${rec.daysUntilStockout} days (confidence range ${rec.pessimisticDos}–${rec.optimisticDos}d)${rec.stockoutDate ? `, projected runout ${rec.stockoutDate}` : ''}.`
    ];
    if (rec.totalProjectedWastageUnits > 0) {
      lines.push(
        `• Expiry alert: ${rec.totalProjectedWastageUnits} ${rec.unit} ($${rec.totalProjectedWastageValue}) projected to expire unused under current local demand.`
      );
    }
    if (inbound.length) {
      lines.push(
        `• Recommended rescue transfer: Receive ${inbound.map((p) => `${p.quantity} ${rec.unit} from ${p.fromFacilityName} (batch ${p.batchId})`).join(', ')}, extending coverage to ${Math.max(...inbound.map((p) => p.recipientDosAfter))} days.`
      );
    }
    if (outbound.length) {
      lines.push(
        `• Redistribution donor role: Can supply ${outbound.map((p) => `${p.quantity} ${rec.unit} to ${p.toFacilityName}`).join(', ')} to prevent wastage.`
      );
    }
    if (po) {
      lines.push(
        `• Procurement: ${po.urgency} PO for ${po.recommendedQty} ${rec.unit} ($${po.estimatedCost}) due to ${po.supplierLeadTimeDays}-day supplier lead time.`
      );
    }
    return { answer: lines.join('\n'), highlights: lines.slice(1) };
  }

  // Medicine-focused query
  if (matchedMedicine) {
    const recs = snapshot.analyses
      .filter((a) => a.medicineId === matchedMedicine.id)
      .sort((a, b) => a.daysUntilStockout - b.daysUntilStockout);
    const props = snapshot.redistributionProposals.filter((p) => p.medicineId === matchedMedicine.id);
    const lines = [
      `**Network Intelligence for ${matchedMedicine.name}** (${matchedMedicine.coldChainRequired ? 'Cold-Chain Required' : 'Ambient Storage'}, Lead Time ${matchedMedicine.supplierLeadTimeDays}d):`,
      ...recs.map(
        (r) =>
          `• ${r.facilityShortName}: ${r.usableStock} ${r.unit} (${r.daysUntilStockout}d cover, ${r.riskLevel}${r.totalProjectedWastageUnits > 0 ? `, ${r.totalProjectedWastageUnits} at expiry risk` : ''})`
      )
    ];
    if (props.length) {
      lines.push(
        `• Smart Redistribution: ${props.map((p) => `${p.fromFacilityName} → ${p.toFacilityName}: ${p.quantity} ${p.unit} (saves $${p.wastageValueSaved})`).join(' | ')}`
      );
    }
    return { answer: lines.join('\n'), highlights: lines.slice(1) };
  }

  // Expiry / wastage query
  if (query.includes('expir') || query.includes('wast') || query.includes('batch')) {
    const expInsights = snapshot.intelligence.insights.filter((i) => i.severity === 'EXPIRY_RISK');
    if (!expInsights.length) {
      return {
        answer: 'No batches currently show projected unused expiry wastage under active FEFO consumption.',
        highlights: []
      };
    }
    const lines = [
      `**Expiry & Wastage Risk Brief (${snapshot.intelligence.summary.totalWastageUnitsBefore} units / $${snapshot.intelligence.summary.totalWastageValueBefore} at risk):**`,
      ...expInsights.map((i) => `• ${i.headline} — ${i.why} ${i.recommendedAction}`)
    ];
    return { answer: lines.join('\n'), highlights: expInsights.map((i) => i.headline) };
  }

  // Procurement / order query
  if (query.includes('procur') || query.includes('order') || query.includes('buy') || query.includes('supplier')) {
    if (!snapshot.procurementRecommendations.length) {
      return {
        answer: 'All facilities remain above their lead-time reorder points after accounting for internal redistribution.',
        highlights: []
      };
    }
    const lines = [
      `**Procurement Plan (${snapshot.procurementRecommendations.length} purchase orders recommended):**`,
      ...snapshot.procurementRecommendations.slice(0, 5).map(
        (po) => `• [${po.urgency}] ${po.facilityName} — ${po.medicineName}: Order ${po.recommendedQty} ${po.unit} ($${po.estimatedCost}, arrives ${po.expectedArrivalDate}). ${po.rationale}`
      )
    ];
    return { answer: lines.join('\n'), highlights: lines.slice(1) };
  }

  // Default executive summary
  const s = snapshot.intelligence.summary;
  const topInsights = snapshot.intelligence.insights.slice(0, 4);
  const lines = [
    `**Executive Supply-Chain Briefing (${snapshot.currentDate}, Day ${snapshot.simulationDay}):**`,
    `• ${s.criticalStockoutsCount} critical stockout risks (<5d) and ${s.warningAlertsCount} warning alerts detected across ${s.totalFacilities} facilities.`,
    `• Executing ${s.proposedTransfersCount} AI redistribution proposals prevents ${s.stockoutsMitigatedByAi} immediate stockout(s) and rescues ${s.wastageUnitsSavedByAi} near-expiry units ($${s.wastageValueSavedByAi} saved vs $${s.estimatedTransferCost} transport cost).`,
    ...topInsights.map((i) => `• [${i.severity}] ${i.headline}: ${i.recommendedAction}`)
  ];
  return { answer: lines.join('\n'), highlights: topInsights.map((i) => i.headline) };
}

/**
 * Execute an approved transfer proposal on the mutable scenario state.
 */
function executeTransferProposal(state, proposalId) {
  const snapshot = analyzeSupplyChain(state);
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

  donorBatch.quantity = round(donorBatch.quantity - proposal.quantity, 1);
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

  recRecord.batches.push({
    batchId: `${proposal.batchId}-T${(state.transfers || []).length + 1}`,
    quantity: proposal.quantity,
    expiryOffsetDays: donorBatch.expiryOffsetDays,
    expiryDate: donorBatch.expiryDate
  });

  const transferRecord = {
    ...proposal,
    status: 'AUTHORIZED_DISPATCHED',
    executedDay: state.simulationDay || 0,
    executedDate: getCurrentDate(state)
  };
  state.transfers = state.transfers || [];
  state.transfers.push(transferRecord);

  state.auditLog = state.auditLog || [];
  state.auditLog.push({
    id: `LOG-${state.auditLog.length + 1}`,
    timestamp: `${getCurrentDate(state)}T10:00:00Z`,
    day: state.simulationDay || 0,
    type: 'TRANSFER_APPROVED',
    message: `Authorized transfer of ${proposal.quantity} ${proposal.unit} of ${proposal.medicineName} (${proposal.batchId}) from ${proposal.fromFacilityName} to ${proposal.toFacilityName}.`
  });

  return { ok: true, transfer: transferRecord };
}

/**
 * Approve a recommended purchase order.
 */
function approvePurchaseOrder(state, poId) {
  const snapshot = analyzeSupplyChain(state);
  const rec = snapshot.procurementRecommendations.find((p) => p.id === poId);
  if (!rec) {
    return { ok: false, error: `Purchase order recommendation ${poId} not found.` };
  }

  const currentDay = state.simulationDay || 0;
  const arrivalDay = currentDay + rec.supplierLeadTimeDays;
  const po = {
    ...rec,
    id: `PO-${(state.purchaseOrders || []).length + 1}-${rec.facilityId}-${rec.medicineId}`,
    quantity: rec.recommendedQty,
    orderedDay: currentDay,
    orderedDate: getCurrentDate(state),
    arrivalDay,
    status: 'ORDERED'
  };

  state.purchaseOrders = state.purchaseOrders || [];
  state.purchaseOrders.push(po);

  state.auditLog = state.auditLog || [];
  state.auditLog.push({
    id: `LOG-${state.auditLog.length + 1}`,
    timestamp: `${getCurrentDate(state)}T11:00:00Z`,
    day: currentDay,
    type: 'PO_ORDERED',
    message: `Issued PO ${po.id}: ${po.quantity} ${po.unit} of ${po.medicineName} for ${po.facilityName} ($${po.estimatedCost}, ETA ${po.expectedArrivalDate}).`
  });

  return { ok: true, purchaseOrder: po };
}

/**
 * Advance simulation forward by N days, applying FEFO daily consumption,
 * expiring old batches, and delivering arriving POs.
 */
function advanceSimulationDays(state, days = 1) {
  const steps = Math.max(1, Math.min(30, Math.round(days)));
  const events = [];

  for (let s = 0; s < steps; s++) {
    state.simulationDay = (state.simulationDay || 0) + 1;
    const currentDay = state.simulationDay;
    const currentDate = getCurrentDate(state);

    // Deliver POs arriving today
    for (const po of state.purchaseOrders || []) {
      if (po.status === 'ORDERED' && po.arrivalDay <= currentDay) {
        po.status = 'DELIVERED';
        const rec = state.inventory.find(
          (r) => r.facilityId === po.facilityId && r.medicineId === po.medicineId
        );
        if (rec) {
          rec.batches.push({
            batchId: `PO-${po.id.slice(0, 10)}`,
            quantity: po.quantity,
            expiryOffsetDays: currentDay + 180,
            expiryDate: addDays(state.baseDate, currentDay + 180)
          });
        }
        const msg = `PO ${po.id} delivered: +${po.quantity} ${po.unit} of ${po.medicineName} at ${po.facilityName}.`;
        events.push(msg);
        state.auditLog.push({
          id: `LOG-${state.auditLog.length + 1}`,
          timestamp: `${currentDate}T09:00:00Z`,
          day: currentDay,
          type: 'PO_DELIVERED',
          message: msg
        });
      }
    }

    // Consume daily demand using FEFO across all inventory records
    for (const rec of state.inventory) {
      const history = rec.consumptionHistory || [];
      const recentAvg = mean(history.slice(-7));
      const wave = 1 + Math.sin((currentDay + rec.facilityId.length) * 1.1) * 0.08;
      let demandToday = Math.max(0.2, round(recentAvg * wave, 2));

      // Sort valid batches FEFO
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

      // Clean depleted batches
      rec.batches = rec.batches.filter((b) => b.quantity > 0.05);
      history.push(consumed > 0 ? consumed : round(recentAvg, 2));
      if (history.length > 45) history.shift();

      if (demandToday > 0.1) {
        const med = state.medicines.find((m) => m.id === rec.medicineId);
        const fac = state.facilities.find((f) => f.id === rec.facilityId);
        const msg = `STOCKOUT EVENT on Day ${currentDay}: ${fac?.shortName} had unmet demand of ${round(demandToday, 1)} ${med?.unit} for ${med?.name}.`;
        events.push(msg);
        state.auditLog.push({
          id: `LOG-${state.auditLog.length + 1}`,
          timestamp: `${currentDate}T17:00:00Z`,
          day: currentDay,
          type: 'STOCKOUT_ALERT',
          message: msg
        });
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
  state.auditLog.push({
    id: `LOG-${state.auditLog.length + 1}`,
    timestamp: `${getCurrentDate(state)}T12:00:00Z`,
    day: state.simulationDay || 0,
    type: 'SURGE_SIMULATED',
    message: `Simulated ${Math.round((factor - 1) * 100)}% demand surge for ${med?.name} at ${fac?.shortName}.`
  });

  return { ok: true };
}

module.exports = {
  analyzeRecord,
  analyzeSupplyChain,
  generateRedistributionProposals,
  generateProcurementPlan,
  buildDecisionIntelligence,
  answerIntelligenceQuery,
  executeTransferProposal,
  approvePurchaseOrder,
  advanceSimulationDays,
  injectDemandSurge,
  findRoute
};
