/** Public demo: what a visitor can add to a synthetic patient, and the answer of POST /demo/measure. */
/** Measurements a visitor can add on the public demo (labs are reported now and drawn 1 h before). */
export const TRY_METRICS: Record<string, { label: string; unit: string; lab: boolean; example: number }> = {
  creatinine: { label: 'Creatinine', unit: 'mg/dL', lab: true, example: 2.0 },
  urine_output: { label: 'Urine output (last hour)', unit: 'mL', lab: false, example: 10 },
  bun: { label: 'Blood urea nitrogen', unit: 'mg/dL', lab: true, example: 45 },
  potassium: { label: 'Potassium', unit: 'mmol/L', lab: true, example: 5.6 },
  mbp: { label: 'Mean blood pressure', unit: 'mmHg', lab: false, example: 58 },
  heart_rate: { label: 'Heart rate', unit: 'bpm', lab: false, example: 118 },
};
export type Measured = {
  hour: number;
  ms: number;
  before: { risk24: number; risk12: number } | null;
  after: { risk24: number; risk12: number; threshold: number; confirm: number };
  rescored: number;
};
