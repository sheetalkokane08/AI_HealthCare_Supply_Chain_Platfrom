const { analyzeSupplyChain, answerIntelligenceQuery } = require('./intelligence');

const ALLOWED_MODEL_RE = /^[a-zA-Z0-9._-]+$/;

/**
 * Compact supply-chain telemetry context for LLM grounding.
 * Keeps token footprint small while preserving every facility, batch, transfer, and PO metric.
 */
function buildGroundingContext(snapshot) {
  return {
    scenario: snapshot.scenarioName,
    currentDate: snapshot.currentDate,
    simulationDay: snapshot.simulationDay,
    summary: snapshot.intelligence.summary,
    facilities: snapshot.facilities.map((f) => ({
      id: f.id,
      name: f.shortName,
      type: f.type,
      region: f.region,
      hasColdChain: f.hasColdChain
    })),
    inventoryTelemetry: snapshot.analyses.map((a) => ({
      facility: a.facilityShortName,
      medicine: a.medicineName,
      usableStock: a.usableStock,
      unit: a.unit,
      forecastedDailyDemand: a.forecastedDailyDemand,
      surgePct: a.surgePct,
      daysUntilStockout: a.daysUntilStockout,
      dosWindow: `${a.pessimisticDos}-${a.optimisticDos}d`,
      riskLevel: a.riskLevel,
      projectedWastageUnits: a.totalProjectedWastageUnits,
      projectedWastageValue: a.totalProjectedWastageValue,
      atRiskBatches: a.batches
        .filter((b) => b.projectedUnusedUnits > 0 || b.daysToExpiry <= 25)
        .map((b) => ({
          batchId: b.batchId,
          qty: b.quantity,
          daysToExpiry: b.daysToExpiry,
          projectedUnusedUnits: b.projectedUnusedUnits
        }))
    })),
    redistributionProposals: snapshot.redistributionProposals.map((p) => ({
      id: p.id,
      medicine: p.medicineName,
      from: p.fromFacilityName,
      to: p.toFacilityName,
      qty: p.quantity,
      batchId: p.batchId,
      transitHours: p.transitHours,
      transferCost: p.transferCost,
      wastageUnitsSaved: p.wastageUnitsSaved,
      wastageValueSaved: p.wastageValueSaved,
      recipientDosBefore: p.recipientDosBefore,
      recipientDosAfter: p.recipientDosAfter,
      priority: p.priority
    })),
    blockedRoutes: snapshot.blockedRoutes,
    procurementRecommendations: snapshot.procurementRecommendations.map((po) => ({
      id: po.id,
      facility: po.facilityName,
      medicine: po.medicineName,
      urgency: po.urgency,
      recommendedQty: po.recommendedQty,
      estimatedCost: po.estimatedCost,
      supplierLeadTimeDays: po.supplierLeadTimeDays,
      expectedArrivalDate: po.expectedArrivalDate
    }))
  };
}

/**
 * Hybrid AI Copilot:
 * - If GEMINI_API_KEY is configured, calls Gemini REST API with live supply-chain telemetry
 *   (passing the API key via header rather than URL query string).
 * - Otherwise (or on API error/timeout), falls back cleanly to the local multi-intent engine.
 */
async function queryHybridCopilot(state, rawQuery, history = [], options = {}) {
  const apiKey = options.apiKey ?? process.env.GEMINI_API_KEY;
  const rawModel = options.model ?? process.env.GEMINI_MODEL ?? 'gemini-2.5-flash';
  const model = ALLOWED_MODEL_RE.test(String(rawModel)) ? String(rawModel) : 'gemini-2.5-flash';
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const snapshot = options.snapshot || analyzeSupplyChain(state);
  const localResult = answerIntelligenceQuery(state, rawQuery, history, snapshot);

  if (!apiKey || typeof fetchImpl !== 'function' || !String(rawQuery || '').trim()) {
    return {
      ...localResult,
      mode: 'local-engine'
    };
  }

  const grounding = buildGroundingContext(snapshot);

  const systemInstruction = [
    'You are MedPulse AI, an expert healthcare supply-chain decision intelligence copilot.',
    'Answer concisely and accurately using ONLY the live telemetry JSON provided below for any numbers, dates, batch IDs, facilities, or medicines.',
    'If the user asks a general healthcare logistics or clinical supply question, answer clearly and connect it back to the active network where helpful.',
    'Never invent stock numbers or batch IDs not present in the telemetry.',
    `LIVE_TELEMETRY_JSON:\n${JSON.stringify(grounding)}`
  ].join('\n\n');

  const contents = [];
  for (const turn of (Array.isArray(history) ? history : []).slice(-6)) {
    if (!turn || !turn.text) continue;
    contents.push({
      role: turn.role === 'user' ? 'user' : 'model',
      parts: [{ text: String(turn.text).slice(0, 1000) }]
    });
  }
  contents.push({
    role: 'user',
    parts: [{ text: String(rawQuery).slice(0, 1000) }]
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 12000);

  try {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:generateContent`;

    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': String(apiKey)
      },
      signal: controller.signal,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents,
        generationConfig: {
          temperature: 0.25,
          maxOutputTokens: 700
        }
      })
    });

    if (!response.ok) {
      throw new Error(`Gemini API HTTP ${response.status}`);
    }

    const payload = await response.json();
    const candidateText =
      payload?.candidates?.[0]?.content?.parts
        ?.map((p) => p.text || '')
        .join('')
        .trim() || '';

    if (!candidateText) {
      throw new Error('Empty response from Gemini API');
    }

    return {
      answer: candidateText,
      mode: 'gemini-hybrid',
      model,
      intent: 'LLM_HYBRID',
      highlights: localResult.highlights || [],
      suggestions: localResult.suggestions || [
        'Which medicine runs out first?',
        'What if we approve all transfers?'
      ]
    };
  } catch (err) {
    const safeReason = err && err.name === 'AbortError'
      ? 'Gemini API request timed out'
      : String(err?.message || 'LLM request failed').replace(/key=[^&\s]+/gi, 'key=***');

    return {
      ...localResult,
      mode: 'local-fallback',
      fallbackReason: safeReason
    };
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = {
  buildGroundingContext,
  queryHybridCopilot
};
