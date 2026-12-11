import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { AssetManifestSchema, MediaFactsSchema } from "./assets.js";
import { MutationSchema } from "./mutations.js";
import { ProcessingProfileSchema } from "./profile.js";
import { JobEventSchema } from "./records.js";

const FixtureManifestSchema = z.object({
  schemaVersion: z.literal("studio-contract-fixtures/1"),
  fixtures: z.array(z.object({
    kind: z.enum(["processing-profile", "media-facts", "asset-manifest", "mutation", "job-event"]),
    path: z.string().min(1),
  }).strict()).min(1),
}).strict();

const root = resolve(process.argv[2] ?? "fixtures/contracts/v1");
const manifest = FixtureManifestSchema.parse(JSON.parse(await readFile(resolve(root, "fixture-manifest.json"), "utf8")));
const schemas = {
  "processing-profile": ProcessingProfileSchema,
  "media-facts": MediaFactsSchema,
  "asset-manifest": AssetManifestSchema,
  mutation: MutationSchema,
  "job-event": JobEventSchema,
} as const;
const validated: string[] = [];
for (const fixture of manifest.fixtures) {
  const value: unknown = JSON.parse(await readFile(resolve(root, fixture.path), "utf8"));
  schemas[fixture.kind].parse(value);
  validated.push(`${fixture.kind}:${fixture.path}`);
}
console.log(JSON.stringify({ schemaVersion: manifest.schemaVersion, validated }, null, 2));
