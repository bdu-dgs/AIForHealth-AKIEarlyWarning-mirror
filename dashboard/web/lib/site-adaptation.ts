/**
 * Automatic adaptation of the alerting layer to a new record system (docs/FINAL-ANALYSES.md Part 3), run in the
 * browser.
 *
 * Step 1, recalibration: refit Platt scaling on local patients, per horizon (24 h and 12 h, the two horizons the alert
 * rule reads): p_new = sigmoid(a + b * logit(p_old)).
 * Step 2, threshold certification: Learn-then-Test fixed-sequence testing with a patient-clustered one-sided z-test
 * of the false-alert rate (ratio estimator, delta method), thresholds from strict to loose; keep the most sensitive
 * threshold whose false-alert rate is certified to stay within the unit's budget with confidence 1 - delta.
 * Both are ports of src/aki_report/budget.py (p_value, ltt_single, Counts) and the alert engine of
 * src/aki_eval/policies.py and src/aki_ml/alerts.py for alert policy v3's rule shape: warn when the 24 h risk >= t and
 * the 12 h risk >= t / 2, at most one alert per 12 h (cooldown); an alert is false when its eligible 24 h label is
 * negative, true when AKI begins within the next 24 h.
 *
 * The public demo cannot hold MIMIC patients, so the patients of each record system are simulated (simulate()):
 * the same patients' biology, with the new system's charting shifting the model's raw scores. tests/site-adaptation
 * .test.ts checks the port against values computed with the Python study code.
 */

export const GRID: number[] = Array.from({ length: 117 }, (_, j) => Math.round((0.02 + 0.005 * j) * 1000) / 1000);
export const POLICY_V3_THRESHOLD = 0.21;
const COOLDOWN_H = 12;
const HORIZON_H = 24;
const MONITOR_LAST_H = 72;

// ------------------------------------------------------------------------------------------------ cohort
/** Hourly rows of monitored ICU patients, grouped by patient (rows start[i]..start[i+1]-1). */
export type Cohort = {
  ids: string[];
  start: Int32Array;
  hour: Float64Array;
  r24: Float64Array; // 24 h risk as currently calibrated
  r12: Float64Array; // 12 h risk as currently calibrated
  label24: Int8Array; // 1 AKI within 24 h, 0 none, -1 not eligible (left the ICU before the horizon ended)
  label12: Int8Array;
  toOnset: Float64Array; // hours from the row to AKI onset; NaN without AKI
  onset: Float64Array; // per patient: ICU hour of AKI onset (NaN without AKI)
  end: Float64Array; // per patient: ICU discharge hour
};

export type Calibration = { a: number; b: number };
export type SystemId = 'carevue' | 'metavision';
export const SYSTEM_LABEL: Record<SystemId, string> = {
  carevue: 'CareVue (2001-2008)',
  metavision: 'MetaVision (2008-2012)',
};

const clamp = (p: number) => Math.min(1 - 1e-6, Math.max(1e-6, p));
export const logit = (p: number) => Math.log(clamp(p) / (1 - clamp(p)));
export const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
export const recalibrate = (p: number, c: Calibration) => sigmoid(c.a + c.b * logit(p));

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gauss(u: () => number) {
  return Math.sqrt(-2 * Math.log(1 - u())) * Math.cos(2 * Math.PI * u());
}

/**
 * Raw model scores (logits) of the same patient as recorded by each system. The model was trained where its scores
 * are calibrated (`source`); on the other system the charting differences move the scores: CareVue's model reads
 * MetaVision patients too low (more AKI than predicted), MetaVision's model reads CareVue patients too high.
 */
export const SHIFT: Record<string, { a: number; b: number }> = {
  same: { a: 0, b: 1 },
  'carevue>metavision': { a: -0.25, b: 1 },
  'metavision>carevue': { a: 0.17, b: 1 },
};
/** Generator settings (chosen so that policy v3 behaves on the simulated patients roughly as on MIMIC test). */
export const SIM = { aki: -1.8, akiZ: 1.15, base: -2.45, z: 1, ramp: 1, rampH: 27, noise: 0.8, phi: 0.88 };

/** Simulated patients of `system` scored by a model trained on `trainedOn`, as raw logits in r24/r12. */
export function simulate(n: number, seed: number, trainedOn: SystemId, system: SystemId, prefix = 'SIM'): Cohort {
  const u = rng(seed);
  const shift = SHIFT[trainedOn === system ? 'same' : trainedOn + '>' + system];
  const ids: string[] = [];
  const start = new Int32Array(n + 1);
  const hour: number[] = [];
  const r24: number[] = [];
  const r12: number[] = [];
  const label24: number[] = [];
  const label12: number[] = [];
  const toOnset: number[] = [];
  const onsets = new Float64Array(n);
  const ends = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    ids.push(prefix + '-' + String(i + 1).padStart(5, '0'));
    start[i] = hour.length;
    const z = gauss(u);
    const end = Math.min(240, Math.max(8, Math.round(Math.exp(Math.log(52) + 0.65 * gauss(u)))));
    const onset = u() < sigmoid(SIM.aki + SIM.akiZ * z) ? 2 + u() * (Math.min(end, 90) - 2) : NaN;
    onsets[i] = onset;
    ends[i] = end;
    const last = Math.min(MONITOR_LAST_H, end - 1, Number.isNaN(onset) ? Infinity : Math.ceil(onset) - 1);
    let e = SIM.noise * gauss(u);
    for (let h = 1; h <= last; h++) {
      e = SIM.phi * e + Math.sqrt(1 - SIM.phi * SIM.phi) * SIM.noise * gauss(u);
      const ahead = onset - h;
      const ramp = ahead > 0 && ahead < SIM.rampH ? 1 - ahead / SIM.rampH : 0;
      const x24 = SIM.base + SIM.z * z + SIM.ramp * ramp + e;
      const x12 = x24 - 0.85 + 0.55 * ramp + 0.25 * gauss(u);
      hour.push(h);
      r24.push(shift.a + shift.b * x24);
      r12.push(shift.a + shift.b * x12);
      toOnset.push(Number.isNaN(onset) ? NaN : ahead);
      label24.push(ahead > 0 && ahead <= 24 ? 1 : end >= h + 24 ? 0 : -1);
      label12.push(ahead > 0 && ahead <= 12 ? 1 : end >= h + 12 ? 0 : -1);
    }
  }
  start[n] = hour.length;
  return {
    ids,
    start,
    hour: Float64Array.from(hour),
    r24: Float64Array.from(r24),
    r12: Float64Array.from(r12),
    label24: Int8Array.from(label24),
    label12: Int8Array.from(label12),
    toOnset: Float64Array.from(toOnset),
    onset: onsets,
    end: ends,
  };
}

/** Same rows with risks mapped through a calibration; `raw` means the risks are logits (simulated raw scores). */
export function calibrated(c: Cohort, c24: Calibration, c12: Calibration, raw = false): Cohort {
  const map = (v: Float64Array, k: Calibration) =>
    v.map((x) => sigmoid(k.a + k.b * (raw ? x : logit(x))));
  return { ...c, r24: map(c.r24, c24), r12: map(c.r12, c12) };
}

// ------------------------------------------------------------------------------------------------ step 1: Platt
/** Logistic regression of the label on x (unpenalised, Newton-Raphson). Rows with label -1 are skipped. */
export function fitPlatt(x: ArrayLike<number>, y: ArrayLike<number>): Calibration {
  let a = 0;
  let b = 1;
  for (let it = 0; it < 50; it++) {
    let g0 = 0, g1 = 0, h00 = 0, h01 = 0, h11 = 0;
    for (let i = 0; i < x.length; i++) {
      if (y[i] < 0) continue;
      const p = sigmoid(a + b * x[i]);
      const w = p * (1 - p);
      g0 += y[i] - p;
      g1 += (y[i] - p) * x[i];
      h00 += w;
      h01 += w * x[i];
      h11 += w * x[i] * x[i];
    }
    const det = h00 * h11 - h01 * h01;
    if (!(det > 0)) break;
    const da = (h11 * g0 - h01 * g1) / det;
    const db = (h00 * g1 - h01 * g0) / det;
    a += da;
    b += db;
    if (Math.abs(da) + Math.abs(db) < 1e-10) break;
  }
  return { a, b };
}

/** Local recalibration of the current risks (logit of the current risk is the Platt input). */
export function fitLocalCalibration(c: Cohort): { c24: Calibration; c12: Calibration } {
  return { c24: fitPlatt(c.r24.map(logit), c.label24), c12: fitPlatt(c.r12.map(logit), c.label12) };
}

/** Observed / expected AKI within 24 h over eligible rows (1 = calibrated, > 1 = risks too low). */
export function observedOverExpected(c: Cohort) {
  let o = 0, e = 0;
  for (let i = 0; i < c.r24.length; i++) {
    if (c.label24[i] < 0) continue;
    o += c.label24[i];
    e += c.r24[i];
  }
  return o / e;
}

/** Ten equal-size bins of the predicted 24 h risk: mean predicted and observed AKI rate. */
export function calibrationBins(c: Cohort, bins = 10) {
  const rows = Array.from(c.r24.keys()).filter((i) => c.label24[i] >= 0).sort((i, j) => c.r24[i] - c.r24[j]);
  const out: { predicted: number; observed: number }[] = [];
  for (let b = 0; b < bins; b++) {
    const part = rows.slice(Math.floor((b * rows.length) / bins), Math.floor(((b + 1) * rows.length) / bins));
    if (!part.length) continue;
    out.push({
      predicted: part.reduce((s, i) => s + c.r24[i], 0) / part.length,
      observed: part.reduce((s, i) => s + c.label24[i], 0) / part.length,
    });
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ alert engine
export type Metrics = {
  patients: number;
  akiEvents: number;
  patientDays: number;
  falseAlertsPerPatientDay: number;
  alertsPerPatientDay: number;
  detection: number;
  ppv: number;
  leadHours: number;
};

/** Replays the policy-v3-shaped rule (24 h risk >= t24, 12 h risk >= t12) for patient i; calls back per alert. */
function replay(c: Cohort, i: number, t24: number, t12: number, onAlert: (row: number) => void) {
  let lastAlert = -Infinity;
  for (let r = c.start[i]; r < c.start[i + 1]; r++) {
    if (c.r24[r] >= t24 && c.r12[r] >= t12 && c.hour[r] - lastAlert >= COOLDOWN_H) {
      lastAlert = c.hour[r];
      onAlert(r);
    }
  }
}

const isTrue = (c: Cohort, r: number) => c.toOnset[r] > 0 && c.toOnset[r] <= HORIZON_H;
const isFalse = (c: Cohort, r: number) => c.label24[r] === 0;

function patientIsEvent(c: Cohort, i: number) {
  for (let r = c.start[i]; r < c.start[i + 1]; r++) if (isTrue(c, r)) return true;
  return false;
}

/**
 * Alert metrics of threshold t (the 12 h confirmation threshold is t / 2). The 12 h threshold can be given
 * separately, to evaluate a recalibrated threshold on the original risk scale.
 */
export function evaluate(c: Cohort, t: number, t12 = 0.5 * t): Metrics {
  const n = c.ids.length;
  let alerts = 0, trues = 0, falses = 0, events = 0, detected = 0;
  const leads: number[] = [];
  for (let i = 0; i < n; i++) {
    const event = patientIsEvent(c, i);
    let lead = NaN;
    replay(c, i, t, t12, (r) => {
      alerts++;
      if (isTrue(c, r)) {
        trues++;
        if (!(lead >= c.toOnset[r])) lead = c.toOnset[r];
      } else if (isFalse(c, r)) falses++;
    });
    if (event) {
      events++;
      if (lead > 0) {
        detected++;
        leads.push(lead);
      }
    }
  }
  const days = c.hour.length / 24;
  leads.sort((x, y) => x - y);
  const mid = leads.length / 2;
  return {
    patients: n,
    akiEvents: events,
    patientDays: days,
    falseAlertsPerPatientDay: falses / days,
    alertsPerPatientDay: alerts / days,
    detection: events ? detected / events : NaN,
    ppv: trues + falses ? trues / (trues + falses) : NaN,
    leadHours: leads.length ? (leads[Math.floor(mid - 0.5)] + leads[Math.ceil(mid - 0.5)]) / 2 : NaN,
  };
}

/** Per-patient false alerts (F), monitored days (D) and AKI detection for every grid threshold. */
export type Counts = { F: Int32Array; D: Float64Array; detected: Uint8Array; event: Uint8Array; n: number };
export function counts(c: Cohort): Counts {
  const n = c.ids.length;
  const k = GRID.length;
  const F = new Int32Array(n * k);
  const detected = new Uint8Array(n * k);
  const D = new Float64Array(n);
  const event = new Uint8Array(n);
  // A row is high at threshold t when min(r24, 2 * r12) >= t; its outcome: 1 true, 0 false, -1 neither.
  const level = new Float64Array(c.hour.length);
  const kind = new Int8Array(c.hour.length);
  for (let r = 0; r < level.length; r++) {
    level[r] = Math.min(c.r24[r], 2 * c.r12[r]);
    kind[r] = isTrue(c, r) ? 1 : isFalse(c, r) ? 0 : -1;
  }
  for (let i = 0; i < n; i++) {
    const s = c.start[i], e = c.start[i + 1];
    D[i] = (e - s) / 24;
    let top = -1;
    for (let r = s; r < e; r++) {
      if (kind[r] === 1) event[i] = 1;
      if (level[r] > top) top = level[r];
    }
    for (let j = 0; j < k && GRID[j] <= top; j++) {
      const t = GRID[j];
      let last = -Infinity, f = 0, d = 0;
      for (let r = s; r < e; r++) {
        if (level[r] >= t && c.hour[r] - last >= COOLDOWN_H) {
          last = c.hour[r];
          if (kind[r] === 1) d = 1;
          else if (kind[r] === 0) f++;
        }
      }
      F[i * k + j] = f;
      detected[i * k + j] = d;
    }
  }
  return { F, D, detected, event, n };
}

// ------------------------------------------------------------------------------------------------ step 2: LTT
/** Standard normal CDF (erfc with Chebyshev fit, relative error < 1.2e-7). */
export function normCdf(x: number) {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.5 * z);
  const r =
    t *
    Math.exp(
      -z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 +
        t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))),
    );
  return x >= 0 ? 1 - r / 2 : r / 2;
}

/** One-sided p-value for H0: sum(wF) / sum(wD) > budget (patient-clustered ratio, delta method). */
export function pValue(F: ArrayLike<number>, D: ArrayLike<number>, w: ArrayLike<number>, budget: number) {
  let sw = 0, swF = 0, swD = 0;
  for (let i = 0; i < D.length; i++) {
    sw += w[i];
    swF += w[i] * F[i];
    swD += w[i] * D[i];
  }
  const r = swF / swD;
  let su = 0;
  for (let i = 0; i < D.length; i++) {
    const u = F[i] - r * D[i];
    su += w[i] * u * u;
  }
  const variance = su / sw / (swD / sw) ** 2 / sw;
  if (variance <= 0) return r <= budget ? 0 : 1;
  return 1 - normCdf((budget - r) / Math.sqrt(variance));
}

export type Test = { threshold: number; falseAlertsPerPatientDay: number; p: number; pass: boolean };

/** Fixed-sequence testing from the strictest threshold down; returns the most sensitive certified grid index. */
export function certify(C: Counts, budget: number, delta: number, w?: ArrayLike<number>) {
  const k = GRID.length;
  const weights = w ?? new Float64Array(C.n).fill(1);
  const tests: Test[] = [];
  const f = new Float64Array(C.n);
  let chosen: number | null = null;
  for (let j = k - 1; j >= 0; j--) {
    let swF = 0, swD = 0;
    for (let i = 0; i < C.n; i++) {
      f[i] = C.F[i * k + j];
      swF += weights[i] * f[i];
      swD += weights[i] * C.D[i];
    }
    const p = pValue(f, C.D, weights, budget);
    const pass = p <= delta;
    if (!w) tests.push({ threshold: GRID[j], falseAlertsPerPatientDay: swF / swD, p, pass });
    if (!pass) break;
    chosen = j;
  }
  return { index: chosen, tests };
}

/** A threshold on the recalibrated scale expressed on the original scale (the inverse of recalibrate). */
export const originalScale = (t: number, c: Calibration) => sigmoid((logit(t) - c.a) / c.b);

// ------------------------------------------------------------------------------------------------ the procedure
type Bin = { predicted: number; observed: number };

export type AdaptationCore = {
  local: { patients: number; patientHours: number; akiEvents: number; labelledHours: number };
  checkPatients: number;
  localCalibration: { c24: Calibration; c12: Calibration };
  oe: { localBefore: number; localAfter: number; laterBefore: number; laterAfter: number };
  bins: { before: Bin[]; after: Bin[] };
  tests: Test[];
  threshold: number | null;
  before: Metrics; // later patients of the new system, policy v3 unchanged
  after: Metrics | null; // later patients, recalibrated risks with the certified threshold
};

/**
 * Step 1 and step 2 on `local` (patients of the new system with their creatinine-derived labels), then a check on
 * `later` patients of the same system that took no part in the fit.
 */
export function adaptOn(local: Cohort, later: Cohort, budget: number, delta = 0.05): AdaptationCore {
  const cal = fitLocalCalibration(local); // step 1
  const localAfter = calibrated(local, cal.c24, cal.c12);
  const laterAfter = calibrated(later, cal.c24, cal.c12);
  const Clocal = counts(localAfter);
  const { index, tests } = certify(Clocal, budget, delta); // step 2
  const threshold = index === null ? null : GRID[index];
  let labelledHours = 0;
  for (const v of local.label24) if (v >= 0) labelledHours++;
  return {
    local: {
      patients: local.ids.length,
      patientHours: local.hour.length,
      akiEvents: Clocal.event.reduce((a, v) => a + v, 0),
      labelledHours,
    },
    checkPatients: later.ids.length,
    localCalibration: cal,
    oe: {
      localBefore: observedOverExpected(local),
      localAfter: observedOverExpected(localAfter),
      laterBefore: observedOverExpected(later),
      laterAfter: observedOverExpected(laterAfter),
    },
    bins: { before: calibrationBins(later), after: calibrationBins(laterAfter) },
    tests,
    threshold,
    before: evaluate(later, POLICY_V3_THRESHOLD),
    after: threshold === null ? null : evaluate(laterAfter, threshold),
  };
}

export type AdaptationInput = {
  trainedOn: SystemId;
  newSystem: SystemId;
  budget: number; // false alerts per patient-day
  localPatients: number; // sample collected on the new system before adapting
  delta?: number; // 0.05: the budget holds with 95% confidence
  seed?: number;
};
export type AdaptationResult = AdaptationCore & { input: Required<AdaptationInput>; oldSystemOE: number; seconds: number };

/** Default sample: its local drift is typical of the simulated population (other samples vary, as in the study). */
export const DEFAULT_SEED = 20261583;
const LATER = 10000;
const POPULATION = 20000;
const sources = new Map<string, { c24: Calibration; c12: Calibration }>();
/** The model's own calibration: Platt fitted on simulated patients of the system it was trained on. */
function source(trainedOn: SystemId, seed: number) {
  const key = trainedOn + seed;
  if (!sources.has(key)) {
    const train = simulate(10000, seed, trainedOn, trainedOn, 'TRAIN');
    sources.set(key, { c24: fitPlatt(train.r24, train.label24), c12: fitPlatt(train.r12, train.label12) });
  }
  const src = sources.get(key)!;
  return (c: Cohort) => calibrated(c, src.c24, src.c12, true);
}
const defaults = (input: AdaptationInput): Required<AdaptationInput> => ({ delta: 0.05, seed: DEFAULT_SEED, ...input });

/** What the site does after a switch, on simulated patients of the new system. */
export function adapt(input: AdaptationInput): AdaptationResult {
  const t0 = performance.now();
  const p = defaults(input);
  const onSource = source(p.trainedOn, p.seed);
  const local = onSource(simulate(p.localPatients, p.seed + 1, p.trainedOn, p.newSystem, 'LOCAL'));
  const later = onSource(simulate(LATER, p.seed + 2, p.trainedOn, p.newSystem, 'LATER'));
  const old = onSource(simulate(LATER, p.seed + 3, p.trainedOn, p.trainedOn, 'OLD'));
  const core = adaptOn(local, later, p.budget, p.delta);
  return { ...core, input: p, oldSystemOE: observedOverExpected(old), seconds: (performance.now() - t0) / 1000 };
}

export type Guarantee = { repeats: number; oldSystemThreshold: number; localAdaptation: number };

/**
 * Does the budget hold? Repeat the whole adaptation on fresh local samples and count how often the result stays
 * within budget on a large population of the new system; compare with certifying on old-system patients only.
 */
export function checkGuarantee(input: AdaptationInput, repeats = 40, progress: (done: number) => void = () => {}): Guarantee {
  const p = defaults(input);
  const onSource = source(p.trainedOn, p.seed);
  const population = onSource(simulate(POPULATION, p.seed + 7, p.trainedOn, p.newSystem, 'POP'));
  let localMet = 0, oldMet = 0;
  for (let k = 0; k < repeats; k++) {
    progress(k);
    const s = p.seed + 1000 + 2 * k;
    const loc = onSource(simulate(p.localPatients, s, p.trainedOn, p.newSystem, 'REPEAT'));
    const kc = fitLocalCalibration(loc);
    const j = certify(counts(calibrated(loc, kc.c24, kc.c12)), p.budget, p.delta).index;
    if (j !== null) {
      const t = GRID[j];
      const m = evaluate(population, originalScale(t, kc.c24), originalScale(0.5 * t, kc.c12));
      if (m.falseAlertsPerPatientDay <= p.budget) localMet++;
    }
    const old = onSource(simulate(p.localPatients, s + 1, p.trainedOn, p.trainedOn, 'REPEAT'));
    const jo = certify(counts(old), p.budget, p.delta).index;
    if (jo !== null && evaluate(population, GRID[jo]).falseAlertsPerPatientDay <= p.budget) oldMet++;
  }
  progress(repeats);
  return { repeats, oldSystemThreshold: oldMet / repeats, localAdaptation: localMet / repeats };
}

// ------------------------------------------------------------------------------------------------ local CSV
export const CSV_COLUMNS = ['patient_id', 'icu_hour', 'risk_24h', 'risk_12h', 'aki_onset_hour', 'icu_discharge_hour'];

/**
 * Hourly risks of a site's own patients, one row per patient and ICU hour (hours 1-72 before AKI onset), with the
 * AKI onset hour derived from creatinine (empty without AKI) and the ICU discharge hour; labels are derived here.
 */
export function parseLocalCsv(text: string): Cohort {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  const head = lines[0]?.split(',').map((h) => h.trim().toLowerCase()) ?? [];
  const col = CSV_COLUMNS.map((c) => head.indexOf(c));
  const missing = CSV_COLUMNS.filter((_, i) => col[i] < 0);
  if (missing.length) throw new Error('Missing column(s): ' + missing.join(', '));
  const byPatient = new Map<string, { hour: number; r24: number; r12: number; onset: number; end: number }[]>();
  for (let l = 1; l < lines.length; l++) {
    const v = lines[l].split(',').map((x) => x.trim());
    const num = (i: number) => (v[col[i]] === '' || v[col[i]] === undefined ? NaN : Number(v[col[i]]));
    const row = { hour: num(1), r24: num(2), r12: num(3), onset: num(4), end: num(5) };
    if (!v[col[0]] || !Number.isFinite(row.hour) || !(row.r24 >= 0 && row.r24 <= 1) || !(row.r12 >= 0 && row.r12 <= 1) || !Number.isFinite(row.end))
      throw new Error('Row ' + (l + 1) + ': needs patient_id, icu_hour, risks between 0 and 1, and icu_discharge_hour');
    if (!byPatient.has(v[col[0]])) byPatient.set(v[col[0]], []);
    byPatient.get(v[col[0]])!.push(row);
  }
  const ids: string[] = [];
  const start: number[] = [];
  const onsets: number[] = [], ends: number[] = [];
  const hour: number[] = [], r24: number[] = [], r12: number[] = [], label24: number[] = [], label12: number[] = [], toOnset: number[] = [];
  for (const [id, rows] of byPatient) {
    ids.push(id);
    start.push(hour.length);
    rows.sort((a, b) => a.hour - b.hour);
    onsets.push(rows[0].onset);
    ends.push(rows[0].end);
    for (const r of rows) {
      if (r.hour < 1 || r.hour > MONITOR_LAST_H || r.hour >= r.onset) continue;
      const ahead = r.onset - r.hour;
      hour.push(r.hour);
      r24.push(r.r24);
      r12.push(r.r12);
      toOnset.push(Number.isFinite(ahead) ? ahead : NaN);
      label24.push(ahead > 0 && ahead <= 24 ? 1 : r.end >= r.hour + 24 ? 0 : -1);
      label12.push(ahead > 0 && ahead <= 12 ? 1 : r.end >= r.hour + 12 ? 0 : -1);
    }
  }
  start.push(hour.length);
  if (ids.length < 100) throw new Error('At least 100 patients are needed; the file has ' + ids.length);
  return {
    ids,
    start: Int32Array.from(start),
    hour: Float64Array.from(hour),
    r24: Float64Array.from(r24),
    r12: Float64Array.from(r12),
    label24: Int8Array.from(label24),
    label12: Int8Array.from(label12),
    toOnset: Float64Array.from(toOnset),
    onset: Float64Array.from(onsets),
    end: Float64Array.from(ends),
  };
}

/** The patients whose position in the cohort passes `keep`. */
export function subset(c: Cohort, keep: (i: number) => boolean): Cohort {
  const chosen = c.ids.map((_, i) => i).filter(keep);
  const rows: number[] = [];
  const start = [0];
  for (const i of chosen) {
    for (let r = c.start[i]; r < c.start[i + 1]; r++) rows.push(r);
    start.push(rows.length);
  }
  const f = (v: Float64Array) => Float64Array.from(rows, (r) => v[r]);
  const g = (v: Int8Array) => Int8Array.from(rows, (r) => v[r]);
  return {
    ids: chosen.map((i) => c.ids[i]),
    start: Int32Array.from(start),
    hour: f(c.hour),
    r24: f(c.r24),
    r12: f(c.r12),
    label24: g(c.label24),
    label12: g(c.label12),
    toOnset: f(c.toOnset),
    onset: Float64Array.from(chosen, (i) => c.onset[i]),
    end: Float64Array.from(chosen, (i) => c.end[i]),
  };
}

/** A site's own file: adapt on two thirds of its patients, check on the other third. */
export function adaptCsv(text: string, budget: number, delta = 0.05): AdaptationCore {
  const all = parseLocalCsv(text);
  return adaptOn(subset(all, (i) => i % 3 !== 2), subset(all, (i) => i % 3 === 2), budget, delta);
}

/** Example file in the CSV format: simulated MetaVision patients scored by the CareVue model (no real data). */
export function exampleCsv(patients = 1500, seed = 4242) {
  const src = source('carevue', DEFAULT_SEED);
  const c = src(simulate(patients, seed, 'carevue', 'metavision', 'MV'));
  const out = [CSV_COLUMNS.join(',')];
  for (let i = 0; i < c.ids.length; i++) {
    const onset = Number.isFinite(c.onset[i]) ? c.onset[i].toFixed(1) : '';
    for (let r = c.start[i]; r < c.start[i + 1]; r++)
      out.push([c.ids[i], c.hour[r], c.r24[r].toFixed(4), c.r12[r].toFixed(4), onset, c.end[i]].join(','));
  }
  return out.join('\n') + '\n';
}
