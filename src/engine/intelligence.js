const {
  analyzeRecord,
  analyzeSupplyChain,
  generateRedistributionProposals,
  generateProcurementPlan,
  buildDecisionIntelligence
} = require('./analytics');
const { answerIntelligenceQuery } = require('./copilot');
const {
  executeTransferProposal,
  executeAllTransfers,
  approvePurchaseOrder,
  advanceSimulationDays,
  injectDemandSurge,
  adjustInventory
} = require('./simulation');
const { findRoute, buildRouteLookup } = require('./utils');

module.exports = {
  analyzeRecord,
  analyzeSupplyChain,
  generateRedistributionProposals,
  generateProcurementPlan,
  buildDecisionIntelligence,
  answerIntelligenceQuery,
  executeTransferProposal,
  executeAllTransfers,
  approvePurchaseOrder,
  advanceSimulationDays,
  injectDemandSurge,
  adjustInventory,
  findRoute,
  buildRouteLookup
};
