import { createSchemaCompiler, formatMcpFnSchemaIssues } from "@mcpfn/core";
import { describe, expect, it } from "vitest";
import { DECLARED_CALLER } from "../tests/support/client-profile-contract.js";
import {
  normalizeInvalidArgumentsResult,
  normalizeMcpSchemaIssues,
} from "./schema-issues.js";
import { skillplaneMcpDeclaration } from "./server.js";

const SECRET = "argument-value-must-not-leak";
const BOUND = 424_242;
/** A caller-chosen property name, which a diagnostic may legitimately name. */
const PROPERTY = "caller-chosen-property-name";

/** Malformed calls whose raw issues differ between the two engines. */
const FIXTURES: readonly (readonly [string, Record<string, unknown>])[] = [
  ["skills_list", { workspace: { id: "w" }, limit: BOUND }],
  ["skills_list", { workspace: { id: "w" }, workspace_id: SECRET }],
  ["skills_list", { workspace_id: SECRET }],
  ["skills_list", { workspace: { id: "w", extra: SECRET } }],
  ["skills_list", { workspace: { id: BOUND } }],
  ["skills_list", { workspace: { id: "w" }, visibility: [SECRET] }],
  ["skills_list", { workspace: SECRET }],
  ["skills_search", { query: "", workspace: { slug: SECRET.toUpperCase() } }],
  ["context_create", { metadata: { [PROPERTY]: BOUND }, slug: SECRET.toUpperCase() }],
  ["skills_list", { workspace: { id: "w" }, "": SECRET }],
  ["skills_list", { workspace: { id: "w", "": SECRET } }],
  ["skills_list", { workspace: { slug: BOUND } }],
];

function issuesFor(
  engine: "ajv" | "cfworker",
  tool: string,
  args: Record<string, unknown>,
) {
  const schema = skillplaneMcpDeclaration.registry.getListedTool(tool)?.inputSchema;
  if (!schema) throw new Error(`${tool} is not registered`);
  const validate = createSchemaCompiler(engine).compile(schema);
  expect(validate({ caller: DECLARED_CALLER, ...args })).toBe(false);
  return normalizeMcpSchemaIssues(formatMcpFnSchemaIssues(validate.errors), schema);
}

describe("schema issue normalization", () => {
  it.each(FIXTURES)(
    "reports value-free issues on both engines for %s",
    (tool, args) => {
      const ajv = issuesFor("ajv", tool, args);
      const cfworker = issuesFor("cfworker", tool, args);
      // Ajv stops early, while the Workers compiler can report other failures.
      expect(ajv.length).toBeGreaterThan(0);
      expect(cfworker).toEqual(expect.arrayContaining(ajv));
      const text = JSON.stringify([ajv, cfworker]);
      // A property name the caller sent may be named, never a property value.
      expect(text).not.toContain(String(BOUND));
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(SECRET.toUpperCase());
    },
  );

  it("preserves the additional Workers diagnostic when Ajv stops early", () => {
    const args = { workspace_id: SECRET };
    expect(issuesFor("ajv", "skills_list", args).map((issue) => issue.keyword)).toEqual(
      ["required"],
    );
    expect(
      issuesFor("cfworker", "skills_list", args).map((issue) => issue.keyword),
    ).toEqual(["additionalProperties", "required"]);
  });

  it.each(["ajv", "cfworker"] as const)(
    "names only undeclared properties with %s",
    (engine) => {
      expect(
        issuesFor(engine, "skills_list", { workspace: { id: "w" }, limit: BOUND }),
      ).not.toContainEqual(expect.objectContaining({ rejectedProperty: "limit" }));
      expect(
        issuesFor(engine, "skills_list", { workspace: { id: "w", extra: SECRET } }),
      ).toContainEqual(
        expect.objectContaining({
          instancePath: "/workspace",
          schemaPath: "#/properties/workspace/anyOf/0/additionalProperties",
          rejectedProperty: "extra",
        }),
      );
    },
  );

  it.each(["ajv", "cfworker"] as const)(
    "restores an empty rejected property name with %s",
    (engine) => {
      for (const [branch, selector] of [{ id: "w" }, { slug: "w" }].entries()) {
        expect(
          issuesFor(engine, "skills_list", { workspace: { ...selector, "": SECRET } }),
        ).toContainEqual(
          expect.objectContaining({
            instancePath: "/workspace",
            schemaPath: `#/properties/workspace/anyOf/${branch}/additionalProperties`,
            rejectedProperty: "",
          }),
        );
      }
    },
  );

  it("never reports a property declared by a sibling selector branch as unknown", () => {
    for (const engine of ["ajv", "cfworker"] as const) {
      const issues = issuesFor(engine, "skills_list", { workspace: { id: BOUND } });
      expect(issues).not.toContainEqual(
        expect.objectContaining({ keyword: "additionalProperties" }),
      );
      expect(issues).toContainEqual(
        expect.objectContaining({
          instancePath: "/workspace/id",
          schemaPath: "#/properties/workspace/anyOf/0/properties/id/type",
        }),
      );
    }
  });

  it("keeps an issue whose schema path was truncated to the root", () => {
    const issue = {
      path: "/",
      instancePath: "/",
      schemaPath: "#",
      keyword: "validation",
      message: SECRET,
    };
    expect(
      normalizeMcpSchemaIssues([
        issue,
        {
          ...issue,
          schemaPath: "#/required",
          keyword: "required",
          missingProperty: "q",
        },
      ]),
    ).toEqual([
      { ...issue, message: "must satisfy the validation constraint at #" },
      {
        ...issue,
        schemaPath: "#/required",
        keyword: "required",
        message: 'must have required property "q"',
        missingProperty: "q",
      },
    ]);
  });
});

it("redacts unknown amendment keys in McpFn's wire-validation payload", () => {
  const secret = "ghp_" + "test-fake-key-value";
  const issue = {
    instancePath: "/caller",
    schemaPath: "#/properties/caller/additionalProperties",
    keyword: "additionalProperties",
    rejectedProperty: secret,
    message: secret,
  };
  const payload = {
    ok: false,
    error: { code: "MCPFN_INVALID_ARGUMENTS", details: { issues: [issue] } },
  };
  const result = {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
  const schema =
    skillplaneMcpDeclaration.registry.getListedTool("skill_amend")?.inputSchema;
  expect(normalizeInvalidArgumentsResult(result, schema)).toBe(true);
  expect(result.content[0]?.text).not.toContain(secret);
  expect(result.content[0]?.text).toContain("[unknown]");
});
