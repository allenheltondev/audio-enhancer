import random
import struct
import unittest

from tools.transcribe_media_smoke.core import (
    BITS_PER_SAMPLE,
    CHANNELS,
    EVIDENCE_CLASSIFICATION,
    SAMPLE_RATE,
    build_contract_wav,
    inspect_contract_wav,
)


class ContractWavTests(unittest.TestCase):
    def test_hand_built_wav_has_required_media_contract(self):
        wav = build_contract_wav(2.0)
        contract = inspect_contract_wav(wav)
        self.assertEqual(contract.channels, CHANNELS)
        self.assertEqual(contract.sample_rate_hz, SAMPLE_RATE)
        self.assertEqual(contract.bits_per_sample, BITS_PER_SAMPLE)
        self.assertEqual(contract.audio_format, 1)
        self.assertEqual(contract.sample_count, 88_200)

    def test_contract_property_across_positive_sample_aligned_durations(self):
        """Every generated WAV preserves its requested sample count and PCM contract."""
        rng = random.Random(44100)
        for sample_count in [1, 2, 44_100, 88_200] + [rng.randint(1, 20_000) for _ in range(30)]:
            contract = inspect_contract_wav(build_contract_wav(sample_count / SAMPLE_RATE))
            self.assertEqual(contract.sample_count, sample_count)
            self.assertEqual(contract.data_bytes, sample_count * 2)
            self.assertEqual(contract.channels, 1)
            self.assertEqual(contract.sample_rate_hz, 44_100)
            self.assertEqual(contract.bits_per_sample, 16)

    def test_non_pcm_format_is_rejected(self):
        wav = bytearray(build_contract_wav(0.01))
        struct.pack_into("<H", wav, 20, 3)
        with self.assertRaisesRegex(ValueError, "PCM integer"):
            inspect_contract_wav(bytes(wav))

    def test_evidence_label_is_explicitly_non_authoritative(self):
        self.assertEqual(EVIDENCE_CLASSIFICATION, "NON_AUTHORITATIVE_FEASIBILITY_ONLY")


if __name__ == "__main__":
    unittest.main()
