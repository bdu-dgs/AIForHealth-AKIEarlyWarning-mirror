import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { scoreHours, thresholdFor, round6, type ModelFile, type Obs } from '../lib/aki-model.ts';

const MODEL = 'public/model/aki_model.json';
const DEMO = 'public/static-demo/demo.json';

type Demo = {
  patients: { patient_id: string; icu_admitted_at: string }[];
  observations: (Obs & { patient_id: string; available_at: string })[];
  predictions: { patient_id: string; origin_time: string; generated_at: string; horizon_end: string; risk: number;
    threshold?: { value: number; confirmation?: { horizon_h: number; value: number; risk: number } } }[];
};

// The model file is exported locally (scripts/export_web_model.py) and is not in git; skip when it is absent.
test('browser model reproduces every risk the Python model worker recorded', { skip: !existsSync(MODEL) }, () => {
  const m = JSON.parse(readFileSync(MODEL, 'utf8')) as ModelFile;
  const demo = JSON.parse(readFileSync(DEMO, 'utf8')) as Demo;
  const admit = new Map(demo.patients.map((p) => [p.patient_id, p.icu_admitted_at]));
  const groups = new Map<string, Demo['predictions']>();
  for (const p of demo.predictions) {
    const key = p.patient_id + '|' + p.generated_at;
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  let checked = 0, worst = 0;
  for (const preds of groups.values()) {
    const { patient_id, generated_at, origin_time } = preds[0];
    const at = Date.parse(generated_at);
    const obs = demo.observations.filter((o) => o.patient_id === patient_id && Date.parse(o.available_at) <= at);
    const hour = (Date.parse(origin_time) - Date.parse(admit.get(patient_id)!)) / 3600000;
    const [scored] = scoreHours(m, obs, admit.get(patient_id)!, [hour]);
    assert.ok(scored, `${patient_id} hour ${hour} was recorded but is not scorable here`);
    for (const p of preds) {
      const h = (Date.parse(p.horizon_end) - Date.parse(p.origin_time)) / 3600000;
      const diff = Math.abs(round6(scored.risks[h]) - p.risk);
      worst = Math.max(worst, diff);
      assert.ok(diff <= 2e-6, `${patient_id} hour ${hour} ${h} h: ${round6(scored.risks[h])} vs recorded ${p.risk}`);
      if (p.threshold) assert.deepEqual(thresholdFor(m, scored.risks, hour).confirmation, p.threshold.confirmation);
      checked++;
    }
  }
  assert.equal(checked, demo.predictions.length);
  console.log(`checked ${checked} predictions, largest difference ${worst}`);
});
