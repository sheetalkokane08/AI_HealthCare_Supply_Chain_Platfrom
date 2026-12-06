/**
 * Simulated Last-Mile Healthcare Supply-Chain Scenarios
 *
 * All dates are represented relative to a simulation anchor date so scenarios
 * remain deterministic, reproducible, and interactive across day advances.
 */

const BASE_DATE_ISO = '2026-12-05';
const MS_PER_DAY = 86400000;
const ISO_DATE_CACHE = new Map();

function addDays(baseIso, offsetDays) {
  const key = `${baseIso}:${offsetDays}`;
  const cached = ISO_DATE_CACHE.get(key);
  if (cached !== undefined) return cached;

  const [y, m, d] = baseIso.split('-').map(Number);
  const utcMs = Date.UTC(y, m - 1, d) + offsetDays * MS_PER_DAY;
  const iso = new Date(utcMs).toISOString().slice(0, 10);
  if (ISO_DATE_CACHE.size < 2048) {
    ISO_DATE_CACHE.set(key, iso);
  }
  return iso;
}

/**
 * Generates deterministic 30-day daily consumption array.
 * Supports baseline average, weekday/weekend modulation, linear trend, and recent surge.
 */
function buildConsumptionSeries({
  days = 30,
  baseRate,
  trendPerDay = 0,
  recentSurgeDays = 0,
  recentSurgeMultiplier = 1,
  seed = 1
}) {
  const series = [];
  for (let i = 0; i < days; i++) {
    const dayIndexFromStart = i;
    const daysFromEnd = days - 1 - i;
    // Deterministic pseudo-random fluctuation in [-0.14, +0.14]
    const wave = Math.sin((i + seed * 3.7) * 1.35) * 0.08 + Math.cos((i + seed) * 0.7) * 0.06;
    let value = (baseRate + trendPerDay * dayIndexFromStart) * (1 + wave);
    if (recentSurgeDays > 0 && daysFromEnd < recentSurgeDays) {
      value *= recentSurgeMultiplier;
    }
    series.push(Math.max(0.2, Number(value.toFixed(2))));
  }
  return series;
}

function cloneDeep(obj) {
  return structuredClone(obj);
}

const SCENARIO_DEFINITIONS = {
  triad: {
    id: 'triad',
    name: 'Regional Clinic Triad (Reference Case)',
    description:
      'Three-facility network demonstrating Medicine X, Y, Z imbalances: Facility A faces a 4-day Medicine X stockout while Facility B holds 100 units with near-expiry batches.',
    baseDate: BASE_DATE_ISO,
    simulationDay: 0,
    facilities: [
      {
        id: 'FAC-A',
        name: 'Facility A — Metro Ward Clinic',
        shortName: 'Facility A',
        type: 'Primary Care Clinic',
        region: 'North Sector',
        hasColdChain: true,
        coords: { x: 18, y: 28 },
        maxStorageUnits: 500
      },
      {
        id: 'FAC-B',
        name: 'Facility B — Central District Depot',
        shortName: 'Facility B',
        type: 'District Hospital',
        region: 'Central Hub',
        hasColdChain: true,
        coords: { x: 52, y: 54 },
        maxStorageUnits: 1200
      },
      {
        id: 'FAC-C',
        name: 'Facility C — Riverdale Health Post',
        shortName: 'Facility C',
        type: 'Community Health Center',
        region: 'East Sector',
        hasColdChain: true,
        coords: { x: 84, y: 26 },
        maxStorageUnits: 800
      }
    ],
    routes: [
      { from: 'FAC-A', to: 'FAC-B', distanceKm: 24, transitHours: 1.5, costPerTransfer: 35, vehicleType: 'Medical Van' },
      { from: 'FAC-B', to: 'FAC-C', distanceKm: 32, transitHours: 2.0, costPerTransfer: 45, vehicleType: 'Cold-Chain Courier' },
      { from: 'FAC-A', to: 'FAC-C', distanceKm: 48, transitHours: 3.0, costPerTransfer: 65, vehicleType: 'Regional Shuttle' }
    ],
    medicines: [
      {
        id: 'MED-X',
        name: 'Medicine X',
        genericName: 'Essential Antiviral / Critical Therapy X',
        category: 'Critical Care',
        unit: 'units',
        unitCost: 18.5,
        coldChainRequired: false,
        criticality: 'HIGH',
        supplierLeadTimeDays: 7,
        safetyStockDays: 10,
        targetCoverageDays: 30,
        minOrderQty: 40
      },
      {
        id: 'MED-Y',
        name: 'Medicine Y',
        genericName: 'Essential Pediatric Antibiotic Y',
        category: 'Antibiotics',
        unit: 'units',
        unitCost: 12.0,
        coldChainRequired: false,
        criticality: 'HIGH',
        supplierLeadTimeDays: 6,
        safetyStockDays: 10,
        targetCoverageDays: 28,
        minOrderQty: 30
      },
      {
        id: 'MED-Z',
        name: 'Medicine Z',
        genericName: 'Essential Chronic Care Therapy Z',
        category: 'Chronic Care',
        unit: 'units',
        unitCost: 14.2,
        coldChainRequired: true,
        criticality: 'MEDIUM',
        supplierLeadTimeDays: 8,
        safetyStockDays: 10,
        targetCoverageDays: 30,
        minOrderQty: 50
      }
    ],
    // Exact inventory totals from prompt:
    // Medicine X: A=5, B=100, C=20
    // Medicine Y: A=80, B=10, C=15
    // Medicine Z: A=20, B=15, C=120
    inventory: [
      // Medicine X
      {
        facilityId: 'FAC-A',
        medicineId: 'MED-X',
        batches: [
          { batchId: 'BX-A101', quantity: 5, expiryOffsetDays: 45 }
        ],
        consumptionHistory: buildConsumptionSeries({ baseRate: 1.15, trendPerDay: 0.005, recentSurgeDays: 5, recentSurgeMultiplier: 1.12, seed: 2 })
      },
      {
        facilityId: 'FAC-B',
        medicineId: 'MED-X',
        batches: [
          { batchId: 'BX-B201', quantity: 45, expiryOffsetDays: 16 },
          { batchId: 'BX-B202', quantity: 55, expiryOffsetDays: 95 }
        ],
        consumptionHistory: buildConsumptionSeries({ baseRate: 1.85, trendPerDay: 0, seed: 5 })
      },
      {
        facilityId: 'FAC-C',
        medicineId: 'MED-X',
        batches: [
          { batchId: 'BX-C301', quantity: 20, expiryOffsetDays: 60 }
        ],
        consumptionHistory: buildConsumptionSeries({ baseRate: 1.1, trendPerDay: 0, seed: 7 })
      },
      // Medicine Y
      {
        facilityId: 'FAC-A',
        medicineId: 'MED-Y',
        batches: [
          { batchId: 'BY-A101', quantity: 35, expiryOffsetDays: 14 },
          { batchId: 'BY-A102', quantity: 45, expiryOffsetDays: 80 }
        ],
        consumptionHistory: buildConsumptionSeries({ baseRate: 1.6, trendPerDay: 0, seed: 4 })
      },
      {
        facilityId: 'FAC-B',
        medicineId: 'MED-Y',
        batches: [
          { batchId: 'BY-B201', quantity: 10, expiryOffsetDays: 50 }
        ],
        consumptionHistory: buildConsumptionSeries({ baseRate: 2.1, trendPerDay: 0.01, recentSurgeDays: 4, recentSurgeMultiplier: 1.15, seed: 9 })
      },
      {
        facilityId: 'FAC-C',
        medicineId: 'MED-Y',
        batches: [
          { batchId: 'BY-C301', quantity: 15, expiryOffsetDays: 42 }
        ],
        consumptionHistory: buildConsumptionSeries({ baseRate: 1.4, trendPerDay: 0, seed: 11 })
      },
      // Medicine Z
      {
        facilityId: 'FAC-A',
        medicineId: 'MED-Z',
        batches: [
          { batchId: 'BZ-A101', quantity: 20, expiryOffsetDays: 65 }
        ],
        consumptionHistory: buildConsumptionSeries({ baseRate: 1.3, trendPerDay: 0, seed: 6 })
      },
      {
        facilityId: 'FAC-B',
        medicineId: 'MED-Z',
        batches: [
          { batchId: 'BZ-B201', quantity: 15, expiryOffsetDays: 55 }
        ],
        consumptionHistory: buildConsumptionSeries({ baseRate: 2.3, trendPerDay: 0.01, seed: 8 })
      },
      {
        facilityId: 'FAC-C',
        medicineId: 'MED-Z',
        batches: [
          { batchId: 'BZ-C301', quantity: 55, expiryOffsetDays: 18 },
          { batchId: 'BZ-C302', quantity: 65, expiryOffsetDays: 110 }
        ],
        consumptionHistory: buildConsumptionSeries({ baseRate: 1.75, trendPerDay: 0, seed: 13 })
      }
    ]
  },

  network: {
    id: 'network',
    name: 'Metro-Rural Healthcare Network (5 Facilities)',
    description:
      'Multi-tier regional network across 5 hospitals and rural clinics tracking 8 essential WHO medicines with cold-chain constraints, seasonal surges, and lead-time dynamics.',
    baseDate: BASE_DATE_ISO,
    simulationDay: 0,
    facilities: [
      {
        id: 'FAC-1',
        name: 'Central District Hospital',
        shortName: 'Central Hospital',
        type: 'Tertiary Referral Hub',
        region: 'Metro Core',
        hasColdChain: true,
        coords: { x: 48, y: 48 },
        maxStorageUnits: 5000
      },
      {
        id: 'FAC-2',
        name: 'North Valley Rural Clinic',
        shortName: 'North Valley',
        type: 'Rural Health Post',
        region: 'Northern Highlands',
        hasColdChain: true,
        coords: { x: 22, y: 18 },
        maxStorageUnits: 900
      },
      {
        id: 'FAC-3',
        name: 'Eastside Community Health Center',
        shortName: 'Eastside CHC',
        type: 'Community Clinic',
        region: 'East Corridor',
        hasColdChain: true,
        coords: { x: 82, y: 24 },
        maxStorageUnits: 1400
      },
      {
        id: 'FAC-4',
        name: 'Riverbend Primary Care Unit',
        shortName: 'Riverbend PCU',
        type: 'Remote Clinic',
        region: 'River Basin',
        hasColdChain: false,
        coords: { x: 18, y: 78 },
        maxStorageUnits: 800
      },
      {
        id: 'FAC-5',
        name: 'Southgate Maternal & Trauma Center',
        shortName: 'Southgate Trauma',
        type: 'Specialty Hospital',
        region: 'South Metro',
        hasColdChain: true,
        coords: { x: 78, y: 76 },
        maxStorageUnits: 2200
      }
    ],
    routes: [
      { from: 'FAC-1', to: 'FAC-2', distanceKm: 42, transitHours: 2.5, costPerTransfer: 55, vehicleType: 'Cold-Chain Van' },
      { from: 'FAC-1', to: 'FAC-3', distanceKm: 18, transitHours: 1.0, costPerTransfer: 28, vehicleType: 'Cold-Chain Courier' },
      { from: 'FAC-1', to: 'FAC-4', distanceKm: 68, transitHours: 4.0, costPerTransfer: 85, vehicleType: 'All-Terrain Shuttle' },
      { from: 'FAC-1', to: 'FAC-5', distanceKm: 25, transitHours: 1.5, costPerTransfer: 36, vehicleType: 'Cold-Chain Van' },
      { from: 'FAC-2', to: 'FAC-3', distanceKm: 56, transitHours: 3.2, costPerTransfer: 70, vehicleType: 'Regional Van' },
      { from: 'FAC-2', to: 'FAC-4', distanceKm: 62, transitHours: 3.8, costPerTransfer: 78, vehicleType: 'Medical Drone / Van' },
      { from: 'FAC-3', to: 'FAC-5', distanceKm: 39, transitHours: 2.2, costPerTransfer: 52, vehicleType: 'Cold-Chain Courier' },
      { from: 'FAC-4', to: 'FAC-5', distanceKm: 54, transitHours: 3.0, costPerTransfer: 68, vehicleType: 'Ambulance Relay' }
    ],
    medicines: [
      {
        id: 'INS-GLR',
        name: 'Insulin Glargine 100U/mL',
        genericName: 'Long-Acting Insulin Pen',
        category: 'Endocrine (Cold-Chain)',
        unit: 'pens',
        unitCost: 24.0,
        coldChainRequired: true,
        criticality: 'HIGH',
        supplierLeadTimeDays: 9,
        safetyStockDays: 10,
        targetCoverageDays: 30,
        minOrderQty: 40
      },
      {
        id: 'AMX-500',
        name: 'Amoxicillin 500mg',
        genericName: 'Broad-Spectrum Antibiotic',
        category: 'Antibiotics',
        unit: 'packs',
        unitCost: 6.5,
        coldChainRequired: false,
        criticality: 'HIGH',
        supplierLeadTimeDays: 6,
        safetyStockDays: 10,
        targetCoverageDays: 30,
        minOrderQty: 100
      },
      {
        id: 'CEF-1G',
        name: 'Ceftriaxone 1g IV',
        genericName: 'Injectable Cephalosporin',
        category: 'Emergency Care',
        unit: 'vials',
        unitCost: 11.2,
        coldChainRequired: false,
        criticality: 'HIGH',
        supplierLeadTimeDays: 7,
        safetyStockDays: 10,
        targetCoverageDays: 28,
        minOrderQty: 60
      },
      {
        id: 'ORS-PK',
        name: 'ORS Rehydration Sachets',
        genericName: 'WHO Oral Rehydration Salts',
        category: 'Primary Care',
        unit: 'boxes',
        unitCost: 4.0,
        coldChainRequired: false,
        criticality: 'MEDIUM',
        supplierLeadTimeDays: 5,
        safetyStockDays: 12,
        targetCoverageDays: 30,
        minOrderQty: 120
      },
      {
        id: 'OXY-10',
        name: 'Oxytocin 10 IU/mL',
        genericName: 'Uterotonic Ampoules',
        category: 'Maternal Care (Cold-Chain)',
        unit: 'ampoules',
        unitCost: 8.8,
        coldChainRequired: true,
        criticality: 'HIGH',
        supplierLeadTimeDays: 8,
        safetyStockDays: 12,
        targetCoverageDays: 30,
        minOrderQty: 50
      },
      {
        id: 'EPI-1',
        name: 'Epinephrine 1mg/mL',
        genericName: 'Emergency Adrenaline',
        category: 'Emergency Care',
        unit: 'ampoules',
        unitCost: 15.0,
        coldChainRequired: false,
        criticality: 'HIGH',
        supplierLeadTimeDays: 8,
        safetyStockDays: 14,
        targetCoverageDays: 35,
        minOrderQty: 30
      },
      {
        id: 'PCM-IV',
        name: 'Paracetamol IV 100mL',
        genericName: 'Intravenous Analgesic',
        category: 'Hospital Supply',
        unit: 'bottles',
        unitCost: 5.4,
        coldChainRequired: false,
        criticality: 'MEDIUM',
        supplierLeadTimeDays: 5,
        safetyStockDays: 10,
        targetCoverageDays: 28,
        minOrderQty: 80
      },
      {
        id: 'SAL-INH',
        name: 'Salbutamol Inhaler 100mcg',
        genericName: 'Bronchodilator MDI',
        category: 'Respiratory',
        unit: 'inhalers',
        unitCost: 9.5,
        coldChainRequired: false,
        criticality: 'MEDIUM',
        supplierLeadTimeDays: 6,
        safetyStockDays: 10,
        targetCoverageDays: 30,
        minOrderQty: 50
      }
    ],
    inventory: [
      // Insulin Glargine (Cold-chain)
      {
        facilityId: 'FAC-1',
        medicineId: 'INS-GLR',
        batches: [
          { batchId: 'IG-101', quantity: 70, expiryOffsetDays: 19 },
          { batchId: 'IG-102', quantity: 140, expiryOffsetDays: 95 }
        ],
        consumptionHistory: buildConsumptionSeries({ baseRate: 4.0, seed: 1 })
      },
      {
        facilityId: 'FAC-2',
        medicineId: 'INS-GLR',
        batches: [{ batchId: 'IG-201', quantity: 10, expiryOffsetDays: 45 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 2.3, recentSurgeDays: 5, recentSurgeMultiplier: 1.25, seed: 2 })
      },
      {
        facilityId: 'FAC-3',
        medicineId: 'INS-GLR',
        batches: [{ batchId: 'IG-301', quantity: 55, expiryOffsetDays: 70 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 2.1, seed: 3 })
      },
      {
        facilityId: 'FAC-5',
        medicineId: 'INS-GLR',
        batches: [{ batchId: 'IG-501', quantity: 18, expiryOffsetDays: 60 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 3.1, trendPerDay: 0.03, seed: 4 })
      },

      // Amoxicillin 500mg
      {
        facilityId: 'FAC-1',
        medicineId: 'AMX-500',
        batches: [{ batchId: 'AX-101', quantity: 180, expiryOffsetDays: 85 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 9.0, seed: 5 })
      },
      {
        facilityId: 'FAC-2',
        medicineId: 'AMX-500',
        batches: [{ batchId: 'AX-201', quantity: 14, expiryOffsetDays: 65 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 3.6, recentSurgeDays: 6, recentSurgeMultiplier: 1.35, seed: 6 })
      },
      {
        facilityId: 'FAC-3',
        medicineId: 'AMX-500',
        batches: [
          { batchId: 'AX-301', quantity: 110, expiryOffsetDays: 15 },
          { batchId: 'AX-302', quantity: 130, expiryOffsetDays: 120 }
        ],
        consumptionHistory: buildConsumptionSeries({ baseRate: 4.5, seed: 7 })
      },
      {
        facilityId: 'FAC-4',
        medicineId: 'AMX-500',
        batches: [{ batchId: 'AX-401', quantity: 12, expiryOffsetDays: 50 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 3.2, trendPerDay: 0.04, seed: 8 })
      },
      {
        facilityId: 'FAC-5',
        medicineId: 'AMX-500',
        batches: [{ batchId: 'AX-501', quantity: 95, expiryOffsetDays: 90 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 4.8, seed: 9 })
      },

      // Ceftriaxone 1g IV
      {
        facilityId: 'FAC-1',
        medicineId: 'CEF-1G',
        batches: [
          { batchId: 'CF-101', quantity: 65, expiryOffsetDays: 14 },
          { batchId: 'CF-102', quantity: 125, expiryOffsetDays: 100 }
        ],
        consumptionHistory: buildConsumptionSeries({ baseRate: 4.1, seed: 10 })
      },
      {
        facilityId: 'FAC-3',
        medicineId: 'CEF-1G',
        batches: [{ batchId: 'CF-301', quantity: 42, expiryOffsetDays: 60 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 2.2, seed: 11 })
      },
      {
        facilityId: 'FAC-4',
        medicineId: 'CEF-1G',
        batches: [{ batchId: 'CF-401', quantity: 8, expiryOffsetDays: 40 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 2.4, recentSurgeDays: 4, recentSurgeMultiplier: 1.2, seed: 12 })
      },
      {
        facilityId: 'FAC-5',
        medicineId: 'CEF-1G',
        batches: [{ batchId: 'CF-501', quantity: 16, expiryOffsetDays: 55 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 4.2, trendPerDay: 0.03, seed: 13 })
      },

      // ORS
      {
        facilityId: 'FAC-1',
        medicineId: 'ORS-PK',
        batches: [{ batchId: 'OR-101', quantity: 220, expiryOffsetDays: 140 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 8.0, seed: 14 })
      },
      {
        facilityId: 'FAC-2',
        medicineId: 'ORS-PK',
        batches: [{ batchId: 'OR-201', quantity: 95, expiryOffsetDays: 120 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 4.2, seed: 15 })
      },
      {
        facilityId: 'FAC-4',
        medicineId: 'ORS-PK',
        batches: [{ batchId: 'OR-401', quantity: 18, expiryOffsetDays: 90 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 5.1, recentSurgeDays: 7, recentSurgeMultiplier: 1.4, seed: 16 })
      },

      // Oxytocin 10 IU (Cold-chain)
      {
        facilityId: 'FAC-1',
        medicineId: 'OXY-10',
        batches: [
          { batchId: 'OX-101', quantity: 55, expiryOffsetDays: 17 },
          { batchId: 'OX-102', quantity: 90, expiryOffsetDays: 88 }
        ],
        consumptionHistory: buildConsumptionSeries({ baseRate: 2.8, seed: 17 })
      },
      {
        facilityId: 'FAC-3',
        medicineId: 'OXY-10',
        batches: [{ batchId: 'OX-301', quantity: 40, expiryOffsetDays: 75 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 1.8, seed: 18 })
      },
      {
        facilityId: 'FAC-5',
        medicineId: 'OXY-10',
        batches: [{ batchId: 'OX-501', quantity: 9, expiryOffsetDays: 45 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 3.1, recentSurgeDays: 5, recentSurgeMultiplier: 1.25, seed: 19 })
      },

      // Epinephrine
      {
        facilityId: 'FAC-1',
        medicineId: 'EPI-1',
        batches: [{ batchId: 'EP-101', quantity: 60, expiryOffsetDays: 110 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 1.8, seed: 20 })
      },
      {
        facilityId: 'FAC-2',
        medicineId: 'EPI-1',
        batches: [{ batchId: 'EP-201', quantity: 5, expiryOffsetDays: 50 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 1.25, seed: 21 })
      },
      {
        facilityId: 'FAC-5',
        medicineId: 'EPI-1',
        batches: [{ batchId: 'EP-501', quantity: 35, expiryOffsetDays: 90 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 1.5, seed: 22 })
      },

      // Paracetamol IV
      {
        facilityId: 'FAC-1',
        medicineId: 'PCM-IV',
        batches: [{ batchId: 'PC-101', quantity: 140, expiryOffsetDays: 130 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 6.5, seed: 23 })
      },
      {
        facilityId: 'FAC-3',
        medicineId: 'PCM-IV',
        batches: [{ batchId: 'PC-301', quantity: 75, expiryOffsetDays: 115 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 3.4, seed: 24 })
      },
      {
        facilityId: 'FAC-4',
        medicineId: 'PCM-IV',
        batches: [{ batchId: 'PC-401', quantity: 30, expiryOffsetDays: 80 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 2.5, seed: 25 })
      },

      // Salbutamol Inhaler
      {
        facilityId: 'FAC-2',
        medicineId: 'SAL-INH',
        batches: [{ batchId: 'SL-201', quantity: 11, expiryOffsetDays: 60 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 2.8, recentSurgeDays: 5, recentSurgeMultiplier: 1.3, seed: 26 })
      },
      {
        facilityId: 'FAC-3',
        medicineId: 'SAL-INH',
        batches: [
          { batchId: 'SL-301', quantity: 50, expiryOffsetDays: 20 },
          { batchId: 'SL-302', quantity: 70, expiryOffsetDays: 120 }
        ],
        consumptionHistory: buildConsumptionSeries({ baseRate: 2.0, seed: 27 })
      },
      {
        facilityId: 'FAC-5',
        medicineId: 'SAL-INH',
        batches: [{ batchId: 'SL-501', quantity: 45, expiryOffsetDays: 95 }],
        consumptionHistory: buildConsumptionSeries({ baseRate: 2.2, seed: 28 })
      }
    ]
  }
};

function createScenarioState(scenarioId = 'triad') {
  const template = SCENARIO_DEFINITIONS[scenarioId] || SCENARIO_DEFINITIONS.triad;
  const state = cloneDeep(template);
  // Materialize expiryDate strings on every batch
  for (const record of state.inventory) {
    record.batches = record.batches.map((b) => ({
      ...b,
      expiryDate: addDays(state.baseDate, b.expiryOffsetDays)
    }));
  }
  state.transfers = [];
  state.purchaseOrders = [];
  state.auditLog = [
    {
      id: 'LOG-0',
      timestamp: `${state.baseDate}T08:00:00Z`,
      day: 0,
      type: 'SYSTEM_INIT',
      message: `Initialized "${state.name}" with ${state.facilities.length} facilities and ${state.medicines.length} tracked essential medicines.`
    }
  ];
  return state;
}

function listScenarioMeta() {
  return Object.values(SCENARIO_DEFINITIONS).map((s) => ({
    id: s.id,
    name: s.name,
    description: s.description,
    facilityCount: s.facilities.length,
    medicineCount: s.medicines.length
  }));
}

module.exports = {
  SCENARIO_DEFINITIONS,
  createScenarioState,
  listScenarioMeta,
  addDays
};
