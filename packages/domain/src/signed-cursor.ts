import { stableJson } from "@skillplane/storage";
import { DomainError } from "./errors.js";

const ttlMs = 15 * 60 * 1_000;

export interface SignedCursorScope {
  readonly purpose: string;
  readonly workspaceId: string | null;
  readonly filters: unknown;
}

type Boundary = Readonly<Record<string, unknown>>;

interface CursorEnvelope {
  readonly version: 2;
  readonly purpose: string;
  readonly scopeHash: string;
  readonly boundary: Boundary;
  readonly expiresAt: number;
}

function invalidCursor(): DomainError {
  return new DomainError("CURSOR_INVALID", "The cursor is invalid", 400);
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) throw invalidCursor();
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
  const bytes = Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
  if (encodeBase64Url(bytes) !== value) throw invalidCursor();
  return bytes;
}

async function signingKey(secret: string): Promise<CryptoKey> {
  if (secret.length < 32) {
    throw new DomainError("CURSOR_INVALID", "Cursor configuration is unavailable", 500);
  }
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(`skillplane-cursor-v2\u0000${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function hashScope(scope: SignedCursorScope): Promise<string> {
  const value = new TextEncoder().encode(stableJson(scope));
  return encodeBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", value)));
}

function isRecord(value: unknown): value is Boundary {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isEnvelope(value: unknown): value is CursorEnvelope {
  return (
    isRecord(value) &&
    value.version === 2 &&
    typeof value.purpose === "string" &&
    typeof value.scopeHash === "string" &&
    Number.isSafeInteger(value.expiresAt) &&
    isRecord(value.boundary)
  );
}

export async function encodeSignedCursor(
  secret: string,
  scope: SignedCursorScope,
  boundary: Boundary,
  now = new Date(),
): Promise<string> {
  const envelope: CursorEnvelope = {
    version: 2,
    purpose: scope.purpose,
    scopeHash: await hashScope(scope),
    boundary,
    expiresAt: now.getTime() + ttlMs,
  };
  const body = new TextEncoder().encode(stableJson(envelope));
  const signature = await crypto.subtle.sign("HMAC", await signingKey(secret), body);
  return `${encodeBase64Url(body)}.${encodeBase64Url(new Uint8Array(signature))}`;
}

export async function decodeSignedCursor(
  secret: string,
  cursor: string,
  scope: SignedCursorScope,
  now = new Date(),
): Promise<Boundary> {
  const parts = cursor.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw invalidCursor();

  let body: Uint8Array<ArrayBuffer>;
  let signature: Uint8Array<ArrayBuffer>;
  try {
    body = decodeBase64Url(parts[0]);
    signature = decodeBase64Url(parts[1]);
  } catch {
    throw invalidCursor();
  }
  if (
    !(await crypto.subtle.verify("HMAC", await signingKey(secret), signature, body))
  ) {
    throw invalidCursor();
  }

  let envelope: unknown;
  try {
    envelope = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    throw invalidCursor();
  }
  if (!isEnvelope(envelope) || envelope.purpose !== scope.purpose)
    throw invalidCursor();
  if (envelope.expiresAt <= now.getTime()) {
    throw new DomainError("CURSOR_INVALID", "The cursor has expired", 400);
  }
  if (envelope.scopeHash !== (await hashScope(scope))) {
    throw new DomainError(
      "CURSOR_FILTER_MISMATCH",
      "The cursor does not match the current filters",
      400,
    );
  }
  return envelope.boundary;
}

export function rankedCursorBoundary(boundary: Boundary): {
  score: string;
  id: string;
} {
  const { score, id } = boundary;
  if (typeof score !== "string" || !/^\d+$/u.test(score) || typeof id !== "string") {
    throw invalidCursor();
  }
  return { score, id };
}
