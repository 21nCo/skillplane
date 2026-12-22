import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const authfn = vi.hoisted(() => ({
  signOut: vi.fn(),
  verifyOtp: vi.fn(),
}));
const resetWorkspaceDatafnClients = vi.hoisted(() => vi.fn());

vi.mock("@authfn/client", () => ({
  createAuthFnClient: () => ({
    signOut: authfn.signOut,
    verifyOtp: authfn.verifyOtp,
  }),
}));
vi.mock("$lib/datafn/client.js", () => ({ resetWorkspaceDatafnClients }));

import { ENTRY_FROM_HEADER, SIGNUP_FROM_HEADER } from "@skillplane/auth/session";
import {
  AuthClientError,
  loadOtpContext,
  saveEntryFrom,
  saveOtpContext,
  saveReturnTo,
  saveSignupFrom,
  signOut,
  takeReturnTo,
  verifyOtp,
} from "../../src/lib/auth/client.js";

beforeEach(() => {
  authfn.signOut.mockReset();
  authfn.verifyOtp.mockReset();
  resetWorkspaceDatafnClients.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("signup attribution", () => {
  const key = "skillplane.auth.signup-from";
  const otp = { email: "test-user@example.test", code: "000001" };
  const otpContext = {
    email: otp.email,
    purpose: "sign-up",
    expiresAt: 600_000,
  } as const;
  const storage = new Map<string, string>();
  const fetch = vi.fn<typeof globalThis.fetch>();

  beforeEach(() => {
    storage.clear();
    vi.stubGlobal("sessionStorage", {
      getItem: (name: string) => storage.get(name) ?? null,
      setItem: (name: string, value: string) => storage.set(name, value),
      removeItem: (name: string) => storage.delete(name),
    });
    fetch
      .mockReset()
      .mockImplementation(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);
    authfn.verifyOtp.mockResolvedValue({ ok: true });
  });

  it.each(["hero-b", "pricing-pro-none", "a".repeat(40)])(
    "keeps %s for the tab",
    (value) => {
      saveSignupFrom([value]);
      expect(storage.get(key)).toBe(value);
    },
  );

  it.each([
    "Hero-B",
    "hero_b",
    "hero--b",
    "-hero",
    "a".repeat(41),
    otp.email,
    "",
    null,
  ])("clears any stored attribution for %s", async (value) => {
    saveSignupFrom(["hero-b"]);
    saveSignupFrom(value === null ? [] : [value]);
    expect(storage.has(key)).toBe(false);
    await verifyOtp(otp);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("drops attribution when the sign-in link supplies more than one value", async () => {
    saveSignupFrom(["hero-b"]);
    saveSignupFrom(["hero-b", "pricing-pro-none"]);
    expect(storage.has(key)).toBe(false);
    await verifyOtp(otp);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("continues sign-in when saving attribution exceeds the tab storage quota", async () => {
    saveSignupFrom(["nav-none"]);
    vi.spyOn(sessionStorage, "setItem").mockImplementationOnce(() => {
      throw new DOMException("Test storage quota exceeded", "QuotaExceededError");
    });

    expect(() => saveSignupFrom(["hero-b"])).not.toThrow();
    expect(storage.has(key)).toBe(false);
    await verifyOtp(otp);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["OTP context", () => saveOtpContext(otpContext), loadOtpContext, otpContext],
    [
      "return destination",
      () => saveReturnTo("/workspaces"),
      takeReturnTo,
      "/workspaces",
    ],
  ] as const)(
    "makes room for the %s when attribution fills the tab quota",
    (_, save, load, value) => {
      saveSignupFrom(["hero-b"]);
      const setItem = vi
        .spyOn(sessionStorage, "setItem")
        .mockImplementation((name, data) => {
          if (storage.has(key))
            throw new DOMException("Test storage full", "QuotaExceededError");
          storage.set(name, data);
        });

      save();
      expect(storage.has(key)).toBe(false);
      expect(load()).toEqual(value);
      expect(setItem).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["getItem", "removeItem"] as const)(
    "preserves successful OTP when sessionStorage.%s fails",
    async (method) => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      saveSignupFrom(["hero-b"]);
      vi.spyOn(sessionStorage, method).mockImplementationOnce(() => {
        throw new DOMException("Test storage unavailable", "SecurityError");
      });

      await expect(verifyOtp(otp)).resolves.toBeUndefined();
      expect(resetWorkspaceDatafnClients).toHaveBeenCalledOnce();
    },
  );

  it("sends the header once after OTP succeeds, then clears it", async () => {
    saveSignupFrom(["hero-b"]);
    let storedAtDelivery: string | undefined;
    fetch.mockImplementationOnce(async () => {
      storedAtDelivery = storage.get(key);
      return new Response(null, { status: 204 });
    });

    await verifyOtp(otp);
    expect(authfn.verifyOtp).toHaveBeenCalledBefore(fetch);
    const [path, init] = fetch.mock.calls[0] ?? [];
    expect(path).toBe("/api/v1/workspaces");
    expect(init?.credentials).toBe("include");
    expect(new Headers(init?.headers).get(SIGNUP_FROM_HEADER)).toBe("hero-b");
    expect(storedAtDelivery).toBe("hero-b");
    expect(storage.has(key)).toBe(false);
    await verifyOtp(otp);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("keeps attribution for an OTP retry and clears it if delivery fails", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    saveSignupFrom(["hero-b"]);
    authfn.verifyOtp.mockRejectedValueOnce(new Error("OTP verification failed"));
    await expect(verifyOtp(otp)).rejects.toThrow("OTP verification failed");
    expect(storage.get(key)).toBe("hero-b");
    expect(fetch).not.toHaveBeenCalled();

    fetch.mockRejectedValueOnce(new Error("test network error"));
    await expect(verifyOtp(otp)).resolves.toBeUndefined();
    expect(consoleError.mock.calls).toEqual([
      [JSON.stringify({ component: "app", event: "auth.signup_from.delivery.failed" })],
    ]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(storage.has(key)).toBe(false);
  });
});

describe("entry attribution", () => {
  const signupKey = "skillplane.auth.signup-from";
  const entryKey = "skillplane.auth.entry-from";
  const otp = { email: "test-user@example.test", code: "000001" };
  const storage = new Map<string, string>();
  const fetch = vi.fn<typeof globalThis.fetch>();
  const sentHeaders = () => new Headers(fetch.mock.calls[0]?.[1]?.headers);

  beforeEach(() => {
    storage.clear();
    vi.stubGlobal("sessionStorage", {
      getItem: (name: string) => storage.get(name) ?? null,
      setItem: (name: string, value: string) => storage.set(name, value),
      removeItem: (name: string) => storage.delete(name),
    });
    fetch
      .mockReset()
      .mockImplementation(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);
    authfn.verifyOtp.mockResolvedValue({ ok: true });
  });

  it("delivers both values separately in one request, then clears them", async () => {
    saveSignupFrom(["hero-b"]);
    saveEntryFrom(["chatgpt-ad-b"]);
    await verifyOtp(otp);
    expect(fetch).toHaveBeenCalledOnce();
    expect(sentHeaders().get(SIGNUP_FROM_HEADER)).toBe("hero-b");
    expect(sentHeaders().get(ENTRY_FROM_HEADER)).toBe("chatgpt-ad-b");
    expect(storage.size).toBe(0);
    await verifyOtp(otp);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    [[]],
    [["ChatGPT-Ad"]],
    [["chatgpt--ad"]],
    [["a".repeat(41)]],
    [[otp.email]],
    [["chatgpt-ad-b", "other-ad"]],
  ])("drops entry_from %j without losing a valid from", async (values) => {
    saveSignupFrom(["hero-b"]);
    saveEntryFrom(["earlier-ad"]);
    saveEntryFrom(values);
    expect(storage.has(entryKey)).toBe(false);
    await verifyOtp(otp);
    expect(sentHeaders().get(SIGNUP_FROM_HEADER)).toBe("hero-b");
    expect(sentHeaders().has(ENTRY_FROM_HEADER)).toBe(false);
  });

  it("delivers a valid entry_from when from is invalid", async () => {
    saveSignupFrom(["Hero-B"]);
    saveEntryFrom(["chatgpt-ad-b"]);
    await verifyOtp(otp);
    expect(sentHeaders().has(SIGNUP_FROM_HEADER)).toBe(false);
    expect(sentHeaders().get(ENTRY_FROM_HEADER)).toBe("chatgpt-ad-b");
  });

  it("gives authentication state priority over both values at the tab quota", () => {
    saveSignupFrom(["hero-b"]);
    saveEntryFrom(["chatgpt-ad-b"]);
    vi.spyOn(sessionStorage, "setItem").mockImplementation((name, data) => {
      if (storage.has(signupKey) || storage.has(entryKey))
        throw new DOMException("Test storage full", "QuotaExceededError");
      storage.set(name, data);
    });
    saveReturnTo("/workspaces");
    expect(takeReturnTo()).toBe("/workspaces");
    expect(storage.size).toBe(0);
  });
});

describe("authentication client cleanup", () => {
  it("preserves a successful sign-out when cached DataFn teardown fails", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    authfn.signOut.mockResolvedValue({ ok: true });
    resetWorkspaceDatafnClients.mockRejectedValue(new Error("teardown failed"));

    await expect(signOut()).resolves.toBeUndefined();
    expect(consoleError).toHaveBeenCalledWith(
      JSON.stringify({ component: "app", event: "datafn.clients.reset.failed" }),
    );
  });

  it("preserves the authentication error when cleanup also fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    authfn.signOut.mockResolvedValue({
      ok: false,
      error: {
        code: "AUTHENTICATION_REQUIRED",
        message: "The session has expired",
        retryable: false,
      },
    });
    resetWorkspaceDatafnClients.mockRejectedValue(new Error("teardown failed"));

    await expect(signOut()).rejects.toBeInstanceOf(AuthClientError);
  });
});
