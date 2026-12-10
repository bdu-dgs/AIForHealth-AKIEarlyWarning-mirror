/**
 * "Switch record system": what happens when the AKI model moves to an ICU that charts with another record system,
 * and how the alert layer adapts itself from the new system's first local patients (lib/site-adaptation.ts, run in a
 * web worker). Public site: two synthetic datasets and a stand-in model trained in the browser. Local website: the
 * same steps on real MIMIC-III patients scored by the real model (aggregate numbers only on screen).
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Circle,
  Database,
  Download,
  Loader2,
  Lock,
  Upload,
  XCircle,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Choice } from './choice';
import { STATIC_DEMO } from '@/lib/api';
import { applySite } from '@/lib/alert-budget';
import {
  DEFAULT_SEED,
  POLICY_V3_THRESHOLD,
  SYSTEMS,
  SYSTEM_LABEL,
  type AdaptationCore,
  type AdaptationInput,
  type Calibration,
  type DatasetSummary,
  type Guarantee,
  type Metrics,
  type SampleRow,
  type StandInModel,
  type SystemId,
} from '@/lib/site-adaptation';
import type { Direction, WorkerRequest } from '@/lib/site-adaptation.worker';

const SCENARIOS: { value: Direction; label: string; trainedOn: SystemId; newSystem: SystemId }[] = [
  { value: 'mv-cv', label: 'Model trained on MetaVision → CareVue ICU', trainedOn: 'metavision', newSystem: 'carevue' },
  { value: 'cv-mv', label: 'Model trained on CareVue → MetaVision ICU', trainedOn: 'carevue', newSystem: 'metavision' },
];
const SHORT: Record<SystemId, string> = { carevue: 'CareVue', metavision: 'MetaVision' };
/** The same move in the MIMIC-III study (docs/FINAL-ANALYSES.md 2.4 and 3.1-3.2; test patients of the new system). */
const STUDY: Record<SystemId, { oe: [number, number]; falseAlerts: number; detection: number; heldOld: number; heldLocal: number }> = {
  metavision: { oe: [1.16, 1.01], falseAlerts: 0.19, detection: 0.674, heldOld: 1, heldLocal: 1 },
  carevue: { oe: [0.86, 0.93], falseAlerts: 0.258, detection: 0.67, heldOld: 0.646, heldLocal: 0.976 },
};
/** The recorded local-website run (public/video/); shown only on the public site. */
const REPEATS = 40;
const STEPS = ['model', 'collect', 'label', 'drift', 'recalibrate', 'certify', 'check', 'result'] as const;

const pct = (v: number, d = 1) => (v * 100).toFixed(d) + '%';
const num = (v: number) => v.toLocaleString('en-US');
type Source = 'synthetic' | 'real' | 'uploaded';
type ModelInfo = { text: ReactNode; auroc?: number; oe?: number };
type Outcome = {
  core: AdaptationCore;
  source: Source;
  system: string;
  trainedOn: string;
  newSystem?: SystemId;
  model: ModelInfo;
  oldSystemOE?: number;
  guarantee?: WorkerRequest;
};
type RealStatus = { available: boolean; files?: Record<string, { patients: number; rows: number; observed_over_expected_24h: number }> };

function useWorker(onMessage: (m: { kind: string; [k: string]: unknown }) => void) {
  const worker = useRef<Worker | null>(null);
  const handler = useRef(onMessage);
  handler.current = onMessage;
  useEffect(() => {
    const w = new Worker(new URL('../../lib/site-adaptation.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (e) => handler.current(e.data);
    worker.current = w;
    w.postMessage({ kind: 'preview' } satisfies WorkerRequest);
    return () => w.terminate();
  }, []);
  return (request: WorkerRequest) => worker.current?.postMessage(request);
}

export function SystemSwitch({ onOpenWard }: { onOpenWard: () => void }) {
  const [data, setData] = useState<'synthetic' | 'real'>('synthetic');
  const [real, setReal] = useState<RealStatus | null>(null);
  const [scenario, setScenario] = useState<Direction>('mv-cv');
  const [budgetText, setBudgetText] = useState('0.25');
  const [patients, setPatients] = useState('1000');
  const [seed, setSeed] = useState(DEFAULT_SEED);
  const [running, setRunning] = useState(false);
  const [loadingReal, setLoadingReal] = useState(false);
  const [preview, setPreview] = useState<{ summary: DatasetSummary; sample: SampleRow[] }[] | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [shown, setShown] = useState(0); // steps revealed
  const [collected, setCollected] = useState(0);
  const [guarantee, setGuarantee] = useState<Guarantee | null>(null);
  const [guaranteeDone, setGuaranteeDone] = useState(0);
  const [error, setError] = useState('');
  const [applied, setApplied] = useState(false);
  const pending = useRef<Omit<Outcome, 'core' | 'model' | 'oldSystemOE'> | null>(null);
  const choice = SCENARIOS.find((s) => s.value === scenario)!;
  const budget = Number(budgetText);
  const budgetValid = budget >= 0.05 && budget <= 1;

  useEffect(() => {
    if (STATIC_DEMO) return;
    fetch('/api/system-switch/real')
      .then((r) => (r.ok ? r.json() : { available: false }))
      .then((s: RealStatus) => {
        setReal(s);
        if (s.available) {
          setData('real');
          setPatients('2000'); // real local samples of 1,000 meet the budget about 9 times in 10; 2,000 about 19 in 20
        }
      })
      .catch(() => setReal({ available: false }));
  }, []);

  const post = useWorker((m) => {
    if (m.kind === 'error') {
      setRunning(false);
      setLoadingReal(false);
      setError(String(m.message));
    } else if (m.kind === 'preview') setPreview(m.result as typeof preview);
    else if (m.kind === 'loading') setLoadingReal(true);
    else if (m.kind === 'file') download(new Blob([String(m.text)], { type: 'text/csv' }), String(m.name));
    else if (m.kind === 'progress') setGuaranteeDone(Number(m.done));
    else if (m.kind === 'guarantee') setGuarantee(m.result as Guarantee);
    else if (m.kind === 'adapt' || m.kind === 'csv' || m.kind === 'real') {
      setLoadingReal(false);
      const p = pending.current!;
      if (m.kind === 'adapt') {
        const r = m.result as AdaptationCore & { model: StandInModel; oldSystemOE: number };
        setOutcome({
          ...p,
          core: r,
          oldSystemOE: r.oldSystemOE,
          model: {
            text: (
              <>
                Risk model for the 24 h and 12 h horizons, trained just now in this browser on{' '}
                {num(r.model.patients)} synthetic {SHORT[r.model.trainedOn]} patients.
              </>
            ),
            auroc: r.model.auroc24,
            oe: r.model.oe,
          },
        });
      } else if (m.kind === 'real') {
        const r = m.result as AdaptationCore & { oldSystemOE: number; oldAuroc24: number; poolPatients: number };
        setOutcome({
          ...p,
          core: r,
          oldSystemOE: r.oldSystemOE,
          model: {
            text: (
              <>
                The project's LightGBM model (246 inputs) retrained on {p.trainedOn} patients only (study
                system-shift-v1), loaded on this computer. Its hourly 24 h and 12 h risks for real MIMIC-III ICU
                patients were computed beforehand (scripts/export_real_switch_data.py); patient rows never leave this
                computer and the page shows aggregate numbers only.
              </>
            ),
            auroc: r.oldAuroc24,
            oe: r.oldSystemOE,
          },
        });
      } else
        setOutcome({
          ...p,
          core: m.result as AdaptationCore,
          model: { text: <>Your risks from the uploaded file (whatever model produced them).</> },
        });
    }
  });

  const start = (request: WorkerRequest, meta: NonNullable<typeof pending.current>) => {
    setError('');
    setOutcome(null);
    setApplied(false);
    setGuarantee(null);
    setGuaranteeDone(0);
    setShown(0);
    setCollected(0);
    setRunning(true);
    pending.current = meta;
    post(request);
  };
  const run = (sample = seed, which = choice, b = budget, n = Number(patients)) => {
    setSeed(sample);
    const meta = { system: SHORT[which.newSystem], trainedOn: SHORT[which.trainedOn], newSystem: which.newSystem };
    if (data === 'real') {
      start(
        { kind: 'real', direction: which.value, budget: b, localPatients: n, seed: sample },
        { ...meta, source: 'real', guarantee: { kind: 'realGuarantee', direction: which.value, budget: b, localPatients: n, repeats: REPEATS } },
      );
      return;
    }
    const input: AdaptationInput = { trainedOn: which.trainedOn, newSystem: which.newSystem, budget: b, localPatients: n, seed: sample };
    start({ kind: 'adapt', input }, { ...meta, source: 'synthetic', guarantee: { kind: 'guarantee', input, repeats: REPEATS } });
  };
  const upload = async (file: File) => {
    const text = await file.text();
    start({ kind: 'csv', text, budget }, { source: 'uploaded', system: 'your site (' + file.name + ')', trainedOn: 'your model' });
  };

  // `?run=cv-mv` or `?run=mv-cv` (optionally `&budget=0.2`) starts the switch on opening, e.g. for a presentation.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const pick = SCENARIOS.find((x) => x.value === q.get('run'));
    if (!pick || (!STATIC_DEMO && real === null)) return;
    const b = Number(q.get('budget') ?? 0.25);
    setScenario(pick.value);
    setBudgetText(String(b));
    run(DEFAULT_SEED, pick, b, real?.available ? 2000 : 1000);
    window.history.replaceState(null, '', window.location.pathname);
  }, [real]);

  // Reveal: one step every 0.6 s, with the local patients counted up in step 2.
  useEffect(() => {
    if (!outcome) return;
    const total = outcome.core.local.patients;
    if (shown === 1 && collected < total) {
      const t = setTimeout(() => setCollected((c) => Math.min(total, c + Math.ceil(total / 25))), 40);
      return () => clearTimeout(t);
    }
    if (shown < STEPS.length - 1) {
      const t = setTimeout(() => setShown((s) => s + 1), shown === 0 ? 700 : 600);
      return () => clearTimeout(t);
    }
    if (running) {
      setRunning(false);
      // A finished switch puts its setting on the ward, which is now on the new system.
      const c = outcome.core;
      if (outcome.source !== 'uploaded' && outcome.newSystem && c.threshold !== null && c.after) {
        applySite(
          {
            system: outcome.newSystem,
            trainedOn: outcome.newSystem === 'carevue' ? 'metavision' : 'carevue',
            source: outcome.source === 'real' ? 'real' : 'synthetic',
            localPatients: c.local.patients,
            checkPatients: c.checkPatients,
            c24: c.localCalibration.c24,
            c12: c.localCalibration.c12,
            unadapted: { falseAlertsPerPatientDay: c.before.falseAlertsPerPatientDay, detection: c.before.detection },
          },
          budget,
          c.threshold,
          {
            falseAlertsPerPatientDay: c.after.falseAlertsPerPatientDay,
            detection: c.after.detection,
            ppv: c.after.ppv,
            leadHours: c.after.leadHours,
          },
        );
        setApplied(true);
      }
      if (outcome.guarantee) post(outcome.guarantee);
    }
  }, [outcome, collected, shown, running]);

  const exportConfig = (o: Outcome) => {
    const c = o.core;
    const config = {
      kind: 'aki-site-alert-configuration',
      record_system: o.system,
      model_trained_on: o.trainedOn,
      data: o.source === 'real' ? 'real MIMIC-III patients (local computer)' : o.source === 'synthetic' ? 'synthetic patients' : 'uploaded site file',
      adapted_at: new Date().toISOString(),
      local_patients: c.local.patients,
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
  const drift = c ? Math.abs(c.oe.localBefore - 1) > 0.05 : false;
  const study = o?.source === 'synthetic' && o.newSystem ? STUDY[o.newSystem] : null;
  const isReal = data === 'real';
  const realFiles = real?.files;
  const file = (part: string) => realFiles?.[scenario + '_' + part + '.csv'];

  return (
    <div className="adapt">
      <section className="panel adapt-setup adapt-intro">
        <div className="adapt-setup-text">
          <h2>Move the model to an ICU with another record system</h2>
          <p className="muted">
            MIMIC-III has two ICU record systems, CareVue (2001-2008) and MetaVision (2008-2012). Moved from one to
            the other, the model still ranks patients well, but its risks drift and the fixed threshold gives the wrong
            number of alerts. The repair needs no retraining and no chart review: from the new system's first patients,
            (1) recalibrate the risks and (2) certify a threshold for the unit's false-alert budget. When the eight
            steps finish, the ward switches to the new system with that setting.
          </p>
        </div>
        {STATIC_DEMO ? (
          <div className="adapt-why">
            <h3>
              <Lock size={15} /> About this demonstration
            </h3>
            <ul>
              <li>
                The patients are synthetic: two ICU populations generated in your browser whose differences copy
                CareVue and MetaVision (real MIMIC-III patients cannot be published).
              </li>
              <li>
                Every step runs live and is the project's own method. On real MIMIC-III patients the same code
                reproduces the study, where the switch kept the false-alert budget in 98-100% of repeats (65% without
                local data).
              </li>
            </ul>
          </div>
        ) : (
          <div className="adapt-why">
            <h3>
              <Database size={15} /> Data
            </h3>
            <Choice
              value={data}
              onChange={(v) => {
                setData(v as 'synthetic' | 'real');
                setPatients(v === 'real' ? '2000' : '1000');
                setOutcome(null);
                setGuarantee(null);
              }}
              options={[
                { value: 'real', label: 'Real MIMIC-III patients (this computer only)' },
                { value: 'synthetic', label: 'Synthetic patients (as on the public site)' },
              ]}
              label="Data source"
            />
            {isReal && real && !real.available && (
              <p className="form-error">
                The real data has not been exported on this computer: run scripts/export_real_switch_data.py with the
                research environment.
              </p>
            )}
            {isReal && real?.available && (
              <p className="form-help">
                Real model scores and outcomes stay on this computer. The screen shows only aggregate numbers (counts,
                rates, calibration groups); no patient rows.
              </p>
            )}
          </div>
        )}
      </section>

      {isReal ? (
        realFiles && (
          <section className="panel adapt-datasets">
            <h2>The data: real MIMIC-III ICU patients</h2>
            <div className="adapt-dataset-grid three">
              <RealCard title={'Old system: ' + SYSTEM_LABEL[choice.trainedOn]} role="Validation patients of the system the model was trained on" f={file('old')} />
              <RealCard title={'New system: ' + SYSTEM_LABEL[choice.newSystem]} role="Validation patients: the first local patients are drawn from these" f={file('local')} />
              <RealCard title={'New system, later patients'} role="Test patients: only for checking the result" f={file('later')} />
            </div>
          </section>
        )
      ) : (
        <section className="panel adapt-datasets">
          <h2>The data: two synthetic record systems</h2>
          <p className="muted">
            Same kind of ICU patients and the same biology; the two systems differ the way the study found MIMIC's two
            systems differ. Each dataset is generated in this browser (no real patient data).
          </p>
          {preview ? (
            <div className="adapt-dataset-grid">
              {preview.map((d) => (
                <DatasetCard key={d.summary.system} d={d} onDownload={() => post({ kind: 'dataset', system: d.summary.system })} />
              ))}
            </div>
          ) : (
            <p className="muted">
              <Loader2 size={14} className="spin" /> Generating…
            </p>
          )}
          <div className="adapt-differences">
            <h3>What differs, and what it does to a model trained on the other system</h3>
            <ol>
              <li>
                <strong>Patient mix.</strong> MetaVision has more surgical (mostly cardiac) admissions:{' '}
                {pct(SYSTEMS.metavision.surgical, 0)} vs {pct(SYSTEMS.carevue.surgical, 0)}. Their AKI risk is higher, and
                the model's inputs do not show it, so a CareVue model under-predicts on MetaVision. (Study: the
                CareVue → MetaVision under-prediction is a baseline-risk change.)
              </li>
              <li>
                <strong>How lab values are recorded.</strong> CareVue records BUN about{' '}
                {pct(SYSTEMS.carevue.bunScale - 1, 0)} higher for the same patient, so a MetaVision model reads CareVue
                patients as sicker and over-predicts. (Study: the MetaVision → CareVue over-prediction comes from other lab
                values.)
              </li>
              <li>
                <strong>Charting rhythm.</strong> Creatinine every {SYSTEMS.carevue.creatinineEvery} h in CareVue,
                every {SYSTEMS.metavision.creatinineEvery} h in MetaVision.
              </li>
            </ol>
          </div>
        </section>
      )}

      <section className="panel adapt-setup">
        <div className="adapt-form wide">
          <label>
            <span>Switch</span>
            <Choice value={scenario} onChange={(v) => setScenario(v as Direction)} options={SCENARIOS} label="Record system switch" />
          </label>
          <label>
            <span>Unit false-alert budget (per patient-day)</span>
            <Input type="number" min={0.05} max={1} step={0.01} value={budgetText} onChange={(e) => setBudgetText(e.target.value)} aria-invalid={!budgetValid} />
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
          <div className="adapt-actions">
            <Button disabled={running || !budgetValid || (isReal && !real?.available)} onClick={() => run()}>
              {running ? <Loader2 size={16} className="spin" /> : <ArrowRight size={16} />}
              Switch to {SHORT[choice.newSystem]}
            </Button>
            {!isReal && (
              <>
                <label className={'adapt-upload' + (running || !budgetValid ? ' disabled' : '')}>
                  <Upload size={15} />
                  Adapt from a site file (CSV)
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
                  Example site file
                </Button>
              </>
            )}
          </div>
          {!budgetValid && <p className="form-error">Enter a budget between 0.05 and 1 false alerts per patient-day.</p>}
          {loadingReal && (
            <p className="muted">
              <Loader2 size={14} className="spin" /> Loading the real patients' risks from this computer…
            </p>
          )}
          {error && <p className="form-error">{error}</p>}
        </div>
      </section>

      {o && c && (
        <ol className="adapt-steps">
          <Step n={1} state={status(0)} title={'The model, trained on ' + o.trainedOn}>
            <p>{o.model.text}</p>
            {o.model.auroc !== undefined && (
              <p>
                On {o.trainedOn} patients it has not seen: AUROC (24 h) <strong>{o.model.auroc.toFixed(3)}</strong>,
                actual / predicted AKI <strong>{o.model.oe!.toFixed(2)}</strong>, so its risks are accurate at home.
              </p>
            )}
          </Step>
          <Step n={2} state={status(1)} title={'Collect the first local patients on ' + o.system}>
            <div className="adapt-progress" aria-label="Local patients collected">
              <div style={{ width: (100 * collected) / c.local.patients + '%' }} />
            </div>
            <p>
              <strong>{num(collected)}</strong> / {num(c.local.patients)} patients monitored ·{' '}
              {num(Math.round((c.local.patientHours * collected) / c.local.patients))} patient-hours of hourly risks from
              the unchanged model.
            </p>
          </Step>
          <Step n={3} state={status(2)} title="Label outcomes automatically">
            <p>
              For every monitored hour, "AKI within 24 h" and "within 12 h" come from the patient's own later creatinine
              (KDIGO rule), so no chart review is needed: <strong>{num(c.local.akiEvents)}</strong> AKI events,{' '}
              {num(c.local.labelledHours)} labelled hours.
            </p>
          </Step>
          <Step n={4} state={status(3)} title="Check the risks against what happened" warn={drift}>
            <p>
              Actual / predicted AKI within 24 h on the local patients: <strong>{c.oe.localBefore.toFixed(2)}</strong>
              {o.oldSystemOE !== undefined && <> (on {o.trainedOn}: {o.oldSystemOE.toFixed(2)})</>}.{' '}
              {drift ? (
                <span className="adapt-bad">
                  The risks have drifted: the model {c.oe.localBefore > 1 ? 'under' : 'over'}-predicts by about{' '}
                  {pct(Math.abs(c.oe.localBefore - 1), 0)}.
                </span>
              ) : (
                <span className="adapt-good">Within 5% of the actual rate.</span>
              )}
              {study && <small> MIMIC study, same move: {study.oe[0].toFixed(2)}.</small>}
            </p>
          </Step>
          <Step n={5} state={status(4)} title="Fix 1 · Recalibrate the risks">
            <div className="adapt-two">
              <div>
                <p>Platt refit on the local patients (two numbers per horizon):</p>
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
          <Step n={6} state={status(5)} title="Fix 2 · Certify the alert threshold for the budget">
            <p>
              Thresholds are tested from strict to loose on the local patients. Each must show, with 95% confidence, at
              most {budget.toFixed(2)} false alerts per patient-day; testing stops at the first failure.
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
          <Step n={7} state={status(6)} title={'Check on later patients of ' + o.system}>
            <Comparison before={c.before} after={c.after} budget={budget} patients={c.checkPatients} />
            {study && (
              <p className="muted">
                MIMIC study, policy v3 unchanged after the same move: {study.falseAlerts.toFixed(3)} false alerts per
                patient-day, {pct(study.detection)} of AKI events warned.
              </p>
            )}
          </Step>
          <Step n={8} state={status(7)} title={'New alert setting for ' + o.system}>
            {c.threshold === null || !c.after ? (
              <p>Nothing to deploy yet: collect more local patients and run again.</p>
            ) : (
              <p>
                Deploy: recalibrate the 24 h and 12 h risks with the two formulas above and warn at{' '}
                <strong>{pct(c.threshold)}</strong>. On later patients this keeps{' '}
                <strong>{c.after.falseAlertsPerPatientDay.toFixed(3)}</strong> false alerts per patient-day (budget{' '}
                {budget.toFixed(2)}) and warns before <strong>{pct(c.after.detection)}</strong> of AKI events. Built from{' '}
                {num(c.local.patients)} local patients in {o.source === 'real' ? 'seconds' : 'about a second'}, with no
                retraining.
              </p>
            )}
            {applied && (
              <div className="adapt-open-ward">
                <span>
                  The ward is now on <strong>{o.system}</strong> with this setting.
                </span>
                <Button onClick={onOpenWard}>
                  Open the {o.system} ward <ArrowRight size={15} />
                </Button>
              </div>
            )}
            <div className="adapt-actions">
              {c.threshold !== null && (
                <Button variant="outline" onClick={() => exportConfig(o)}>
                  <Download size={14} /> Site configuration (JSON)
                </Button>
              )}
              {o.source !== 'uploaded' && (
                <Button variant="ghost" disabled={running} onClick={() => run(1 + Math.floor(Math.random() * 1e9))}>
                  Repeat with another local sample
                </Button>
              )}
            </div>
          </Step>
        </ol>
      )}

      {o?.guarantee && shown === STEPS.length - 1 && !running && (
        <section className="panel adapt-guarantee">
          <h2>Does the budget really hold?</h2>
          <p className="muted">
            The adaptation is repeated on {REPEATS} fresh samples of {num(c!.local.patients)} local patients, and each
            result is checked on{' '}
            {o.source === 'real' ? 'the ' + num(c!.checkPatients) + ' later (test) patients' : '20,000 later patients'} of{' '}
            {o.system}. For comparison, the threshold is also certified on {o.trainedOn} patients only (no local data).
          </p>
          {guarantee ? (
            <div className="adapt-bars">
              <Bar label={'Threshold from ' + o.trainedOn + ' patients (no local data)'} value={guarantee.oldSystemThreshold} study={study?.heldOld} />
              <Bar label={'Adapted on ' + o.system + ' patients'} value={guarantee.localAdaptation} study={study?.heldLocal} good />
              <p className="form-help">
                Share of repeats within budget; the guarantee asks for at least 95% (with {REPEATS} repeats this share
                varies by about ±3 points).{study && ' MIMIC study values in grey (500 redraws of real calibration patients).'}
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
        <h3>What runs here</h3>
        <p>
          The procedure is the project's own method, ported to the browser: Platt recalibration, then Learn-then-Test
          certification with a patient-clustered test (src/aki_report/budget.py), on the alert rule of policy v3 (24 h
          risk ≥ t and 12 h risk ≥ t / 2, 12 h cooldown). On the real MIMIC-III data this port reproduces the study's
          numbers exactly (for example 0.190 false alerts per patient-day and 67.4% of AKI events warned for policy v3
          after the CareVue → MetaVision move).
          {!isReal &&
            ' A site can run the same steps on its own risks with "Adapt from a site file"; the file stays in this browser. Columns: patient_id, icu_hour, risk_24h, risk_12h, aki_onset_hour (empty without AKI), icu_discharge_hour; optional label_24h and label_12h.'}
        </p>
      </section>
    </div>
  );
}

function DatasetCard({ d, onDownload }: { d: { summary: DatasetSummary; sample: SampleRow[] }; onDownload: () => void }) {
  const s = d.summary;
  return (
    <article className={'adapt-dataset ' + s.system}>
      <h3>{SYSTEM_LABEL[s.system]}</h3>
      <dl>
        <div><dt>Patients</dt><dd>{num(s.patients)}</dd></div>
        <div><dt>Patient-hours</dt><dd>{num(s.patientHours)}</dd></div>
        <div><dt>Develop AKI while monitored</dt><dd>{pct(s.akiPatients / s.patients)}</dd></div>
        <div><dt>Surgical admissions</dt><dd>{pct(s.surgicalShare, 0)}</dd></div>
        <div><dt>Creatinine charted</dt><dd>every {s.creatinineEvery} h</dd></div>
        <div><dt>Median BUN as recorded</dt><dd>{s.medians.bun.toFixed(1)} mg/dL</dd></div>
      </dl>
      <table className="adapt-table adapt-sample">
        <thead>
          <tr>
            <th>Patient</th>
            <th>ICU h</th>
            <th>Creat.</th>
            <th>Δ 24 h</th>
            <th>Urine</th>
            <th>BUN</th>
            <th>AKI ≤ 24 h</th>
          </tr>
        </thead>
        <tbody>
          {d.sample.map((r) => (
            <tr key={r.patient + r.hour}>
              <td>{r.patient}</td>
              <td>{r.hour}</td>
              <td>{r.creatinine.toFixed(2)}</td>
              <td>{(r.creatinineChange >= 0 ? '+' : '') + r.creatinineChange.toFixed(2)}</td>
              <td>{r.urineOutput.toFixed(2)}</td>
              <td>{r.bun.toFixed(0)}</td>
              <td>{r.aki24 === 1 ? 'yes' : r.aki24 === 0 ? 'no' : '–'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <Button variant="ghost" size="sm" onClick={onDownload}>
        <Download size={14} /> Download all {num(s.patients)} patients (CSV)
      </Button>
    </article>
  );
}

function RealCard({ title, role, f }: { title: string; role: string; f?: { patients: number; rows: number; observed_over_expected_24h: number } }) {
  return (
    <article className="adapt-dataset">
      <h3>{title}</h3>
      <p className="muted">{role}</p>
      {f && (
        <dl>
          <div><dt>Patients</dt><dd>{num(f.patients)}</dd></div>
          <div><dt>Patient-hours</dt><dd>{num(f.rows)}</dd></div>
        </dl>
      )}
    </article>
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
        Predicted (x) vs actual (y) 24 h AKI rate, later patients in ten equal groups: <span className="before">before</span>{' '}
        and <span className="after">after</span> recalibration; on the diagonal = accurate.
      </figcaption>
    </figure>
  );
}
