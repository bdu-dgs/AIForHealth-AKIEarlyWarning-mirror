import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GRID,
  adapt,
  adaptCsv,
  certify,
  exampleCsv,
  fitLogistic,
  fitPlatt,
  originalScale,
  parseLocalCsv,
  pValue,
  recalibrate,
  trainStandIn,
  type Counts,
} from '../lib/site-adaptation.ts';

// Reference values computed with the Python study code (src/aki_report/budget.py p_value / ltt_single, and sklearn
// LogisticRegression(penalty=None)) on the same inputs.
test('the patient-clustered p-value matches budget.p_value', () => {
  const F = [0, 1, 0, 2, 0, 0, 3, 1, 0, 0];
  const D = [1.5, 2, 0.5, 3, 1, 2.5, 3, 1, 0.75, 2];
  const w = [1, 2, 0, 1, 1, 1, 3, 1, 1, 0];
  const ones = Array(10).fill(1);
  const expected: [number, number, number][] = [
    [0.2, 0.9175268777846702, 0.9995561825745933],
    [0.3, 0.7623466964073844, 0.9941938601050992],
    [0.5, 0.2625058532906912, 0.8220770342165974],
  ];
  for (const [budget, plain, weighted] of expected) {
    assert.ok(Math.abs(pValue(F, D, ones, budget) - plain) < 1e-6);
    assert.ok(Math.abs(pValue(F, D, w, budget) - weighted) < 1e-6);
  }
});

test('fixed-sequence certification matches budget.ltt_single', () => {
  const n = 60;
  const k = GRID.length;
  const F = new Int32Array(n * k);
  for (let i = 0; i < n; i++)
    for (let j = 0; j < k; j++) F[i * k + j] = Math.floor((((i * 13 + 5) % 17) * (116 - j)) / (116 * 4));
  const C: Counts = {
    F,
    D: Float64Array.from({ length: n }, (_, i) => 1 + (i % 5) * 0.5),
    detected: new Uint8Array(n * k),
    event: new Uint8Array(n),
    n,
  };
  assert.equal(certify(C, 0.3, 0.05).index, 59);
  assert.equal(certify(C, 0.6, 0.05).index, 30);
  assert.equal(certify(C, 1.0, 0.05).index, 0);
  const { tests } = certify(C, 0.3, 0.05);
  assert.equal(tests.at(-1)!.pass, false, 'testing stops at the first threshold that fails');
});

test('Platt refit matches an unpenalised logistic regression', () => {
  const x = [-3, -2.5, -2, -1.5, -1, -0.5, 0, 0.5, 1, 1.5, 2, -2.2, -1.1, 0.3];
  const y = [0, 0, 0, 1, 0, 0, 1, 0, 1, 1, 1, 0, 1, 1];
  const k = fitPlatt(x, y);
  assert.ok(Math.abs(k.a - 0.7287879195711524) < 1e-6);
  assert.ok(Math.abs(k.b - 1.1514182753908706) < 1e-6);
  assert.ok(Math.abs(recalibrate(originalScale(0.22, k), k) - 0.22) < 1e-12);
});

test('the multivariable logistic fit reduces to the Platt fit with one input', () => {
  const x = [-3, -2.5, -2, -1.5, -1, -0.5, 0, 0.5, 1, 1.5, 2, -2.2, -1.1, 0.3];
  const y = [0, 0, 0, 1, 0, 0, 1, 0, 1, 1, 1, 0, 1, 1];
  const [a, b] = fitLogistic([x], y);
  assert.ok(Math.abs(a - 0.7287879195711524) < 1e-6 && Math.abs(b - 1.1514182753908706) < 1e-6);
});

test('the stand-in model is calibrated on its own system and drifts on the other, in the study directions', () => {
  for (const s of ['carevue', 'metavision'] as const) {
    const m = trainStandIn(s);
    assert.ok(Math.abs(m.oe - 1) < 0.05, s + ' own-system calibration');
    assert.ok(m.auroc24 > 0.75 && m.auroc24 < 0.85, 'discrimination in the MIMIC range');
  }
  const cvToMv = adapt({ trainedOn: 'carevue', newSystem: 'metavision', budget: 0.25, localPatients: 1000 });
  const mvToCv = adapt({ trainedOn: 'metavision', newSystem: 'carevue', budget: 0.25, localPatients: 1000 });
  assert.ok(cvToMv.oe.laterBefore > 1.1, 'CareVue model under-predicts MetaVision patients');
  assert.ok(mvToCv.oe.laterBefore < 0.9, 'MetaVision model over-predicts CareVue patients');
  for (const r of [cvToMv, mvToCv]) {
    assert.ok(Math.abs(r.oe.laterAfter - 1) < 0.05, 'recalibration brings actual / predicted back near 1');
    assert.ok(r.threshold !== null && r.after !== null);
    assert.ok(r.after.falseAlertsPerPatientDay <= 0.25);
  }
  assert.ok(mvToCv.before.falseAlertsPerPatientDay > 0.25, 'policy v3 unchanged exceeds the budget when risks run high');
});

test('a site CSV round-trips and adapts', () => {
  const text = exampleCsv(600);
  assert.equal(parseLocalCsv(text).ids.length, 600);
  const r = adaptCsv(text, 0.25);
  assert.equal(r.local.patients + r.checkPatients, 600);
  assert.throws(() => parseLocalCsv('patient_id,icu_hour\nA,1\n'), /Missing column/);
});

test('label columns in a site CSV take precedence over labels derived from onset and discharge', () => {
  const head = 'patient_id,icu_hour,risk_24h,risk_12h,aki_onset_hour,icu_discharge_hour,label_24h,label_12h';
  const rows = Array.from({ length: 100 }, (_, i) => `P${i},1,0.1,0.05,,100,${i % 2 ? -1 : 0},0`);
  const c = parseLocalCsv([head, ...rows].join('\n'));
  assert.deepEqual(Array.from(c.label24.slice(0, 4)), [0, -1, 0, -1], 'derivation alone would give 0 for every row');
});
