import type { RuntimeBindings } from "@skillplane/config";

declare global {
  namespace App {
    interface Error {
      code?: string;
      message: string;
    }

    interface Platform {
      env: RuntimeBindings;
      ctx: {
        waitUntil(promise: Promise<unknown>): void;
        passThroughOnException(): void;
        readonly props: unknown;
      };
      caches: CacheStorage;
    }
  }
}

export {};
