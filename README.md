# MedPulse AI — Last-Mile Medicine Supply Intelligence Platform

**Preventing Essential Medicine Stockouts & Expiry Wastage Before They Happen**

MedPulse AI is an AI-powered healthcare supply-chain intelligence platform that analyzes digital inventory records, batch expiry dates, historical consumption time series, and regional transport constraints to predict stockouts early, eliminate avoidable medicine expiry, optimize inter-facility redistribution, and guide lead-time-aware procurement.

---

## Core Intelligence Capabilities

1. **Predictive Stockout Intelligence**
   - Combines recency-weighted consumption forecasting (`50%` 7-day + `30%` 14-day + `20%` 30-day), 14-day linear trend regression, and surge detection to compute **Days Until Stockout (DOS)**, projected runout date, and confidence bounds (`pessimistic–optimistic`).
   - Flags `STOCKOUT`, `CRITICAL (<= 5d)`, `WARNING (<= 10d)`, `WATCH (<= 14d)`, and `HEALTHY` states across every facility-medicine pair.

2. **Medicine Expiry Intelligence (FEFO Simulation)**
   - Tracks batch-level inventory (`batchId`, `quantity`, `expiryDate`, `unitCost`) and simulates **First-Expired, First-Out (FEFO)** consumption against local demand.
   - Identifies exact **projected unused units at expiry** and dollar wastage risk, recommending *Inter-Facility Redistribution*, *Priority FEFO Dispensing*, or *Quarantine/Disposal*.

3. **Smart Resource Redistribution**
   - Matches facilities facing predicted shortages with facilities holding surplus stock or near-expiry batches.
   - Enforces real-world constraints before generating transfer proposals:
     - **Donor Safety Buffer**: Preserves donor safety stock unless donating near-expiry units that would otherwise go to waste.
     - **Cold-Chain Compatibility**: Verifies `2–8°C` cold-chain support at both origin and destination (and logs blocked corridors when incompatible).
     - **Shelf-Life Viability**: Ensures transferred batches survive transit with sufficient usable days for recipient absorption.

4. **Intelligent Procurement Planning**
   - Calculates dynamic **Reorder Points** (`dailyDemand × (leadTime + safetyStockDays)`) **net of recommended/approved internal transfers** so facilities do not over-order when nearby surplus solves the shortage.

5. **Hybrid Explainable AI Decision Intelligence & Copilot**
   - Generates plain-language root-cause diagnostics (*Why* the risk is occurring, *Who* is affected, *What* action mitigates it) with Before-vs-After impact metrics.
   - Includes a multi-intent **AI Decision Copilot** supporting facility health reports, multi-facility comparisons, urgency rankings, what-if ROI impact, methodology Q&A, and conversational follow-ups offline—plus optional **Gemini Hybrid mode** when `GEMINI_API_KEY` is set.

---

## Built-In Simulation Scenarios

- **Scenario 1 — Regional Clinic Triad (Reference Case)**
  - Reproduces the 3-facility example (`Facility A`, `Facility B`, `Facility C`) with `Medicine X` (5 / 100 / 20 units), `Medicine Y` (80 / 10 / 15 units), and `Medicine Z` (20 / 15 / 120 units).
  - Predicts Facility A's ~4-day `Medicine X` stockout, detects near-expiry `Medicine X` batch `BX-B201` at Facility B, and proposes a constraint-verified transfer from Facility B to Facility A.
- **Scenario 2 — Metro-Rural Healthcare Network (5 Facilities, 8 WHO Essential Medicines)**
  - Multi-tier hospital & rural clinic network featuring cold-chain constraints (`Insulin Glargine`, `Oxytocin`), seasonal surges, and multi-hop routing.
- **Interactive Simulation Controls**
  - Advance time (`+1 Day`, `+3 Days`) to observe FEFO consumption & PO deliveries, inject sudden demand surges, adjust stock manually, and authorize transfers with one click.

---

## Quick Start (Zero External Dependencies)

Requires **Node.js >= 18** (no `npm install` or external packages required; repository size < 200 KB).

```bash
# 1. Run automated unit & API tests
npm test

# 2. Start the platform server (offline local AI mode)
npm start

# Optional: enable Gemini Hybrid AI Copilot (falls back to local AI automatically if unset)
# PowerShell: $env:GEMINI_API_KEY="your-key"; npm start
```

Open **http://127.0.0.1:3456** in your browser.

---

## Project Structure

```text
medpulse-ai/
├── data/
│   └── scenarios.js          # Simulated facility networks, 30d consumption & batch records
├── src/
│   └── engine/
│       ├── utils.js          # Stats, UTC date arithmetic, O(1) route lookup & bounded audit log
│       ├── analytics.js      # Forecasting, FEFO expiry, redistribution & procurement planning
│       ├── copilot.js        # Modular multi-intent explainable AI query engine
│       ├── simulation.js     # Transfers, PO approvals, FEFO day-advance, surge & stock adjust
│       ├── intelligence.js   # Public domain engine facade
│       └── llmCopilot.js     # Optional Gemini Hybrid AI copilot with local fallback
├── public/
│   ├── index.html            # WCAG 2.1 AA Healthcare Supply Command Center UI
│   ├── css/styles.css        # Clinical telemetry styling & strict CSP compliance
│   └── js/
│       ├── app.js            # Interactive dashboard, simulation controls & Copilot UI
│       └── charts.js         # Accessible SVG network topology map & stockout trajectory charts
├── tests/
│   ├── engine.test.js        # Core analytics, FEFO, routing & simulation tests
│   ├── api-security.test.js  # HTTP security headers, path traversal, validation & ETag tests
│   ├── copilot.test.js       # Local & Gemini hybrid copilot tests
│   └── accessibility.test.js # WCAG 2.1 structural, ARIA & strict CSP compliance tests
├── server.js                 # Node.js HTTP & REST API server
└── package.json
```

---

## REST API Endpoints

- `GET /api/state` — Full predictive analytics, matrix, redistribution proposals, procurement plan & AI insights
- `POST /api/scenario` — Switch or reset scenario (`triad` or `network`)
- `POST /api/transfers/approve` — Authorize & execute a specific transfer proposal
- `POST /api/transfers/approve-all` — Authorize all valid redistribution proposals
- `POST /api/procurement/approve` — Issue a supplier Purchase Order
- `POST /api/simulate/advance` — Advance simulation by `N` days with FEFO consumption & PO arrivals
- `POST /api/simulate/surge` — Inject a demand surge for stress-testing
- `POST /api/inventory/adjust` — Manually add or deduct facility stock
- `POST /api/ai/query` — Query the Explainable AI Decision Copilot
