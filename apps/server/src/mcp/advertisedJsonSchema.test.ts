import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";

it("drops JSON noise, merges tagged unions, and keeps null where it is required", () => {
  const Every = Schema.Struct({ ms: Schema.Int });
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      threadId: Schema.optional(Schema.NullOr(Schema.String)),
      beforeRunId: Schema.NullOr(Schema.String),
      limit: Schema.optional(Schema.Int),
      every: Schema.Union([Every, Schema.fromJsonString(Every)]),
      target: Schema.optional(
        Schema.NullOr(
          Schema.Union([
            Schema.Struct({ kind: Schema.Literal("url"), url: Schema.String }),
            Schema.Struct({ kind: Schema.Literal("number"), number: Schema.Int }),
          ]),
        ),
      ),
    }),
  });

  expect(advertisedJsonSchema(tool)).toEqual({
    type: "object",
    properties: {
      threadId: { type: "string" },
      beforeRunId: { anyOf: [{ type: "string" }, { type: "null" }] },
      limit: { type: "integer" },
      every: { type: "object", properties: { ms: { type: "integer" } }, required: ["ms"] },
      target: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["url", "number"] },
          url: { type: "string" },
          number: { type: "integer" },
        },
        required: ["kind"],
      },
    },
    required: ["beforeRunId", "every"],
  });
});

it("advertises only string enum values, which Gemini requires", () => {
  const enumValues: Array<unknown> = [];
  const collect = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(collect);
    if (typeof node !== "object" || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "enum" && Array.isArray(value)) enumValues.push(...value);
      else collect(value);
    }
  };
  collect(advertisedJsonSchema(ThemeToolkit.tools.coop_theme_set));

  expect(enumValues.filter((value) => typeof value !== "string")).toEqual([]);
});

it("merges disjoint string-enum tagged unions, strips trim-only patterns, collapses key-value arrays, and narrows preview_navigate target", () => {
  const valueSchema = Schema.Union([Schema.String.check(Schema.isTrimmed()), Schema.Boolean]);
  const tool = Tool.make("compact_example", {
    parameters: Schema.Struct({
      url: Schema.String.check(Schema.isTrimmed()),
      filter: Schema.Union([
        Schema.Struct({
          path: Schema.String,
          op: Schema.Literals(["equals", "notEquals", "startsWith"]),
          value: Schema.String,
        }),
        Schema.Struct({
          path: Schema.String,
          op: Schema.Literal("in"),
          value: Schema.Array(Schema.String),
        }),
        Schema.Struct({ path: Schema.String, op: Schema.Literal("exists") }),
      ]),
      options: Schema.optional(
        Schema.Union([
          Schema.Array(
            Schema.Struct({
              id: Schema.String.check(Schema.isTrimmed()),
              value: valueSchema,
            }),
          ),
          Schema.Record(Schema.String, valueSchema),
        ]),
      ),
    }),
  });

  const schema = advertisedJsonSchema(tool) as {
    properties: {
      url: { type: string; pattern?: string };
      filter: {
        type: string;
        properties: { op: { enum: Array<string> } };
        required: Array<string>;
      };
      options: { type: string; additionalProperties?: unknown; anyOf?: unknown };
    };
  };
  expect(schema.properties.url.pattern).toBeUndefined();
  expect(schema.properties.filter.type).toBe("object");
  expect(schema.properties.filter.properties.op.enum).toEqual([
    "equals",
    "notEquals",
    "startsWith",
    "in",
    "exists",
  ]);
  expect(schema.properties.filter.required).toEqual(["op", "path"]);
  expect(schema.properties.options.type).toBe("object");
  expect(schema.properties.options.anyOf).toBeUndefined();
  expect(schema.properties.options.additionalProperties).toBeDefined();

  const navSchema = advertisedJsonSchema(PreviewToolkit.tools.preview_navigate) as {
    properties: {
      target: {
        properties: { kind: { enum: Array<string> }; url?: unknown; port?: unknown };
        required: Array<string>;
      };
    };
  };
  expect(navSchema.properties.target.properties.kind.enum).toEqual(["environment-port"]);
  expect(navSchema.properties.target.properties.url).toBeUndefined();
  expect(navSchema.properties.target.properties.port).toBeDefined();
  expect(navSchema.properties.target.required).toEqual(["kind", "port"]);
});
