import { CognitoJwtVerifier } from "aws-jwt-verify";
import { StableApiErrorSchema, type StableApiError } from "@studio/contracts";
import type { UploadResult } from "./service.js";
import { UploadService } from "./service.js";

export interface VerifiedIdentity { sub: string }
export interface JwtVerifier { verify(token: string): Promise<VerifiedIdentity>; }
export class CognitoAccessTokenVerifier implements JwtVerifier {
  readonly #verifier;
  constructor(userPoolId: string, clientId: string) {
    this.#verifier = CognitoJwtVerifier.create({ userPoolId, tokenUse: "access", clientId });
  }
  async verify(token: string): Promise<VerifiedIdentity> {
    const payload = await this.#verifier.verify(token);
    if (typeof payload.sub !== "string" || payload.sub.length === 0) throw new Error("JWT_SUB_MISSING");
    return { sub: payload.sub };
  }
}
function unauthorized<T>(correlationId: string): UploadResult<T> {
  const error: StableApiError = StableApiErrorSchema.parse({ code: "UNAUTHORIZED", message: "Authentication is required.", correlationId });
  return { ok: false, error };
}
function bearer(authorization: string): string | undefined {
  const match = /^Bearer ([A-Za-z0-9._~-]+)$/u.exec(authorization);
  return match?.[1];
}
export class ProtectedUploadApi {
  constructor(private readonly verifier: JwtVerifier, private readonly service: UploadService) {}
  async authorize(authorization: string, correlationId: string, input: unknown) {
    const identity = await this.#identity(authorization, correlationId); if (!identity.ok) return identity;
    return this.service.authorize(identity.value.sub, correlationId, input);
  }
  async complete(authorization: string, correlationId: string, input: unknown) {
    const identity = await this.#identity(authorization, correlationId); if (!identity.ok) return identity;
    return this.service.complete(identity.value.sub, correlationId, input);
  }
  async authorizeGet(authorization: string, correlationId: string, input: unknown) {
    const identity = await this.#identity(authorization, correlationId); if (!identity.ok) return identity;
    return this.service.authorizeGet(identity.value.sub, correlationId, input);
  }
  async #identity(authorization: string, correlationId: string): Promise<UploadResult<VerifiedIdentity>> {
    const token = bearer(authorization); if (token === undefined) return unauthorized(correlationId);
    try { return { ok: true, value: await this.verifier.verify(token), replayed: false }; }
    catch { return unauthorized(correlationId); }
  }
}
