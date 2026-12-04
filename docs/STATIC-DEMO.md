# Public static demo (Vercel)

**Live site: https://aki-icu-demo.vercel.app** (Vercel project `demo-static`, deployed 2026-11-10 with the CLI, not
connected to Git). After rebuilding, run `npx vercel deploy --prod` in `demo-static/` to update the same address.
`demo-static/.vercel/` (local, not committed) links the folder to that project; the static build keeps it.

`demo-static/` is a complete, prebuilt website that can be published on Vercel and opened from any computer. It shows
the same workbench as `Start-AKI-Demo.cmd` with four synthetic patients, but needs no backend, model or Python: every
API answer is computed in the browser from a recorded playback.

## What it contains

- The React workbench, built with `vite build --mode static` (read-only: no data entry, import, export or dataset
  preview).
- `static-demo/demo.json`: the four synthetic patients of `scripts/make_synthetic_demo_patients.py`, with every
  observation and every prediction the locked model (LightGBM `no_dc`, Platt) and alert policy v3 produced when the
  real backend replayed them hour by hour for ICU hours 0-72.
- `vercel.json`: rewrites every path to `index.html`, so patient pages can be reloaded.

No MIMIC record or derived patient-level data is included. The only model-derived content is the risks, warnings and
top-five drivers computed for the synthetic patients.

## Using the demo

- The header shows the demo clock. **+1 h** and **+6 h** advance it; **Restart** returns to ICU hour 0.
- `?hour=N` in the address opens the demo at ICU hour N (for example `/?hour=30`).
- Each visitor has an independent clock; reloading the page restarts at hour 0 (or at `?hour=`).
- **Unit alert setting** (above the patients): choose locked policy v3 or a false-alert budget of 0.15, 0.20, 0.25,
  0.30 or 0.40 false alerts per patient-day. The threshold changes to the one the alert-budget study certified for that
  budget (28.5%, 24%, 20.5%, 18%, 13.5%), the panel shows its test-split results, and the warnings of the four patients
  are recomputed in the browser. `?budget=0.15` preselects a budget, for example `/?hour=40&budget=0.15`.
- Story for the budget: Demo B develops AKI, while Demo C's creatinine stays near baseline, so its warnings are false
  alarms. At budget 0.15 Demo C's 7 warning hours drop to 1, but Demo B is warned from ICU hour 27 instead of 18; at
  budget 0.40 Demo B is warned from hour 3, and Demo C for 18 hours. A stricter budget means fewer false alerts but
  later warnings.
- **Switch record system** (header button, page `/system`): the automatic adaptation of the alert layer after a move to
  another record system (Step 3 of the project), run live in the browser. Choose "CareVue model -> MetaVision ICU" or
  the reverse, the unit's false-alert budget and the number of local patients, then **Switch**. Seven steps appear in
  turn: collect local patients, label them from their own later creatinine, measure the drift (actual / predicted AKI),
  **recalibrate** (Platt refit, calibration plot before/after), **certify the threshold** (Learn-then-Test table, strict
  to loose, 95% confidence), check on 10,000 later patients of the new system (policy v3 unchanged vs adapted), and
  apply to the ward. Applying (automatic by default) recalibrates the displayed 24 h and 12 h risks of the four demo
  patients and moves their threshold line; the Unit alert setting panel shows the active site setting with **Roll
  back**. A second panel then repeats the adaptation on 40 fresh local samples and shows how often the budget holds,
  next to certifying on old-system patients only (the study's 65% vs 98%). **Repeat with another local sample** shows
  the sampling variation; **Site configuration (JSON)** downloads the result.
  - The procedure is the project's own (`dashboard/web/lib/site-adaptation.ts`, a port of
    `src/aki_report/budget.py`; `tests/site-adaptation.test.ts` checks it against the Python functions). The patients
    are simulated, because the public site holds no MIMIC data and no model weights: hourly risks whose drift after a
    switch matches the study (actual / predicted 1.16 for CareVue -> MetaVision, 0.86 for MetaVision -> CareVue). The
    page states this and shows the MIMIC study numbers beside the simulated ones.
  - **Adapt from our own CSV** runs the same steps on a file of real local risks (columns `patient_id, icu_hour,
    risk_24h, risk_12h, aki_onset_hour, icu_discharge_hour`; two thirds adapt, one third checks). The file is read in
    the browser and not uploaded. **Example CSV** downloads a simulated file in that format.
  - `/system?run=cv-mv` (or `mv-cv`, optionally `&budget=0.2`) starts the switch when the page opens.
- Story for a presentation: Demo B (sepsis) is warned from ICU hour 18 and stays warned through hour 72 (55 hours);
  Demo C (post cardiac surgery, chronic kidney disease, creatinine stays near baseline) has a 24 h risk of at least
  21% in 17 hours, but the 12 h confirmation rule of policy v3 shows a warning in only 7 of them; Demos A and D never
  reach the threshold.

## Deploy (one-time, about 2 minutes)

From a computer with Node.js 18 or later:

```powershell
cd demo-static
npx vercel login          # sign in with the Vercel account that should own the site
npx vercel deploy --prod  # first run: accept the defaults (new project, directory ./, no build settings)
```

The command prints the public address, for example `https://aki-demo-static.vercel.app`. Later updates use the same
`npx vercel deploy --prod` from `demo-static/`.

Alternative without the CLI: on vercel.com choose *Add New -> Project*, import this GitHub repository, set **Root
Directory** to `demo-static` and **Framework Preset** to *Other*, leave the build command empty, and deploy. Every push
to `main` then redeploys the site.

## Offline backup

If the network fails during a presentation:

```powershell
python scripts/serve_static_demo.py      # then open http://127.0.0.1:4173/
```

This needs only Python (standard library) and the repository checkout.

## Rebuilding

Needed only when the model, policy, synthetic patients or website change:

```powershell
.venv\Scripts\python.exe scripts\export_static_demo.py   # ~3 min; needs the local model artifacts
cd dashboard\web
pnpm build:static                                        # writes ../../demo-static
```

`export_static_demo.py` runs the real backend (`dashboard/api`) and model worker in a temporary directory with a fixed
demo start (2026-11-02 06:00 UTC), advances the clock one hour at a time and waits for every hour to be scored, then
writes `dashboard/web/public/static-demo/demo.json`. The browser adapter `dashboard/web/lib/static-demo.ts` applies the
same visibility rules as `dashboard/api/storage.py`: the latest record revision known at the requested time, the
requested event-time window, and the demo clock as the limit of what is known.
