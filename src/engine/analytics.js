const { addDays } = require('../../data/scenarios');
const {
  RISK_THRESHOLDS,
  FORECAST_WEIGHTS,
  REDISTRIBUTION_DEFAULTS,
  LIMITS,
  round,
  computeConsumptionStats,
  getCurrentDate,
  buildRouteLookup,
  findRoute
} = require('./utils');

function classifyRiskLevel(usableStock, daysUntilStockout) {
  if (usableStock <= 0) return 'STOCKOUT';
  if (daysUntilStockout <= RISK_THRESHOLDS.CRITICAL_DAYS) return 'CRITICAL';
  if (daysUntilStockout <= RISK_THRESHOLDS.WARNING_DAYS) return 'WARNING';
  if (daysUntilStockout <= RISK_THRESHOLDS.WATCH_DAYS) return 'WATCH';
  return 'HEALTHY';
}

function simulateFefoBatches(validBatches, expiredBatches, forecastedDailyDemand, unitCost) {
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
      projectedWastageValue: round(projectedUnused * unitCost, 2),
      expiryStatus
    };
  });

  for (const exp of expiredBatches) {
    batchInsights.push({
      ...exp,
      projectedConsumeStartDay: 0,
      projectedConsumeEndDay: 0,
      projectedUnusedUnits: exp.quantity,
      projectedWastageValue: round(exp.quantity * unitCost, 2),
      expiryStatus: 'EXPIRED'
    });
  }

  return { batchInsights, totalProjectedWastageUnits };
}

/**
 * Core per-(facility, medicine) analytics:
 * 1. Demand forecasting (recency-weighted + slope + surge detection)
 * 2. Stockout horizon & risk tier
 * 3. FEFO batch expiry simulation & wastage projection
 */
function analyzeRecord(record, facility, medicine, currentDay, currentDate) {
  const history = record.consumptionHistory || [];
  const { avg30, avg14, avg7, baselineMean, slope14, dailyStd } = computeConsumptionStats(history);

  const weightedBase =
    avg7 * FORECAST_WEIGHTS.RECENT_7D +
    avg14 * FORECAST_WEIGHTS.MEDIUM_14D +
    avg30 * FORECAST_WEIGHTS.LONG_30D;
  const trendAdjustment = Math.max(-0.15 * weightedBase, Math.min(0.25 * weightedBase, slope14 * 3));
  const forecastedDailyDemand = Math.max(0.1, round(weightedBase + trendAdjustment, 2));
  const surgePct = baselineMean > 0 ? round(((avg7 - baselineMean) / baselineMean) * 100, 1) : 0;

  const validBatches = [];
  const expiredBatches = [];
  let usableStock = 0;
  let expiredStock = 0;

  for (const b of record.batches || []) {
    if (b.quantity <= 0) continue;
    const daysToExpiry = b.expiryOffsetDays - currentDay;
    const enriched = {
      ...b,
      daysToExpiry,
      expiryDate: addDays(currentDate, daysToExpiry)
    };
    if (daysToExpiry > 0) {
      validBatches.push(enriched);
      usableStock += b.quantity;
    } else {
      expiredBatches.push(enriched);
      expiredStock += b.quantity;
    }
  }

  validBatches.sort((a, b) => a.daysToExpiry - b.daysToExpiry);
  expiredBatches.sort((a, b) => a.daysToExpiry - b.daysToExpiry);
  usableStock = round(usableStock, 1);
  expiredStock = round(expiredStock, 1);

  const daysUntilStockout =
    forecastedDailyDemand > 0 ? round(usableStock / forecastedDailyDemand, 1) : 999;

  const highDemand = forecastedDailyDemand + dailyStd * FORECAST_WEIGHTS.STD_MULTIPLIER;
  const lowDemand = Math.max(0.1, forecastedDailyDemand - dailyStd * FORECAST_WEIGHTS.STD_MULTIPLIER);
  const pessimisticDos = round(usableStock / highDemand, 1);
  const optimisticDos = round(usableStock / lowDemand, 1);

  const stockoutDate =
    daysUntilStockout < 365 ? addDays(currentDate, Math.max(0, Math.floor(daysUntilStockout))) : null;
  const riskLevel = classifyRiskLevel(usableStock, daysUntilStockout);

  const { batchInsights, totalProjectedWastageUnits } = simulateFefoBatches(
    validBatches,
    expiredBatches,
    forecastedDailyDemand,
    medicine.unitCost
  );

  const safetyStockUnits = round(forecastedDailyDemand * medicine.safetyStockDays, 1);
  const surplusAboveSafety = round(Math.max(0, usableStock - safetyStockUnits), 1);

  const forecastTrajectory = [];
  for (let d = 0; d <= 14; d++) {
    forecastTrajectory.push({
      dayOffset: d,
      date: addDays(currentDate, d),
      projectedStock: Math.max(0, round(usableStock - forecastedDailyDemand * d, 1)),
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

function buildProposalRationale({ recFacility, donorFacility, rec, donor, med, batch, route, transferQty, recipientDosBefore, recipientDosAfter, donorDosAfter, donorRemainingTotal, wastageUnitsSaved }) {
  const parts = [
    `${recFacility.shortName} faces ${
      recipientDosBefore <= 0 ? 'an active stockout' : `stockout in ${recipientDosBefore} days`
    } (${rec.usableStock} ${med.unit} left at ${rec.forecastedDailyDemand}/day).`
  ];
  if (wastageUnitsSaved > 0) {
    parts.push(
      `${donorFacility.shortName} has batch ${batch.batchId} expiring in ${batch.daysToExpiry} days with ~${batch.projectedUnusedUnits} unused ${med.unit} projected to expire.`
    );
  } else {
    parts.push(
      `${donorFacility.shortName} holds ${donorRemainingTotal} ${med.unit} (${round(
        donorRemainingTotal / donor.forecastedDailyDemand,
        1
      )} days cover), exceeding its ${med.safetyStockDays}-day safety buffer.`
    );
  }
  parts.push(
    `Transferring ${transferQty} ${med.unit} via ${route.vehicleType} (${route.distanceKm} km, ${route.transitHours}h) restores ${recFacility.shortName} to ${recipientDosAfter} days of stock while keeping ${donorFacility.shortName} at ${donorDosAfter} days.`
  );
  return parts.join(' ');
}

/**
 * Smart Resource Redistribution Optimizer
 * Matches shortage facilities with surplus / expiry-at-risk donors while enforcing:
 * - Donor retains safety stock (unless donating near-expiry units that would otherwise expire)
 * - Cold-chain compatibility
 * - Batch shelf-life remains viable after transit and through recipient consumption
 */
function generateRedistributionProposals(state, analyses, facilityMap = null, routeLookup = null) {
  const fMap = facilityMap || new Map(state.facilities.map((f) => [f.id, f]));
  const rLookup = routeLookup || buildRouteLookup(state.routes);
  const proposals = [];
  const blockedRoutes = [];

  const remainingBatchQty = new Map();
  const virtualRecipientAdded = new Map();
  const virtualDonorRemoved = new Map();
  const analysesByMed = new Map();

  for (const a of analyses) {
    if (!analysesByMed.has(a.medicineId)) {
      analysesByMed.set(a.medicineId, []);
    }
    analysesByMed.get(a.medicineId).push(a);

    for (const b of a.batches) {
      if (b.daysToExpiry > 0) {
        remainingBatchQty.set(`${a.facilityId}::${a.medicineId}::${b.batchId}`, b.quantity);
      }
    }
  }

  for (const med of state.medicines) {
    const medRecords = analysesByMed.get(med.id) || [];

    const recipients = medRecords
      .filter((a) => a.daysUntilStockout < med.safetyStockDays + 4 || a.riskLevel !== 'HEALTHY')
      .sort((a, b) => a.daysUntilStockout - b.daysUntilStockout);

    const donors = medRecords
      .filter((a) => a.surplusAboveSafety > 2 || a.totalProjectedWastageUnits > 1)
      .sort(
        (a, b) =>
          b.totalProjectedWastageUnits - a.totalProjectedWastageUnits ||
          b.surplusAboveSafety - a.surplusAboveSafety
      );

    for (const rec of recipients) {
      const recFacility = fMap.get(rec.facilityId);
      const recKey = `${rec.facilityId}::${med.id}`;
      const alreadyAdded = virtualRecipientAdded.get(recKey) || 0;
      const targetUnits = Math.ceil(
        rec.forecastedDailyDemand * (med.safetyStockDays + REDISTRIBUTION_DEFAULTS.RECIPIENT_BUFFER_DAYS)
      );
      let needed = Math.max(0, Math.round(targetUnits - (rec.usableStock + alreadyAdded)));

      if (needed < REDISTRIBUTION_DEFAULTS.MIN_TRANSFER_QTY) continue;

      for (const donor of donors) {
        if (donor.facilityId === rec.facilityId || needed <= 0) continue;

        const donorFacility = fMap.get(donor.facilityId);
        const route = findRoute(state.routes, donor.facilityId, rec.facilityId, rLookup);
        if (!route) continue;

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

        const donorKey = `${donor.facilityId}::${med.id}`;
        const donorRemoved = virtualDonorRemoved.get(donorKey) || 0;
        const donorRemainingTotal = donor.usableStock - donorRemoved;
        const donorSafeReserve = donor.forecastedDailyDemand * med.safetyStockDays;
        const donorFreeSurplus = Math.max(0, Math.floor(donorRemainingTotal - donorSafeReserve));

        const minShelfDays =
          Math.ceil(route.transitHours / 24) + REDISTRIBUTION_DEFAULTS.MIN_POST_TRANSIT_SHELF_DAYS;
        const candidateBatches = donor.batches
          .filter((b) => b.daysToExpiry > minShelfDays)
          .sort((a, b) => b.projectedUnusedUnits - a.projectedUnusedUnits || a.daysToExpiry - b.daysToExpiry);

        for (const batch of candidateBatches) {
          if (needed <= 0) break;
          const batchKey = `${donorKey}::${batch.batchId}`;
          const batchAvail = remainingBatchQty.get(batchKey) || 0;
          if (batchAvail < REDISTRIBUTION_DEFAULTS.MIN_TRANSFER_QTY) continue;

          const transitDays = route.transitHours / 24;
          const effectiveShelfDays = Math.max(0, batch.daysToExpiry - transitDays - 1);
          const maxConsumableByRecipient = Math.floor(rec.forecastedDailyDemand * effectiveShelfDays);

          const donatableFromPool = Math.max(donorFreeSurplus, Math.floor(batch.projectedUnusedUnits));
          const transferQty = Math.min(needed, batchAvail, donatableFromPool, maxConsumableByRecipient);

          if (transferQty < REDISTRIBUTION_DEFAULTS.MIN_TRANSFER_QTY) continue;

          const wastageUnitsSaved = Math.min(transferQty, Math.round(batch.projectedUnusedUnits));
          const wastageValueSaved = round(wastageUnitsSaved * med.unitCost, 2);
          const recipientDosBefore = rec.daysUntilStockout;
          const currentRecAdded = virtualRecipientAdded.get(recKey) || 0;
          const recipientDosAfter = round(
            (rec.usableStock + currentRecAdded + transferQty) / rec.forecastedDailyDemand,
            1
          );
          const currentDonorRemoved = virtualDonorRemoved.get(donorKey) || 0;
          const currentDonorRemaining = donor.usableStock - currentDonorRemoved;
          const donorDosAfter = round(
            (currentDonorRemaining - transferQty) / donor.forecastedDailyDemand,
            1
          );

          const priority =
            recipientDosBefore <= RISK_THRESHOLDS.CRITICAL_DAYS
              ? 'URGENT'
              : recipientDosBefore <= RISK_THRESHOLDS.WARNING_DAYS
              ? 'HIGH'
              : 'RECOMMENDED';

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
              shelfLifeViableOnArrival: batch.daysToExpiry > transitDays + REDISTRIBUTION_DEFAULTS.MIN_POST_TRANSIT_SHELF_DAYS,
              recipientAbsorbsBeforeExpiry: transferQty <= maxConsumableByRecipient
            },
            rationale: buildProposalRationale({
              recFacility,
              donorFacility,
              rec,
              donor,
              med,
              batch,
              route,
              transferQty,
              recipientDosBefore,
              recipientDosAfter,
              donorDosAfter,
              donorRemainingTotal: currentDonorRemaining,
              wastageUnitsSaved
            })
          });

          remainingBatchQty.set(batchKey, batchAvail - transferQty);
          virtualRecipientAdded.set(recKey, currentRecAdded + transferQty);
          virtualDonorRemoved.set(donorKey, currentDonorRemoved + transferQty);
          needed -= transferQty;
        }
      }
    }
  }

  const priorityOrder = { URGENT: 0, HIGH: 1, RECOMMENDED: 2 };
  proposals.sort(
    (a, b) =>
      (priorityOrder[a.priority] ?? 3) - (priorityOrder[b.priority] ?? 3) ||
      b.wastageValueSaved - a.wastageValueSaved
  );

  return { proposals, blockedRoutes };
}

/**
 * Intelligent Procurement Planning
 * Computes reorder points and purchase quantities AFTER accounting for
 * smart redistribution proposals & in-flight POs so facilities don't over-order.
 */
function generateProcurementPlan(state, analyses, proposals, facilityMap = null, medicineMap = null) {
  const fMap = facilityMap || new Map(state.facilities.map((f) => [f.id, f]));
  const mMap = medicineMap || new Map(state.medicines.map((m) => [m.id, m]));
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

  const pendingPoByKey = new Map();
  for (const po of state.purchaseOrders || []) {
    if (po.status === 'ORDERED' && po.arrivalDay > currentDay) {
      const k = `${po.facilityId}::${po.medicineId}`;
      pendingPoByKey.set(k, (pendingPoByKey.get(k) || 0) + po.quantity);
    }
  }

  const recommendations = [];

  for (const a of analyses) {
    const med = mMap.get(a.medicineId);
    const fac = fMap.get(a.facilityId);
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

  const urgencyOrder = { IMMEDIATE: 0, SOON: 1, PLANNED: 2 };
  recommendations.sort(
    (a, b) => (urgencyOrder[a.urgency] ?? 3) - (urgencyOrder[b.urgency] ?? 3) || a.effectiveDos - b.effectiveDos
  );

  return recommendations;
}

/**
 * AI Decision Intelligence Briefing
 * Synthesizes causal explanations, cross-facility impact, and Before-vs-After projections.
 */
function buildDecisionIntelligence(state, analyses, redistribution, procurement) {
  const criticalAlerts = [];
  const warningAlerts = [];
  const expiryRisks = [];
  let totalWastageUnitsBefore = 0;
  let totalWastageValueBefore = 0;

  for (const a of analyses) {
    if (a.riskLevel === 'CRITICAL' || a.riskLevel === 'STOCKOUT') {
      criticalAlerts.push(a);
    } else if (a.riskLevel === 'WARNING') {
      warningAlerts.push(a);
    }
    if (a.totalProjectedWastageUnits > 0) {
      expiryRisks.push(a);
      totalWastageUnitsBefore += a.totalProjectedWastageUnits;
      totalWastageValueBefore += a.totalProjectedWastageValue;
    }
  }

  totalWastageUnitsBefore = round(totalWastageUnitsBefore, 1);
  totalWastageValueBefore = round(totalWastageValueBefore, 2);

  const proposalsByTarget = new Map();
  const donorCoveredKeys = new Set();
  const coveredFacilities = new Set();
  let wastageUnitsSaved = 0;
  let wastageValueSaved = 0;
  let transferCostTotal = 0;

  for (const p of redistribution.proposals) {
    const targetKey = `${p.toFacilityId}::${p.medicineId}`;
    if (!proposalsByTarget.has(targetKey)) {
      proposalsByTarget.set(targetKey, []);
    }
    proposalsByTarget.get(targetKey).push(p);
    donorCoveredKeys.add(`${p.fromFacilityId}::${p.medicineId}`);
    if (p.recipientDosAfter > RISK_THRESHOLDS.CRITICAL_DAYS) {
      coveredFacilities.add(targetKey);
    }
    wastageUnitsSaved += p.wastageUnitsSaved;
    wastageValueSaved += p.wastageValueSaved;
    transferCostTotal += p.transferCost;
  }

  wastageUnitsSaved = round(wastageUnitsSaved, 1);
  wastageValueSaved = round(wastageValueSaved, 2);
  transferCostTotal = round(transferCostTotal, 2);

  const poByKey = new Map(procurement.map((po) => [`${po.facilityId}::${po.medicineId}`, po]));
  const blockedByTarget = new Map(
    redistribution.blockedRoutes.map((b) => [`${b.toFacilityId}::${b.medicineId}`, b])
  );

  const stockoutsMitigated = criticalAlerts.filter((a) =>
    coveredFacilities.has(`${a.facilityId}::${a.medicineId}`)
  ).length;

  const insights = [];

  for (const alert of [...criticalAlerts, ...warningAlerts]) {
    const key = `${alert.facilityId}::${alert.medicineId}`;
    const matchingProposals = proposalsByTarget.get(key) || [];
    const matchingPo = poByKey.get(key);
    const blocked = blockedByTarget.get(key);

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
      impact: `Affects ${alert.facilityName} (${alert.medicineName}, ${
        alert.daysUntilStockout <= RISK_THRESHOLDS.CRITICAL_DAYS
          ? 'immediate patient-care disruption risk'
          : 'safety buffer breach'
      }).`,
      recommendedAction: actions.join(' ')
    });
  }

  for (const exp of expiryRisks) {
    const alreadyCovered = donorCoveredKeys.has(`${exp.facilityId}::${exp.medicineId}`);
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
 * Full pipeline snapshot for the API & UI.
 */
function analyzeSupplyChain(state) {
  const currentDay = state.simulationDay || 0;
  const currentDate = getCurrentDate(state);
  const facilityMap = new Map(state.facilities.map((f) => [f.id, f]));
  const medicineMap = new Map(state.medicines.map((m) => [m.id, m]));
  const routeLookup = buildRouteLookup(state.routes);

  const analyses = [];
  const analysisByKey = new Map();
  for (const rec of state.inventory) {
    const analyzed = analyzeRecord(
      rec,
      facilityMap.get(rec.facilityId),
      medicineMap.get(rec.medicineId),
      currentDay,
      currentDate
    );
    analyses.push(analyzed);
    analysisByKey.set(`${rec.facilityId}::${rec.medicineId}`, analyzed);
  }

  const redistribution = generateRedistributionProposals(state, analyses, facilityMap, routeLookup);
  const procurement = generateProcurementPlan(state, analyses, redistribution.proposals, facilityMap, medicineMap);
  const intelligence = buildDecisionIntelligence(state, analyses, redistribution, procurement);

  const matrix = state.medicines.map((med) => {
    const cells = {};
    for (const fac of state.facilities) {
      const match = analysisByKey.get(`${fac.id}::${med.id}`);
      cells[fac.id] = match
        ? {
            usableStock: match.usableStock,
            daysUntilStockout: match.daysUntilStockout,
            riskLevel: match.riskLevel,
            forecastedDailyDemand: match.forecastedDailyDemand,
            projectedWastageUnits: match.totalProjectedWastageUnits
          }
        : null;
    }
    return {
      medicineId: med.id,
      medicineName: med.name,
      unit: med.unit,
      coldChainRequired: med.coldChainRequired,
      cells
    };
  });

  const auditSource = state.auditLog || [];
  const auditPreview = auditSource.slice(-LIMITS.AUDIT_LOG_PREVIEW).reverse();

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
    auditLog: auditPreview
  };
}

module.exports = {
  analyzeRecord,
  analyzeSupplyChain,
  generateRedistributionProposals,
  generateProcurementPlan,
  buildDecisionIntelligence
};
