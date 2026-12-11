import { z } from "zod";
import { JobIdSchema } from "./scalars.js";
import { StableErrorCodeSchema } from "./errors.js";

export const CapabilityStateSchema = z.enum(["AVAILABLE", "PENDING", "UNAVAILABLE"]);
export const CapabilitySchema = z.object({
  state: CapabilityStateSchema,
  reasonCode: StableErrorCodeSchema.optional(),
  blockingJobId: JobIdSchema.optional(),
}).strict().superRefine((value, context) => {
  if (value.state === "AVAILABLE" && (value.reasonCode !== undefined || value.blockingJobId !== undefined)) {
    context.addIssue({ code: "custom", message: "available capabilities cannot have blockers" });
  }
});

export const CapabilityMatrixSchema = z.object({
  WAVEFORM_EDIT: CapabilitySchema,
  TRANSCRIPT_EDIT: CapabilitySchema,
  CAPTIONS: CapabilitySchema,
  WORKING_PREVIEW: CapabilitySchema,
  WORKING_EXPORT: CapabilitySchema,
  ANALYSIS_ACTIONS: CapabilitySchema,
  TUNING: CapabilitySchema,
  TUNED_SOURCE_SWITCH: CapabilitySchema,
  TUNED_PREVIEW: CapabilitySchema,
  TUNED_EXPORT: CapabilitySchema,
}).strict();

export type CapabilityMatrix = z.infer<typeof CapabilityMatrixSchema>;
