import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";

type AccessBinding = Pick<Env, "ACCESS_TEAM_DOMAIN" | "ACCESS_AUD" | "ALLOWED_EMAIL">;

const jwksByIssuer = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

export type AuthResult =
  | { ok: true; principal: string }
  | { ok: false; status: 401 | 403 | 503; code: string };

export async function authenticate(request: Request, env: AccessBinding): Promise<AuthResult> {
  const url = new URL(request.url);
  if (isLocalDevelopmentHost(url.hostname)) {
    return { ok: true, principal: "local@tayori" };
  }

  const teamDomain = env.ACCESS_TEAM_DOMAIN?.trim();
  const audience = env.ACCESS_AUD?.trim();
  const allowedEmail = env.ALLOWED_EMAIL?.trim().toLowerCase();
  if (!teamDomain || !audience || !allowedEmail) {
    return { ok: false, status: 503, code: "ACCESS_NOT_CONFIGURED" };
  }

  const issuerUrl = normalizeAccessIssuer(teamDomain);
  if (!issuerUrl) return { ok: false, status: 503, code: "ACCESS_NOT_CONFIGURED" };

  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token || token.length > 16_384) {
    return { ok: false, status: 401, code: "AUTHENTICATION_REQUIRED" };
  }

  try {
    const jwks = getJwks(issuerUrl);
    const resolveKey: JWTVerifyGetKey = async (header, jws) => {
      try {
        return await jwks(header, jws);
      } catch (error) {
        // Network and HTTP failures do not always have a specific jose error type.
        throw new KeyResolutionError("Access key resolution failed", { cause: error });
      }
    };
    const { payload } = await jwtVerify(token, resolveKey, {
      algorithms: ["RS256"],
      issuer: issuerUrl,
      audience,
      clockTolerance: 5,
    });
    if (typeof payload.email !== "string") {
      return invalidToken("email_missing_or_invalid");
    }
    if (payload.email.toLowerCase() !== allowedEmail) {
      return { ok: false, status: 403, code: "ACCOUNT_NOT_ALLOWED" };
    }
    return { ok: true, principal: payload.email };
  } catch (error) {
    return invalidToken(verificationFailure(error));
  }
}

class KeyResolutionError extends Error {}

function verificationFailure(error: unknown) {
  if (error instanceof KeyResolutionError) {
    if (error.cause instanceof errors.JWKSNoMatchingKey) return "jwks_no_matching_key";
    if (error.cause instanceof errors.JWKSTimeout) return "jwks_timeout";
    return "jwks_resolution_failed";
  }
  if (error instanceof errors.JWTExpired) return "expired";
  if (error instanceof errors.JWTClaimValidationFailed) {
    if (error.claim === "aud") return "invalid_audience";
    if (error.claim === "iss") return "invalid_issuer";
    return "invalid_claim";
  }
  if (error instanceof errors.JWSSignatureVerificationFailed) return "invalid_signature";
  if (error instanceof errors.JOSEAlgNotAllowed) return "algorithm_not_allowed";
  if (error instanceof errors.JWSInvalid || error instanceof errors.JWTInvalid)
    return "malformed_token";
  return "verification_failed";
}

function invalidToken(
  reason: ReturnType<typeof verificationFailure> | "email_missing_or_invalid",
): AuthResult {
  // Never log the exception itself: it can contain the token payload.
  console.warn({ event: "access_token_rejected", reason });
  return { ok: false, status: 401, code: "INVALID_ACCESS_TOKEN" };
}

function getJwks(issuer: string): ReturnType<typeof createRemoteJWKSet> {
  const cached = jwksByIssuer.get(issuer);
  if (cached) return cached;
  const url = new URL("/cdn-cgi/access/certs", issuer);
  const jwks = createRemoteJWKSet(url);
  jwksByIssuer.set(issuer, jwks);
  return jwks;
}

function normalizeAccessIssuer(teamDomain: string): string | null {
  try {
    const candidate = teamDomain.includes("://") ? teamDomain : `https://${teamDomain}`;
    const url = new URL(candidate);
    if (
      url.protocol !== "https:" ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      url.username ||
      url.password
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

function isLocalDevelopmentHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname === "::1"
  );
}
