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
 * The public demo cannot hold MIMIC patients or the model, so each record system gets its own synthetic patients
 * (generate()) and a small stand-in model is trained in the browser on the old system (trainStandIn()); the drift after
 * a switch comes from how the two synthetic datasets differ. The local website runs the same steps on real MIMIC-III
 * patients scored by the real model (adaptReal(), files from scripts/export_real_switch_data.py).
 * tests/site-adaptation.test.ts checks the port against values computed with the Python study code.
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

// ------------------------------------------------------------------------------------------------ synthetic systems
/**
 * Two synthetic record systems for the public demo (no MIMIC data). Patients share one biology; what differs is what
 * the study found differs between MIMIC-III's two ICU systems (docs/FINAL-ANALYSES.md 2.4.1): the patient mix, which
 * moves the baseline AKI risk without the model's inputs showing it (CareVue -> MetaVision under-prediction), and how
 * lab values are recorded (MetaVision -> CareVue over-prediction). Charting frequency also differs.
 */
export type SystemProfile = {
  surgical: number; // share of surgical (mostly cardiac) admissions: higher AKI risk, not a model input
  creatinineEvery: number; // hours between creatinine draws
  bunScale: number; // recorded BUN relative to the same patient's value in the other system
  stayMedian: number; // median ICU stay, hours
};
export const SYSTEMS: Record<SystemId, SystemProfile> = {
  carevue: { surgical: 0.3, creatinineEvery: 12, bunScale: 1.08, stayMedian: 54 },
  metavision: { surgical: 0.44, creatinineEvery: 8, bunScale: 1, stayMedian: 48 },
};
/** Shared biology (chosen so the stand-in model and policy v3 behave on the synthetic patients roughly as on MIMIC). */
export const BIOLOGY = {
  aki: -1.9, akiSeverity: 1.1, akiSurgical: 0.35, rampHours: 27, phi: 0.88,
  creatinineSeverity: 0.1, creatinineRamp: 0.15, bunSeverity: 0.4, bunRamp: 0.15,
  urineSeverity: 0.15, urineRamp: 0.35, urineNoise: 0.45, rampSpread: 0.8,
};

/** The four inputs the stand-in model reads, as charted at each hour. */
export const INPUTS = [
  { key: 'creatinine', label: 'Creatinine', unit: 'mg/dL' },
  { key: 'creatinineChange', label: 'Creatinine change, 24 h', unit: 'mg/dL' },
  { key: 'urineOutput', label: 'Urine output', unit: 'mL/kg/h' },
  { key: 'bun', label: 'BUN', unit: 'mg/dL' },
] as const;
export type InputKey = (typeof INPUTS)[number]['key'];
export type SyntheticData = Cohort & { inputs: Record<InputKey, Float64Array>; surgical: Uint8Array; system: SystemId };

/** Synthetic patients of one record system (hourly rows, ICU hours 1-72 before any AKI onset). */
export function generate(n: number, seed: number, system: SystemId, prefix = 'P'): SyntheticData {
  const S = SYSTEMS[system];
  const B = BIOLOGY;
  const u = rng(seed);
  const ids: string[] = [];
  const start = new Int32Array(n + 1);
  const hour: number[] = [], label24: number[] = [], label12: number[] = [], toOnset: number[] = [];
  const cr: number[] = [], dcr: number[] = [], uo: number[] = [], bun: number[] = [];
  const onsets = new Float64Array(n), ends = new Float64Array(n), surgical = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    ids.push(prefix + '-' + String(i + 1).padStart(5, '0'));
    start[i] = hour.length;
    const z = gauss(u); // severity
    surgical[i] = u() < S.surgical ? 1 : 0;
    const end = Math.min(240, Math.max(8, Math.round(Math.exp(Math.log(S.stayMedian) + 0.65 * gauss(u)))));
    const onset = u() < sigmoid(B.aki + B.akiSeverity * z + B.akiSurgical * surgical[i]) ? 2 + u() * (Math.min(end, 90) - 2) : NaN;
    onsets[i] = onset;
    ends[i] = end;
    const baseCr = Math.exp(Math.log(0.9) + 0.25 * gauss(u) + B.creatinineSeverity * z);
    const baseBun = Math.log(16) + B.bunSeverity * z + 0.2 * gauss(u);
    const amp = Math.exp(B.rampSpread * gauss(u) - (B.rampSpread * B.rampSpread) / 2); // how visible AKI is beforehand
    const last = Math.min(MONITOR_LAST_H, end - 1, Number.isNaN(onset) ? Infinity : Math.ceil(onset) - 1);
    const offset = Math.floor(u() * S.creatinineEvery);
    let e = 0.8 * gauss(u), crNow = NaN, bunNow = NaN, uoAvg = NaN;
    const history: number[] = [];
    for (let h = 1; h <= last; h++) {
      e = B.phi * e + Math.sqrt(1 - B.phi * B.phi) * 0.8 * gauss(u);
      const ahead = onset - h;
      const ramp = amp * (ahead > 0 && ahead < B.rampHours ? 1 - ahead / B.rampHours : 0);
      if (h === 1 || (h - offset) % S.creatinineEvery === 0) {
        crNow = baseCr * Math.exp(B.creatinineRamp * ramp + 0.05 * e) * (1 + 0.03 * gauss(u));
        bunNow = Math.exp(baseBun + B.bunRamp * ramp + 0.1 * e + 0.05 * gauss(u)) * S.bunScale;
      }
      history.push(crNow);
      const uoNow = Math.exp(Math.log(0.9) - B.urineSeverity * z - B.urineRamp * ramp - 0.25 * e + B.urineNoise * gauss(u));
      uoAvg = Number.isNaN(uoAvg) ? uoNow : 0.8 * uoAvg + 0.2 * uoNow;
      hour.push(h);
      cr.push(crNow);
      dcr.push(crNow - history[Math.max(0, history.length - 25)]);
      uo.push(uoAvg);
      bun.push(bunNow);
      toOnset.push(Number.isNaN(onset) ? NaN : ahead);
      label24.push(ahead > 0 && ahead <= 24 ? 1 : end >= h + 24 ? 0 : -1);
      label12.push(ahead > 0 && ahead <= 12 ? 1 : end >= h + 12 ? 0 : -1);
    }
  }
  start[n] = hour.length;
  const f = (a: number[]) => Float64Array.from(a);
  return {
    ids, start, hour: f(hour), r24: new Float64Array(hour.length), r12: new Float64Array(hour.length),
    label24: Int8Array.from(label24), label12: Int8Array.from(label12), toOnset: f(toOnset), onset: onsets, end: ends,
    inputs: { creatinine: f(cr), creatinineChange: f(dcr), urineOutput: f(uo), bun: f(bun) }, surgical, system,
  };
}

const design = (d: SyntheticData) => [
  d.inputs.creatinine.map(Math.log), d.inputs.creatinineChange, d.inputs.urineOutput.map(Math.log), d.inputs.bun.map(Math.log),
];

/** Unpenalised logistic regression (Newton-Raphson) of y (rows with -1 skipped) on columns X; w[0] is the intercept. */
export function fitLogistic(X: ArrayLike<number>[], y: ArrayLike<number>): number[] {
  const k = X.length + 1;
  const w = new Array<number>(k).fill(0);
  const x = new Float64Array(k);
  for (let it = 0; it < 30; it++) {
    const g = new Array<number>(k).fill(0);
    const H = Array.from({ length: k }, () => new Array<number>(k + 1).fill(0));
    for (let r = 0; r < y.length; r++) {
      if (y[r] < 0) continue;
      x[0] = 1;
      let s = w[0];
      for (let j = 1; j < k; j++) s += w[j] * (x[j] = X[j - 1][r]);
      const p = sigmoid(s), v = p * (1 - p);
      for (let a = 0; a < k; a++) {
        g[a] += (y[r] - p) * x[a];
        for (let b = 0; b <= a; b++) H[a][b] += v * x[a] * x[b];
      }
    }
    for (let a = 0; a < k; a++) {
      for (let b = a + 1; b < k; b++) H[a][b] = H[b][a];
      H[a][k] = g[a];
    }
    for (let c = 0; c < k; c++) { // Gauss-Jordan on [H | g]
      let piv = c;
      for (let r = c + 1; r < k; r++) if (Math.abs(H[r][c]) > Math.abs(H[piv][c])) piv = r;
      [H[c], H[piv]] = [H[piv], H[c]];
      for (let r = 0; r < k; r++) {
        if (r === c) continue;
        const m = H[r][c] / H[c][c];
        for (let q = c; q <= k; q++) H[r][q] -= m * H[c][q];
      }
    }
    let step = 0;
    for (let a = 0; a < k; a++) {
      const d = H[a][k] / H[a][a];
      w[a] += d;
      step += Math.abs(d);
    }
    if (!(step > 1e-9)) break;
  }
  return w;
}

/** Area under the ROC curve of the 24 h risk over eligible rows. */
export function auroc24(c: Cohort) {
  const rows = Array.from(c.r24.keys()).filter((i) => c.label24[i] >= 0).sort((i, j) => c.r24[i] - c.r24[j]);
  let pos = 0, neg = 0, ranks = 0;
  rows.forEach((i, r) => {
    if (c.label24[i] === 1) {
      pos++;
      ranks += r + 1;
    } else neg++;
  });
  return (ranks - (pos * (pos + 1)) / 2) / (pos * neg);
}

/**
 * A small stand-in for the real model (which cannot leave a credentialed computer): logistic regression on the four
 * charted inputs, one per horizon, trained in the browser on synthetic patients of one system.
 */
export type StandInModel = {
  trainedOn: SystemId;
  patients: number;
  w24: number[];
  w12: number[];
  auroc24: number; // on new patients of its own system
  oe: number; // actual / predicted AKI within 24 h on new patients of its own system
};
const TRAIN_PATIENTS = 8000;
const models = new Map<string, StandInModel>();
export function trainStandIn(system: SystemId, seed = DEFAULT_SEED): StandInModel {
  const key = system + seed;
  if (!models.has(key)) {
    const train = generate(TRAIN_PATIENTS, seed + 11, system, 'TRAIN');
    const X = design(train);
    const m: StandInModel = { trainedOn: system, patients: TRAIN_PATIENTS, w24: fitLogistic(X, train.label24), w12: fitLogistic(X, train.label12), auroc24: NaN, oe: NaN };
    const own = scoreWith(m, generate(LATER, seed + 12, system, 'OWN'));
    models.set(key, { ...m, auroc24: auroc24(own), oe: observedOverExpected(own) });
  }
  return models.get(key)!;
}
/** The data with the stand-in model's 24 h and 12 h risks filled in. */
export function scoreWith<T extends SyntheticData>(m: Pick<StandInModel, 'w24' | 'w12'>, d: T): T {
  const X = design(d);
  const risk = (w: number[]) =>
    d.hour.map((_, r) => {
      let s = w[0];
      for (let j = 0; j < X.length; j++) s += w[j + 1] * X[j][r];
      return sigmoid(s);
    });
  return { ...d, r24: risk(m.w24), r12: risk(m.w12) };
}

/** What a dataset looks like: sizes, AKI, patient mix and the typical recorded inputs. */
export type DatasetSummary = {
  system: SystemId;
  patients: number;
  patientHours: number;
  akiPatients: number;
  surgicalShare: number;
  creatinineEvery: number;
  medians: Record<InputKey, number>;
};
const median = (v: ArrayLike<number>) => {
  const s = Float64Array.from(v).sort();
  return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : NaN;
};
export function describe(d: SyntheticData): DatasetSummary {
  let aki = 0, surg = 0;
  for (let i = 0; i < d.ids.length; i++) {
    surg += d.surgical[i];
    for (let r = d.start[i]; r < d.start[i + 1]; r++) if (isTrue(d, r)) { aki++; break; }
  }
  return {
    system: d.system,
    patients: d.ids.length,
    patientHours: d.hour.length,
    akiPatients: aki,
    surgicalShare: surg / d.ids.length,
    creatinineEvery: SYSTEMS[d.system].creatinineEvery,
    medians: Object.fromEntries(INPUTS.map((x) => [x.key, median(d.inputs[x.key])])) as Record<InputKey, number>,
  };
}
export type SampleRow = { patient: string; hour: number; surgical: boolean } & Record<InputKey, number> & { aki24: number };
/** A few rows of one patient who develops AKI and one who does not, every 6 hours. */
export function sampleRows(d: SyntheticData): SampleRow[] {
  const pick = (want: boolean) => {
    for (let i = 0; i < d.ids.length; i++) if (!Number.isNaN(d.onset[i]) === want && d.start[i + 1] - d.start[i] >= 24) return i;
    return 0;
  };
  const rows: SampleRow[] = [];
  for (const i of [pick(true), pick(false)])
    for (let r = d.start[i]; r < d.start[i + 1]; r++)
      if ((d.hour[r] - 1) % 6 === 0 && rows.filter((x) => x.patient === d.ids[i]).length < 4)
        rows.push({
          patient: d.ids[i], hour: d.hour[r], surgical: d.surgical[i] === 1,
          ...(Object.fromEntries(INPUTS.map((x) => [x.key, d.inputs[x.key][r]])) as Record<InputKey, number>),
          aki24: d.label24[r],
        });
  return rows;
}
/** The dataset as a CSV (inputs, hidden patient mix, labels; plus the model's risks when scored). */
export function datasetCsv(d: SyntheticData, scored = false) {
  const head = ['patient_id', 'icu_hour', 'creatinine_mg_dl', 'creatinine_change_24h', 'urine_output_ml_kg_h', 'bun_mg_dl',
    'surgical_not_a_model_input', ...(scored ? ['risk_24h', 'risk_12h'] : []), 'aki_onset_hour', 'icu_discharge_hour'];
  const out = [head.join(',')];
  for (let i = 0; i < d.ids.length; i++) {
    const onset = Number.isFinite(d.onset[i]) ? d.onset[i].toFixed(1) : '';
    for (let r = d.start[i]; r < d.start[i + 1]; r++)
      out.push([d.ids[i], d.hour[r], d.inputs.creatinine[r].toFixed(2), d.inputs.creatinineChange[r].toFixed(2),
        d.inputs.urineOutput[r].toFixed(2), d.inputs.bun[r].toFixed(1), d.surgical[i],
        ...(scored ? [d.r24[r].toFixed(4), d.r12[r].toFixed(4)] : []), onset, d.end[i]].join(','));
  }
  return out.join('\n') + '\n';
}

/** Same rows with risks mapped through a calibration. */
export function calibrated(c: Cohort, c24: Calibration, c12: Calibration): Cohort {
  const map = (v: Float64Array, k: Calibration) => v.map((x) => sigmoid(k.a + k.b * logit(x)));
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
export type AdaptationResult = AdaptationCore & {
  input: Required<AdaptationInput>;
  model: StandInModel;
  oldSystemOE: number;
  seconds: number;
};

/** Default sample: its local drift is typical of the synthetic population (other samples vary, as in the study). */
export const DEFAULT_SEED = 20261583;
const LATER = 10000;
const POPULATION = 20000;
const defaults = (input: AdaptationInput): Required<AdaptationInput> => ({ delta: 0.05, seed: DEFAULT_SEED, ...input });

/** Both synthetic datasets as the page shows them before the switch. */
export function previewDatasets(seed = DEFAULT_SEED) {
  return (['carevue', 'metavision'] as const).map((s) => {
    const d = generate(2000, seed + 5, s, s === 'carevue' ? 'CV' : 'MV');
    return { summary: describe(d), sample: sampleRows(d) };
  });
}

/** What the site does after a switch: the stand-in model trained on the old system meets the new system's patients. */
export function adapt(input: AdaptationInput): AdaptationResult {
  const t0 = performance.now();
  const p = defaults(input);
  const model = trainStandIn(p.trainedOn, p.seed);
  const local = scoreWith(model, generate(p.localPatients, p.seed + 1, p.newSystem, 'LOCAL'));
  const later = scoreWith(model, generate(LATER, p.seed + 2, p.newSystem, 'LATER'));
  const core = adaptOn(local, later, p.budget, p.delta);
  return { ...core, input: p, model, oldSystemOE: model.oe, seconds: (performance.now() - t0) / 1000 };
}

export type Guarantee = { repeats: number; oldSystemThreshold: number; localAdaptation: number };

/**
 * Does the budget hold? Repeat the whole adaptation on fresh local samples and count how often the result stays
 * within budget on a large population of the new system; compare with certifying on old-system patients only.
 */
export function checkGuarantee(input: AdaptationInput, repeats = 40, progress: (done: number) => void = () => {}): Guarantee {
  const p = defaults(input);
  const model = trainStandIn(p.trainedOn, p.seed);
  const population = scoreWith(model, generate(POPULATION, p.seed + 7, p.newSystem, 'POP'));
  let localMet = 0, oldMet = 0;
  for (let k = 0; k < repeats; k++) {
    progress(k);
    const s = p.seed + 1000 + 2 * k;
    const loc = scoreWith(model, generate(p.localPatients, s, p.newSystem, 'REPEAT'));
    const kc = fitLocalCalibration(loc);
    const j = certify(counts(calibrated(loc, kc.c24, kc.c12)), p.budget, p.delta).index;
    if (j !== null) {
      const t = GRID[j];
      const m = evaluate(population, originalScale(t, kc.c24), originalScale(0.5 * t, kc.c12));
      if (m.falseAlertsPerPatientDay <= p.budget) localMet++;
    }
    const old = scoreWith(model, generate(p.localPatients, s + 1, p.trainedOn, 'REPEAT'));
    const jo = certify(counts(old), p.budget, p.delta).index;
    if (jo !== null && evaluate(population, GRID[jo]).falseAlertsPerPatientDay <= p.budget) oldMet++;
  }
  progress(repeats);
  return { repeats, oldSystemThreshold: oldMet / repeats, localAdaptation: localMet / repeats };
}

/**
 * Real data, on the local website only: the same steps on MIMIC-III patients scored by the real model trained on the
 * other system (files from scripts/export_real_switch_data.py, read through the local API). `local` is a sample of the
 * new system's validation patients, `later` its test patients. Only aggregate numbers leave this function.
 */
export function adaptReal(files: { local: string; later: string; old: string }, budget: number, localPatients: number, seed = DEFAULT_SEED, delta = 0.05) {
  const t0 = performance.now();
  const pool = parseLocalCsv(files.local);
  const later = parseLocalCsv(files.later);
  const old = parseLocalCsv(files.old);
  const keep = sampleIndex(pool.ids.length, Math.min(localPatients, pool.ids.length), seed);
  const local = subset(pool, (i) => keep.has(i));
  const core = adaptOn(local, later, budget, delta);
  return { ...core, poolPatients: pool.ids.length, oldSystemOE: observedOverExpected(old), oldAuroc24: auroc24(old), seconds: (performance.now() - t0) / 1000 };
}
/** The real-data guarantee: repeated local samples from the validation pool, each checked on the test patients. */
export function checkGuaranteeReal(files: { local: string; later: string; old: string }, budget: number, localPatients: number, repeats = 40, progress: (done: number) => void = () => {}, delta = 0.05): Guarantee {
  const pool = parseLocalCsv(files.local);
  const later = parseLocalCsv(files.later);
  const old = parseLocalCsv(files.old);
  let localMet = 0, oldMet = 0;
  for (let k = 0; k < repeats; k++) {
    progress(k);
    const s = DEFAULT_SEED + 1000 + 2 * k;
    const keep = sampleIndex(pool.ids.length, Math.min(localPatients, pool.ids.length), s);
    const loc = subset(pool, (i) => keep.has(i));
    const kc = fitLocalCalibration(loc);
    const j = certify(counts(calibrated(loc, kc.c24, kc.c12)), budget, delta).index;
    if (j !== null) {
      const t = GRID[j];
      if (evaluate(later, originalScale(t, kc.c24), originalScale(0.5 * t, kc.c12)).falseAlertsPerPatientDay <= budget) localMet++;
    }
    const keepOld = sampleIndex(old.ids.length, Math.min(localPatients, old.ids.length), s + 1);
    const jo = certify(counts(subset(old, (i) => keepOld.has(i))), budget, delta).index;
    if (jo !== null && evaluate(later, GRID[jo]).falseAlertsPerPatientDay <= budget) oldMet++;
  }
  progress(repeats);
  return { repeats, oldSystemThreshold: oldMet / repeats, localAdaptation: localMet / repeats };
}
/** k distinct positions out of n, drawn with a seed (partial Fisher-Yates). */
function sampleIndex(n: number, k: number, seed: number) {
  const u = rng(seed);
  const a = Array.from({ length: n }, (_, i) => i);
  for (let i = 0; i < k; i++) {
    const j = i + Math.floor(u() * (n - i));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return new Set(a.slice(0, k));
}

// ------------------------------------------------------------------------------------------------ local CSV
export const CSV_COLUMNS = ['patient_id', 'icu_hour', 'risk_24h', 'risk_12h', 'aki_onset_hour', 'icu_discharge_hour'];

/**
 * Hourly risks of a site's own patients, one row per patient and ICU hour (hours 1-72 before AKI onset), with the
 * AKI onset hour derived from creatinine (empty without AKI) and the ICU discharge hour; labels are derived here
 * unless the file brings its own `label_24h` and `label_12h` columns (1 AKI, 0 none, -1 not eligible), as the
 * local real-data export does (scripts/export_real_switch_data.py, the study's own labels).
 */
export function parseLocalCsv(text: string): Cohort {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  const head = lines[0]?.split(',').map((h) => h.trim().toLowerCase()) ?? [];
  const col = CSV_COLUMNS.map((c) => head.indexOf(c));
  const missing = CSV_COLUMNS.filter((_, i) => col[i] < 0);
  if (missing.length) throw new Error('Missing column(s): ' + missing.join(', '));
  const l24 = head.indexOf('label_24h');
  const l12 = head.indexOf('label_12h');
  const ownLabels = l24 >= 0 && l12 >= 0;
  const byPatient = new Map<string, { hour: number; r24: number; r12: number; onset: number; end: number; y24: number; y12: number }[]>();
  for (let l = 1; l < lines.length; l++) {
    const v = lines[l].split(',').map((x) => x.trim());
    const num = (i: number) => (v[col[i]] === '' || v[col[i]] === undefined ? NaN : Number(v[col[i]]));
    const row = { hour: num(1), r24: num(2), r12: num(3), onset: num(4), end: num(5),
      y24: ownLabels ? Number(v[l24]) : NaN, y12: ownLabels ? Number(v[l12]) : NaN };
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
      label24.push(ownLabels ? r.y24 : ahead > 0 && ahead <= 24 ? 1 : r.end >= r.hour + 24 ? 0 : -1);
      label12.push(ownLabels ? r.y12 : ahead > 0 && ahead <= 12 ? 1 : r.end >= r.hour + 12 ? 0 : -1);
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

/** Example site file: synthetic MetaVision patients scored by the stand-in model trained on CareVue (no real data). */
export function exampleCsv(patients = 1500, seed = 4242) {
  return datasetCsv(scoreWith(trainStandIn('carevue'), generate(patients, seed, 'metavision', 'MV')), true);
}
