import { AssetManifestSchema, type AssetManifest, type AssetRef, type VersionedRef } from "@studio/contracts";

export type LineageResult = { ok: true } | { ok: false; reason: string };

function nodeKey(value: Pick<AssetRef, "assetId" | "version">): string { return `${value.assetId}:V${value.version}`; }
function exactRef(left: AssetRef, right: AssetRef): boolean {
  return left.assetId === right.assetId && left.version === right.version && left.checksumSha256 === right.checksumSha256;
}
function versionedRefEqual(left: VersionedRef, right: VersionedRef): boolean {
  return left.id === right.id && left.version === right.version && left.checksumSha256 === right.checksumSha256;
}

export function validateLineageClosure(
  candidateInput: AssetManifest,
  ancestorInputs: readonly AssetManifest[],
  expectedRaw: AssetRef,
  requiredProfile: VersionedRef,
): LineageResult {
  const parsedCandidate = AssetManifestSchema.safeParse(candidateInput);
  if (!parsedCandidate.success) return { ok: false, reason: "candidate manifest is invalid" };
  const candidate = parsedCandidate.data;
  if (candidate.state !== "ACCEPTED") return { ok: false, reason: "candidate must be accepted" };
  if (!versionedRefEqual(candidate.profileRef, requiredProfile)) return { ok: false, reason: "processing profile provenance mismatch" };

  const actualComponents = new Set(candidate.components.map((value) => `${value.name}:${value.version}:${value.imageDigest}`));
  const actualConfigurations = new Set(candidate.configurations.map((value) => value.checksumSha256));
  for (const edge of candidate.lineage) {
    if (!actualComponents.has(`${edge.component.name}:${edge.component.version}:${edge.component.imageDigest}`)) return { ok: false, reason: "lineage edge component is absent from manifest provenance" };
    if (["WORKING", "TRANSCRIPTION", "ENHANCED", "TUNED"].includes(candidate.kind) && edge.configurations.length === 0) return { ok: false, reason: "derived audio lineage edge has no configuration provenance" };
    if (edge.configurations.some((value) => !actualConfigurations.has(value.checksumSha256))) return { ok: false, reason: "lineage edge configuration is absent from manifest provenance" };
  }
  if (["WORKING", "TRANSCRIPTION", "ENHANCED", "TUNED"].includes(candidate.kind) && candidate.configurations.length === 0) return { ok: false, reason: "derived audio configuration provenance is incomplete" };
  if (["ENHANCED", "TUNED"].includes(candidate.kind) && candidate.models.length === 0) return { ok: false, reason: "model provenance is incomplete" };

  if (ancestorInputs.length > 64) return { ok: false, reason: "lineage exceeds maximum depth or breadth" };
  const nodes = new Map<string, AssetManifest>();
  for (const input of [candidate, ...ancestorInputs]) {
    const parsed = AssetManifestSchema.safeParse(input);
    if (!parsed.success) return { ok: false, reason: "ancestor manifest is invalid" };
    const manifest = parsed.data;
    if (manifest.state !== "ACCEPTED") return { ok: false, reason: "ancestor is not accepted" };
    if (manifest.projectId !== candidate.projectId || manifest.trackId !== candidate.trackId || manifest.ownerSub !== candidate.ownerSub) return { ok: false, reason: "lineage crosses project, track, or owner" };
    const key = nodeKey(manifest);
    const prior = nodes.get(key);
    if (prior !== undefined && prior.checksumSha256 !== manifest.checksumSha256) return { ok: false, reason: "lineage identity has conflicting checksums" };
    nodes.set(key, manifest);
  }

  const colors = new Map<string, "GRAY" | "BLACK">();
  let visited = 0;
  const visit = (manifest: AssetManifest): LineageResult => {
    const key = nodeKey(manifest);
    if (colors.get(key) === "GRAY") return { ok: false, reason: "lineage contains a cycle" };
    if (colors.get(key) === "BLACK") return { ok: true };
    colors.set(key, "GRAY");
    visited += 1;
    if (visited > 65) return { ok: false, reason: "lineage traversal exceeds maximum" };
    if (manifest.kind === "RAW") {
      const reference = { assetId: manifest.assetId, version: manifest.version, checksumSha256: manifest.checksumSha256 };
      if (!exactRef(reference, expectedRaw)) return { ok: false, reason: "lineage reaches an unexpected Raw_Source" };
      if (manifest.inputs.length !== 0 || manifest.lineage.length !== 0) return { ok: false, reason: "Raw_Source cannot have parents" };
    } else {
      if (manifest.inputs.length === 0) return { ok: false, reason: "derived asset has no parent" };
      for (const parentRef of manifest.inputs) {
        const parent = nodes.get(nodeKey(parentRef));
        if (parent === undefined || parent.checksumSha256 !== parentRef.checksumSha256) return { ok: false, reason: "lineage parent is missing or has a different checksum" };
        const result = visit(parent);
        if (!result.ok) return result;
      }
    }
    colors.set(key, "BLACK");
    return { ok: true };
  };
  return visit(candidate);
}
