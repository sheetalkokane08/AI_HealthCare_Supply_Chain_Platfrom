const test = require('node:test');
const assert = require('node:assert/strict');
const { createScenarioState } = require('../data/scenarios');
const { analyzeSupplyChain, answerIntelligenceQuery } = require('../src/engine/intelligence');
const { buildGroundingContext, queryHybridCopilot } = require('../src/engine/llmCopilot');

test('Local copilot covers empty, medicine-network, redistribution, procurement, and executive intents', () => {
  const state = createScenarioState('network');

  const empty = answerIntelligenceQuery(state, '   ');
  assert.equal(empty.intent, 'EMPTY');

  const medNet = answerIntelligenceQuery(state, 'Status of Insulin Glargine');
  assert.equal(medNet.intent, 'MEDICINE_NETWORK');
  assert.ok(medNet.answer.includes('Insulin Glargine'));

  const redist = answerIntelligenceQuery(state, 'Which transfers should I approve?');
  assert.equal(redist.intent, 'REDISTRIBUTION');
  assert.ok(redist.answer.includes('Smart Redistribution Plan'));

  const proc = answerIntelligenceQuery(state, 'Summarize procurement plan');
  assert.equal(proc.intent, 'PROCUREMENT');
  assert.ok(proc.answer.includes('Procurement Plan'));

  const brief = answerIntelligenceQuery(state, 'Executive briefing');
  assert.equal(brief.intent, 'EXECUTIVE_BRIEF');
  assert.ok(brief.answer.includes('Executive Supply-Chain Briefing'));
});

test('buildGroundingContext builds compact telemetry snapshot', () => {
  const state = createScenarioState('triad');
  const snapshot = analyzeSupplyChain(state);
  const ctx = buildGroundingContext(snapshot);

  assert.equal(ctx.facilities.length, 3);
  assert.equal(ctx.inventoryTelemetry.length, 9);
  assert.ok(ctx.redistributionProposals.length >= 1);
});

test('Hybrid Gemini copilot sends API key in header and sanitizes failure fallback', async () => {
  const state = createScenarioState('triad');
  let capturedUrl = '';
  let capturedHeaders = {};

  const mockSuccess = async (url, init) => {
    capturedUrl = url;
    capturedHeaders = init.headers;
    return {
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: 'Transfer 19 units of Medicine X to Facility A.' }] } }]
      })
    };
  };

  const okRes = await queryHybridCopilot(state, 'Executive briefing', [{ role: 'user', text: 'Hi' }], {
    apiKey: 'secret-test-token',
    fetchImpl: mockSuccess
  });
  assert.equal(okRes.mode, 'gemini-hybrid');
  assert.ok(!capturedUrl.includes('secret-test-token'), 'API key must not appear in URL');
  assert.equal(capturedHeaders['x-goog-api-key'], 'secret-test-token');

  const mockEmptyCandidates = async () => ({
    ok: true,
    json: async () => ({ candidates: [] })
  });
  const emptyRes = await queryHybridCopilot(state, 'Executive briefing', [], {
    apiKey: 'secret-test-token',
    fetchImpl: mockEmptyCandidates
  });
  assert.equal(emptyRes.mode, 'local-fallback');

  const mockTimeout = async () => {
    const err = new Error('Aborted key=secret-test-token');
    err.name = 'AbortError';
    throw err;
  };
  const timeoutRes = await queryHybridCopilot(state, 'Executive briefing', [], {
    apiKey: 'secret-test-token',
    fetchImpl: mockTimeout
  });
  assert.equal(timeoutRes.mode, 'local-fallback');
  assert.ok(!timeoutRes.fallbackReason.includes('secret-test-token'));
});
