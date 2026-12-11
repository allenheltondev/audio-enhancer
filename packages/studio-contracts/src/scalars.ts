import { z } from "zod";

export const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
export const SafeUintSchema = z.number().finite().int().nonnegative().max(MAX_SAFE_INTEGER);
export const PositiveSafeIntegerSchema = SafeUintSchema.refine((value) => value > 0, "must be positive");
export const VersionSchema = PositiveSafeIntegerSchema;
export const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/u, "must be lowercase SHA-256");
export const UlidSchema = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/u, "must be an uppercase ULID");
export const UuidV4Schema = z.string().regex(
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  "must be a lowercase UUIDv4",
);
export const DomainIdSchema = UlidSchema;
export const ClientIdentitySchema = z.union([UuidV4Schema, UlidSchema]);
export const JobIdSchema = z.string().regex(/^[a-z2-7]{52}$/u, "must be lowercase base32 SHA-256");
export const Rfc3339Schema = z.string().refine((value) => {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(value)) return false;
  return Number.isFinite(Date.parse(value));
}, "must be an RFC 3339 UTC timestamp");

export const SampleIntervalSchema = z.object({
  startSample: SafeUintSchema,
  endSample: SafeUintSchema,
}).strict().superRefine((value, context) => {
  if (value.endSample < value.startSample) {
    context.addIssue({ code: "custom", path: ["endSample"], message: "must not precede startSample" });
  }
});

export const DurationRationalSchema = z.object({
  numerator: SafeUintSchema,
  denominator: PositiveSafeIntegerSchema,
}).strict();

export const VersionedRefSchema = z.object({
  id: z.string().min(1).max(256),
  version: z.union([VersionSchema, z.string().min(1).max(128)]),
  checksumSha256: Sha256Schema,
}).strict();

export const AssetRefSchema = z.object({
  assetId: DomainIdSchema,
  version: VersionSchema,
  checksumSha256: Sha256Schema,
}).strict();

export const PayloadRefSchema = z.object({
  bucket: z.string().min(3).max(63),
  key: z.string().min(1).max(1024).refine((key) => !key.startsWith("/"), "must be a relative object key"),
  checksumSha256: Sha256Schema,
}).strict();

export type SampleInterval = z.infer<typeof SampleIntervalSchema>;
export type VersionedRef = z.infer<typeof VersionedRefSchema>;
export type AssetRef = z.infer<typeof AssetRefSchema>;
export type PayloadRef = z.infer<typeof PayloadRefSchema>;
