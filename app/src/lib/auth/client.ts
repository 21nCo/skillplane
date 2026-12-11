import {
  createAuthFnClient,
  type AuthFnErrorEnvelope,
  type AuthFnSession,
} from "@authfn/client";
import {
  AUTH_COOKIE_PREFIX,
  SIGNUP_FROM_HEADER,
  parseSignupFrom,
} from "@skillplane/auth/session";
import { apiRequest } from "$lib/api/client.js";
import { resetWorkspaceDatafnClients } from "$lib/datafn/client.js";

type OtpPurpose = "sign-up";
export interface OtpContext {
  readonly email: string;
  readonly purpose: OtpPurpose;
  readonly expiresAt: number;
}
export type BrowserSession = AuthFnSession;

export class AuthClientError extends Error {
  readonly code: string;
  readonly requestId?: string;
  readonly retryable: boolean;
  constructor(error: AuthFnErrorEnvelope) {
    super(error.error.message);
    this.name = "AuthClientError";
    this.code = error.error.code;
    this.retryable = error.error.retryable;
    this.requestId = error.requestId;
  }
}

// The session cookie is HttpOnly, so AuthFn cannot infer the prefix from
// document.cookie. Without the server's prefix it reads `authfn.csrf` and
// sends no CSRF header, and every `csrf: true` call (sign-out) gets a 403.
const client = createAuthFnClient({
  baseUrl: "/auth",
  credentials: "include",
  cookiePrefix: AUTH_COOKIE_PREFIX,
});
const OTP_CONTEXT_KEY = "skillplane.auth.otp";
const RETURN_TO_KEY = "skillplane.auth.return-to";
const SIGNUP_FROM_KEY = "skillplane.auth.signup-from";

async function resetDatafnClientsBestEffort(): Promise<void> {
  try {
    await resetWorkspaceDatafnClients();
  } catch {
    console.error(
      JSON.stringify({
        component: "app",
        event: "datafn.clients.reset.failed",
      }),
    );
  }
}

function isErrorEnvelope(result: unknown): result is AuthFnErrorEnvelope {
  return (
    typeof result === "object" &&
    result !== null &&
    "ok" in result &&
    result.ok === false
  );
}

function unwrap<T>(result: T | AuthFnErrorEnvelope): T {
  if (isErrorEnvelope(result)) {
    throw new AuthClientError(result);
  }
  return result;
}

export async function sendOtp(input: {
  readonly email: string;
  readonly turnstileToken: string;
}): Promise<{ readonly expiresInSeconds: number }> {
  unwrap(
    await client.sendOtp({
      email: input.email,
      purpose: "sign-up",
      metadata: { turnstileToken: input.turnstileToken },
    }),
  );
  return { expiresInSeconds: 600 };
}

export async function verifyOtp(input: {
  readonly email: string;
  readonly code: string;
}): Promise<void> {
  unwrap(
    await client.verifyOtp({
      email: input.email,
      code: input.code,
      purpose: "sign-up",
      sessionMode: "cookie",
    }),
  );
  await deliverSignupFrom();
  await resetDatafnClientsBestEffort();
}

async function deliverSignupFrom(): Promise<void> {
  try {
    try {
      const signupFrom = parseSignupFrom(sessionStorage.getItem(SIGNUP_FROM_KEY));
      if (signupFrom) {
        // Deliver before navigation can start another workspace request.
        await apiRequest("/api/v1/workspaces", {
          headers: { [SIGNUP_FROM_HEADER]: signupFrom },
          signal: AbortSignal.timeout(10_000),
        });
      }
    } finally {
      sessionStorage.removeItem(SIGNUP_FROM_KEY);
    }
  } catch {
    // The app can still load workspaces normally if attribution delivery fails.
    console.error(
      JSON.stringify({ component: "app", event: "auth.signup_from.delivery.failed" }),
    );
  }
}

export async function getSession(): Promise<BrowserSession | null> {
  return unwrap(await client.getSession()).data.session;
}

export async function signOut(): Promise<void> {
  try {
    unwrap(await client.signOut());
  } finally {
    await resetDatafnClientsBestEffort();
  }
}

function saveAuthState(key: string, value: string): void {
  try {
    sessionStorage.setItem(key, value);
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== "QuotaExceededError")
      throw error;
    // Give authentication state priority over optional signup attribution.
    sessionStorage.removeItem(SIGNUP_FROM_KEY);
    sessionStorage.setItem(key, value);
  }
}

export function saveOtpContext(context: OtpContext): void {
  saveAuthState(OTP_CONTEXT_KEY, JSON.stringify(context));
}
export function loadOtpContext(): OtpContext | null {
  const raw = sessionStorage.getItem(OTP_CONTEXT_KEY);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<OtpContext>;
    return typeof value.email === "string" &&
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.email) &&
      value.purpose === "sign-up" &&
      typeof value.expiresAt === "number" &&
      Number.isFinite(value.expiresAt)
      ? { email: value.email, purpose: value.purpose, expiresAt: value.expiresAt }
      : null;
  } catch {
    return null;
  }
}
export function clearOtpContext(): void {
  sessionStorage.removeItem(OTP_CONTEXT_KEY);
}
export function saveReturnTo(value: string | null): void {
  if (!value || !value.startsWith("/") || value.startsWith("//")) {
    sessionStorage.removeItem(RETURN_TO_KEY);
    return;
  }
  saveAuthState(RETURN_TO_KEY, value);
}
export function takeReturnTo(): string | null {
  const value = sessionStorage.getItem(RETURN_TO_KEY);
  sessionStorage.removeItem(RETURN_TO_KEY);
  return value && value.startsWith("/") && !value.startsWith("//") ? value : null;
}

export function saveSignupFrom(values: readonly string[]): void {
  const signupFrom = values.length === 1 ? parseSignupFrom(values[0]) : null;
  try {
    sessionStorage.removeItem(SIGNUP_FROM_KEY);
    if (signupFrom) sessionStorage.setItem(SIGNUP_FROM_KEY, signupFrom);
  } catch {
    // Attribution storage is optional for sign-in.
  }
}
