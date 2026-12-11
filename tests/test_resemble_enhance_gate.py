import unittest

import numpy as np

from tools.resemble_enhance_gate.gate_core import (
    GateViolation,
    alignment_evidence,
    assess_alignment,
    assert_chunk_plan,
    estimate_lag,
    landmark_evidence,
    plan_chunks,
    trim_context,
    validate_audio,
)


class ChunkPlanningTests(unittest.TestCase):
    def test_beginning_and_end_context_are_truncated_without_core_gaps(self):
        chunks = plan_chunks(264_600, 88_200, 22_050)
        self.assertEqual(chunks[0]["left_context"], 0)
        self.assertEqual(chunks[0]["right_context"], 22_050)
        self.assertEqual(chunks[-1]["left_context"], 22_050)
        self.assertEqual(chunks[-1]["right_context"], 0)
        assert_chunk_plan(chunks, 264_600)

    def test_chunk_partition_property_across_boundaries(self):
        for count in (1, 2, 9, 10, 11, 99, 100, 101, 997):
            for core in (1, 3, 10, 64):
                for context in (0, 1, 7, 31):
                    chunks = plan_chunks(count, core, context)
                    assert_chunk_plan(chunks, count)
                    self.assertEqual(sum(c["core_end"] - c["core_start"] for c in chunks), count)


class AudioValidationTests(unittest.TestCase):
    def test_exact_finite_mono_44100_audio_passes(self):
        result = validate_audio(np.zeros(8, dtype=np.float32), 44_100, 1, 8, "audio")
        self.assertEqual(result["failures"], [])

    def test_format_count_and_finite_failures_are_rejected(self):
        bad = np.array([0.0, np.nan], dtype=np.float32)
        with self.assertRaises(GateViolation) as error:
            validate_audio(bad, 48_000, 2, 3, "bad")
        for reason in ("padding_or_truncation", "channel_format_drift", "sample_rate_format_drift", "non_finite_samples"):
            self.assertIn(reason, str(error.exception))

    def test_context_trim_is_exact_for_all_boundary_shapes(self):
        source = np.arange(20)
        for left, right in ((0, 5), (5, 5), (5, 0), (0, 0)):
            retained = trim_context(source, left, right, 20 - left - right)
            np.testing.assert_array_equal(retained, source[left : 20 - right if right else None])


class AlignmentTests(unittest.TestCase):
    CONFIG = {
        "max_search_samples": 20,
        "max_abs_lag_samples": 0,
        "max_local_drift_samples": 0,
        "local_windows": 3,
        "envelope_samples": 9,
    }

    def test_equal_index_signal_has_zero_global_and_local_lag(self):
        rng = np.random.default_rng(7)
        source = rng.normal(size=3000).astype(np.float32)
        evidence = alignment_evidence(source, source.copy(), self.CONFIG)
        self.assertEqual(evidence["global"]["lag_samples"], 0)
        self.assertEqual([item["lag_samples"] for item in evidence["local"]], [0, 0, 0])
        self.assertEqual(evidence["failures"], [])

    def test_padding_like_delay_is_detected_as_misalignment(self):
        rng = np.random.default_rng(11)
        source = rng.normal(size=3000).astype(np.float32)
        delayed = np.concatenate((np.zeros(5, dtype=np.float32), source[:-5]))
        evidence = alignment_evidence(source, delayed, self.CONFIG)
        self.assertEqual(evidence["global"]["lag_samples"], 5)
        self.assertIn("equal_index_offset", evidence["failures"])

    def test_piecewise_shift_is_detected_as_time_stretching(self):
        rng = np.random.default_rng(13)
        source = rng.normal(size=3000).astype(np.float32)
        candidate = source.copy()
        candidate[2000:] = np.concatenate((np.zeros(6, dtype=np.float32), source[2000:-6]))
        evidence = alignment_evidence(source, candidate, self.CONFIG)
        self.assertIn("local_boundary_misalignment", evidence["failures"])
        self.assertIn("time_stretching", evidence["failures"])

    def test_lag_reports_prominence_and_zero_confidence_plateau(self):
        rng = np.random.default_rng(17)
        source = rng.normal(size=6000).astype(np.float32)
        result = estimate_lag(source, np.tanh(source), 20, 9)
        self.assertIn("score_gain_over_zero", result)
        self.assertIn("peak_prominence_outside_radius", result)
        self.assertTrue(result["zero_lag_in_confidence_set"])
        self.assertEqual(result["classification"], "EQUAL_INDEX_COMPATIBLE")

    def test_nonlinear_equal_index_audio_passes_two_method_assessment(self):
        rng = np.random.default_rng(19)
        source = np.zeros(24_000, dtype=np.float32)
        for start in range(1_000, 23_000, 2_500):
            source[start : start + 500] = 2.0 * rng.normal(size=500)
        config = {**self.CONFIG, "minimum_landmarks": 3, "minimum_landmark_match_ratio": 0.3}
        evidence = assess_alignment(source, np.tanh(1.5 * source).astype(np.float32), config)
        self.assertEqual(evidence["classification"], "PASS")
        self.assertEqual(evidence["confidence"], "TWO_METHOD_EQUAL_INDEX_COMPATIBILITY")

    def test_independent_landmarks_detect_clear_delay(self):
        rng = np.random.default_rng(23)
        source = np.zeros(30_000, dtype=np.float32)
        for start in range(2_000, 28_000, 3_000):
            source[start : start + 300] = rng.normal(size=300)
        delayed = np.concatenate((np.zeros(330, dtype=np.float32), source[:-330]))
        config = {**self.CONFIG, "max_search_samples": 600, "minimum_landmarks": 4, "minimum_landmark_match_ratio": 0.4}
        evidence = landmark_evidence(source, delayed, config)
        self.assertEqual(evidence["classification"], "CONCLUSIVE_NONZERO")
        self.assertAlmostEqual(evidence["median_offset_samples"], 330, delta=evidence["hop_samples"])


if __name__ == "__main__":
    unittest.main()
