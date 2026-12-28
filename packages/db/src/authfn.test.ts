import { describe, expect, it } from "vitest";
import { authFnApiKeyPlugin } from "@authfn/api-keys";
import { authFnEmailOtpPlugin } from "@authfn/email-otp";
import { authFnMultiRegionPlugin } from "@authfn/multi-region";
import { authFnOAuthProviderPlugin } from "@authfn/oauth-provider";
import { createCoreTables } from "authfn";
import { readFile } from "node:fs/promises";
import { GLOBAL_CONTROL_TABLES } from "@skillplane/control-plane/table-ownership";
import {
  assertAuthfnCoreSchemaContract,
  assertAuthfnPluginSchemaContract,
} from "./authfn.js";

describe("AuthFn schema integration", () => {
  it("tracks the released AuthFn core schema exactly once", () => {
    expect(() => assertAuthfnCoreSchemaContract()).not.toThrow();
    expect(createCoreTables().map((table) => table.modelName)).toEqual([
      "users",
      "sessions",
    ]);
  });

  it("tracks the released AuthFn OTP, API-key, and multi-region plugin tables", () => {
    expect(() => assertAuthfnPluginSchemaContract()).not.toThrow();
    expect(
      [authFnEmailOtpPlugin(), authFnApiKeyPlugin(), authFnMultiRegionPlugin()]
        .flatMap(
          (plugin) =>
            plugin.schema?.({
              namespace: "authfn",
              plugins: [],
            }) ?? [],
        )
        .map((table) => table.modelName),
    ).toEqual(["otp_challenges", "api_keys", "region_profiles"]);
  });

  it("creates every table and column the OAuth provider declares", async () => {
    const migration = await readFile(
      new URL("../migrations/0062_control_oauth_provider.sql", import.meta.url),
      "utf8",
    );
    const tables =
      authFnOAuthProviderPlugin().schema?.({ namespace: "authfn", plugins: [] }) ?? [];
    expect(tables).toHaveLength(10);
    for (const table of tables) {
      const name = `authfn_${table.modelName}`;
      expect(GLOBAL_CONTROL_TABLES).toContain(name);
      const body = new RegExp(
        `CREATE TABLE ${name} \\(\\n([\\s\\S]*?)\\n\\);`,
        "u",
      ).exec(migration)?.[1];
      const columns = (body ?? "")
        .split("\n")
        .map((line) => line.trim().split(" ")[0]?.replaceAll('"', ""));
      expect(columns).toEqual(
        Object.values(table.fields).map((field) => field.fieldName),
      );
      for (const index of table.indexes ?? []) {
        expect(migration).toContain(
          `CREATE ${index.unique ? "UNIQUE " : ""}INDEX ${index.name ?? ""}\n  ON ${name} `,
        );
      }
    }
  });
});
