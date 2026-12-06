const { analyzeSupplyChain } = require('./analytics');
const { round, findRoute } = require('./utils');

const GENERIC_MED_TOKENS = new Set([
  'medicine', 'unit', 'units', 'pack', 'packs', 'vials', 'ampoules',
  'inhaler', 'sachets', 'oral', '100ml', '500mg', '100mcg', '100u/ml'
]);

const INTENT_REGEX = Object.freeze({
  FOLLOW_UP: /\b(it|its|that facility|this facility|there|that medicine|this medicine|same)\b/,
  METHODOLOGY: /\b(how do you|how does|formula|algorithm|method\w*|predict\w*|forecast\w*|fefo|reorder point|safety stock|confidence|calculat\w*)\b/,
  WHAT_IF: /\b(what if|if we approve|if we do nothing|do nothing|savings|save|roi|benefit\w*|impact|prevent\w*)\b/,
  RANKINGS: /\b(first|worst|most urgent|most critical|soonest|fastest|top|rank\w*|highest|lowest|surplus|excess)\b/,
  REDISTRIBUTION: /\b(transfer\w*|redistribut\w*|move|dispatch\w*|route\w*|block\w*|cold|vehicle\w*|transit)\b/,
  EXPIRY: /\b(expir\w*|wast\w*|batch\w*|shelf|discard\w*|unused)\b/,
  PROCUREMENT: /\b(procur\w*|order\w*|buy|supplier\w*|lead time|purchas\w*|po|replenish\w*)\b/,
  DOMAIN_SIGNAL: /\b(brief\w*|summar\w*|overview|status|report\w*|stock\w*|inventory|shortage\w*|medicine\w*|facilit\w*|clinic\w*|hospital\w*|risk\w*|alert\w*|crisis|help|hello|hi|audit|log|day|simulation)\b/
});

function findFacilitiesInText(facilities, text) {
  return facilities.filter(
    (f) =>
      text.includes(f.shortName.toLowerCase()) ||
      text.includes(f.name.toLowerCase()) ||
      text.includes(f.id.toLowerCase())
  );
}

function findMedicinesInText(medicines, text) {
  return medicines.filter(
    (m) =>
      text.includes(m.name.toLowerCase()) ||
      text.includes(m.id.toLowerCase()) ||
      m.name
        .toLowerCase()
        .split(/\s+/)
        .some((tok) => tok.length > 2 && !GENERIC_MED_TOKENS.has(tok) && !/^\d/.test(tok) && text.includes(tok))
  );
}

function buildMethodologyReply() {
  const lines = [
    '**MedPulse AI Methodology & Supply-Chain Models:**',
    '• Demand Forecasting: Combines recency-weighted consumption (50% 7-day avg + 30% 14-day avg + 20% 30-day avg) with a bounded 14-day linear regression trend slope and surge detection.',
    '• Stockout Confidence Window: Computes pessimistic–optimistic Days of Stock (DOS) using +/- 0.8 standard deviations of 14-day daily consumption variance.',
    '• FEFO Expiry Simulation: Simulates daily depletion in First-Expired, First-Out batch order to flag exact units that will remain unconsumed past their expiry date.',
    '• Smart Redistribution Optimizer: Matches shortage facilities with surplus or near-expiry donors while enforcing cold-chain compatibility, post-transit shelf life (> transit + 3d), recipient absorption before expiry, and donor safety reserves.',
    '• Net Procurement Planning: Reorder Point = Forecasted Daily Demand × (Supplier Lead Time + Safety Stock Days), evaluated AFTER subtracting/adding planned transfers so you never over-order.'
  ];
  return {
    answer: lines.join('\n'),
    highlights: lines.slice(1),
    intent: 'METHODOLOGY',
    suggestions: ['Executive briefing', 'Which medicine runs out first?', 'What if we approve all transfers?']
  };
}

function buildComparisonReply(state, snapshot, f1, f2, matchedMedicines) {
  const f1Recs = snapshot.analyses.filter((a) => a.facilityId === f1.id);
  const f2Recs = snapshot.analyses.filter((a) => a.facilityId === f2.id);
  const f1Crit = f1Recs.filter((r) => r.riskLevel === 'CRITICAL' || r.riskLevel === 'STOCKOUT').length;
  const f2Crit = f2Recs.filter((r) => r.riskLevel === 'CRITICAL' || r.riskLevel === 'STOCKOUT').length;
  const f1Exp = round(f1Recs.reduce((s, r) => s + r.totalProjectedWastageUnits, 0), 1);
  const f2Exp = round(f2Recs.reduce((s, r) => s + r.totalProjectedWastageUnits, 0), 1);
  const route = findRoute(state.routes, f1.id, f2.id);

  const lines = [
    `**Comparison: ${f1.shortName} vs ${f2.shortName}**`,
    `• ${f1.shortName} (${f1.type}, Cold-Chain: ${f1.hasColdChain ? 'Yes' : 'No'}): ${f1Crit} critical risk(s), ${f1Exp} units at expiry risk.`,
    `• ${f2.shortName} (${f2.type}, Cold-Chain: ${f2.hasColdChain ? 'Yes' : 'No'}): ${f2Crit} critical risk(s), ${f2Exp} units at expiry risk.`,
    route
      ? `• Logistics link: ${route.distanceKm} km, ${route.transitHours}h transit ($${route.costPerTransfer} via ${route.vehicleType}).`
      : '• Logistics link: No direct transfer corridor available.'
  ];

  for (const med of matchedMedicines.length ? matchedMedicines : state.medicines.slice(0, 4)) {
    const r1 = f1Recs.find((r) => r.medicineId === med.id);
    const r2 = f2Recs.find((r) => r.medicineId === med.id);
    lines.push(
      `• ${med.name}: ${f1.shortName} = ${r1 ? `${r1.usableStock} ${med.unit} (${r1.daysUntilStockout}d, ${r1.riskLevel})` : 'N/A'} | ${f2.shortName} = ${r2 ? `${r2.usableStock} ${med.unit} (${r2.daysUntilStockout}d, ${r2.riskLevel})` : 'N/A'}`
    );
  }

  return {
    answer: lines.join('\n'),
    highlights: lines.slice(1),
    intent: 'FACILITY_COMPARISON',
    suggestions: [`How is ${f1.shortName} doing?`, 'Which transfers should I approve?']
  };
}

function buildFacilityMedicineReply(snapshot, fac, med) {
  const rec = snapshot.analyses.find(
    (a) => a.facilityId === fac.id && a.medicineId === med.id
  );
  if (!rec) {
    return {
      answer: `${fac.shortName} does not currently carry ${med.name} in its digital inventory.`,
      highlights: [],
      intent: 'FACILITY_MEDICINE',
      suggestions: [`How is ${fac.shortName} doing?`, `Status of ${med.name}`]
    };
  }

  const inbound = snapshot.redistributionProposals.filter(
    (p) => p.toFacilityId === fac.id && p.medicineId === med.id
  );
  const outbound = snapshot.redistributionProposals.filter(
    (p) => p.fromFacilityId === fac.id && p.medicineId === med.id
  );
  const po = snapshot.procurementRecommendations.find(
    (p) => p.facilityId === fac.id && p.medicineId === med.id
  );

  const lines = [
    `**${fac.shortName} — ${med.name} (${rec.riskLevel})**`,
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
  return {
    answer: lines.join('\n'),
    highlights: lines.slice(1),
    intent: 'FACILITY_MEDICINE',
    suggestions: [`How is ${fac.shortName} doing?`, `Status of ${med.name}`, 'What if we approve all transfers?']
  };
}

function buildFacilitySummaryReply(snapshot, fac) {
  const recs = snapshot.analyses
    .filter((a) => a.facilityId === fac.id)
    .sort((a, b) => a.daysUntilStockout - b.daysUntilStockout);
  const inbound = snapshot.redistributionProposals.filter((p) => p.toFacilityId === fac.id);
  const outbound = snapshot.redistributionProposals.filter((p) => p.fromFacilityId === fac.id);
  const pos = snapshot.procurementRecommendations.filter((p) => p.facilityId === fac.id);

  const lines = [
    `**Facility Health Brief — ${fac.name}** (${fac.type}, ${fac.region}, Cold-Chain: ${fac.hasColdChain ? 'Enabled' : 'Not Available'})`,
    ...recs.map(
      (r) =>
        `• ${r.medicineName}: ${r.usableStock} ${r.unit} (${r.daysUntilStockout}d cover, ${r.riskLevel}${r.totalProjectedWastageUnits > 0 ? `, ${r.totalProjectedWastageUnits} exp risk` : ''})`
    )
  ];
  if (inbound.length) {
    lines.push(
      `• Recommended Inbound Transfers: ${inbound.map((p) => `+${p.quantity} ${p.unit} ${p.medicineName} from ${p.fromFacilityName}`).join('; ')}.`
    );
  }
  if (outbound.length) {
    lines.push(
      `• Recommended Outbound Donations: ${outbound.map((p) => `${p.quantity} ${p.unit} ${p.medicineName} to ${p.toFacilityName} (saves $${p.wastageValueSaved})`).join('; ')}.`
    );
  }
  if (pos.length) {
    lines.push(
      `• Recommended Purchase Orders: ${pos.map((p) => `${p.recommendedQty} ${p.unit} ${p.medicineName} [${p.urgency}]`).join('; ')}.`
    );
  }
  return {
    answer: lines.join('\n'),
    highlights: lines.slice(1),
    intent: 'FACILITY_SUMMARY',
    suggestions: ['Which transfers should I approve?', 'Which batches have expiry risk?', 'Executive briefing']
  };
}

function buildMedicineNetworkReply(snapshot, med) {
  const recs = snapshot.analyses
    .filter((a) => a.medicineId === med.id)
    .sort((a, b) => a.daysUntilStockout - b.daysUntilStockout);
  const props = snapshot.redistributionProposals.filter((p) => p.medicineId === med.id);
  const blocked = snapshot.blockedRoutes.filter((b) => b.medicineId === med.id);

  const lines = [
    `**Network Intelligence for ${med.name}** (${med.coldChainRequired ? 'Cold-Chain Required' : 'Ambient Storage'}, Lead Time ${med.supplierLeadTimeDays}d):`,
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
  if (blocked.length) {
    lines.push(`• Blocked Constraints: ${blocked.map((b) => b.reason).join(' ')}`);
  }
  return {
    answer: lines.join('\n'),
    highlights: lines.slice(1),
    intent: 'MEDICINE_NETWORK',
    suggestions: ['Which transfers should I approve?', 'Summarize procurement plan']
  };
}

function buildWhatIfReply(snapshot) {
  const s = snapshot.intelligence.summary;
  const criticalSorted = snapshot.analyses
    .filter((a) => a.riskLevel === 'CRITICAL' || a.riskLevel === 'STOCKOUT')
    .sort((a, b) => a.daysUntilStockout - b.daysUntilStockout);

  const lines = [
    `**Supply-Chain Impact & ROI Simulation (${snapshot.currentDate}):**`,
    `• If No Action Taken: ${criticalSorted.length} critical stockout(s) expected soon (${criticalSorted.slice(0, 3).map((c) => `${c.facilityShortName} ${c.medicineName} in ${c.daysUntilStockout}d`).join(', ') || 'none'}) and ${s.totalWastageUnitsBefore} units ($${s.totalWastageValueBefore}) risk expiring unused.`,
    `• If AI Redistribution Executed (${s.proposedTransfersCount} transfers): Prevents ${s.stockoutsMitigatedByAi} critical stockout(s) immediately, rescues ${s.wastageUnitsSavedByAi} near-expiry units worth $${s.wastageValueSavedByAi}, at $${s.estimatedTransferCost} logistics cost (Net Benefit: $${s.netEconomicBenefit}).`,
    `• Remaining Lead-Time Gaps: ${s.procurementOrdersCount} purchase order(s) recommended to replenish long-term network safety stock.`
  ];
  return {
    answer: lines.join('\n'),
    highlights: lines.slice(1),
    intent: 'WHAT_IF_IMPACT',
    suggestions: ['Which transfers should I approve?', 'Summarize procurement plan']
  };
}

function buildRankingsReply(snapshot) {
  const byUrgency = [...snapshot.analyses].sort((a, b) => a.daysUntilStockout - b.daysUntilStockout).slice(0, 4);
  const byExpiry = [...snapshot.analyses]
    .filter((a) => a.totalProjectedWastageUnits > 0)
    .sort((a, b) => b.totalProjectedWastageValue - a.totalProjectedWastageValue)
    .slice(0, 3);
  const bySurplus = [...snapshot.analyses]
    .filter((a) => a.surplusAboveSafety > 0)
    .sort((a, b) => b.surplusAboveSafety - a.surplusAboveSafety)
    .slice(0, 3);

  const lines = [
    '**Priority Risk & Surplus Rankings:**',
    `• Fastest Stockout Risk: ${byUrgency.map((r, i) => `${i + 1}) ${r.facilityShortName} ${r.medicineName} (${r.daysUntilStockout}d, ${r.usableStock} ${r.unit})`).join(' | ')}`,
    byExpiry.length
      ? `• Highest Expiry Wastage Risk: ${byExpiry.map((r) => `${r.facilityShortName} ${r.medicineName} (${r.totalProjectedWastageUnits} ${r.unit}, $${r.totalProjectedWastageValue})`).join(' | ')}`
      : '• Highest Expiry Wastage Risk: None currently detected.',
    bySurplus.length
      ? `• Largest Safety-Buffer Surplus: ${bySurplus.map((r) => `${r.facilityShortName} ${r.medicineName} (+${r.surplusAboveSafety} ${r.unit} above safety)`).join(' | ')}`
      : '• Largest Safety-Buffer Surplus: None above safety buffer.'
  ];
  return {
    answer: lines.join('\n'),
    highlights: lines.slice(1),
    intent: 'RANKINGS',
    suggestions: ['What if we approve all transfers?', 'Which transfers should I approve?']
  };
}

function buildRedistributionReply(snapshot) {
  const props = snapshot.redistributionProposals;
  const blocked = snapshot.blockedRoutes;
  const lines = [
    `**Smart Redistribution Plan (${props.length} active proposal(s), ${snapshot.approvedTransfers.length} already dispatched):**`
  ];
  if (props.length) {
    for (const p of props.slice(0, 5)) {
      lines.push(
        `• [${p.priority}] ${p.fromFacilityName} → ${p.toFacilityName}: ${p.quantity} ${p.unit} of ${p.medicineName} (Batch ${p.batchId}, ${p.transitHours}h, DOS ${p.recipientDosBefore}d → ${p.recipientDosAfter}d, saves $${p.wastageValueSaved}).`
      );
    }
  } else {
    lines.push('• No pending transfer proposals needed right now.');
  }
  if (blocked.length) {
    lines.push(`• Blocked Constraints (${blocked.length}): ${blocked.map((b) => b.reason).join(' | ')}`);
  }
  return {
    answer: lines.join('\n'),
    highlights: lines.slice(1),
    intent: 'REDISTRIBUTION',
    suggestions: ['What if we approve all transfers?', 'Summarize procurement plan']
  };
}

function buildExpiryReply(snapshot) {
  const expInsights = snapshot.intelligence.insights.filter((i) => i.severity === 'EXPIRY_RISK');
  if (!expInsights.length) {
    return {
      answer: 'No batches currently show projected unused expiry wastage under active FEFO consumption.',
      highlights: [],
      intent: 'EXPIRY',
      suggestions: ['Which medicine runs out first?', 'Executive briefing']
    };
  }
  const lines = [
    `**Expiry & Wastage Risk Brief (${snapshot.intelligence.summary.totalWastageUnitsBefore} units / $${snapshot.intelligence.summary.totalWastageValueBefore} at risk):**`,
    ...expInsights.map((i) => `• ${i.headline} — ${i.why} ${i.recommendedAction}`)
  ];
  return {
    answer: lines.join('\n'),
    highlights: expInsights.map((i) => i.headline),
    intent: 'EXPIRY',
    suggestions: ['Which transfers should I approve?', 'What if we approve all transfers?']
  };
}

function buildProcurementReply(snapshot) {
  if (!snapshot.procurementRecommendations.length) {
    return {
      answer: 'All facilities remain above their lead-time reorder points after accounting for internal redistribution.',
      highlights: [],
      intent: 'PROCUREMENT',
      suggestions: ['Executive briefing', 'Which medicine runs out first?']
    };
  }
  const lines = [
    `**Procurement Plan (${snapshot.procurementRecommendations.length} purchase orders recommended):**`,
    ...snapshot.procurementRecommendations.slice(0, 5).map(
      (po) =>
        `• [${po.urgency}] ${po.facilityName} — ${po.medicineName}: Order ${po.recommendedQty} ${po.unit} ($${po.estimatedCost}, arrives ${po.expectedArrivalDate}). ${po.rationale}`
    )
  ];
  return {
    answer: lines.join('\n'),
    highlights: lines.slice(1),
    intent: 'PROCUREMENT',
    suggestions: ['What if we approve all transfers?', 'Executive briefing']
  };
}

function buildExecutiveBriefReply(snapshot) {
  const s = snapshot.intelligence.summary;
  const topInsights = snapshot.intelligence.insights.slice(0, 4);
  const lines = [
    `**Executive Supply-Chain Briefing (${snapshot.currentDate}, Day ${snapshot.simulationDay}):**`,
    `• ${s.criticalStockoutsCount} critical stockout risks (<5d) and ${s.warningAlertsCount} warning alerts detected across ${s.totalFacilities} facilities.`,
    `• Executing ${s.proposedTransfersCount} AI redistribution proposals prevents ${s.stockoutsMitigatedByAi} immediate stockout(s) and rescues ${s.wastageUnitsSavedByAi} near-expiry units ($${s.wastageValueSavedByAi} saved vs $${s.estimatedTransferCost} transport cost).`,
    ...topInsights.map((i) => `• [${i.severity}] ${i.headline}: ${i.recommendedAction}`)
  ];
  return {
    answer: lines.join('\n'),
    highlights: topInsights.map((i) => i.headline),
    intent: 'EXECUTIVE_BRIEF',
    suggestions: ['Which medicine runs out first?', 'Which batches have expiry risk?', 'Summarize procurement plan']
  };
}

/**
 * Interactive AI Decision Intelligence Query Engine
 * Multi-intent analytical engine grounded in live simulation metrics.
 */
function answerIntelligenceQuery(state, rawQuery, history = [], precomputedSnapshot = null) {
  const snapshot = precomputedSnapshot || analyzeSupplyChain(state);
  const originalQuery = String(rawQuery || '').trim();
  const query = originalQuery.toLowerCase();

  if (!query) {
    return {
      answer: 'Ask about any facility, medicine, stockout forecast, expiry risk, redistribution plan, comparison, or forecasting method.',
      highlights: [],
      intent: 'EMPTY',
      suggestions: ['Executive briefing', 'Which medicine runs out first?', 'How do you predict stockouts?']
    };
  }

  const prevText = (Array.isArray(history) ? history : [])
    .slice(-4)
    .map((m) => String(m?.text || ''))
    .join(' ')
    .toLowerCase();

  let matchedFacilities = findFacilitiesInText(state.facilities, query);
  let matchedMedicines = findMedicinesInText(state.medicines, query);

  if (INTENT_REGEX.FOLLOW_UP.test(query) && prevText) {
    if (matchedFacilities.length === 0) {
      matchedFacilities = findFacilitiesInText(state.facilities, prevText).slice(0, 1);
    }
    if (matchedMedicines.length === 0) {
      matchedMedicines = findMedicinesInText(state.medicines, prevText).slice(0, 1);
    }
  }

  if (INTENT_REGEX.METHODOLOGY.test(query) && !matchedFacilities.length && !matchedMedicines.length) {
    return buildMethodologyReply();
  }
  if (matchedFacilities.length >= 2) {
    return buildComparisonReply(state, snapshot, matchedFacilities[0], matchedFacilities[1], matchedMedicines);
  }
  if (matchedFacilities.length === 1 && matchedMedicines.length >= 1) {
    return buildFacilityMedicineReply(snapshot, matchedFacilities[0], matchedMedicines[0]);
  }
  if (matchedFacilities.length === 1) {
    return buildFacilitySummaryReply(snapshot, matchedFacilities[0]);
  }
  if (matchedMedicines.length >= 1) {
    return buildMedicineNetworkReply(snapshot, matchedMedicines[0]);
  }
  if (INTENT_REGEX.WHAT_IF.test(query)) {
    return buildWhatIfReply(snapshot);
  }
  if (INTENT_REGEX.RANKINGS.test(query)) {
    return buildRankingsReply(snapshot);
  }
  if (INTENT_REGEX.REDISTRIBUTION.test(query)) {
    return buildRedistributionReply(snapshot);
  }
  if (INTENT_REGEX.EXPIRY.test(query)) {
    return buildExpiryReply(snapshot);
  }
  if (INTENT_REGEX.PROCUREMENT.test(query)) {
    return buildProcurementReply(snapshot);
  }
  if (!INTENT_REGEX.DOMAIN_SIGNAL.test(query)) {
    return {
      answer:
        `I'm **MedPulse AI**, specialized in this healthcare network's live medicine supply-chain data (no external LLM API key is currently active, so I answer using deterministic local analytics).\n` +
        `I couldn't map "${originalQuery}" to a facility, medicine, transfer, expiry, or procurement metric.\n` +
        `Try asking one of the grounded queries below, or set GEMINI_API_KEY on the server for open-ended Gemini reasoning.`,
      highlights: [],
      intent: 'OUT_OF_SCOPE',
      suggestions: [
        'Executive briefing',
        'Which medicine runs out first?',
        'What if we approve all transfers?',
        'How do you predict stockouts?'
      ]
    };
  }

  return buildExecutiveBriefReply(snapshot);
}

module.exports = {
  answerIntelligenceQuery
};
