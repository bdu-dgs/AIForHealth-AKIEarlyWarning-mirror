/**
 * "Switch record system": the alert layer adapts itself to a new record system from local patients
 * (lib/site-adaptation.ts, run in a web worker). Steps are revealed one by one so the procedure can be followed.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Circle,
  Download,
  Loader2,
  RotateCcw,
  Upload,
  XCircle,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Choice } from './choice';
import { useAlertSetting } from './alert-budget-panel';
import { applySiteSetting, getSiteSetting, rollBackSiteSetting, type AlertSetting } from '@/lib/alert-budget';
import {
  DEFAULT_SEED,
  POLICY_V3_THRESHOLD,
  SYSTEM_LABEL,
  type AdaptationCore,
  type AdaptationInput,
  type AdaptationResult,
  type Calibration,
  type Guarantee,
  type Metrics,
  type SystemId,
} from '@/lib/site-adaptation';
import type { WorkerRequest } from '@/lib/site-adaptation.worker';

const SCENARIOS: { value: string; label: string; trainedOn: SystemId; newSystem: SystemId }[] = [
  { value: 'cv-mv', label: 'CareVue model → MetaVision ICU', trainedOn: 'carevue', newSystem: 'metavision' },
  { value: 'mv-cv', label: 'MetaVision model → CareVue ICU', trainedOn: 'metavision', newSystem: 'carevue' },
];
const SHORT: Record<SystemId, string> = { carevue: 'CareVue', metavision: 'MetaVision' };
/** The same move in the MIMIC-III study (docs/FINAL-ANALYSES.md 2.4 and 3.1-3.2; test patients of the new system). */
const STUDY: Record<SystemId, { oe: [number, number]; falseAlerts: number; detection: number; heldOld: number; heldLocal: number }> = {
  metavision: { oe: [1.16, 1.01], falseAlerts: 0.19, detection: 0.674, heldOld: 1, heldLocal: 1 },
  carevue: { oe: [0.86, 0.93], falseAlerts: 0.258, detection: 0.67, heldOld: 0.646, heldLocal: 0.976 },
};
const REPEATS = 40;
const STEPS = ['collect', 'label', 'drift', 'recalibrate', 'certify', 'check', 'apply'] as const;

const pct = (v: number, d = 1) => (v * 100).toFixed(d) + '%';
const num = (v: number) => v.toLocaleString('en-US');
type Outcome = { core: AdaptationCore; system: string; trainedOn: string; source: 'simulated' | 'uploaded'; input?: Required<AdaptationInput>; oldSystemOE?: number };

function useWorker(onMessage: (m: { kind: string; [k: string]: unknown }) => void) {
  const worker = useRef<Worker | null>(null);
  const handler = useRef(onMessage);
  handler.current = onMessage;
  useEffect(() => {
    const w = new Worker(new URL('../../lib/site-adaptation.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (e) => handler.current(e.data);
    worker.current = w;
    return () => w.terminate();
  }, []);
  return (request: WorkerRequest) => worker.current?.postMessage(request);
}

export function SystemSwitch({ onOpenWard }: { onOpenWard: () => void }) {
  const setting = useAlertSetting();
  const [scenario, setScenario] = useState('cv-mv');
  const [budgetText, setBudgetText] = useState('0.25');
  const [patients, setPatients] = useState('1000');
  const [autoApply, setAutoApply] = useState(true);
  const [seed, setSeed] = useState(DEFAULT_SEED);
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [shown, setShown] = useState(0); // steps revealed
  const [collected, setCollected] = useState(0);
  const [applied, setApplied] = useState<string | null>(getSiteSetting()?.site?.adaptedAt ?? null);
  const [guarantee, setGuarantee] = useState<Guarantee | null>(null);
  const [guaranteeDone, setGuaranteeDone] = useState(0);
  const [error, setError] = useState('');
  const pending = useRef<{ source: 'simulated' | 'uploaded'; system: string; trainedOn: string; input?: AdaptationInput } | null>(null);
  const choice = SCENARIOS.find((s) => s.value === scenario)!;
  const budget = Number(budgetText);
  const budgetValid = budget >= 0.05 && budget <= 1;

  const post = useWorker((m) => {
    if (m.kind === 'error') {
      setRunning(false);
      setError(String(m.message));
    } else if (m.kind === 'adapt' || m.kind === 'csv') {
      const r = m.result as AdaptationResult | AdaptationCore;
      const p = pending.current!;
      setOutcome({
        core: r,
        system: p.system,
        trainedOn: p.trainedOn,
        source: p.source,
        input: 'input' in r ? r.input : undefined,
        oldSystemOE: 'oldSystemOE' in r ? r.oldSystemOE : undefined,
      });
    } else if (m.kind === 'progress') setGuaranteeDone(Number(m.done));
    else if (m.kind === 'guarantee') setGuarantee(m.result as Guarantee);
    else if (m.kind === 'example') {
      const blob = new Blob([String(m.text)], { type: 'text/csv' });
      download(blob, 'example_local_patients_metavision.csv');
    }
  });

  const start = (request: WorkerRequest, meta: NonNullable<typeof pending.current>) => {
    setError('');
    setOutcome(null);
    setGuarantee(null);
    setGuaranteeDone(0);
    setShown(0);
    setCollected(0);
    setRunning(true);
    pending.current = meta;
    post(request);
  };
  const run = (sample = seed) => {
    setSeed(sample);
    const input: AdaptationInput = {
      trainedOn: choice.trainedOn,
      newSystem: choice.newSystem,
      budget,
      localPatients: Number(patients),
      seed: sample,
    };
    start({ kind: 'adapt', input }, { source: 'simulated', system: SHORT[choice.newSystem], trainedOn: SHORT[choice.trainedOn], input });
  };
  const upload = async (file: File) => {
    const text = await file.text();
    start({ kind: 'csv', text, budget }, { source: 'uploaded', system: 'your site (' + file.name + ')', trainedOn: 'the locked model' });
  };

  // `?run=cv-mv` or `?run=mv-cv` (optionally `&budget=0.2`) starts the switch on opening, e.g. for a presentation.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const pick = SCENARIOS.find((x) => x.value === q.get('run'));
    if (!pick) return;
    const b = Number(q.get('budget') ?? 0.25);
    const input: AdaptationInput = { trainedOn: pick.trainedOn, newSystem: pick.newSystem, budget: b, localPatients: 1000 };
    setScenario(pick.value);
    setBudgetText(String(b));
    start({ kind: 'adapt', input }, { source: 'simulated', system: SHORT[pick.newSystem], trainedOn: SHORT[pick.trainedOn], input });
  }, []);

  // Reveal: count local patients up, then one step every 0.8 s.
  useEffect(() => {
    if (!outcome) return;
    const total = outcome.core.local.patients;
    if (collected < total) {
      const t = setTimeout(() => setCollected((c) => Math.min(total, c + Math.ceil(total / 25))), 40);
      return () => clearTimeout(t);
    }
    if (shown < STEPS.length - 1) {
      const t = setTimeout(() => setShown((s) => s + 1), shown === 0 ? 300 : 800);
      return () => clearTimeout(t);
    }
    if (running) {
      setRunning(false);
      if (autoApply && outcome.core.threshold !== null) apply(outcome);
      const p = pending.current;
      if (p?.input) post({ kind: 'guarantee', input: p.input, repeats: REPEATS });
    }
  }, [outcome, collected, shown, running]);

  const apply = (o: Outcome) => {
    const c = o.core;
    if (c.threshold === null || !c.after) return;
    const adaptedAt = new Date().toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
    const s: AlertSetting = {
      id: 'site',
      budget,
      threshold: c.threshold,
      falseAlertsPerPatientDay: c.after.falseAlertsPerPatientDay,
      detection: c.after.detection,
      ppv: c.after.ppv,
      leadHours: c.after.leadHours,
      site: {
        system: o.system,
        trainedOn: o.trainedOn,
        adaptedAt,
        localPatients: c.local.patients,
        c24: c.localCalibration.c24,
        c12: c.localCalibration.c12,
        source: o.source,
      },
    };
    applySiteSetting(s);
    setApplied(adaptedAt);
  };
  const exportConfig = (o: Outcome) => {
    const c = o.core;
    const config = {
      kind: 'aki-site-alert-configuration',
      record_system: o.system,
      model: 'locked AKI model (LightGBM no_dc), trained on ' + o.trainedOn,
      adapted_at: new Date().toISOString(),
      local_patients: c.local.patients,
      local_patients_source: o.source,
      labels: 'AKI within 12 h / 24 h from each patient\'s later creatinine (KDIGO), derived automatically',
      recalibration: { method: 'Platt refit on logit of the current risk', risk_24h: c.localCalibration.c24, risk_12h: c.localCalibration.c12 },
      alert_rule: {
        warn_when: '24 h risk >= threshold and 12 h risk >= threshold / 2 (recalibrated risks), 12 h cooldown',
        threshold: c.threshold,
        false_alert_budget_per_patient_day: budget,
        confidence: 0.95,
        method: 'Learn-then-Test fixed-sequence testing, patient-clustered z-test, thresholds 60% down to 2% in 0.5-point steps',
      },
      check_on_later_patients: { patients: c.checkPatients, policy_v3_unchanged: c.before, adapted: c.after },
      note: 'Course project demo output; not a clinical configuration.',
    };
    download(new Blob([JSON.stringify(config, null, 2) + '\n'], { type: 'application/json' }), 'site_alert_configuration.json');
  };

  const o = outcome;
  const c = o?.core;
  const status = (i: number) => (!o ? 'idle' : i < shown || (i === STEPS.length - 1 && shown === STEPS.length - 1 && !running) ? 'done' : i === shown ? 'running' : 'idle');
  const drift = c ? Math.abs(c.oe.localBefore - 1) > 0.1 : false;
  const study = o?.input ? STUDY[o.input.newSystem] : null;
  const siteActive = setting.site !== undefined;

  return (
    <div className="adapt">
      <section className="panel adapt-setup">
        <div className="adapt-setup-text">
          <h2>Move the model to a new record system</h2>
          <p className="muted">
            After a switch the model still ranks patients well, but its risk percentages drift and a fixed threshold
            no longer keeps the alert burden. The site fixes this by itself: it collects its first local patients,
            labels them from their own later creatinine, refits the calibration and certifies the alert threshold
            for the unit's false-alert budget.
          </p>
        </div>
        <div className="adapt-form">
          <label>
            <span>Switch</span>
            <Choice value={scenario} onChange={setScenario} options={SCENARIOS} label="Record system switch" />
          </label>
          <label>
            <span>Unit false-alert budget (per patient-day)</span>
            <Input
              type="number"
              min={0.05}
              max={1}
              step={0.01}
              value={budgetText}
              onChange={(e) => setBudgetText(e.target.value)}
              aria-invalid={!budgetValid}
            />
          </label>
          <label>
            <span>Local patients before adapting</span>
            <Choice
              value={patients}
              onChange={setPatients}
              options={['500', '1000', '2000'].map((v) => ({ value: v, label: num(Number(v)) + ' patients' }))}
              label="Local patients"
            />
          </label>
          <label className="adapt-check">
            <input type="checkbox" checked={autoApply} onChange={(e) => setAutoApply(e.target.checked)} />
            <span>Apply to the ward automatically once certified</span>
          </label>
          <div className="adapt-actions">
            <Button disabled={running || !budgetValid} onClick={() => run()}>
              {running ? <Loader2 size={16} className="spin" /> : <ArrowRight size={16} />}
              Switch to {SHORT[choice.newSystem]}
            </Button>
            <label className={'adapt-upload' + (running || !budgetValid ? ' disabled' : '')}>
              <Upload size={15} />
              Adapt from our own CSV
              <input
                type="file"
                accept=".csv,text/csv"
                disabled={running || !budgetValid}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) void upload(f);
                }}
              />
            </label>
            <Button variant="ghost" size="sm" onClick={() => post({ kind: 'example' })}>
              <Download size={14} />
              Example CSV
            </Button>
          </div>
          {!budgetValid && <p className="form-error">Enter a budget between 0.05 and 1 false alerts per patient-day.</p>}
          {error && <p className="form-error">{error}</p>}
        </div>
      </section>

      {siteActive && !o && (
        <section className="panel adapt-current">
          <CheckCircle2 size={18} />
          <span>
            The ward uses the setting adapted to <strong>{setting.site!.system}</strong> ({setting.site!.adaptedAt}):
            threshold {pct(setting.threshold)}.
          </span>
          <Button variant="outline" size="sm" onClick={rollBackSiteSetting}>
            <RotateCcw size={14} /> Roll back to policy v3
          </Button>
        </section>
      )}

      {o && c && (
        <ol className="adapt-steps">
          <Step n={1} state={status(0)} title={'Collect local patients on ' + o.system}>
            <div className="adapt-progress" aria-label="Local patients collected">
              <div style={{ width: (100 * collected) / c.local.patients + '%' }} />
            </div>
            <p>
              <strong>{num(collected)}</strong> / {num(c.local.patients)} patients monitored ·{' '}
              {num(Math.round((c.local.patientHours * collected) / c.local.patients))} patient-hours of hourly risks.
              {o.source === 'simulated' ? ' (Simulated patients; see the note below.)' : ' From the uploaded file.'}
            </p>
          </Step>
          <Step n={2} state={status(1)} title="Label outcomes automatically">
            <p>
              For every monitored hour, "AKI within 24 h" and "within 12 h" come from the patient's own later
              creatinine (KDIGO rule), so no chart review is needed: <strong>{num(c.local.akiEvents)}</strong> AKI events,{' '}
              {num(c.local.labelledHours)} labelled hours (hours whose patient left the ICU before the horizon ended
              are not labelled).
            </p>
          </Step>
          <Step n={3} state={status(2)} title="Check the risks against what happened" warn={drift}>
            <p>
              Actual / predicted AKI within 24 h on the local patients: <strong>{c.oe.localBefore.toFixed(2)}</strong>
              {o.oldSystemOE !== undefined && <> (on the old system: {o.oldSystemOE.toFixed(2)})</>}.{' '}
              {drift ? (
                <span className="adapt-bad">
                  The risks have drifted: the model {c.oe.localBefore > 1 ? 'under' : 'over'}-predicts by about{' '}
                  {pct(Math.abs(c.oe.localBefore - 1), 0)}.
                </span>
              ) : (
                <span className="adapt-good">Within 10% of the actual rate.</span>
              )}
              {study && <small> MIMIC study, same move: {study.oe[0].toFixed(2)}.</small>}
            </p>
          </Step>
          <Step n={4} state={status(3)} title="Step 1 · Recalibrate the risks">
            <div className="adapt-two">
              <div>
                <p>Platt refit on the local patients (only two numbers per horizon):</p>
                <p className="adapt-formula">
                  24 h: {formula(c.localCalibration.c24)}
                  <br />
                  12 h: {formula(c.localCalibration.c12)}
                </p>
                <p>
                  Later patients of {o.system} (not used in the fit, {num(c.checkPatients)} patients): actual /
                  predicted AKI <strong>{c.oe.laterBefore.toFixed(2)} → {c.oe.laterAfter.toFixed(2)}</strong>.
                  {study && <small> MIMIC study: {study.oe[0].toFixed(2)} → {study.oe[1].toFixed(2)}.</small>}
                </p>
              </div>
              <CalibrationPlot before={c.bins.before} after={c.bins.after} />
            </div>
          </Step>
          <Step n={5} state={status(4)} title="Step 2 · Certify the alert threshold">
            <p>
              Thresholds are tested from strict to loose on the local patients. Each must show, with 95% confidence,
              at most {budget.toFixed(2)} false alerts per patient-day; testing stops at the first failure.
            </p>
            <TestTable tests={c.tests} />
            <p>
              {c.threshold === null ? (
                <span className="adapt-bad">No threshold could be certified with this sample; collect more patients.</span>
              ) : (
                <>
                  Most sensitive certified threshold: <strong>24 h risk ≥ {pct(c.threshold)}</strong> and 12 h risk ≥{' '}
                  {pct(c.threshold / 2, 2)} (policy v3: {pct(POLICY_V3_THRESHOLD)}).
                </>
              )}
            </p>
          </Step>
          <Step n={6} state={status(5)} title={'Check on later patients of ' + o.system}>
            <Comparison before={c.before} after={c.after} budget={budget} patients={c.checkPatients} />
            {study && (
              <p className="muted">
                MIMIC study, policy v3 unchanged after the same move: {study.falseAlerts.toFixed(3)} false alerts per
                patient-day, {pct(study.detection)} of AKI events warned.
              </p>
            )}
          </Step>
          <Step n={7} state={status(6)} title="Apply to the ward">
            {applied && siteActive ? (
              <p>
                <span className="adapt-good">Applied ({applied}).</span> The patient charts now show the recalibrated
                risks and the new threshold line; the "Unit alert setting" panel lists the setting.
              </p>
            ) : (
              <p>{c.threshold === null ? 'Nothing to apply.' : 'Ready; waiting for approval.'}</p>
            )}
            <div className="adapt-actions">
              {c.threshold !== null && !(applied && siteActive) && <Button onClick={() => apply(o)}>Approve and apply</Button>}
              <Button variant="outline" onClick={onOpenWard}>
                Open patient monitoring
              </Button>
              {c.threshold !== null && (
                <Button variant="outline" onClick={() => exportConfig(o)}>
                  <Download size={14} /> Site configuration (JSON)
                </Button>
              )}
              {o.source === 'simulated' && (
                <Button variant="ghost" disabled={running} onClick={() => run(1 + Math.floor(Math.random() * 1e9))}>
                  Repeat with another local sample
                </Button>
              )}
              {siteActive && (
                <Button variant="ghost" onClick={rollBackSiteSetting}>
                  <RotateCcw size={14} /> Roll back to policy v3
                </Button>
              )}
            </div>
          </Step>
        </ol>
      )}

      {o?.input && shown === STEPS.length - 1 && !running && (
        <section className="panel adapt-guarantee">
          <h2>Does the budget really hold?</h2>
          <p className="muted">
            The adaptation is repeated on {REPEATS} fresh samples of {num(o.input.localPatients)} local patients, and
            each result is checked on 20,000 later patients of {o.system}. For comparison, the threshold is also
            certified on the old system's patients only (no local data).
          </p>
          {guarantee ? (
            <div className="adapt-bars">
              <Bar label={'Threshold from ' + SHORT[o.input.trainedOn] + ' patients (no local data)'} value={guarantee.oldSystemThreshold} study={study?.heldOld} />
              <Bar label={'Adapted on ' + o.system + ' patients'} value={guarantee.localAdaptation} study={study?.heldLocal} good />
              <p className="form-help">
                Share of repeats within budget; the guarantee asks for at least 95%. MIMIC study values are in
                grey (500 redraws of real calibration patients).
              </p>
            </div>
          ) : (
            <div>
              <div className="adapt-progress">
                <div style={{ width: (100 * guaranteeDone) / REPEATS + '%' }} />
              </div>
              <p className="muted">Repeat {guaranteeDone + 1} of {REPEATS}…</p>
            </div>
          )}
        </section>
      )}

      <section className="panel adapt-note">
        <h3>What runs here, and what is simulated</h3>
        <p>
          The procedure is the project's own method, ported to run in the browser: Platt recalibration, then
          Learn-then-Test certification with a patient-clustered test (src/aki_report/budget.py), on the alert rule of
          policy v3 (24 h risk ≥ t and 12 h risk ≥ t / 2, 12 h cooldown). This public site cannot hold MIMIC
          patients or the model weights, so the patients of each system are simulated: hourly risks whose drift after
          a switch matches the study (actual / predicted 1.16 for CareVue → MetaVision, 0.86 for MetaVision →
          CareVue). A site can run the same steps on its own patients with "Adapt from our own CSV"; the file stays in
          this browser. Columns: patient_id, icu_hour, risk_24h, risk_12h, aki_onset_hour (empty without AKI),
          icu_discharge_hour.
        </p>
      </section>
    </div>
  );
}

function formula(k: Calibration) {
  return 'logit(new risk) = ' + k.a.toFixed(2) + ' + ' + k.b.toFixed(2) + ' × logit(old risk)';
}
function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Step({ n, state, title, warn, children }: { n: number; state: string; title: string; warn?: boolean; children: ReactNode }) {
  return (
    <li className={'panel adapt-step ' + state}>
      <div className="adapt-step-head">
        {state === 'done' ? (
          warn ? <AlertTriangle size={18} className="adapt-bad" /> : <CheckCircle2 size={18} className="adapt-good" />
        ) : state === 'running' ? (
          <Loader2 size={18} className="spin" />
        ) : (
          <Circle size={18} />
        )}
        <h3>
          {n}. {title}
        </h3>
      </div>
      {state !== 'idle' && <div className="adapt-step-body">{children}</div>}
    </li>
  );
}

function TestTable({ tests }: { tests: AdaptationCore['tests'] }) {
  const tail = tests.slice(-6);
  const earlier = tests.length - tail.length;
  return (
    <table className="adapt-table">
      <thead>
        <tr>
          <th>Threshold</th>
          <th>False alerts / patient-day</th>
          <th>p-value</th>
          <th>Within budget (95%)?</th>
        </tr>
      </thead>
      <tbody>
        {earlier > 0 && (
          <tr className="muted-row">
            <td colSpan={4}>
              {earlier} stricter thresholds ({pct(tests[0].threshold)} to {pct(tests[earlier - 1].threshold)}) passed
            </td>
          </tr>
        )}
        {tail.map((t) => (
          <tr key={t.threshold} className={t.pass ? '' : 'fail'}>
            <td>{pct(t.threshold)}</td>
            <td>{t.falseAlertsPerPatientDay.toFixed(3)}</td>
            <td>{t.p < 0.001 ? '< 0.001' : t.p.toFixed(3)}</td>
            <td>{t.pass ? <CheckCircle2 size={15} className="adapt-good" /> : <XCircle size={15} className="adapt-bad" />}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Comparison({ before, after, budget, patients }: { before: Metrics; after: Metrics | null; budget: number; patients: number }) {
  const rows: [string, (m: Metrics) => string, ((m: Metrics) => boolean)?][] = [
    ['False alerts per patient-day', (m) => m.falseAlertsPerPatientDay.toFixed(3), (m) => m.falseAlertsPerPatientDay <= budget],
    ['AKI events warned (0-24 h ahead)', (m) => pct(m.detection)],
    ['Alerts followed by AKI', (m) => pct(m.ppv)],
    ['Median warning time', (m) => m.leadHours.toFixed(1) + ' h'],
  ];
  return (
    <table className="adapt-table adapt-compare">
      <thead>
        <tr>
          <th>{num(patients)} later patients</th>
          <th>Policy v3 unchanged (21%)</th>
          <th>Adapted</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([label, f, ok]) => (
          <tr key={label}>
            <td>{label}</td>
            {[before, after].map((m, i) => (
              <td key={i}>
                {m ? f(m) : '–'}
                {m && ok && (ok(m) ? <span className="adapt-good"> · within {budget.toFixed(2)}</span> : <span className="adapt-bad"> · over {budget.toFixed(2)}</span>)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Bar({ label, value, study, good }: { label: string; value: number; study?: number; good?: boolean }) {
  return (
    <div className="adapt-bar">
      <span>{label}</span>
      <div className="adapt-bar-track">
        <div className={'adapt-bar-fill' + (good ? ' good' : value < 0.95 ? ' bad' : '')} style={{ width: value * 100 + '%' }} />
        <div className="adapt-bar-target" style={{ left: '95%' }} title="95% target" />
      </div>
      <strong>{pct(value, 0)}</strong>
      {study !== undefined && <small>study {pct(study, study === 1 ? 0 : 1)}</small>}
    </div>
  );
}

function CalibrationPlot({ before, after }: { before: { predicted: number; observed: number }[]; after: { predicted: number; observed: number }[] }) {
  const top = Math.min(1, Math.ceil(Math.max(...[...before, ...after].flatMap((b) => [b.predicted, b.observed])) * 10) / 10);
  const size = 200;
  const pad = 30;
  const x = (v: number) => pad + (v / top) * (size - pad - 8);
  const y = (v: number) => size - pad - (v / top) * (size - pad - 8);
  const ticks = [0, top / 2, top];
  const line = (pts: typeof before) => pts.map((p) => x(p.predicted) + ',' + y(p.observed)).join(' ');
  return (
    <figure className="adapt-plot">
      <svg viewBox={`0 0 ${size} ${size}`} role="img" aria-label="Predicted versus actual AKI rate, before and after recalibration">
        <line x1={x(0)} y1={y(0)} x2={x(top)} y2={y(top)} className="diag" />
        {ticks.map((t) => (
          <g key={t}>
            <text x={x(t)} y={size - pad + 14} textAnchor="middle">{Math.round(t * 100)}%</text>
            <text x={pad - 4} y={y(t) + 3} textAnchor="end">{Math.round(t * 100)}%</text>
          </g>
        ))}
        <polyline points={line(before)} className="before" />
        <polyline points={line(after)} className="after" />
        {before.map((p, i) => <circle key={'b' + i} cx={x(p.predicted)} cy={y(p.observed)} r={2.6} className="before" />)}
        {after.map((p, i) => <circle key={'a' + i} cx={x(p.predicted)} cy={y(p.observed)} r={2.6} className="after" />)}
      </svg>
      <figcaption>
        Predicted (x) vs actual (y) 24 h AKI rate, later patients: <span className="before">before</span> and{' '}
        <span className="after">after</span> recalibration; on the diagonal = accurate.
      </figcaption>
    </figure>
  );
}
