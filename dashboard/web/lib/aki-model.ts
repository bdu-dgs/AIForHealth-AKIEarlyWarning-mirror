/**
 * The locked AKI model, run in the browser: the LightGBM heads of run aki_ml_v1_28e0b1fb83 (lightgbm__no_dc,
 * exported by scripts/export_web_model.py) and a port of the batch-independent feature engine
 * (src/aki_ml/features.py compute_features with feature_windows.WindowIndex, engine patient_window_v2) and of the
 * dashboard input assembly (src/aki_ml/scoring.py build_inputs, coverage). tests/aki-model.test.ts checks that it
 * reproduces every risk the Python model worker recorded for the synthetic demo patients.
 */

// ------------------------------------------------------------------------------------------------ model file
type Tree = { feature: number[]; threshold: number[]; default_left: number[]; missing: number[]; left: number[]; right: number[]; leaf: number[]; root: number };
type EngineSettings = {
  lab_result_delay_hours: number;
  lab_lookback_days: number;
  urine_windows_hours: number[];
  infusion_windows_hours: number[];
  bolus_windows_hours: number[];
  ventilation_window_hours: number;
  labs: string[] | Record<string, unknown>;
  infusions: Record<string, unknown>;
  boluses: Record<string, unknown>;
  prescriptions: Record<string, unknown>;
  rel_window_days: number;
  coverage: { prior_creatinine_lookback_days: number; require_prior_heart_rate: boolean };
};
export type ModelFile = {
  model_id: string;
  model_version: string;
  pipeline_sha256: string;
  feature_engine: string;
  features: string[];
  heads: Record<string, { trees: Tree[]; platt: { slope: number; intercept: number; eps: number } }>;
  engine: EngineSettings;
  policy: {
    policy_version: string;
    alert_horizon_h: number;
    threshold: { value: number; comparison: string; locked: boolean } & Record<string, unknown>;
    monitoring_hours: number[];
    alert_policy: { confirm_horizon_h?: number; confirm_ratio?: number; early_hours?: number | null; early_delta?: number };
  };
};

const f32 = Math.fround;
const names = (x: string[] | Record<string, unknown>) => (Array.isArray(x) ? x : Object.keys(x));

function treeValue(t: Tree, x: Float32Array) {
  let node = t.root;
  while (node >= 0) {
    let v = x[t.feature[node]];
    const missing = t.missing[node]; // 0 None, 1 Zero, 2 NaN (LightGBM NumericalDecision)
    if (Number.isNaN(v) && missing !== 2) v = 0;
    if ((missing === 1 && Math.abs(v) <= 1e-35) || (missing === 2 && Number.isNaN(v))) node = t.default_left[node] ? t.left[node] : t.right[node];
    else node = v <= t.threshold[node] ? t.left[node] : t.right[node];
  }
  return t.leaf[-node - 1];
}

/** Platt-calibrated risk of one head for one feature row (float32 steps as in models.py). */
export function headRisk(m: ModelFile, horizon: number, x: Float32Array) {
  const head = m.heads[String(horizon)];
  let s = 0;
  for (const t of head.trees) s += treeValue(t, x);
  const raw = f32(1 / (1 + Math.exp(-s)));
  const { slope, intercept, eps } = head.platt;
  const p = Math.min(1 - eps, Math.max(eps, raw));
  return f32(1 / (1 + Math.exp(-(slope * Math.log(p / (1 - p)) + intercept))));
}

// ------------------------------------------------------------------------------------------------ window index
type Ev = { concept: string; value: number; t: number; order: number };

/** One stay's events of one series, sorted by (time, input order); windows (t - W, t]. Port of WindowIndex. */
class WindowIndex {
  t: Float64Array;
  v: Float64Array;
  constructor(events: { t: number; value: number; order: number }[]) {
    const keep = events.filter((e) => Number.isFinite(e.t) && Number.isFinite(e.value)).sort((a, b) => a.t - b.t || a.order - b.order);
    this.t = Float64Array.from(keep, (e) => e.t);
    this.v = Float64Array.from(keep, (e) => e.value);
  }
  private search(x: number, right: boolean) {
    let lo = 0, hi = this.t.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (right ? this.t[mid] <= x : this.t[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  bounds(qt: number, window: number | null = null, since: number | null = null): [number, number] {
    const hi = this.search(qt, true);
    const lo = since !== null ? this.search(since, false) : window === null ? 0 : this.search(qt - window, true);
    return [lo, Math.max(lo, hi)];
  }
  count(a: number, b: number) { return b - a; }
  sum(a: number, b: number) { return pairwiseSum(this.v, a, b); }
  mean(a: number, b: number) { return b > a ? pairwiseSum(this.v, a, b) / (b - a) : NaN; }
  std(a: number, b: number) {
    if (b - a < 2) return NaN;
    const c = Array.from(this.v.subarray(a, b), (x) => x - this.v[a]);
    const m = pairwiseSum(c, 0, c.length) / c.length;
    let ss = 0;
    for (const x of c) ss += (x - m) * (x - m);
    return Math.sqrt(ss / (b - a - 1));
  }
  slope(a: number, b: number, minSpan = 1) {
    if (b - a < 2 || this.t[b - 1] - this.t[a] < minSpan) return NaN;
    const ts = Array.from(this.t.subarray(a, b), (x) => x - this.t[a]);
    const vs = Array.from(this.v.subarray(a, b), (x) => x - this.v[a]);
    const mt = pairwiseSum(ts, 0, ts.length) / ts.length, mv = pairwiseSum(vs, 0, vs.length) / vs.length;
    let den = 0, num = 0;
    for (let i = 0; i < ts.length; i++) {
      den += (ts[i] - mt) * (ts[i] - mt);
      num += (ts[i] - mt) * (vs[i] - mv);
    }
    return (b - a) * den > 1e-9 ? num / den : NaN;
  }
  min(a: number, b: number) { let m = Infinity; for (let i = a; i < b; i++) m = Math.min(m, this.v[i]); return b > a ? m : NaN; }
  max(a: number, b: number) { let m = -Infinity; for (let i = a; i < b; i++) m = Math.max(m, this.v[i]); return b > a ? m : NaN; }
  last(qt: number, back = 1): [number, number] {
    const [lo, hi] = this.bounds(qt);
    const pos = hi - back;
    return pos >= lo ? [this.v[pos], this.t[pos]] : [NaN, NaN];
  }
}
/** numpy's pairwise summation (blocks of 8, unrolled), so means match to the last bit. */
function pairwiseSum(v: ArrayLike<number>, a: number, b: number): number {
  const n = b - a;
  if (n < 8) {
    let s = 0;
    for (let i = a; i < b; i++) s += v[i];
    return s;
  }
  if (n <= 128) {
    const r = [v[a], v[a + 1], v[a + 2], v[a + 3], v[a + 4], v[a + 5], v[a + 6], v[a + 7]];
    let i = a + 8;
    for (; i < b - (n % 8); i += 8) for (let k = 0; k < 8; k++) r[k] += v[i + k];
    let s = (r[0] + r[1]) + (r[2] + r[3]) + ((r[4] + r[5]) + (r[6] + r[7]));
    for (; i < b; i++) s += v[i];
    return s;
  }
  let half = Math.floor(n / 2);
  half -= half % 8;
  return pairwiseSum(v, a, a + half) + pairwiseSum(v, a + half, b);
}
/** numpy round(x, 2): scale, round half to even, unscale. */
function round2(x: number) {
  const y = x * 100;
  const r = Math.round(y);
  return (Math.abs(y % 1) === 0.5 ? (r % 2 === 0 ? r : r - 1) : r) / 100;
}

// ------------------------------------------------------------------------------------------------ inputs
export type Obs = { metric: string; value: number; measured_at: string };
const STATIC_BASE = ['age_years', 'age_over_89', 'gender_male', 'pre_icu_hours', 'baseline_cr_admission', 'baseline_cr_available',
  'admission_type_urgent', 'admission_type_elective', 'admission_location_group_transfer', 'admission_location_group_referral',
  'first_careunit_sicu', 'first_careunit_csru', 'first_careunit_ccu', 'first_careunit_tsicu'];
const VITALS = ['heart_rate', 'sbp', 'dbp', 'mbp', 'resp_rate', 'temp_c', 'spo2'];
type Stat = [string, number | null];
const VITAL_STATS: Stat[] = [['last', null], ['hours_since_last', null], ['mean', 6], ['min', 6], ['max', 6], ['mean', 24], ['min', 24], ['max', 24], ['std', 24], ['slope', 24], ['count', 24]];
const LAB_STATS: Stat[] = [['last', null], ['hours_since_last', null], ['delta_prev', null], ['min', 48], ['max', 48]];
const CREATININE_STATS: Stat[] = [['last', null], ['hours_since_last', null], ['delta_prev', null], ['min', 48], ['max', 48], ['count', 48], ['slope', 48]];
const isStatic = (metric: string) => STATIC_BASE.includes(metric) || metric.endsWith('_dc');

/** Events (hours since ICU admission, time-sorted, stable) and the static inputs as of each query hour. */
function buildInputs(obs: Obs[], admit: number, hours: number[]) {
  const rows = obs.map((o, i) => ({ concept: o.metric, value: Number(o.value), t: (Date.parse(o.measured_at) - admit) / 3600000, order: i }));
  const stat = rows.filter((r) => isStatic(r.concept)).sort((a, b) => a.t - b.t);
  const statics = hours.map((h) => {
    const s: Record<string, number> = {};
    for (const c of STATIC_BASE)
      s[c] = c.startsWith('admission_type_') || c.startsWith('admission_location_group_') || c.startsWith('first_careunit_') ? 0 : NaN;
    for (const r of stat) if (h >= r.t && STATIC_BASE.includes(r.concept)) s[r.concept] = r.value;
    if (Number.isNaN(s.age_over_89) && !Number.isNaN(s.age_years)) s.age_over_89 = s.age_years > 89 ? 1 : 0;
    if (Number.isNaN(s.baseline_cr_available)) s.baseline_cr_available = Number.isNaN(s.baseline_cr_admission) ? 0 : 1;
    return s;
  });
  const svc = rows.filter((r) => r.concept === 'surgical_service').sort((a, b) => a.t - b.t);
  const surgical = hours.map((h) => {
    let v = 0;
    for (const r of svc) if (r.t <= h) v = r.value;
    return v;
  });
  const ev = rows.filter((r) => !isStatic(r.concept) && r.concept !== 'surgical_service').sort((a, b) => a.t - b.t || a.order - b.order)
    .map((r, i) => ({ ...r, order: i }));
  return { ev, statics, surgical };
}

/** Notebook 01 coverage: a creatinine usable in the prior 7 days and an ICU heart rate before the hour. */
function covered(ev: Ev[], h: number, e: EngineSettings) {
  const delay = e.lab_result_delay_hours, back = 24 * e.coverage.prior_creatinine_lookback_days;
  const cr = ev.some((x) => x.concept === 'creatinine' && x.t + delay >= h - back && x.t + delay <= h);
  const hr = ev.some((x) => x.concept === 'heart_rate' && x.t > 0 && x.t <= h);
  return cr && (hr || !e.coverage.require_prior_heart_rate);
}

// ------------------------------------------------------------------------------------------------ features
/** The model's 246 inputs at ICU hour qt (float32, model order). Port of compute_features (patient_window_v2). */
export function features(m: ModelFile, ev: Ev[], s: Record<string, number>, surgical: number, qt: number): Float32Array {
  const e = m.engine;
  const F: Record<string, number> = { hours_since_icu: qt };
  const of = (concepts: string[], minT = -Infinity) => ev.filter((x) => concepts.includes(x.concept) && x.t > minT);
  const idx = (events: { t: number; value: number; order: number }[]) => new WindowIndex(events);
  const stats = (w: WindowIndex, prefix: string, list: Stat[]) => {
    for (const [stat, win] of list) {
      if (stat === 'last') F[prefix + '_last'] = w.last(qt)[0];
      else if (stat === 'hours_since_last') F[prefix + '_hours_since_last'] = qt - w.last(qt)[1];
      else if (stat === 'delta_prev') F[prefix + '_delta_prev'] = w.last(qt)[0] - w.last(qt, 2)[0];
      else {
        const [a, b] = w.bounds(qt, win);
        F[`${prefix}_${stat}_${win}h`] = (w as unknown as Record<string, (a: number, b: number) => number>)[stat](a, b);
      }
    }
  };
  const anyIn = (events: { t: number }[], window: number | null = null) => {
    const [a, b] = idx(events.map((x, i) => ({ t: x.t, value: 1, order: i }))).bounds(qt, window);
    return b > a ? 1 : 0;
  };

  for (const v of VITALS) stats(idx(of([v])), v, VITAL_STATS);
  stats(idx(of(['glucose_poc'])), 'glucose_poc', [['last', null], ['hours_since_last', null], ['min', 24], ['max', 24]]);
  stats(idx(of(['fio2'])), 'fio2', [['last', null], ['max', 24]]);
  F.arterial_line_24h = 0; // needs the source item id, which dashboard observations do not carry (as in scoring.py)

  // Glasgow coma scale: one row per time with the max of each component.
  const gcsRows = new Map<number, Record<string, number>>();
  for (const x of of(['gcs_eye', 'gcs_verbal', 'gcs_motor', 'gcs_verbal_ett'])) {
    const r = gcsRows.get(x.t) ?? {};
    r[x.concept] = r[x.concept] === undefined ? x.value : Math.max(r[x.concept], x.value);
    gcsRows.set(x.t, r);
  }
  const gw = [...gcsRows.entries()].sort((a, b) => a[0] - b[0]).map(([t, r], i) => ({ t, order: i, eye: r.gcs_eye ?? NaN, verbal: r.gcs_verbal ?? NaN, motor: r.gcs_motor ?? NaN, ett: r.gcs_verbal_ett === 1 }));
  const total = gw.map((g) => ({ t: g.t, order: g.order, value: g.eye + g.motor + (g.ett ? 1 : g.verbal) }));
  stats(idx(total), 'gcs_total', [['last', null], ['min', 24]]);
  stats(idx(gw.map((g) => ({ t: g.t, order: g.order, value: g.eye }))), 'gcs_eye', [['last', null]]);
  stats(idx(gw.map((g) => ({ t: g.t, order: g.order, value: g.motor }))), 'gcs_motor', [['last', null]]);
  stats(idx(gw.filter((g) => !g.ett).map((g) => ({ t: g.t, order: g.order, value: g.verbal }))), 'gcs_verbal', [['last', null]]);
  F.gcs_verbal_intubated_24h = anyIn(gw.filter((g) => g.ett), 24);

  const weight = idx(of(['weight_admit_kg', 'weight_daily_kg', 'weight_order_kg'])).last(qt)[0];
  const height = idx(of(['height_cm'])).last(qt)[0];
  F.weight_kg = weight;
  F.height_cm = height;
  F.bmi = weight / (height / 100) ** 2;

  // Urine: after admission, one value per time (the largest of duplicates), then summed per time.
  const urineByT = new Map<number, number>();
  for (const x of of(['urine_output'], 0)) urineByT.set(x.t, Math.max(urineByT.get(x.t) ?? -Infinity, x.value));
  const u = idx([...urineByT.entries()].sort((a, b) => a[0] - b[0]).map(([t, value], i) => ({ t, value, order: i })));
  const uoSum: Record<number, number> = {};
  for (const w of e.urine_windows_hours) {
    const [a, b] = u.bounds(qt, w);
    uoSum[w] = b > a ? u.sum(a, b) : NaN;
    F[`urine_ml_${w}h`] = uoSum[w];
  }
  for (const w of [6, 24]) F[`urine_ml_kg_h_${w}h`] = uoSum[w] / Math.min(w, qt) / weight;
  F.urine_hours_since_last = qt - u.last(qt)[1];
  {
    const [a, b] = u.bounds(qt, null, 0);
    F.urine_ml_since_icu = b > a ? u.sum(a, b) : NaN;
  }
  F.gu_irrigation = anyIn(of(['gu_irrigant']));

  const fluid = idx(of(['fluid_in_ml'], 0));
  const [fa, fb] = fluid.bounds(qt, 24);
  const fin24 = fluid.sum(fa, fb);
  F.fluid_in_ml_24h = fin24;
  {
    const [a, b] = fluid.bounds(qt, null, 0);
    F.fluid_in_ml_since_icu = fluid.sum(a, b);
  }
  F.fluid_balance_ml_24h = fin24 - uoSum[24];
  const exposures: [string, number[]][] = [
    ...Object.keys(e.infusions).map((c): [string, number[]] => [c, e.infusion_windows_hours]),
    ...Object.keys(e.boluses).map((c): [string, number[]] => [c, e.bolus_windows_hours]),
    ['mech_vent', [e.ventilation_window_hours]],
  ];
  for (const [c, windows] of exposures) {
    const w = idx(of([c]));
    for (const win of windows) {
      const [a, b] = w.bounds(qt, win);
      F[`${c}_${win}h`] = b > a ? 1 : 0;
    }
  }

  // Labs: mean of duplicates at one time, usable after the reporting delay.
  const delay = e.lab_result_delay_hours;
  for (const lab of names(e.labs).filter((c) => c !== 'creatinine')) {
    const byT = new Map<number, number[]>();
    for (const x of of([lab])) byT.set(x.t, [...(byT.get(x.t) ?? []), x.value]);
    const rows = [...byT.entries()].sort((a, b) => a[0] - b[0]).map(([t, v], i) => ({ t: t + delay, value: pairwiseSum(v, 0, v.length) / v.length, order: i }));
    stats(idx(rows), lab, LAB_STATS);
  }
  const crByT = new Map<number, number[]>();
  for (const x of of(['creatinine'])) crByT.set(x.t, [...(crByT.get(x.t) ?? []), round2(x.value)]);
  const crRows = [...crByT.entries()].sort((a, b) => a[0] - b[0]).filter(([t]) => t >= -24 * e.lab_lookback_days)
    .map(([t, v], i) => ({ t: t + delay, value: pairwiseSum(v, 0, v.length) / v.length, order: i }));
  const cr = idx(crRows);
  stats(cr, 'creatinine', CREATININE_STATS);
  {
    const [a, b] = cr.bounds(qt, 24 * e.rel_window_days);
    F.creatinine_min_7d = cr.min(a, b);
  }
  const crLast = f32(F.creatinine_last);
  F.creatinine_rise_from_48h_min = crLast - f32(F.creatinine_min_48h);
  F.creatinine_ratio_to_7d_min = crLast / F.creatinine_min_7d;
  F.creatinine_ratio_to_baseline = crLast / s.baseline_cr_admission;
  F.bun_creatinine_ratio = f32(F.bun_last) / crLast;

  F.surgical_service = Number.isNaN(surgical) ? 0 : surgical;
  // Prescriptions: the value is the duration in hours; the order counts on every day it covers.
  const rx: { concept: string; t: number }[] = [];
  for (const x of ev.filter((x) => x.concept.startsWith('rx_'))) {
    const days = Math.floor(Math.max(0, x.value / 24)) + 1;
    for (let k = 0; k < days; k++) rx.push({ concept: x.concept, t: x.t + 24 * k });
  }
  for (const c of Object.keys(e.prescriptions)) F[`rx_${c}_24h`] = anyIn(rx.filter((x) => x.concept === 'rx_' + c), 24);
  for (const c of STATIC_BASE) F[c] = s[c];

  const x = new Float32Array(m.features.length);
  m.features.forEach((name, j) => {
    if (!(name in F)) throw new Error('Feature engine does not produce ' + name);
    x[j] = F[name];
  });
  return x;
}

// ------------------------------------------------------------------------------------------------ scoring
export type Scored = { hour: number; risks: Record<number, number> };

/** Risks for every horizon at the scorable ICU hours (1-72, coverage rule) of one patient's visible observations. */
export function scoreHours(m: ModelFile, obs: Obs[], admittedAt: string, hours: number[]): Scored[] {
  const admit = Date.parse(admittedAt);
  const qs = hours.filter((h) => h >= 1 && h <= 72);
  const { ev, statics, surgical } = buildInputs(obs, admit, qs);
  const out: Scored[] = [];
  qs.forEach((h, i) => {
    if (!covered(ev, h, m.engine)) return;
    const x = features(m, ev, statics[i], surgical[i], h);
    const risks: Record<number, number> = {};
    for (const horizon of Object.keys(m.heads).map(Number)) risks[horizon] = headRisk(m, horizon, x);
    out.push({ hour: h, risks });
  });
  return out;
}

/** The policy-v3 threshold object for an alert-horizon prediction (scoring.py threshold_for). */
export function thresholdFor(m: ModelFile, risks: Record<number, number>, hour: number) {
  const t: Record<string, unknown> & { value: number } = { ...m.policy.threshold };
  const rule = m.policy.alert_policy;
  if (rule.confirm_horizon_h)
    t.confirmation = { horizon_h: rule.confirm_horizon_h, value: round6(rule.confirm_ratio! * t.value), risk: round6(risks[rule.confirm_horizon_h]) };
  if (rule.early_hours && hour <= rule.early_hours) t.value = round6(t.value + rule.early_delta!);
  return t;
}
export const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

let loading: Promise<ModelFile> | null = null;
/** The model file of the static site (public/model/aki_model.json). */
export function loadModel(url = '/model/aki_model.json') {
  loading ??= fetch(url).then((r) => {
    if (!r.ok) throw new Error('The model file could not be loaded');
    return r.json() as Promise<ModelFile>;
  });
  return loading;
}
