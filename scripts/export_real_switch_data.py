"""Real record-system switch data for the LOCAL website (never committed, never uploaded).

Writes artifacts/system_switch/<direction>_<part>.csv in the website's site-CSV format (dashboard/web/lib/
site-adaptation.ts parseLocalCsv): hourly 24 h and 12 h risks of real MIMIC-III ICU patients, scored by a model
trained on the OTHER record system only (the frozen system-shift-v1 heads, source Platt calibration), with the study's
own creatinine-KDIGO labels.

    cv-mv  model trained on CareVue patients only, moved to MetaVision
    mv-cv  model trained on MetaVision patients only, moved to CareVue

Parts (same split roles as alert_budget_v1 / system_recalibration_v1):
    local  new-system validation patients (the "first local patients" the site adapts on)
    later  new-system test patients (the check; display only, nothing is selected on them)
    old    old-system validation patients (where the model was trained and calibrated)

Patient identifiers are replaced by sequence numbers. The files are patient-level MIMIC-derived data: they stay
under artifacts/ (git-ignored) on this computer. The website reads them through the local API only.

Run with the research environment: G:/Anaconda/python.exe scripts/export_real_switch_data.py
"""
import hashlib
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
import pyarrow.parquet as pq
import yaml

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

POLICY = json.loads((ROOT / "artifacts/policy/policy_v3.json").read_text(encoding="utf-8"))
RUN_ID = POLICY["model"]["run_id"]
HEADS = ROOT / "artifacts/models" / RUN_ID / "system-shift-v1"
OUT = ROOT / "artifacts/system_switch"
LO, HI = yaml.safe_load((ROOT / "configs/evaluation_test_v1.yaml").read_text(encoding="utf-8"))["monitoring_hours"]
DIRECTIONS = {"cv-mv": ("carevue", "metavision"), "mv-cv": ("metavision", "carevue")}
H = np.timedelta64(1, "h")


def snapshots():
    cfg = yaml.safe_load((ROOT / "configs/default.yaml").read_text(encoding="utf-8"))
    path = (ROOT / cfg["paths"]["output_root"] / "datasets/snapshot_dataset.parquet").resolve()
    cols = ["patient_id", "split", "source_system", "hours_since_icu", "snapshot_time", "censoring_time",
            "creatinine_aki_onset_time", "eligible_12h", "aki_within_12h", "eligible_24h", "aki_within_24h"]
    meta = pq.read_table(path, columns=cols).to_pandas()
    meta["patient_id"] = meta["patient_id"].astype(str)
    meta["hours_since_icu"] = meta["hours_since_icu"].round().astype(int)
    return meta


def frame(meta, split, system, model):
    """Rows of `split` (in stored order, as the cached raw scores), risks from `model`, restricted to `system`."""
    rows = np.flatnonzero(meta["split"].astype(str).to_numpy() == split)
    f = meta.iloc[rows].reset_index(drop=True)
    for h in (24, 12):
        head = joblib.load(HEADS / f"train_{model}" / f"head_{h}h.joblib")
        raw = head["raw"][split]
        if len(raw) != len(f):
            raise RuntimeError(f"{model} {h}h: {len(raw)} cached scores for {len(f)} {split} rows")
        f[f"risk_{h}h"] = head["platt"].predict(raw)
    f = f[(f["source_system"].astype(str) == system) & f["hours_since_icu"].between(LO, HI)]
    return f.sort_values(["patient_id", "hours_since_icu"]).reset_index(drop=True)


def to_csv(f, prefix):
    hour = f["hours_since_icu"].to_numpy(int)
    snap = f["snapshot_time"].to_numpy("datetime64[ns]")
    onset = hour + (f["creatinine_aki_onset_time"].to_numpy("datetime64[ns]") - snap) / H
    end = hour + (f["censoring_time"].to_numpy("datetime64[ns]") - snap) / H
    if np.any(onset <= hour):
        raise RuntimeError("An origin at or after AKI onset is in the risk set")
    label = lambda h: np.where(f[f"eligible_{h}h"].to_numpy(bool), f[f"aki_within_{h}h"].to_numpy(float), -1).astype(int)
    ids = {p: f"{prefix}-{i + 1:05d}" for i, p in enumerate(pd.unique(f["patient_id"]))}
    out = pd.DataFrame({
        "patient_id": f["patient_id"].map(ids),
        "icu_hour": hour,
        "risk_24h": f["risk_24h"].round(6),
        "risk_12h": f["risk_12h"].round(6),
        "aki_onset_hour": np.round(onset, 2),
        "icu_discharge_hour": np.round(end, 2),
        "label_24h": label(24),
        "label_12h": label(12),
    })
    return out


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    meta = snapshots()
    manifest = {"created_at": datetime.now(timezone.utc).isoformat(), "model_run": RUN_ID, "source_study": "system-shift-v1",
                "monitoring_hours": [LO, HI], "patient_level": True, "note": "MIMIC-derived; local only, never upload",
                "files": {}}
    for direction, (old, new) in DIRECTIONS.items():
        for part, split, system in [("local", "validation", new), ("later", "test", new), ("old", "validation", old)]:
            f = frame(meta, split, system, model=old)
            csv = to_csv(f, prefix={"local": "L", "later": "C", "old": "O"}[part])
            path = OUT / f"{direction}_{part}.csv"
            csv.to_csv(path, index=False)
            e = csv["label_24h"] >= 0
            info = {"split": split, "record_system": new if part != "old" else old, "model_trained_on": old,
                    "patients": int(csv["patient_id"].nunique()), "rows": len(csv),
                    "observed_over_expected_24h": float(csv.loc[e, "label_24h"].mean() / csv.loc[e, "risk_24h"].mean()),
                    "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}
            manifest["files"][path.name] = info
            print(f"{path.name}: {info['patients']:,} patients, {info['rows']:,} rows, O/E {info['observed_over_expected_24h']:.3f}")
            del f, csv
    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
