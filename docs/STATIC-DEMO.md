# Public static demo (Vercel)

**Live site: https://aki-icu-demo.vercel.app** (Vercel project `demo-static`, deployed 2026-11-10 with the CLI, not
connected to Git). After rebuilding, run `npx vercel deploy --prod` in `demo-static/` to update the same address.
`demo-static/.vercel/` (local, not committed) links the folder to that project; the static build keeps it.

`demo-static/` is a complete, prebuilt website that can be published on Vercel and opened from any computer. It shows
the same workbench as `Start-AKI-Demo.cmd` with four synthetic patients, but needs no backend or Python: every API
answer is computed in the browser from a recorded playback, and **the locked model itself runs in the browser**
(decision of 2026-12-10: the model is small and holds no patient rows, so it is published with the site).

## What it contains

- The React workbench, built with `vite build --mode static` (read-only: no data entry, import, export or dataset
  preview).
- `static-demo/demo.json`: the four synthetic patients of `scripts/make_synthetic_demo_patients.py`, with every
  observation and every prediction the locked model (LightGBM `no_dc`, Platt) and alert policy v3 produced when the
  real backend replayed them hour by hour for ICU hours 0-72.
- `model/aki_model.json` (1.3 MB, 0.44 MB gzip): the locked LightGBM `no_dc` heads (6/12/24/48 h; 151/165/209/227
  trees, flattened), their Platt calibration, the 246 feature names, the feature-engine settings and policy v3. Written
  by `scripts/export_web_model.py` (checks the pipeline hash of policy v3) into `dashboard/web/public/model/`; not
  committed to Git (git-ignored), deployed with the site. `lib/aki-model.ts` ports the feature engine
  (`patient_window_v2`) and the tree evaluation; `tests/aki-model.test.ts` checks that it reproduces all 1,120 recorded
  risks exactly (largest difference 0 after rounding to 6 decimals).
- `vercel.json`: rewrites every path to `index.html`, so patient pages can be reloaded.

No MIMIC record or derived patient-level data is included. The model file contains tree split values and leaf
weights learned from MIMIC-III, no patient rows (each leaf needs at least 300 training rows).

## Using the demo

- The landing page shows the project's two points as two cards: (1) prediction (see a warned patient) and (2) the
  record-system switch, then how to read a card. The four patients are presented as four representative synthetic
  cases (stable; sepsis that develops AKI; cardiac surgery with CKD and false alarms; transient hypotension).
- **Ward record system** (panel above the patients, toggle MetaVision / CareVue): the ward opens as the MetaVision
  ICU with the model's own setting (policy v3 or a budget). Choosing CareVue opens `/system?run=mv-cv`; when the eight
  steps finish, the switch's setting is put on the ward (`applySite` in `lib/alert-budget.ts`) and "Open the CareVue
  ward" returns to the patients: their 24 h and 12 h risks pass through the new calibration and the certified
  threshold applies (default run: 18.5%, 12 h 9.25%; on 10,000 later synthetic CareVue patients 0.223 false alerts per
  patient-day vs 0.253 unadapted). Choosing MetaVision again restores the home setting at once. Running the other
  direction on the switch page (CareVue -> MetaVision) makes CareVue the home system. The state is kept for the
  browser tab (sessionStorage).
- On loading, the browser model recomputes every recorded risk from the observations visible when it was generated
  (280 patient-hours in about 0.2 s); the header tooltip reports how many equal the recording (1,120 of 1,120).
- **Try the model** (patient page): add a creatinine, urine output, BUN, potassium, mean blood pressure or heart rate
  value at the current hour (labs count as drawn 1 h ago); the model rescores the patient from that hour to hour 72
  (about 70 ms) and shows the 24 h and 12 h risk before and after. Drivers (TreeSHAP) are not computed in the browser,
  so rescored hours show none. Restart removes added values. Example: Demo D at hour 36, creatinine 2.0 -> 24 h risk
  22.7%, 12 h 12.9% (warning).
- The header shows the demo clock. **+1 h** and **+6 h** advance it; **Restart** returns to ICU hour 0.
- `?hour=N` in the address opens the demo at ICU hour N (for example `/?hour=30`); without it the demo opens at ICU
  hour 36 (Demos B and C warned, A and D not).
- Each visitor has an independent clock; reloading the page restarts at hour 36 (or at `?hour=`).
- **Unit alert setting** (above the patients): choose locked policy v3 or a false-alert budget of 0.15, 0.20, 0.25,
  0.30 or 0.40 false alerts per patient-day. The threshold changes to the one the alert-budget study certified for that
  budget (28.5%, 24%, 20.5%, 18%, 13.5%), the panel shows its test-split results, and the warnings of the four patients
  are recomputed in the browser. `?budget=0.15` preselects a budget, for example `/?hour=40&budget=0.15`.
- Story for the budget: Demo B develops AKI, while Demo C's creatinine stays near baseline, so its warnings are false
  alarms. At budget 0.15 Demo C's 7 warning hours drop to 1, but Demo B is warned from ICU hour 27 instead of 18; at
  budget 0.40 Demo B is warned from hour 3, and Demo C for 18 hours. A stricter budget means fewer false alerts but
  later warnings.
- Risk chart colours follow the full warning rule of policy v3: red = AKI warning (24 h risk >= threshold **and** 12 h
  risk >= half of it), amber = 24 h risk over the line but the 12 h check not met (no warning), green = below. When the
  latest point is amber, the patient's status label says why there is no warning (for example Demo C at ICU hour 30:
  24 h 25.8% over 21%, 12 h 8.9% under 10.5%). Hovering a point shows both risks.
- **Switch record system** (header button, page `/system`): what happens when the model moves to an ICU with the other
  MIMIC-III record system, and the two-step repair (Step 3 of the project), run live in the browser.
  - "About this demonstration": the patients are synthetic (two populations that copy CareVue and MetaVision); every
    step runs live and is the project's own method (owner decision 2026-12-10: the page focuses on the effect and does
    not describe the demonstration model; it is the browser-trained model described below).
  - **The data**: two synthetic record systems generated in the browser (2,000 patients each, sample rows, CSV
    download). Same biology; they differ as the study found MIMIC's systems differ: patient mix (MetaVision 44% vs
    CareVue 30% surgical admissions, higher AKI risk that the inputs do not show), how lab values are recorded (CareVue
    BUN 8% higher for the same patient) and charting rhythm (creatinine every 12 h vs 8 h).
  - **Switch** runs eight revealed steps: (1) a stand-in model (logistic regression on creatinine, its 24 h change,
    urine output and BUN, one per horizon) is trained in the browser on 8,000 synthetic patients of the old system
    (AUROC about 0.79, calibrated at home); (2) the first local patients of the new system are collected and (3)
    labelled from their own later creatinine; (4) actual / predicted AKI shows the drift; (5) **recalibrate** (Platt
    refit, calibration plot before/after); (6) **certify the threshold** (Learn-then-Test table, strict to loose, 95%
    confidence); (7) check on 10,000 later patients (policy v3 unchanged vs adapted); (8) the new alert setting
    (formulas + threshold, JSON download). A panel then repeats the adaptation on 40 fresh local samples and shows how
    often the budget holds, next to certifying on old-system patients only. Default: MetaVision -> CareVue, budget
    0.25, 1,000 local patients: actual / predicted 0.82 -> 1.01, policy v3 unchanged 0.253 false alerts per
    patient-day (over budget) -> 0.223 adapted at threshold 18.5%. Study: 0.86, 0.258.
  - The drift is not injected: it comes from the differences between the two datasets (the stand-in model trained on
    one system meets the other). The ward is not changed by this page (the four ward patients keep the locked model and
    policy v3).
  - **Adapt from a site file (CSV)** runs the same steps on a file of a site's own hourly risks (columns `patient_id,
    icu_hour, risk_24h, risk_12h, aki_onset_hour, icu_discharge_hour`, optional `label_24h, label_12h`; two thirds
    adapt, one third checks). The file is read in the browser and not uploaded. **Example site file** downloads
    synthetic MetaVision patients scored by the CareVue stand-in model.
  - `/system?run=mv-cv` (or `cv-mv`, optionally `&budget=0.2`) starts the switch when the page opens.
  - On the **local website** the same page has a data choice, "Real MIMIC-III patients (this computer only)", after
    `scripts/export_real_switch_data.py` has been run: the real LightGBM retrained on one system only (system-shift-v1)
    scored real patients of the other system; the page fits and certifies on a sample of the new system's validation
    patients (default 2,000) and checks on its test patients, showing aggregate numbers only. This port reproduces the
    study exactly (policy v3 after CareVue -> MetaVision: 0.190 false alerts per patient-day, 67.4% warned; after
    MetaVision -> CareVue: 0.258, 67.0%; recalibrated at 21%: 0.224 and 0.237).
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
