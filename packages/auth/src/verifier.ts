import { createLocalJWKSet, createRemoteJWKSet, errors, jwtVerify, type JSONWebKeySet, type JWTVerifyGetKey } from "jose";
import {
  CAPABILITY_TOKEN_AUDIENCE,
  CapabilityTokenClaims,
  JWKS_PATH,
  SESSION_TOKEN_AUDIENCE,
  SessionTokenClaims,
  SpaceTokenClaims,
  TOKEN_ALG,
} from "@megabrain/contracts/cortex";

export type TokenErrorCode = "invalid" | "expired" | "wrong_audience" | "malformed";

export class TokenError extends Error {
  constructor(
    readonly code: TokenErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TokenError";
  }
}

export interface TokenVerifierOptions {
  /** Cortex URL: keys are fetched from `{cortexUrl}/.well-known/jwks.json` and cached. */
  readonly cortexUrl?: string;
  /** Direct key set — for tests and offline operation. */
  readonly jwks?: JSONWebKeySet;
  /** Expected issuer; if omitted, issuer is not checked. */
  readonly issuer?: string;
  /** Clock skew tolerance, seconds. */
  readonly clockToleranceSec?: number;
  /** How long to cache keys before reloading, ms. An unknown `kid` refreshes the cache immediately. */
  readonly cacheMaxAgeMs?: number;
}

/**
 * Local verification of cortex tokens using published keys (`client-gateway` and `run-authorization` specs,
 * "Local token verification"): no request to cortex per call; keys are cached.
 */
export class TokenVerifier {
  private readonly keys: JWTVerifyGetKey;
  private readonly issuer: string | undefined;
  private readonly clockTolerance: number;

  constructor(opts: TokenVerifierOptions) {
    if (opts.jwks) {
      this.keys = createLocalJWKSet(opts.jwks);
    } else if (opts.cortexUrl) {
      this.keys = createRemoteJWKSet(new URL(JWKS_PATH, opts.cortexUrl), {
        cacheMaxAge: opts.cacheMaxAgeMs ?? 10 * 60_000,
        cooldownDuration: 30_000,
      });
    } else {
      throw new Error("TokenVerifier needs cortexUrl or jwks");
    }
    this.issuer = opts.issuer;
    this.clockTolerance = opts.clockToleranceSec ?? 5;
  }

  async verifySession(token: string): Promise<SessionTokenClaims> {
    return SessionTokenClaims.parse(await this.verify(token, SESSION_TOKEN_AUDIENCE));
  }

  async verifyCapability(token: string): Promise<CapabilityTokenClaims> {
    const claims = CapabilityTokenClaims.safeParse(await this.verify(token, CAPABILITY_TOKEN_AUDIENCE));
    if (!claims.success) throw new TokenError("malformed", `capability token claims: ${claims.error.message}`);
    return claims.data;
  }

  async verifySpaceToken(token: string): Promise<SpaceTokenClaims> {
    const claims = SpaceTokenClaims.safeParse(await this.verify(token, CAPABILITY_TOKEN_AUDIENCE));
    if (!claims.success) throw new TokenError("malformed", `space token claims: ${claims.error.message}`);
    return claims.data;
  }

  async verifySpaceCaller(token: string): Promise<CapabilityTokenClaims | SpaceTokenClaims> {
    const payload = await this.verify(token, CAPABILITY_TOKEN_AUDIENCE);
    const cap = CapabilityTokenClaims.safeParse(payload);
    if (cap.success) return cap.data;
    const sp = SpaceTokenClaims.safeParse(payload);
    if (sp.success) return sp.data;
    throw new TokenError("malformed", `space caller claims: ${cap.error.message}`);
  }

  private async verify(token: string, audience: string): Promise<unknown> {
    try {
      const { payload } = await jwtVerify(token, this.keys, {
        audience,
        algorithms: [TOKEN_ALG],
        clockTolerance: this.clockTolerance,
        ...(this.issuer ? { issuer: this.issuer } : {}),
      });
      return payload;
    } catch (e) {
      if (e instanceof errors.JWTExpired) throw new TokenError("expired", "token expired");
      if (e instanceof errors.JWTClaimValidationFailed && e.claim === "aud") {
        throw new TokenError("wrong_audience", `token is not for ${audience}`);
      }
      throw new TokenError("invalid", e instanceof Error ? e.message : "invalid token");
    }
  }
}
