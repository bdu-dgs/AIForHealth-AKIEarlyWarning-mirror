import { useSyncExternalStore } from 'react';
import { RotateCcw, Shuffle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Choice } from './choice';
import {
  alertSettings,
  getAlertSetting,
  getSiteSetting,
  rollBackSiteSetting,
  setAlertSetting,
  settingLabel,
  subscribeAlertSetting,
} from '@/lib/alert-budget';

/** The selected unit alert setting; components that call this re-render when it changes. */
export function useAlertSetting() {
  return useSyncExternalStore(subscribeAlertSetting, getAlertSetting, getAlertSetting);
}

const pct = (v: number) => (v * 100).toFixed(1).replace(/\.0$/, '') + '%';

export function AlertBudgetPanel({ onAdapt }: { onAdapt?: () => void }) {
  const s = useAlertSetting();
  const site = getSiteSetting();
  return (
    <section className="panel budget-panel" aria-label="Unit alert setting">
      <div className="budget-head">
        <div>
          <h2>Unit alert setting</h2>
          <p className="muted">
            Choose how many false alerts the unit accepts. The threshold is the most sensitive one certified on
            {s.site ? ' local patients of ' + s.site.system : ' validation patients'} to stay within that budget with
            95% confidence (Learn-then-Test).
          </p>
        </div>
        <Choice
          value={s.id}
          onChange={setAlertSetting}
          options={alertSettings().map((o) => ({ value: o.id, label: settingLabel(o) }))}
          label="False-alert budget"
        />
      </div>
      {site?.site && (
        <div className="budget-site">
          <Shuffle size={15} />
          <span>
            {s.site ? 'Active: ' : 'Available: '}setting adapted automatically to <strong>{site.site.system}</strong> on{' '}
            {site.site.adaptedAt} from {site.site.localPatients.toLocaleString('en-US')} {site.site.source} local
            patients (risks recalibrated, threshold certified for budget {site.budget!.toFixed(2)}).
          </span>
          {onAdapt && (
            <Button variant="ghost" size="sm" onClick={onAdapt}>
              Details
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={rollBackSiteSetting}>
            <RotateCcw size={14} /> Roll back
          </Button>
        </div>
      )}
      <dl className="budget-stats">
        <div>
          <dt>Warning rule</dt>
          <dd>
            24 h risk ≥ {pct(s.threshold)}
            <small>and 12 h risk ≥ {pct(s.threshold / 2)}{s.site ? ' (recalibrated risks)' : ''}</small>
          </dd>
        </div>
        <div>
          <dt>False alerts per patient-day</dt>
          <dd>
            {s.falseAlertsPerPatientDay.toFixed(3)}
            <small>{s.budget === null ? 'no stated budget' : 'budget ' +
                  s.budget.toFixed(2) +
                  (s.falseAlertsPerPatientDay <= s.budget ? ' · met' : ' · exceeded')}</small>
          </dd>
        </div>
        <div>
          <dt>AKI events warned</dt>
          <dd>
            {pct(s.detection)}
            <small>0-24 h before onset</small>
          </dd>
        </div>
        <div>
          <dt>Alerts followed by AKI</dt>
          <dd>
            {pct(s.ppv)}
            <small>median warning {s.leadHours.toFixed(1)} h ahead</small>
          </dd>
        </div>
      </dl>
      <p className="form-help">
        {s.site
          ? 'Rates are from the check on later ' + s.site.source + ' patients of ' + s.site.system +
            '. The patients shown here keep their recorded model risks; their 24 h and 12 h risks are displayed ' +
            'recalibrated for ' + s.site.system + '.'
          : 'Rates are from the held-out test split (4,959 ICU patients, 959 AKI events). Changing the setting re-applies the ' +
            'rule to the patients shown here; stored predictions and exported files keep the locked policy v3.'}
      </p>
    </section>
  );
}
