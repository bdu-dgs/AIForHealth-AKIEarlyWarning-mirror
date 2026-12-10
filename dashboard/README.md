# Local AKI ICU Workbench

This document explains how to use the course project's website. It supports patient entry, historical observations, file exchange, dataset preview, and live scoring with the locked LightGBM model when its matching local artifacts are present. Clinical effectiveness has not been established; this is a course project, not a clinical tool.

## Documentation map

| Document | Scope |
|---|---|
| This document | Installation, startup, routine page operations, and common startup issues |
| [DEVELOPMENT.md](DEVELOPMENT.md) | Website architecture, backend and model integration, and development workflow |
| [DATA-CONTRACT.md](DATA-CONTRACT.md) | Normative JSON fields, time, revisions, fingerprints, and threshold definitions |
| [VALIDATION.md](VALIDATION.md) | Executed tests, environment, results, and unverified scope |
| [website hand-off check](../docs/history/2026-09_website-handoff-check.md) | Historical differences between the original handoff summary and the actual repository |

## Installation and startup

Environment: Windows x64 or ARM64 and Python 3.11 or later. Setup reuses Node.js 22.13+ with npx when available; otherwise it automatically installs the pinned official Node.js 24.21.0 release for the current user. Internet access is required for the first dependency installation; routine operation does not require a cloud server or external network resources.

After obtaining the website version from GitHub:

```powershell
git clone https://github.com/kejin-cs/AIForHealth-AKIEarlyWarning.git
cd AIForHealth-AKIEarlyWarning
.\Setup-AKI.cmd
.\Start-AKI.cmd
```

If the local website code has not been committed or pushed, a GitHub clone still contains only the remote version and does not automatically include local changes.

`Setup-AKI.cmd` first checks Node.js, then creates the project Python environment, installs pinned dependencies, and builds the frontend.

Automatic Node.js installation downloads only from nodejs.org, verifies the archive against the official SHA256 list, and extracts it to `%LOCALAPPDATA%\Programs\NodeJS\node-v24.21.0-win-<architecture>`. It updates the current process and user PATH without requiring administrator access or changing antivirus settings. Existing terminals may need to be reopened. Download or checksum failures stop setup with an error; rerun after resolving the network or file issue. Python must still be installed separately.

`Start-AKI.cmd` starts the local service and opens `http://127.0.0.1:8765`. The terminal immediately prints the full URL (clickable in terminals that support links). After the health check succeeds, the Windows default browser opens. Running the script again opens an existing AKI service on the same port instead of reporting a port conflict, unless an explicit --data-dir was supplied. Use `Start-AKI.cmd --no-browser` to suppress automatic browser opening. Keep the server terminal open; press Ctrl+C to stop. After closing the terminal or restarting the computer, run the startup script again.

If Python is not on `PATH`:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/setup-windows.ps1 -PythonExecutable "C:\actual\path\python.exe"
```

The `ExecutionPolicy` setting applies only to this script process. If dependencies stop working after moving or renaming the project, run `Setup-AKI.cmd` again. Frontend dependencies use files in the current project and do not rely on links to an old project directory. The ignored `dashboard/web/.pnpm-store` cache avoids pnpm global project-registration links and uses additional local disk space.

The default real-time data directory is `%LOCALAPPDATA%\AKIWorkbench\data`. To change it:

```powershell
.\Start-AKI.cmd --data-dir "D:\AKI-local-data"
```

Do not place the local data directory in a synced folder or let multiple computers directly share the same SQLite file. If the port is occupied, stop the previous service, or run `Start-AKI.cmd --port 8766` and use the corresponding port.

The browser message “127.0.0.1 refused to connect” usually means that the service is not running. Start `Start-AKI.cmd` and keep its terminal window open. If the terminal shows an error, address that error instead of only refreshing the page.

## Using the pages

- **Patient overview:** Each patient has one horizontal card. The left side shows a photo or name placeholder, ID, bed, and reminders; the middle shows observation curves; and the right shows prediction curves. Search, reminder filtering, and pagination are supported.
- **Patient detail:** Select a patient card to open it. Switch between variables and model-result series, load a longer history, replay information available at a selected time, and inspect model-provided drivers and data freshness.
- **Input information:** Register a patient, upload a photo, append one or more observations, or import a JSON/ZIP exchange file for this site.
- **Dataset preview:** Read-only display of the project's MIMIC CSV subset, matching heart rate and oxygen saturation by patient, hospital admission, and ICU record. It does not write to the real-time database or calculate risk.

A new database is empty; it does not automatically add demo patients or simulated risk. When no model is available, the risk area shows a waiting state.

## Live model and demo playback

`Start-AKI.cmd` also attempts to start the model worker. With its local artifacts installed, new accepted observations (entered on the Data entry tab, imported as JSON, or dropped in the inbox folder) trigger scoring. The header shows whether the model is running. Required files and the matching run are listed in [the artifact inventory](../artifacts/README.md); only the aggregate policy is in Git, so setup alone cannot enable predictions. If weights are missing, the website still supports entry and history, leaves risk empty, and reports the model as not configured; inspect the terminal for the worker's startup error. Update latency depends on queueing, feature calculation, inference, and explanation rather than a guaranteed number of seconds.

After changing Python scoring code, stop the existing service with Ctrl+C in its server terminal and run `Start-AKI.cmd` again; running the launcher against an already running service only opens that existing process. Updates do not automatically rewrite stored predictions. Use a separate data directory for acceptance tests and a versioned repair plan if older predictions must be recomputed. Timing and history semantics are defined in [DATA-CONTRACT.md](DATA-CONTRACT.md).

For a presentation, run `Start-AKI-Demo.cmd`. It opens a fresh demo data folder with four synthetic (fictional) patients registered at ICU admission and a demo clock in the header. Each **+1 h** click moves the clock forward one hour, releases the observations recorded in that hour, and the model updates every patient's risk. Use only synthetic patients when presenting to people without PhysioNet access. To play another InputBatch file: `Start-AKI-Demo.cmd --demo path\to\file.json`.

For a presentation on another computer without the model or Python, use the public static demo in `demo-static/` (the same four synthetic patients, pre-scored by the locked model, read-only); deployment to Vercel and an offline backup are described in [docs/STATIC-DEMO.md](../docs/STATIC-DEMO.md).

To show a live upload during the demo, run `python scripts\make_demo_upload.py` in the repository folder at the moment you need it. It writes `demo_upload.json` with a new lab result for Demo D, timed to the current demo clock; upload it on the Data entry tab and the patient's risk updates within seconds.

On the risk chart, the red dashed line comes from the selected model policy (21% for the original Demo I policy). Demo playback spans at least ICU hours 0-72; arbitrary model horizons remain supported. The observation chart opens on creatinine when available.

### Model files

The model weights and validation files are local and not supplied by GitHub. With them in place, the worker runs the
locked alert policy v3 (`artifacts/policy/policy_v3.json`): a 24 h warning requires the 24 h risk to reach 21% and the
12 h risk 10.5%. Use `Start-AKI-Demo.cmd --port 8766` for a fresh fictional-patient demo; restart an older service to
load a changed policy.

The **Unit alert setting** panel above the patients lets the viewer pick a false-alert budget (0.15-0.40 false alerts
per patient-day) instead of policy v3. Each budget uses the same rule shape (24 h risk >= t and 12 h risk >= t / 2)
with the threshold t that the alert-budget study certified on validation patients, and shows that threshold's test
results ([docs/FINAL-ANALYSES.md](../docs/FINAL-ANALYSES.md), section 3.2). Warnings, threshold lines and the patient
filter follow the setting at once. It is a display setting of this browser: stored predictions and exported files keep
policy v3. `?budget=0.2` in the address preselects a budget.

**Switch record system** (header button) shows what happens when the model moves to an ICU with the other MIMIC-III
record system and how the alert layer repairs itself: it collects local patients, labels them from creatinine, refits
the Platt calibration and certifies the threshold for the unit's budget (Learn-then-Test), and checks the result on
later patients. On this local website it runs on **real MIMIC-III patients** scored by the real model retrained on one
system only, after `scripts/export_real_switch_data.py` has written the local files to `artifacts/system_switch/`
(patient-level, never committed; the page shows aggregate numbers only). It can also run on the public site's synthetic
datasets with a stand-in model, or on a CSV of a site's own hourly risks; see [docs/STATIC-DEMO.md](../docs/STATIC-DEMO.md).

## Local CSV dataset preview

Create `icu_pre_admission_data` in the project root and place these files inside it:

- `selected_icu_stays.csv`
- `CHARTEVENTS.csv`

After startup, visit `http://127.0.0.1:8765/dataset`, or select “Dataset preview”. `ADMISSIONS.csv` is not currently read.

This page matches `SUBJECT_ID`, `HADM_ID`, and `ICUSTAY_ID`, and displays each ICU record independently. If source files do not contain names or photos, the patient ID is used without inventing identity information. The current display uses heart rate `ITEMID 211/220045` and oxygen saturation `646/220277`, based on the [MIT-LCP MIMIC-III vital-sign codes](https://github.com/MIT-LCP/mimic-code/blob/main/mimic-iii/concepts_postgres/firstday/vitals_first_day.sql).

MIMIC source timestamps have no timezone. The page preserves the original strings and plots the hour difference `CHARTTIME - INTIME`. A negative value indicates a measurement before ICU admission in that file. Dates such as the year 2100 are de-identified dates; the page does not change them to today or use the current date to decide whether they are expired.

The page rereads the data about every 10 seconds and also supports manual refresh. When updating CSV files, write a complete temporary file first and then replace the target atomically. The current preview is intended for small subsets: at most 64 MB and 200,000 rows per file, with at most 2,000 selected ICU records. A complete dataset should first go through an independent offline extraction workflow.

`icu_pre_admission_data` is ignored by Git. When cloning the repository to another computer, provide authorized data files separately.

## Data and model boundaries

The field contract for real-time input and model exchange is in [DATA-CONTRACT.md](DATA-CONTRACT.md), and integration steps are in [DEVELOPMENT.md](DEVELOPMENT.md).

Current data quality displays only the latest measurement time for each variable, the time since the viewing time, and the number of records in the last hour; there is no composite confidence formula. Risk plots use red above and green below. Model-provided confidence affects display prominence only and does not change the risk probability. No AKI alert is generated when the threshold is missing or unlocked.

This project did not build a Windows EXE, installer, or portable package. Completed and incomplete test scope is recorded in [VALIDATION.md](VALIDATION.md).
