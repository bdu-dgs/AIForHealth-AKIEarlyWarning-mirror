/** Runs the site adaptation off the page thread (lib/site-adaptation.ts). */
import {
  adapt,
  adaptCsv,
  adaptReal,
  checkGuarantee,
  checkGuaranteeReal,
  datasetCsv,
  exampleCsv,
  generate,
  previewDatasets,
  DEFAULT_SEED,
  type AdaptationInput,
  type SystemId,
} from './site-adaptation';

export type Direction = 'cv-mv' | 'mv-cv';
export type WorkerRequest =
  | { kind: 'preview' }
  | { kind: 'adapt'; input: AdaptationInput }
  | { kind: 'guarantee'; input: AdaptationInput; repeats: number }
  | { kind: 'csv'; text: string; budget: number }
  | { kind: 'example' }
  | { kind: 'dataset'; system: SystemId }
  | { kind: 'real'; direction: Direction; budget: number; localPatients: number; seed?: number }
  | { kind: 'realGuarantee'; direction: Direction; budget: number; localPatients: number; repeats: number };

const scope = self as unknown as {
  postMessage: (message: unknown) => void;
  onmessage: ((e: MessageEvent<WorkerRequest>) => void) | null;
};
const send = (message: unknown) => scope.postMessage(message);

// Real MIMIC-III files are served only by the local website's API (never part of the public site).
const real = new Map<Direction, Promise<{ local: string; later: string; old: string }>>();
function realFiles(direction: Direction) {
  if (!real.has(direction)) {
    const get = async (part: string) => {
      const r = await fetch('/api/system-switch/real/' + direction + '/' + part);
      if (!r.ok) throw new Error('Real data not available (' + r.status + '); run scripts/export_real_switch_data.py');
      return r.text();
    };
    const files = Promise.all([get('local'), get('later'), get('old')]).then(([local, later, old]) => ({ local, later, old }));
    files.catch(() => real.delete(direction));
    real.set(direction, files);
  }
  return real.get(direction)!;
}

scope.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.kind === 'preview') send({ kind: 'preview', result: previewDatasets() });
    else if (m.kind === 'adapt') send({ kind: 'adapt', result: adapt(m.input) });
    else if (m.kind === 'guarantee')
      send({
        kind: 'guarantee',
        result: checkGuarantee(m.input, m.repeats, (done) => send({ kind: 'progress', done, total: m.repeats })),
      });
    else if (m.kind === 'csv') send({ kind: 'csv', result: adaptCsv(m.text, m.budget) });
    else if (m.kind === 'example') send({ kind: 'file', name: 'example_site_file_metavision.csv', text: exampleCsv() });
    else if (m.kind === 'dataset') {
      // The same 2,000 patients the preview summarises (inputs, hidden patient mix, outcomes; no model risks).
      const d = generate(2000, DEFAULT_SEED + 5, m.system, m.system === 'carevue' ? 'CV' : 'MV');
      send({ kind: 'file', name: 'synthetic_' + m.system + '_patients.csv', text: datasetCsv(d) });
    } else if (m.kind === 'real') {
      send({ kind: 'loading' });
      const files = await realFiles(m.direction);
      send({ kind: 'real', result: adaptReal(files, m.budget, m.localPatients, m.seed) });
    } else if (m.kind === 'realGuarantee') {
      const files = await realFiles(m.direction);
      send({
        kind: 'guarantee',
        result: checkGuaranteeReal(files, m.budget, m.localPatients, m.repeats, (done) => send({ kind: 'progress', done, total: m.repeats })),
      });
    }
  } catch (error) {
    send({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
  }
};
