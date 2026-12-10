import { useState } from 'react';
import { FlaskConical } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Choice } from '@/components/clinical/choice';
import { post, type Patient } from '@/lib/api';
import { TRY_METRICS, type Measured } from '@/lib/try-metrics';
import { useAlertSetting } from '@/components/clinical/alert-budget-panel';
import { siteRisk } from '@/lib/alert-budget';

const pct = (v: number) => (100 * v).toFixed(1) + '%';

/** Public demo: add one measurement to a synthetic patient and let the browser model rescore it. */
export function TryModel({ patient, onDone }: { patient: Patient; onDone: () => void }) {
  const [metric, setMetric] = useState('creatinine');
  const [value, setValue] = useState(String(TRY_METRICS.creatinine.example));
  const [result, setResult] = useState<Measured | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const m = TRY_METRICS[metric];
  const setting = useAlertSetting();
  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      setResult(await post<Measured>('/demo/measure', { patient_id: patient.patient_id, metric, value: Number(value) }));
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The value could not be added');
    } finally {
      setBusy(false);
    }
  };
  // Shown as the ward shows risks: under a switched system's setting they are recalibrated and its threshold applies.
  const view = (r: { risk24: number; risk12: number }) => ({ risk24: siteRisk(r.risk24, 24, setting), risk12: siteRisk(r.risk12, 12, setting) });
  const threshold = setting.threshold;
  const before = result?.before && view(result.before);
  const after = result && view(result.after);
  const warned = after && after.risk24 >= threshold && after.risk12 >= threshold / 2;
  return (
    <section className="panel try-model">
      <div>
        <h2>
          <FlaskConical size={18} /> Try the model: add a new result for {patient.name.split(' (')[0]}
        </h2>
        <p className="muted">
          The model runs in your browser: add a value at the current ICU hour and it recomputes all 246 inputs and
          the risks in milliseconds. Restart removes added values. It predicts AKI that has not started yet; a
          creatinine already 1.5 times baseline means AKI is present.
        </p>
      </div>
      <div className="try-form">
        <Choice
          value={metric}
          onChange={(v) => {
            setMetric(v);
            setValue(String(TRY_METRICS[v].example));
          }}
          options={Object.entries(TRY_METRICS).map(([k, x]) => ({ value: k, label: x.label }))}
          label="Measurement"
        />
        <label>
          <Input value={value} onChange={(e) => setValue(e.target.value)} inputMode="decimal" aria-label={'Value in ' + m.unit} />
          <small>{m.unit}</small>
        </label>
        <Button disabled={busy} onClick={() => void submit()}>
          Add and rescore
        </Button>
      </div>
      {error && <p className="form-error">{error}</p>}
      {result && after && (
        <p className={'try-result ' + (warned ? 'warn' : 'ok')}>
          ICU hour {result.hour}: 24 h risk {before ? pct(before.risk24) + ' → ' : ''}
          <strong>{pct(after.risk24)}</strong>, 12 h risk {before ? pct(before.risk12) + ' → ' : ''}
          <strong>{pct(after.risk12)}</strong> ·{' '}
          {warned
            ? 'AKI warning (both risks over their thresholds)'
            : `no warning (needs 24 h ≥ ${pct(threshold)} and 12 h ≥ ${pct(threshold / 2)})`}{' '}
          · {result.rescored} hours rescored in {Math.max(1, Math.round(result.ms))} ms
        </p>
      )}
    </section>
  );
}
