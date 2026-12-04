import { createHash, timingSafeEqual } from "crypto";
import type { NextFunction, Request, Response } from "express";

/**
 * Keys accepted by the OCR API, read from OCR_API_KEY on every request so a
 * rotation only needs an env change and a restart. Several keys may be listed
 * separated by commas, which lets a new key go live before the old one is
 * removed.
 */
export function configuredApiKeys(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.OCR_API_KEY || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Constant-time comparison: both sides are hashed first so the comparison
 * never leaks the configured key's length, and every configured key is checked
 * (no early exit) so the position of a match does not leak either.
 */
export function isAcceptedKey(presented: string, accepted: string[]): boolean {
  const presentedDigest = digest(presented);
  let match = false;
  for (const candidate of accepted) {
    if (timingSafeEqual(presentedDigest, digest(candidate))) {
      match = true;
    }
  }
  return match;
}

export function presentedApiKey(req: Request): string | undefined {
  const header = req.get("x-api-key");
  if (header) return header.trim();
  const authorization = req.get("authorization");
  if (authorization && /^bearer\s+/i.test(authorization)) {
    return authorization.replace(/^bearer\s+/i, "").trim();
  }
  return undefined;
}

/**
 * Fail-closed API key check: with no key configured the protected routes
 * answer 503 instead of running unauthenticated.
 */
export function requireApiKey(req: Request, res: Response, next: NextFunction) {
  const accepted = configuredApiKeys();
  if (accepted.length === 0) {
    return res.status(503).json({
      success: false,
      error: "Service not configured",
      timestamp: new Date().toISOString(),
    });
  }

  const presented = presentedApiKey(req);
  if (!presented || !isAcceptedKey(presented, accepted)) {
    return res.status(401).json({
      success: false,
      error: "Unauthorized",
      timestamp: new Date().toISOString(),
    });
  }

  return next();
}
