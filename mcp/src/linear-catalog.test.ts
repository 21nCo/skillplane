import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { expect, it } from "vitest";
import { compactLinearToolCatalog } from "./client-profiles.js";

function compact(properties: Record<string, object>) {
  const tool: Tool = {
    name: "test_tool",
    inputSchema: { type: "object", properties, required: Object.keys(properties) },
  };
  return compactLinearToolCatalog([tool])[0]?.inputSchema;
}

it("writes one plain type or null as a type list, in either order", () => {
  const schema = compact({
    text: { anyOf: [{ type: "string", maxLength: 40 }, { type: "null" }] },
    count: { anyOf: [{ type: "null" }, { type: "integer", minimum: 1 }] },
    list: {
      type: "array",
      items: { anyOf: [{ type: "string" }, { type: "null" }] },
    },
  });
  expect(schema?.properties).toEqual({
    text: { type: ["string", "null"] },
    count: { type: ["integer", "null"] },
    list: { type: "array", items: { type: ["string", "null"] } },
  });
  expect(schema?.required).toEqual(["text", "count", "list"]);
});

it("keeps every anyOf that says more than one plain type or null", () => {
  const kept = {
    choice: { anyOf: [{ enum: ["patch", "minor"] }, { type: "null" }] },
    fixed: { anyOf: [{ const: "one" }, { type: "null" }] },
    object: {
      anyOf: [
        { type: "object", properties: { id: { type: "string" } } },
        { type: "null" },
      ],
    },
    items: { anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }] },
    three: { anyOf: [{ type: "string" }, { type: "integer" }, { type: "null" }] },
    noNull: { anyOf: [{ type: "string" }, { type: "integer" }] },
    onlyNull: { anyOf: [{ type: "null" }, { type: "null" }] },
    beside: { type: "string", anyOf: [{ type: "string" }, { type: "null" }] },
  };
  expect(compact(kept)?.properties).toEqual(kept);
});

it("leaves out propertyNames only when it says nothing but string", () => {
  const values = { type: "object", additionalProperties: { type: "string" } };
  const schema = compact({
    plain: { ...values, propertyNames: { type: "string", maxLength: 80 } },
    chosen: { ...values, propertyNames: { enum: ["a", "b"] } },
    listed: {
      ...values,
      propertyNames: { anyOf: [{ enum: ["a"] }, { type: "string" }] },
    },
  });
  expect(schema?.properties).toEqual({
    plain: { type: "object" },
    chosen: { type: "object", propertyNames: { enum: ["a", "b"] } },
    listed: {
      type: "object",
      propertyNames: { anyOf: [{ enum: ["a"] }, { type: "string" }] },
    },
  });
});

it("treats properties named like the keywords as names", () => {
  const schema = compact({
    anyOf: { anyOf: [{ type: "string" }, { type: "null" }] },
    propertyNames: { type: "string" },
  });
  expect(schema?.properties).toEqual({
    anyOf: { type: ["string", "null"] },
    propertyNames: { type: "string" },
  });
  expect(schema?.required).toEqual(["anyOf", "propertyNames"]);
});
