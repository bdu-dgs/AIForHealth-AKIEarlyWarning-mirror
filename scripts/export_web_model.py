"""Export the locked AKI model for the website, so the browser runs the real model (dashboard/web/lib/aki-model.ts).

Writes dashboard/web/public/model/aki_model.json: the four LightGBM heads of the locked run (lightgbm__no_dc,
artifacts/policy/policy_v3.json) as flat tree arrays (split feature, threshold, missing handling, children, leaf
values), each head's Platt calibration, the feature order, the feature-engine settings from configs/default.yaml and
the alert policy. Only what prediction needs: no training rows, gains or counts. The file is git-ignored and deployed
with the static site (owner's decision, 2026-12-10).

Run with the research environment: G:/Anaconda/python.exe scripts/export_web_model.py
"""
import hashlib
import json
import sys
from pathlib import Path

import joblib
import yaml

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
OUT = ROOT / "dashboard/web/public/model/aki_model.json"


def flatten(tree):
    """Pre-order arrays; a child index < 0 is leaf ~index (-(i + 1))."""
    split = {"feature": [], "threshold": [], "default_left": [], "missing": [], "left": [], "right": []}
    leaves = []

    def walk(node):
        if "leaf_value" in node:
            leaves.append(node["leaf_value"])
            return -len(leaves)
        i = len(split["feature"])
        if node["decision_type"] != "<=":
            raise ValueError("Only numerical <= splits are supported")
        split["feature"].append(node["split_feature"])
        split["threshold"].append(node["threshold"])
        split["default_left"].append(1 if node["default_left"] else 0)
        split["missing"].append({"None": 0, "Zero": 1, "NaN": 2}[node["missing_type"]])
        split["left"].append(0)
        split["right"].append(0)
        split["left"][i] = walk(node["left_child"])
        split["right"][i] = walk(node["right_child"])
        return i

    root = walk(tree["tree_structure"])
    return {**split, "leaf": leaves, "root": root}


def main():
    policy = json.loads((ROOT / "artifacts/policy/policy_v3.json").read_text(encoding="utf-8"))
    model_dir = ROOT / policy["model"]["model_dir"]
    if hashlib.sha256((model_dir / "pipeline.joblib").read_bytes()).hexdigest() != policy["model"]["pipeline_sha256"]:
        raise RuntimeError("pipeline.joblib does not match the locked policy")
    pipe = joblib.load(model_dir / "pipeline.joblib")
    cfg = yaml.safe_load((ROOT / "configs/default.yaml").read_text(encoding="utf-8"))
    heads = {}
    for h in pipe.horizons:
        dump = pipe.heads[h].dump_model(num_iteration=pipe.n_rounds[h])
        if dump["objective"].split()[0] != "binary" or dump.get("average_output"):
            raise ValueError("Unexpected LightGBM objective")
        platt = pipe.calibrators[h]["platt"]
        heads[str(h)] = {"trees": [flatten(t) for t in dump["tree_info"]],
                         "platt": {"slope": platt.slope_, "intercept": platt.intercept_, "eps": platt.eps}}
    feat, src = cfg["features"], cfg["sources"]
    out = {
        "model_id": "aki-lightgbm-no_dc",
        "model_version": policy["model"]["run_id"],
        "pipeline_sha256": policy["model"]["pipeline_sha256"],
        "feature_engine": policy["model"].get("feature_engine_version", "patient_window_v2"),
        "features": pipe.feature_names,
        "heads": heads,
        "engine": {
            "lab_result_delay_hours": feat["lab_result_delay_hours"],
            "lab_lookback_days": feat["lab_lookback_days"],
            "urine_windows_hours": feat["urine_windows_hours"],
            "infusion_windows_hours": feat["infusion_windows_hours"],
            "bolus_windows_hours": feat["bolus_windows_hours"],
            "ventilation_window_hours": feat["ventilation_window_hours"],
            "labs": src["labs"],
            "infusions": src["medications"]["infusions"],
            "boluses": src["medications"]["boluses"],
            "prescriptions": src["prescriptions"],
            "rel_window_days": cfg["labels"]["creatinine_kdigo"]["rel_window_days"],
            "coverage": {"prior_creatinine_lookback_days": cfg["coverage"]["prior_creatinine_lookback_days"],
                         "require_prior_heart_rate": cfg["coverage"]["require_prior_heart_rate"]},
        },
        "policy": {k: policy[k] for k in ["policy_version", "alert_horizon_h", "threshold", "monitoring_hours", "alert_policy"]
                   if k in policy},
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(out, separators=(",", ":")), encoding="utf-8")
    print(f"{OUT.relative_to(ROOT)}: {OUT.stat().st_size / 1e6:.2f} MB, heads {list(heads)}, "
          f"trees {[len(v['trees']) for v in heads.values()]}")


if __name__ == "__main__":
    main()
