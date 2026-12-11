use serde::{Deserialize, Deserializer, Serialize};

pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct SafeUint(u64);

impl SafeUint {
    pub fn get(self) -> u64 { self.0 }
    pub fn is_positive(self) -> bool { self.0 > 0 }
}

impl<'de> Deserialize<'de> for SafeUint {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = u64::deserialize(deserializer)?;
        if value > MAX_SAFE_INTEGER { return Err(serde::de::Error::custom("integer exceeds JavaScript safe range")); }
        Ok(Self(value))
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SampleInterval { pub start_sample: SafeUint, pub end_sample: SafeUint }
impl SampleInterval {
    pub fn validate(&self) -> Result<(), String> {
        if self.end_sample.get() < self.start_sample.get() { Err("endSample precedes startSample".into()) } else { Ok(()) }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DurationRational { pub numerator: SafeUint, pub denominator: u32 }

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaFacts {
    pub container: String, pub codec: String, pub channels: SafeUint, pub sample_rate_hz: SafeUint,
    pub bit_depth: Option<SafeUint>, pub sample_count: Option<SafeUint>, pub duration: DurationRational,
}
impl MediaFacts {
    pub fn validate(&self) -> Result<(), String> {
        const CONTAINERS: &[&str] = &["WAV", "MP3", "M4A", "AAC", "FLAC", "OGG", "JSON", "SRT", "WEBVTT"];
        if !CONTAINERS.contains(&self.container.as_str()) { return Err("unsupported container".into()); }
        if self.codec.is_empty() || !self.channels.is_positive() || !self.sample_rate_hz.is_positive() { return Err("media values must be positive".into()); }
        if self.bit_depth.is_some_and(|v| !v.is_positive()) || self.sample_count.is_some_and(|v| !v.is_positive()) { return Err("optional media values must be positive".into()); }
        if self.duration.denominator == 0 { return Err("duration denominator must be positive".into()); }
        Ok(())
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactRef { pub id: String, pub version: String, pub checksum_sha256: Option<String> }
#[derive(Debug, Deserialize)]
#[serde(tag = "state")]
pub enum ArtifactPin {
    #[serde(rename = "UNRESOLVED")] Unresolved,
    #[serde(rename = "PINNED")] Pinned { r#ref: ArtifactRef },
}
impl ArtifactPin { fn is_unresolved(&self) -> bool { matches!(self, Self::Unresolved) } }

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactPins {
    pub decoder: ArtifactPin, pub resampler: ArtifactPin, pub transcription_converter: ArtifactPin,
    pub custom_vocabulary: ArtifactPin, pub filler_list: ArtifactPin, pub transcript_normalizer: ArtifactPin,
    pub opus_encoder: ArtifactPin, pub analysis_engine: ArtifactPin, pub speech_presence: ArtifactPin,
    pub dnsmos_artifact: ArtifactPin, pub bedrock_model: ArtifactPin, pub strict_tune_schema: ArtifactPin,
    pub preset: ArtifactPin, pub dsp_runtime: ArtifactPin, pub export_runtime: ArtifactPin, pub price_snapshot: ArtifactPin,
}
impl ArtifactPins {
    fn any_unresolved(&self) -> bool {
        [&self.decoder, &self.resampler, &self.transcription_converter, &self.custom_vocabulary,
         &self.filler_list, &self.transcript_normalizer, &self.opus_encoder, &self.analysis_engine,
         &self.speech_presence, &self.dnsmos_artifact, &self.bedrock_model, &self.strict_tune_schema,
         &self.preset, &self.dsp_runtime, &self.export_runtime, &self.price_snapshot]
            .into_iter().any(ArtifactPin::is_unresolved)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnhancementEvidence { pub artifact_id: String, pub version: String, pub checksum_sha256: String, pub endpoint_config: ArtifactRef, pub model: ArtifactRef, pub container: ArtifactRef }
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnhancementMeasured { pub max_request_object_bytes: SafeUint, pub max_payload_bytes: SafeUint, pub max_processing_duration_samples: SafeUint, pub queue_timeout_seconds: SafeUint, pub provider_timeout_seconds: SafeUint }
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnhancementBudgets { pub max_request_object_bytes: SafeUint, pub max_payload_bytes: SafeUint, pub max_duration_samples: SafeUint, pub core_samples: SafeUint, pub context_samples: SafeUint }
#[derive(Debug, Deserialize)]
#[serde(tag = "state")]
pub enum EnhancementEnvelope {
    #[serde(rename = "PENDING_TASK_1_5")] Pending { evidence: (), #[serde(rename = "reasonCode")] reason_code: String },
    #[serde(rename = "ACTIVE")] Active { evidence: Box<EnhancementEvidence>, measured: EnhancementMeasured, budgets: EnhancementBudgets },
}
impl EnhancementEnvelope {
    fn validate(&self) -> Result<(), String> {
        match self {
            Self::Pending { reason_code, .. } if reason_code == "ENHANCEMENT_ENVELOPE_UNMEASURED" => Ok(()),
            Self::Pending { .. } => Err("invalid pending enhancement reason".into()),
            Self::Active { measured, budgets, .. } => {
                let positive = [measured.max_request_object_bytes, measured.max_payload_bytes, measured.max_processing_duration_samples,
                    measured.queue_timeout_seconds, measured.provider_timeout_seconds, budgets.max_request_object_bytes,
                    budgets.max_payload_bytes, budgets.max_duration_samples, budgets.core_samples].into_iter().all(SafeUint::is_positive);
                if !positive { return Err("active enhancement values must be positive".into()); }
                if budgets.max_request_object_bytes.get() > measured.max_request_object_bytes.get()
                    || budgets.max_payload_bytes.get() > measured.max_payload_bytes.get()
                    || budgets.max_duration_samples.get() > measured.max_processing_duration_samples.get()
                    || budgets.max_duration_samples.get() >= 238_140_000 { return Err("enhancement budget exceeds evidence or track limit".into()); }
                let requested = budgets.core_samples.get().checked_add(2_u64.checked_mul(budgets.context_samples.get()).ok_or("context overflow")?).ok_or("duration overflow")?;
                if requested > budgets.max_duration_samples.get() { return Err("core plus context exceeds duration budget".into()); }
                Ok(())
            }
        }
    }
    fn is_active(&self) -> bool { matches!(self, Self::Active { .. }) }
}

macro_rules! profile_struct {
    ($name:ident { $($field:ident : $type:ty),* $(,)? }) => {
        #[derive(Debug, Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        pub struct $name { $(pub $field: $type),* }
    };
}
profile_struct!(IngestProfile { accepted_formats: [String; 4], accepted_content_types: [String; 4], maximum_upload_bytes: SafeUint, maximum_duration_samples: SafeUint, upload_authorization_maximum_seconds: SafeUint, maximum_channels: SafeUint, maximum_sample_rate_hz: SafeUint, maximum_probe_output_bytes: SafeUint, maximum_decode_wall_seconds: SafeUint, maximum_decode_stderr_bytes: SafeUint, temporary_storage_bytes: SafeUint });
profile_struct!(CanonicalizationProfile { sample_rate_hz: SafeUint, channels: SafeUint, bit_depth: SafeUint, accumulation: String, resampler_quality: String, resampler_precision_bits: SafeUint, phase_response: SafeUint, quantization: String, random_dither: bool, riff_chunk_order: String });
#[derive(Debug, Deserialize)]
#[serde(tag = "state")]
pub enum MaximumSpeakers { #[serde(rename = "UNRESOLVED")] Unresolved, #[serde(rename = "PINNED")] Pinned { value: u8 } }
profile_struct!(TranscriptionProfile { sample_rate_hz: SafeUint, channels: SafeUint, bit_depth: SafeUint, media_format: String, default_maximum_speakers: SafeUint, maximum_speakers: MaximumSpeakers, low_confidence_threshold: f64, unknown_speaker_label: String, timestamp_mapping: String });
profile_struct!(PreviewProfile { container: String, codec: String, channels: SafeUint, bitrate_bps: SafeUint, decoded_sample_rate_hz: SafeUint, frame_duration_milliseconds: SafeUint, mapping_numerator: SafeUint, mapping_denominator: SafeUint, mapping_half_up: SafeUint });
profile_struct!(AnalysisProfile { window_samples: SafeUint, metric_families: [String; 10], non_finite_policy: String });
profile_struct!(DnsmosProfile { identifier: String, studio_model_version: SafeUint, target_window_samples: SafeUint, direct_remainder_minimum_samples: SafeUint, minimum_sig_delta: f64, materially_negative_below: f64, maximum_materially_negative_fraction: f64 });
profile_struct!(TuningProfile { model_timeout_seconds: SafeUint, maximum_model_attempts: SafeUint, maximum_schema_valid_renders: SafeUint, maximum_repairs: SafeUint, maximum_all_repair_samples: SafeUint, maximum_all_repair_fraction: f64, maximum_enhancement_repair_samples: SafeUint, maximum_enhancement_repair_fraction: f64, reinsertion_crossfade_samples: SafeUint, locality_tolerance_full_scale: f64, processor_order: [String; 5] });
profile_struct!(EditingProfile { interval_semantics: String, join_maximum_samples: SafeUint, zero_crossing_tie: String, overlap_shape: String });
profile_struct!(ExportProfile { target_lufs: i32, mp3_bitrate_bps: SafeUint, program_normalization_passes: SafeUint, program_normalization_applications: SafeUint, formats: [String; 4] });
profile_struct!(RuntimeProfile { non_gpu_fargate_threshold_samples: SafeUint, status_publication_maximum_seconds: SafeUint, enhancement_instance_type: String, enhancement_minimum_capacity: SafeUint });

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProcessingProfile {
    pub schema_version: String, pub profile_id: String, pub version: SafeUint, pub activation_state: String,
    pub ingest: IngestProfile, pub canonicalization: CanonicalizationProfile, pub transcription: TranscriptionProfile,
    pub preview: PreviewProfile, pub analysis: AnalysisProfile, pub dnsmos: DnsmosProfile, pub tuning: TuningProfile,
    pub editing: EditingProfile, pub export: ExportProfile, pub runtime: RuntimeProfile,
    pub enhancement_envelope: EnhancementEnvelope, pub artifact_pins: ArtifactPins,
}
impl ProcessingProfile {
    pub fn validate(&self) -> Result<(), String> {
        if self.schema_version != "studio-processing-profile/1" || self.profile_id != "studio-v1" || !self.version.is_positive() { return Err("invalid profile identity".into()); }
        if self.ingest.accepted_formats != ["WAV", "MP3", "M4A_AAC", "FLAC"] || self.ingest.accepted_content_types != ["audio/wav", "audio/mpeg", "audio/mp4", "audio/flac"] || self.ingest.maximum_upload_bytes.get() != 2_147_483_648 || !self.ingest.maximum_duration_samples.is_positive() || self.ingest.upload_authorization_maximum_seconds.get() != 900 || self.ingest.maximum_channels.get() != 8 || self.ingest.maximum_sample_rate_hz.get() != 192_000 || self.ingest.maximum_probe_output_bytes.get() != 1_048_576 || self.ingest.maximum_decode_wall_seconds.get() != 900 || self.ingest.maximum_decode_stderr_bytes.get() != 1_048_576 || self.ingest.temporary_storage_bytes.get() != 6_442_450_944 { return Err("invalid ingest constants".into()); }
        if self.canonicalization.sample_rate_hz.get() != 44_100 || self.canonicalization.channels.get() != 1 || self.canonicalization.bit_depth.get() != 24 || self.canonicalization.accumulation != "FLOAT64_FIXED_ORDER" || self.canonicalization.resampler_quality != "SOXR_VHQ" || self.canonicalization.resampler_precision_bits.get() != 28 || self.canonicalization.phase_response.get() != 50 || self.canonicalization.quantization != "SIGNED_24_DETERMINISTIC" || self.canonicalization.random_dither || self.canonicalization.riff_chunk_order != "CANONICAL" { return Err("invalid canonicalization constants".into()); }
        if self.transcription.sample_rate_hz.get() != 44_100 || self.transcription.channels.get() != 1 || self.transcription.bit_depth.get() != 16 || self.transcription.media_format != "wav" || self.transcription.default_maximum_speakers.get() != 2 || self.transcription.low_confidence_threshold != 0.8 || self.transcription.unknown_speaker_label != "speaker_unknown" || self.transcription.timestamp_mapping != "floor((milliseconds*441+5)/10)" { return Err("invalid transcription constants".into()); }
        match self.transcription.maximum_speakers {
            MaximumSpeakers::Pinned { value } if !(2..=30).contains(&value) => return Err("maximum speakers must be 2 through 30".into()),
            _ => {}
        }
        if self.preview.container != "OGG" || self.preview.codec != "OPUS" || self.preview.channels.get() != 1 || self.preview.bitrate_bps.get() != 112_000 || self.preview.decoded_sample_rate_hz.get() != 48_000 || self.preview.frame_duration_milliseconds.get() != 20 || (self.preview.mapping_numerator.get(), self.preview.mapping_denominator.get(), self.preview.mapping_half_up.get()) != (160,147,73) { return Err("invalid preview constants".into()); }
        if self.analysis.window_samples.get() != 220_500 || self.analysis.metric_families != ["LOUDNESS","PEAK","NOISE","SPEECH_LEVEL","SPECTRAL_BALANCE","SIBILANCE","PLOSIVES","REVERBERATION_PROXY","CREST_FACTOR","DYNAMIC_RANGE"] || self.analysis.non_finite_policy != "TYPED_UNAVAILABLE" { return Err("invalid analysis constants".into()); }
        if self.dnsmos.identifier != "microsoft-dnsmos-p835-sig-bak-ovr" || self.dnsmos.studio_model_version.get() != 1 || self.dnsmos.target_window_samples.get() != 882_000 || self.dnsmos.direct_remainder_minimum_samples.get() != 661_500 || ![self.dnsmos.minimum_sig_delta,self.dnsmos.materially_negative_below,self.dnsmos.maximum_materially_negative_fraction].into_iter().all(f64::is_finite) || (self.dnsmos.minimum_sig_delta,self.dnsmos.materially_negative_below,self.dnsmos.maximum_materially_negative_fraction) != (-0.1,-0.02,0.1) { return Err("invalid DNSMOS constants".into()); }
        if self.tuning.model_timeout_seconds.get() != 60 || self.tuning.maximum_model_attempts.get() != 3 || self.tuning.maximum_schema_valid_renders.get() != 3 || self.tuning.maximum_repairs.get() != 10 || self.tuning.maximum_all_repair_samples.get() != 5_292_000 || self.tuning.maximum_all_repair_fraction != 0.1 || self.tuning.maximum_enhancement_repair_samples.get() != 2_646_000 || self.tuning.maximum_enhancement_repair_fraction != 0.05 || self.tuning.reinsertion_crossfade_samples.get() != 1_103 || self.tuning.locality_tolerance_full_scale != 0.0001 || self.tuning.processor_order != ["GAIN","EQUALIZER","COMPRESSOR","DEESSER","TRUE_PEAK_LIMITER"] { return Err("invalid tuning constants".into()); }
        if self.editing.interval_semantics != "HALF_OPEN" || self.editing.join_maximum_samples.get() != 441 || self.editing.zero_crossing_tie != "EARLIER_SOURCE_SAMPLE" || self.editing.overlap_shape != "EQUAL_POWER" { return Err("invalid editing constants".into()); }
        if self.export.target_lufs != -19 || self.export.mp3_bitrate_bps.get() != 320_000 || self.export.program_normalization_passes.get() != 2 || self.export.program_normalization_applications.get() != 1 || self.export.formats != ["WAV","MP3","SRT","WEBVTT"] { return Err("invalid export constants".into()); }
        if self.runtime.non_gpu_fargate_threshold_samples.get() != 238_140_000 || self.runtime.status_publication_maximum_seconds.get() != 10 || self.runtime.enhancement_instance_type != "ml.g6.xlarge" || self.runtime.enhancement_minimum_capacity.get() != 0 { return Err("invalid runtime constants".into()); }
        self.enhancement_envelope.validate()?;
        if self.activation_state == "FULL" && (!self.enhancement_envelope.is_active() || self.artifact_pins.any_unresolved() || matches!(self.transcription.maximum_speakers, MaximumSpeakers::Unresolved)) { return Err("FULL requires active enhancement and resolved pins".into()); }
        if self.activation_state != "FULL" && self.activation_state != "WORKING_ONLY" { return Err("invalid activation state".into()); }
        Ok(())
    }
}
