/**
 * Static demo: answers the website's API requests in the browser from a recorded demo playback, and runs the locked
 * AKI model itself in the browser (lib/aki-model.ts).
 *
 * `scripts/export_static_demo.py` runs the real backend and model worker on the synthetic patients, one hour at a
 * time, and writes every observation, prediction, input revision and input fingerprint with its availability time
 * to `public/static-demo/demo.json`. This module applies the same visibility rules as dashboard/api/storage.py
 * (latest revision known at `as_of`, event time window, the demo clock as the knowledge limit), so each view shows
 * what the live demo showed at that clock time.
 *
 * On loading, every recorded risk is recomputed here by the model from the observations visible at its generation
 * time (they agree with the recording; tests/aki-model.test.ts). A visitor can add a measurement to a patient
 * (POST /demo/measure); the model then rescores that patient from the current hour on. Nothing leaves the browser, and
 * Restart removes the added values.
 */
import type { Clock, Health, Observation, Patient, Prediction, Quality } from './api';
import { loadModel, round6, scoreHours, thresholdFor, type ModelFile } from './aki-model';
import { TRY_METRICS, type Measured } from './try-metrics';

type Body = Record<string, unknown> & {
  record_id: string;
  revision: number;
  patient_id: string;
  available_at: string;
};
type Entry<T> = { id: string; revision: number; event: number; available: number; body: T };
type Demo = {
  clock: { start: string; hours: number };
  model: Health['model'];
  patients: Omit<Patient, 'input_revision' | 'input_fingerprint' | 'photo'>[];
  revisions: Record<string, [number, string][]>;
  fingerprints: Record<string, [string, string][]>;
  observations: (Observation & Body)[];
  predictions: (Prediction & Body)[];
};
type Indexed = {
  raw: Demo;
  model: ModelFile;
  live: { hours: number; predictions: number; ms: number; equal: number };
  added: number;
  start: number;
  end: number;
  observations: Map<string, Entry<Observation>[]>;
  predictions: Map<string, Entry<Prediction>[]>;
  revisions: Map<string, number[]>;
  fingerprints: Map<string, { at: number; value: string }[]>;
};

const HOUR = 3600000;
export const READ_ONLY =
  'This public demo uses synthetic patients. Data entry, import, export and the dataset preview need the local workbench; here you can add a measurement on a patient page.';

let loading: Promise<Indexed> | null = null;
let clock = 0;
let revision = 1;

const ms = (value: string) => Date.parse(value);
const iso = (value: number) => new Date(value).toISOString();

function index(raw: Demo, model: ModelFile): Indexed {
  const start = ms(raw.clock.start);
  const group = <T extends Body>(items: T[], eventKey: keyof T) => {
    const out = new Map<string, Entry<T>[]>();
    for (const body of items) {
      const list = out.get(body.patient_id) ?? [];
      list.push({
        id: body.record_id,
        revision: body.revision,
        event: ms(body[eventKey] as string),
        available: ms(body.available_at),
        body,
      });
      out.set(body.patient_id, list);
    }
    for (const list of out.values())
      list.sort((a, b) => a.event - b.event || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return out;
  };
  const initial = Number(new URLSearchParams(window.location.search).get('hour'));
  // Without ?hour=, open at ICU hour 36: two patients warned, two not.
  const param = new URLSearchParams(window.location.search).has('hour');
  clock = start + HOUR * Math.min(raw.clock.hours, Math.max(0, param && Number.isFinite(initial) ? Math.round(initial) : 36));
  return {
    raw,
    model,
    live: { hours: 0, predictions: 0, ms: 0, equal: 0 },
    added: 0,
    start,
    end: start + raw.clock.hours * HOUR,
    observations: group(raw.observations, 'measured_at') as Map<string, Entry<Observation>[]>,
    predictions: group(raw.predictions, 'origin_time') as Map<string, Entry<Prediction>[]>,
    revisions: new Map(
      Object.entries(raw.revisions).map(([id, list]) => [id, list.map(([, at]) => ms(at))]),
    ),
    fingerprints: new Map(
      Object.entries(raw.fingerprints).map(([id, list]) => [
        id,
        list.map(([at, value]) => ({ at: ms(at), value })),
      ]),
    ),
  };
}

function load() {
  loading ??= Promise.all([
    fetch('/static-demo/demo.json').then((r) => {
      if (!r.ok) throw new Error('Demo data could not be loaded');
      return r.json() as Promise<Demo>;
    }),
    loadModel(),
  ]).then(([raw, model]) => {
    const d = index(raw, model);
    rescoreRecorded(d);
    return d;
  });
  return loading;
}

const horizonOf = (p: Prediction) => Math.round((ms(p.horizon_end) - ms(p.origin_time)) / HOUR);
const admitOf = (d: Indexed, id: string) => d.raw.patients.find((p) => p.patient_id === id)!.icu_admitted_at;

/** Recompute every recorded risk with the browser model from the observations visible when it was generated. */
function rescoreRecorded(d: Indexed) {
  const began = performance.now();
  const groups = new Map<string, (Prediction & Body)[]>();
  for (const p of d.raw.predictions) {
    const key = p.patient_id + '|' + p.generated_at;
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  let hours = 0, equal = 0;
  for (const preds of groups.values()) {
    const { patient_id: id, generated_at, origin_time } = preds[0];
    const obs = visible(d.observations.get(id), ms(generated_at)).map((e) => e.body);
    const hour = (ms(origin_time) - ms(admitOf(d, id))) / HOUR;
    const [scored] = scoreHours(d.model, obs, admitOf(d, id), [hour]);
    if (!scored) continue;
    hours++;
    for (const p of preds) {
      const risk = round6(scored.risks[horizonOf(p)]);
      if (risk === p.risk) equal++;
      p.risk = risk;
      if (p.threshold?.confirmation) p.threshold.confirmation.risk = round6(scored.risks[p.threshold.confirmation.horizon_h]);
    }
  }
  d.live = { hours, predictions: d.raw.predictions.length, ms: performance.now() - began, equal };
}

/** Add a visitor's measurement at the demo clock and rescore the patient from the current hour to hour 72. */
function measure(d: Indexed, id: string, metric: string, value: number): Measured {
  const meta = TRY_METRICS[metric];
  if (!meta) throw new Error('This measurement cannot be added here');
  if (!Number.isFinite(value) || value < 0 || value > 10000) throw new Error('Enter a number between 0 and 10,000');
  const patient = d.raw.patients.find((p) => p.patient_id === id)!;
  const admit = ms(patient.icu_admitted_at);
  const hourNow = Math.ceil((clock - admit) / HOUR - 1e-9);
  if (hourNow < 1) throw new Error('Advance the clock to ICU hour 1 or later first');
  if (hourNow > 72) throw new Error('The model scores ICU hours 1-72 only');
  const before = currentPredictions(d, id, new URLSearchParams()).predictions;
  const pick = (list: Prediction[], h: number) => list.find((p) => horizonOf(p) === h && ms(p.origin_time) === admit + hourNow * HOUR);
  const b24 = pick(before, 24), b12 = pick(before, 12);
  d.added += 1;
  const same = d.observations.get(id)?.find((e) => e.body.metric === metric)?.body;
  const obs: Observation & Body = {
    record_id: `${id}-browser-${d.added}`,
    revision: 1,
    patient_id: id,
    encounter_id: patient.encounter_id,
    metric,
    label: same?.label ?? meta.label,
    unit: same?.unit ?? meta.unit,
    value,
    measured_at: iso(clock - (meta.lab ? HOUR : 0)),
    available_at: iso(clock),
    availability_basis: 'local_received',
  };
  const list = d.observations.get(id) ?? [];
  list.push({ id: obs.record_id, revision: 1, event: ms(obs.measured_at), available: clock, body: obs });
  list.sort((a, b) => a.event - b.event || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  d.observations.set(id, list);
  const steps = d.fingerprints.get(id) ?? [];
  const at = steps.findIndex((x) => x.at > clock);
  steps.splice(at < 0 ? steps.length : at, 0, { at: clock, value: 'browser-' + d.added });
  d.fingerprints.set(id, steps);
  const revs = d.revisions.get(id) ?? [];
  revs.push(clock);
  revs.sort((a, b) => a - b);

  const began = performance.now();
  const preds = d.predictions.get(id) ?? [];
  const template = new Map<number, Prediction>();
  for (const e of preds) template.set(horizonOf(e.body), e.body);
  let rescored = 0;
  let after: Measured['after'] | null = null;
  for (let h = hourNow; h <= 72; h++) {
    const t = admit + h * HOUR;
    const seen = visible(d.observations.get(id), t).map((e) => e.body);
    const [scored] = scoreHours(d.model, seen, patient.icu_admitted_at, [h]);
    if (!scored) continue;
    rescored++;
    for (const [horizon, base] of template) {
      const old = preds.filter((e) => e.event === t && horizonOf(e.body) === horizon);
      const recordId = old[0]?.id ?? `${id}-browser-${h}h-${horizon}h`;
      const revision = Math.max(0, ...old.map((e) => e.revision)) + 1;
      const body: Prediction & Body = {
        ...(base as Prediction & Body),
        record_id: recordId,
        revision,
        input_revision: revs.filter((x) => x <= t).length,
        input_fingerprint: fingerprint(d, id, t),
        origin_time: iso(t),
        data_cutoff: iso(t),
        horizon_end: iso(t + horizon * HOUR),
        generated_at: iso(Math.max(t, clock)),
        available_at: iso(Math.max(t, clock)),
        risk: round6(scored.risks[horizon]),
        drivers: [],
      };
      if (horizon === d.model.policy.alert_horizon_h) body.threshold = thresholdFor(d.model, scored.risks, h) as Prediction['threshold'];
      else body.threshold = null;
      preds.push({ id: recordId, revision, event: t, available: ms(body.available_at), body });
    }
    if (h === hourNow) {
      const th = thresholdFor(d.model, scored.risks, h);
      after = { risk24: round6(scored.risks[24]), risk12: round6(scored.risks[12]), threshold: th.value, confirm: (th.confirmation as { value: number }).value };
    }
  }
  preds.sort((a, b) => a.event - b.event || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  d.predictions.set(id, preds);
  revision += 1;
  if (!after) throw new Error('The value was added, but this hour still lacks the inputs the model needs (a creatinine in the past 7 days and a heart rate)');
  return {
    hour: hourNow,
    ms: performance.now() - began,
    before: b24 && b12 ? { risk24: b24.risk, risk12: b12.risk } : null,
    after,
    rescored,
  };
}

/** Latest revision of every record known at `asOf` (revisions are ranked before the event-time filter). */
function visible<T>(entries: Entry<T>[] | undefined, asOf: number) {
  const best = new Map<string, Entry<T>>();
  for (const e of entries ?? []) {
    if (e.available > asOf) continue;
    const old = best.get(e.id);
    if (!old || e.revision > old.revision) best.set(e.id, e);
  }
  return [...best.values()].sort(
    (a, b) => a.event - b.event || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

function fingerprint(d: Indexed, id: string, asOf: number) {
  let value = '';
  for (const step of d.fingerprints.get(id) ?? []) {
    if (step.at > asOf) break;
    value = step.value;
  }
  return value;
}

function known(asOf: string | null) {
  return asOf ? Math.min(ms(asOf), clock) : clock;
}

function clockStatus(d: Indexed): Clock {
  let remaining = 0;
  for (const list of d.observations.values()) for (const e of list) if (e.available > clock) remaining++;
  return {
    mode: 'demo',
    now: iso(clock),
    start: iso(d.start),
    hours_elapsed: (clock - d.start) / HOUR,
    staged_remaining: remaining,
  };
}

function health(d: Indexed): Health {
  const l = d.live;
  return {
    status: 'ok',
    revision,
    model_status: 'running',
    model: d.raw.model && {
      ...d.raw.model,
      status: 'ready',
      detail: `Locked LightGBM running in this browser: ${l.hours} patient-hours (${l.predictions} risks) recomputed in ${(l.ms / 1000).toFixed(1)} s; ${l.equal} of ${l.predictions} equal the Python model's recorded output.`,
    },
    clock: clockStatus(d),
    watcher: { running: false, errors: [] },
    file_writes_pending: 0,
    server_time: iso(clock),
  };
}

function locked(p: Prediction) {
  return Boolean(p.threshold?.locked);
}

function patients(d: Indexed): Patient[] {
  return d.raw.patients.map((base) => {
    const id = base.patient_id;
    const digest = fingerprint(d, id, clock);
    const obs = visible(d.observations.get(id), clock);
    const candidates = visible(d.predictions.get(id), clock).map((e) => e.body);
    const order = (p: Prediction) =>
      [Number(locked(p)), Number(p.input_fingerprint === digest), ms(p.origin_time), ms(p.available_at)] as const;
    let prediction: Prediction | null = null;
    for (const p of candidates) {
      if (!prediction) prediction = p;
      else {
        const a = order(p);
        const b = order(prediction);
        const i = a.findIndex((v, k) => v !== b[k]);
        if (i >= 0 && a[i] > b[i]) prediction = p;
      }
    }
    return {
      ...base,
      input_revision: (d.revisions.get(id) ?? []).filter((t) => t <= clock).length,
      input_fingerprint: digest,
      photo: null,
      latest_measurement: obs.length ? obs[obs.length - 1].body.measured_at : undefined,
      prediction,
      stale: Boolean(prediction && prediction.input_fingerprint !== digest),
    };
  });
}

function history(d: Indexed, id: string, q: URLSearchParams) {
  const asOf = known(q.get('as_of'));
  const start = ms(q.get('start') ?? '1970-01-01T00:00:00Z');
  const end = Math.min(q.get('end') ? ms(q.get('end')!) : asOf, asOf);
  if (end < start) throw new Error('End time must be later than start time');
  const source = q.get('kind') === 'prediction' ? d.predictions : d.observations;
  const items = visible<Observation | Prediction>(source.get(id), asOf).filter(
    (e) => e.event >= start && e.event <= end,
  );
  const offset = Number(q.get('offset') ?? 0);
  const limit = Number(q.get('limit') ?? 3000);
  return {
    items: items.slice(offset, offset + limit).map((e) => e.body),
    next_offset: items.length > offset + limit ? offset + limit : null,
  };
}

function currentPredictions(d: Indexed, id: string, q: URLSearchParams) {
  const asOf = known(q.get('as_of'));
  const digest = fingerprint(d, id, asOf);
  const groups = new Map<string, Prediction>();
  for (const e of visible(d.predictions.get(id), asOf)) {
    if (e.event > asOf) continue;
    const p = e.body;
    const key = [p.model_id, p.model_version, p.target, ms(p.horizon_end) - ms(p.origin_time)].join('|');
    const old = groups.get(key);
    const rank = (x: Prediction) => [Number(x.input_fingerprint === digest), ms(x.origin_time), ms(x.available_at)];
    if (!old) groups.set(key, p);
    else {
      const a = rank(p);
      const b = rank(old);
      const i = a.findIndex((v, k) => v !== b[k]);
      if (i >= 0 && a[i] > b[i]) groups.set(key, p);
    }
  }
  return { input_fingerprint: digest, predictions: [...groups.values()], as_of: iso(asOf) };
}

function quality(d: Indexed, id: string, q: URLSearchParams): Quality {
  const asOf = known(q.get('as_of'));
  const metrics = new Map<string, Quality['metrics'][number]>();
  for (const e of visible(d.observations.get(id), asOf)) {
    if (e.event > asOf) continue;
    const o = e.body;
    const key = o.metric + '|' + o.unit;
    const item = metrics.get(key) ?? {
      metric: o.metric,
      label: o.label,
      unit: o.unit,
      count: 0,
      last_hour_count: 0,
      latest: o.measured_at,
      age_seconds: 0,
    };
    item.count += 1;
    if (ms(o.measured_at) > ms(item.latest)) item.latest = o.measured_at;
    const age = (asOf - ms(o.measured_at)) / 1000;
    if (age >= 0 && age < 3600) item.last_hour_count += 1;
    metrics.set(key, item);
  }
  for (const item of metrics.values()) item.age_seconds = (asOf - ms(item.latest)) / 1000;
  return { metrics: [...metrics.values()], score: null, score_status: 'policy_not_configured', reference_time: iso(asOf) };
}

/** Same contract as `fetch('/api' + path)` followed by `.json()` in lib/api.ts. */
export async function handle(path: string, init?: RequestInit): Promise<unknown> {
  const d = await load();
  if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const url = new URL(path, 'https://demo.invalid');
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const method = (init?.method ?? 'GET').toUpperCase();
  if (method === 'POST' && url.pathname === '/demo/advance') {
    const hours = Math.min(24, Math.max(1, Number(url.searchParams.get('hours') ?? 1)));
    if (clock >= d.end) throw new Error('The recorded demo ends at ICU hour ' + d.raw.clock.hours + '. Use Restart to replay it.');
    clock = Math.min(d.end, clock + hours * HOUR);
    revision += 1;
    return clockStatus(d);
  }
  if (method === 'POST' && url.pathname === '/demo/restart') {
    if (d.added) Object.assign(d, { ...index(d.raw, d.model), live: d.live });
    clock = d.start;
    revision += 1;
    return clockStatus(d);
  }
  if (method === 'POST' && url.pathname === '/demo/measure') {
    const body = JSON.parse(String(init?.body ?? '{}')) as { patient_id?: string; metric?: string; value?: number };
    if (!d.raw.patients.some((p) => p.patient_id === body.patient_id)) throw new Error('Patient not found');
    return measure(d, body.patient_id!, String(body.metric), Number(body.value));
  }
  if (method !== 'GET') throw new Error(READ_ONLY);
  if (url.pathname === '/health') return health(d);
  if (url.pathname === '/clock') return clockStatus(d);
  if (url.pathname === '/patients') return patients(d);
  if (parts[0] === 'patients' && parts[1]) {
    const id = parts[1];
    if (!d.raw.patients.some((p) => p.patient_id === id)) throw new Error('Patient not found');
    if (parts.length === 2) return patients(d).find((p) => p.patient_id === id);
    if (parts[2] === 'history') return history(d, id, url.searchParams);
    if (parts[2] === 'current-predictions') return currentPredictions(d, id, url.searchParams);
    if (parts[2] === 'quality') return quality(d, id, url.searchParams);
  }
  throw new Error(READ_ONLY);
}
