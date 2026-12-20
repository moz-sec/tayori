import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authenticate } from "./auth";

const { privateKey, publicKey } = await generateKeyPair("RS256");
const keys = [{ ...(await exportJWK(publicKey)), kid: "test" }];
const env = {
  ACCESS_TEAM_DOMAIN: "team.example.com",
  ACCESS_AUD: "app",
  ALLOWED_EMAIL: "owner@example.com",
};

async function sign(claims = {}, key = privateKey, kid = "test") {
  return new SignJWT({
    iss: "https://team.example.com",
    aud: [env.ACCESS_AUD],
    email: env.ALLOWED_EMAIL,
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid })
    .sign(key);
}

function verify(token: string, config = env) {
  return authenticate(
    new Request("https://app.example.com/api/v1/me", {
      headers: { "cf-access-jwt-assertion": token },
    }),
    config,
  );
}

describe("Access token diagnostics", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", async () => Response.json({ keys }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function expectRejected(token: string, reason: string, config = env) {
    expect(await verify(token, config)).toEqual({
      ok: false,
      status: 401,
      code: "INVALID_ACCESS_TOKEN",
    });
    expect(vi.mocked(console.warn).mock.calls).toEqual([
      [{ event: "access_token_rejected", reason }],
    ]);
  }

  it.each([
    [{ aud: ["other"] }, "invalid_audience"],
    [{ iss: "https://other.example.com" }, "invalid_issuer"],
    [{ exp: 1 }, "expired"],
    [{ email: undefined }, "email_missing_or_invalid"],
    [{ email: 123 }, "email_missing_or_invalid"],
  ] as const)("logs only the reason for %j", async (claims, reason) => {
    await expectRejected(await sign(claims), reason);
  });

  it("reports an invalid signature", async () => {
    const other = await generateKeyPair("RS256");
    await expectRejected(await sign({}, other.privateKey), "invalid_signature");
  });

  it("reports an unknown key", async () => {
    await expectRejected(await sign({}, privateKey, "unknown"), "jwks_no_matching_key");
  });

  it("does not expose network errors when fetching keys", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("sensitive details")));
    // Use a separate issuer so the JWKS cache cannot satisfy this request.
    await expectRejected(await sign(), "jwks_resolution_failed", {
      ...env,
      ACCESS_TEAM_DOMAIN: "offline.example.com",
    });
  });

  it("reports a key fetch timeout", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new DOMException("timeout", "TimeoutError")));
    await expectRejected(await sign(), "jwks_timeout", {
      ...env,
      ACCESS_TEAM_DOMAIN: "timeout.example.com",
    });
  });

  it("rejects malformed tokens", async () => {
    await expectRejected("malformed", "malformed_token");
  });

  it("does not log valid tokens or account denials", async () => {
    expect(await verify(await sign())).toEqual({ ok: true, principal: env.ALLOWED_EMAIL });
    expect(await verify(await sign({ email: "other@example.com" }))).toEqual({
      ok: false,
      status: 403,
      code: "ACCOUNT_NOT_ALLOWED",
    });
    expect(console.warn).not.toHaveBeenCalled();
  });
});
