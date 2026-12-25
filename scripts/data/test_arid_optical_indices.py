"""Unit tests for MENA 5-index arid optical engine, OmniCloudMask arid sand guard, and NISAR/PWTT radar engine."""
import numpy as np
import unittest

from arid_optical_indices import (
    OpticalScene,
    bais2,
    evaluate_multi_date_series,
    fai,
    mndwi,
    rbr,
)
from omnicloudmask_onnx import arid_sand_scl_clear_mask, compute_clear_mask
from radar_change_engine import compute_complex_coherence, evaluate_nisar_ccd, evaluate_sar_pwtt


class Wave2MultiModalEOTests(unittest.TestCase):
    def test_arid_rbr_bais2_mndwi_fai_and_multi_date_progression(self):
        shape = (16, 16)
        clear = np.ones(shape, dtype=bool)
        base_bands = {
            "red": np.full(shape, 0.12),
            "green": np.full(shape, 0.14),
            "re2": np.full(shape, 0.22),
            "re3": np.full(shape, 0.25),
            "nir": np.full(shape, 0.35),
            "swir1": np.full(shape, 0.22),
            "swir2": np.full(shape, 0.15),
        }
        # Date 1: burn patch in top-left 4x4 (NIR drops, SWIR2 rises)
        d1_bands = {k: v.copy() for k, v in base_bands.items()}
        d1_bands["nir"][:4, :4] = 0.08
        d1_bands["swir2"][:4, :4] = 0.32

        # Date 2: burn expands to 6x6
        d2_bands = {k: v.copy() for k, v in d1_bands.items()}
        d2_bands["nir"][:6, :6] = 0.07
        d2_bands["swir2"][:6, :6] = 0.34

        res = evaluate_multi_date_series(
            OpticalScene("base", "2026-10-01T07:00:00Z", base_bands, clear),
            [
                OpticalScene("post1", "2026-10-10T07:00:00Z", d1_bands, clear),
                OpticalScene("post2", "2026-10-20T07:00:00Z", d2_bands, clear),
            ],
            index_mode="rbr",
            sensitivity="normal",
        )
        self.assertEqual(res["dates"][0]["affectedPixels"], 16)
        self.assertEqual(res["dates"][1]["affectedPixels"], 36)
        self.assertEqual(res["dates"][1]["newlyAffectedPixels"], 20)
        self.assertGreater(float(bais2(d1_bands["red"], d1_bands["re2"], d1_bands["re3"], d1_bands["nir"], d1_bands["swir2"])[0, 0]), 0.5)
        self.assertGreater(float(mndwi(np.array([[0.25]]), np.array([[0.05]]))[0, 0]), 0.6)
        self.assertGreater(float(fai(np.array([[0.05]]), np.array([[0.20]]), np.array([[0.06]]))[0, 0]), 0.1)

    def test_arid_sand_guard_rescues_bright_desert_from_scl_cloud(self):
        scl = np.array([[4, 9], [9, 9]])
        # (0,1) is bright desert sand (high SWIR1/SWIR2 vs Blue); (1,0) & (1,1) are true clouds (high Blue, low SWIR)
        blue = np.array([[0.08, 0.22], [0.55, 0.60]])
        swir1 = np.array([[0.15, 0.42], [0.20, 0.18]])
        swir2 = np.array([[0.10, 0.35], [0.12, 0.10]])
        mask, meta = compute_clear_mask(scl, blue, blue, blue, blue=blue, swir1=swir1, swir2=swir2)
        self.assertEqual(meta["maskMethod"], "scl_arid_sand_guard")
        self.assertTrue(mask[0, 0])
        self.assertTrue(mask[0, 1])  # rescued bright desert sand
        self.assertFalse(mask[1, 0])  # true cloud stays masked
        self.assertFalse(mask[1, 1])

    def test_nisar_4pass_temporal_zscore_masks_dunes_and_detects_disturbance(self):
        rng = np.random.default_rng(42)
        h, w = 32, 32
        base_phase = np.exp(1j * rng.uniform(-np.pi, np.pi, size=(h, w)))
        # 4 chronological passes: stable everywhere except:
        # - left half (cols 0..10): chronic sand dunes (decorrelate on EVERY pass -> auto-masked!)
        # - center patch (rows 12..18, cols 16..22): stable on t0..t2, disturbed on t3!
        passes = []
        for idx in range(4):
            noise = 0.08 * (rng.standard_normal((h, w)) + 1j * rng.standard_normal((h, w)))
            p = base_phase + noise
            p[:, :10] = np.exp(1j * rng.uniform(-np.pi, np.pi, size=(h, 10)))
            if idx == 3:
                p[12:18, 16:22] = np.exp(1j * rng.uniform(-np.pi, np.pi, size=(6, 6)))
            passes.append(p)

        out = evaluate_nisar_ccd(passes, window=5, baseline_floor=0.45, loss_threshold=0.25, z_threshold=2.5)
        self.assertEqual(out["mode"], "multi_pass_temporal_zscore")
        self.assertGreater(out["disturbedPixels"], 10)
        # Chronic dune columns (0..7 away from border) must NOT trigger false alarms
        self.assertEqual(int(out["disturbedMask"][:, :7].sum()), 0)
        self.assertTrue(bool(out["disturbedMask"][15, 19]))

    def test_local_cpu_dual_pol_pwtt_detects_urban_damage(self):
        rng = np.random.default_rng(7)
        pre_vv = rng.normal(-8.0, 0.5, size=(12, 24, 24))
        pre_vh = rng.normal(-14.0, 0.5, size=(12, 24, 24))
        post_vv = rng.normal(-8.0, 0.5, size=(4, 24, 24))
        post_vh = rng.normal(-14.0, 0.5, size=(4, 24, 24))
        # Structural collapse in center 6x6 drops VV/VH backscatter sharply
        post_vv[:, 9:15, 9:15] -= 5.0
        post_vh[:, 9:15, 9:15] -= 4.5
        res = evaluate_sar_pwtt(pre_vv, pre_vh, post_vv, post_vh, t_threshold=3.5, smooth_window=3)
        self.assertGreater(res["flaggedPixels"], 15)
        self.assertTrue(bool(res["flaggedMask"][12, 12]))
        self.assertFalse(bool(res["flaggedMask"][2, 2]))


if __name__ == "__main__":
    unittest.main()
