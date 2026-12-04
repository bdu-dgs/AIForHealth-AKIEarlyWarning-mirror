/** Runs the site adaptation off the page thread (lib/site-adaptation.ts). */
import { adapt, adaptCsv, checkGuarantee, exampleCsv, type AdaptationInput } from './site-adaptation';

export type WorkerRequest =
  | { kind: 'adapt'; input: AdaptationInput }
  | { kind: 'guarantee'; input: AdaptationInput; repeats: number }
  | { kind: 'csv'; text: string; budget: number }
  | { kind: 'example' };

const scope = self as unknown as {
  postMessage: (message: unknown) => void;
  onmessage: ((e: MessageEvent<WorkerRequest>) => void) | null;
};
const send = (message: unknown) => scope.postMessage(message);

scope.onmessage = (e) => {
  const m = e.data;
  try {
    if (m.kind === 'adapt') send({ kind: 'adapt', result: adapt(m.input) });
    else if (m.kind === 'guarantee')
      send({
        kind: 'guarantee',
        result: checkGuarantee(m.input, m.repeats, (done) => send({ kind: 'progress', done, total: m.repeats })),
      });
    else if (m.kind === 'csv') send({ kind: 'csv', result: adaptCsv(m.text, m.budget) });
    else send({ kind: 'example', text: exampleCsv() });
  } catch (error) {
    send({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
  }
};
