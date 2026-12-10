import { useSyncExternalStore } from 'react';
import { Shuffle } from 'lucide-react';
import { Choice } from './choice';
import {
  ALERT_SETTINGS,
  SYSTEM_NAME,
  getAlertSetting,
  restoreHome,
  setAlertSetting,
  settingLabel,
  subscribeAlertSetting,
  wardSystem,
  type SystemId,
} from '@/lib/alert-budget';

/** The selected unit alert setting; components that call this re-render when it changes. */
export function useAlertSetting() {
  return useSyncExternalStore(subscribeAlertSetting, getAlertSetting, getAlertSetting);
}

const pct = (v: number) => String(Number((v * 100).toFixed(2))) + '%';
const rate = (v: number) => (v * 100).toFixed(1).replace(/\.0$/, '') + '%';
const SYSTEMS: SystemId[] = ['metavision', 'carevue'];

/**
 * The ward's record system and alert setting. `onSwitch` opens the record-system switch towards the other system
 * (`mv-cv` or `cv-mv`); going back to the model's home system restores its own setting at once.
 */
export function AlertBudgetPanel({ onSwitch }: { onSwitch: (direction: 'mv-cv' | 'cv-mv') => void }) {
  const s = useAlertSetting();
  const { system, home } = wardSystem(s);
  const site = s.site;
  const choose = (target: SystemId) => {
    if (target === system) return;
    if (target === home) restoreHome();
    else onSwitch(home === 'metavision' ? 'mv-cv' : 'cv-mv');
  };
  return (
    <section className={'panel budget-panel system-' + system} aria-label="Record system and alert setting">
      <div className="budget-head">
        <div>
          <h2>
            {SYSTEM_NAME[system]} ICU · {site ? 'setting adapted after the switch' : "the model's own setting"}
          </h2>
          <p className="muted">
            {site
              ? `The switch adapted the alerts on ${site.localPatients.toLocaleString('en-US')} local ${SYSTEM_NAME[system]} patients: risks recalibrated, threshold certified for the unit's false-alert budget. The four cases below use it.`
              : `The model's home record system. Switch to ${SYSTEM_NAME[SYSTEMS.find((x) => x !== system)!]} to see the alerts adapt; choose here how many false alerts the unit accepts.`}
          </p>
        </div>
        <div className="budget-controls">
          <div className="system-toggle" role="group" aria-label="ICU record system">
            <span>Record system</span>
            {SYSTEMS.map((x) => (
              <button key={x} className={x === system ? 'active ' + x : x} onClick={() => choose(x)} aria-pressed={x === system}>
                {x !== system && x !== home && <Shuffle size={13} />}
                {SYSTEM_NAME[x]}
                {x === home && <small className="original-tag">original setting</small>}
              </button>
            ))}
          </div>
          {!site && (
            <Choice
              value={s.id}
              onChange={setAlertSetting}
              options={ALERT_SETTINGS.map((o) => ({ value: o.id, label: settingLabel(o) }))}
              label="False-alert budget"
            />
          )}
        </div>
      </div>
      <dl className="budget-stats">
        <div>
          <dt>Warning rule</dt>
          <dd>
            24 h risk ≥ {pct(s.threshold)}
            <small>and 12 h risk ≥ {pct(s.threshold / 2)}{site ? ' · recalibrated risks' : ''}</small>
          </dd>
        </div>
        <div>
          <dt>False alerts per patient-day</dt>
          <dd>
            {s.falseAlertsPerPatientDay.toFixed(3)}
            <small>
              {s.budget === null
                ? 'no stated budget'
                : 'budget ' + s.budget.toFixed(2) + (s.falseAlertsPerPatientDay <= s.budget ? ' · met' : ' · exceeded')}
              {site && ' · without adapting ' + site.unadapted.falseAlertsPerPatientDay.toFixed(3)}
            </small>
          </dd>
        </div>
        <div>
          <dt>AKI events warned</dt>
          <dd>
            {rate(s.detection)}
            <small>0-24 h before onset{site && ' · without adapting ' + rate(site.unadapted.detection)}</small>
          </dd>
        </div>
        <div>
          <dt>Alerts followed by AKI</dt>
          <dd>
            {rate(s.ppv)}
            <small>median warning {s.leadHours.toFixed(1)} h ahead</small>
          </dd>
        </div>
      </dl>
      <p className="form-help">
        {site
          ? `Rates from ${site.checkPatients.toLocaleString('en-US')} later ${site.source === 'real' ? 'real' : 'synthetic'} ${SYSTEM_NAME[system]} patients who took no part in the adaptation (switch page, step 7). Click ${SYSTEM_NAME[home]} to return to the original setting (no recalibration needed on the model's own system).`
          : 'Rates from the held-out test split (4,959 ICU patients, 959 AKI events).'}
      </p>
    </section>
  );
}
