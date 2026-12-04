/**
 * Unit alert setting: the locked alert policy v3, a false-alert budget from the alert-budget control study
 * (alert-budget-v1, docs/FINAL-ANALYSES.md section 3.2), or a site setting produced by the automatic adaptation to a
 * new record system (lib/site-adaptation.ts, page "Switch record system").
 *
 * The rule shape never changes: warn when the 24 h risk >= t and the 12 h risk >= t / 2. Policy v3 uses t = 21%.
 * For a budget B (false alerts per patient-day), t is the most sensitive threshold that Learn-then-Test testing
 * certified on the validation patients to stay within B with 95% confidence (method M1, locked model). The rates
 * below are that threshold's results on the 4,959 test patients (959 AKI events), copied from
 * artifacts/reports/alert_budget_v1/results.csv (policy v3) and budget_sweep.csv (budgets); tests/alert-budget.test.ts
 * checks them against those files. A site setting also recalibrates the displayed 24 h and 12 h risks. Settings change
 * only how this browser displays risks and warnings; stored predictions and exported files keep the locked policy.
 */
import type { Prediction } from './api.ts';
import { recalibrate, type Calibration } from './site-adaptation.ts';

export type SiteAdaptation = {
  system: string; // the new record system
  trainedOn: string;
  adaptedAt: string;
  localPatients: number;
  c24: Calibration; // local recalibration of the 24 h risk
  c12: Calibration; // and of the 12 h risk
  source: 'simulated' | 'uploaded';
};

export type AlertSetting = {
  id: string;
  budget: number | null; // null = locked policy v3
  threshold: number; // 24 h risk threshold t (the 12 h confirmation is t / 2)
  falseAlertsPerPatientDay: number;
  detection: number; // share of AKI events warned 0-24 h before onset
  ppv: number; // share of alerts that were followed by AKI
  leadHours: number; // median warning time before onset
  site?: SiteAdaptation;
};

export const POLICY_VERSION = 'validation-policy-v3';

export const ALERT_SETTINGS: AlertSetting[] = [
  { id: 'policy', budget: null, threshold: 0.21, falseAlertsPerPatientDay: 0.227, detection: 0.717, ppv: 0.335, leadHours: 11.6 },
  { id: '0.15', budget: 0.15, threshold: 0.285, falseAlertsPerPatientDay: 0.139, detection: 0.615, ppv: 0.403, leadHours: 11.0 },
  { id: '0.2', budget: 0.2, threshold: 0.24, falseAlertsPerPatientDay: 0.185, detection: 0.682, ppv: 0.366, leadHours: 11.1 },
  { id: '0.25', budget: 0.25, threshold: 0.205, falseAlertsPerPatientDay: 0.234, detection: 0.721, ppv: 0.33, leadHours: 11.7 },
  { id: '0.3', budget: 0.3, threshold: 0.18, falseAlertsPerPatientDay: 0.277, detection: 0.765, ppv: 0.31, leadHours: 12.1 },
  { id: '0.4', budget: 0.4, threshold: 0.135, falseAlertsPerPatientDay: 0.378, detection: 0.833, ppv: 0.269, leadHours: 12.5 },
];

const pct = (v: number) => (v * 100).toFixed(1).replace(/\.0$/, '') + '%';

export function settingLabel(s: AlertSetting) {
  const t = pct(s.threshold);
  if (s.site) return 'Adapted to ' + s.site.system + ' · budget ' + s.budget!.toFixed(2) + ' · threshold ' + t;
  return s.budget === null
    ? 'Locked policy v3 · threshold ' + t
    : 'Budget ' + s.budget.toFixed(2) + ' false alerts / patient-day · threshold ' + t;
}

function initial(): AlertSetting {
  try {
    const budget = new URLSearchParams(globalThis.location?.search ?? '').get('budget');
    return ALERT_SETTINGS.find((s) => s.budget !== null && s.budget === Number(budget)) ?? ALERT_SETTINGS[0];
  } catch {
    return ALERT_SETTINGS[0];
  }
}

let selected = initial();
let site: AlertSetting | null = null;
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};

export function getAlertSetting() {
  return selected;
}
/** Every selectable setting: policy v3, the budgets, and the site setting once one has been applied. */
export function alertSettings() {
  return site ? [...ALERT_SETTINGS, site] : ALERT_SETTINGS;
}
export function getSiteSetting() {
  return site;
}
export function setAlertSetting(id: string) {
  const next = alertSettings().find((s) => s.id === id);
  if (!next || next === selected) return;
  selected = next;
  notify();
}
/** Installs the adapted setting for the new record system and selects it. */
export function applySiteSetting(setting: AlertSetting) {
  site = { ...setting, id: 'site' };
  selected = site;
  notify();
}
/** Removes the site setting and returns to locked policy v3. */
export function rollBackSiteSetting() {
  site = null;
  selected = ALERT_SETTINGS[0];
  notify();
}
export function subscribeAlertSetting(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Prediction horizon in hours (origin to horizon end). */
export function horizonHours(p: Pick<Prediction, 'origin_time' | 'horizon_end'>) {
  return Math.round((Date.parse(p.horizon_end) - Date.parse(p.origin_time)) / 3600000);
}

/** A risk as the setting displays it: recalibrated for the new system when a site setting is active (12 h, 24 h). */
export function displayedRisk(risk: number, horizonH: number, s: AlertSetting = selected) {
  if (!s.site) return risk;
  if (horizonH === 24) return recalibrate(risk, s.site.c24);
  if (horizonH === 12) return recalibrate(risk, s.site.c12);
  return risk;
}

/**
 * The prediction as the selected setting would show and alert on it. A site setting recalibrates the 24 h and 12 h
 * risks. Only locked policy-v3 thresholds are replaced; the confirmation threshold keeps its ratio to the main
 * threshold (12 h >= t / 2).
 */
export function withAlertSetting<T extends Prediction | null | undefined>(p: T, s: AlertSetting = selected): T {
  if (!p || s.budget === null) return p;
  const threshold = p.threshold;
  const risk = displayedRisk(p.risk, horizonHours(p), s);
  if (!threshold?.locked || threshold.policy_version !== POLICY_VERSION) return risk === p.risk ? p : { ...p, risk };
  const scale = s.threshold / threshold.value;
  const confirmation = threshold.confirmation;
  const budget = s.budget.toFixed(2);
  return {
    ...p,
    risk,
    threshold: {
      ...threshold,
      value: s.threshold,
      confirmation: confirmation && {
        ...confirmation,
        value: confirmation.value * scale,
        risk: displayedRisk(confirmation.risk, confirmation.horizon_h, s),
      },
      policy_version: s.site ? 'site-adaptation · ' + s.site.system + ' · budget ' + budget : 'alert-budget-v1 · budget ' + budget,
      validation_run_id: s.site ? 'site-adaptation ' + s.site.adaptedAt : 'alert-budget-v1',
      selection_basis: s.site
        ? 'Adapted automatically to ' + s.site.system + ' from ' + s.site.localPatients.toLocaleString('en-US') +
          ' ' + s.site.source + ' local patients: Platt recalibration of the 24 h and 12 h risks, then the most ' +
          'sensitive threshold that Learn-then-Test testing certified to stay within ' + budget +
          ' false alerts per patient-day with 95% confidence. Check on later patients of that system: ' +
          s.falseAlertsPerPatientDay.toFixed(3) + ' false alerts per patient-day, ' + pct(s.detection) +
          ' of AKI events warned. Display setting only; not a clinical threshold.'
        : 'Policy v3 rule with a budget threshold: the most sensitive threshold that Learn-then-Test testing certified on ' +
          'validation patients to stay within ' + budget + ' false alerts per patient-day with 95% confidence. Test split: ' +
          s.falseAlertsPerPatientDay.toFixed(3) + ' false alerts per patient-day, ' + pct(s.detection) +
          ' of AKI events warned. Display setting only; not a clinical threshold.',
    },
  };
}
