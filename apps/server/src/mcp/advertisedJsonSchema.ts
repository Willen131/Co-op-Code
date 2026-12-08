import * as Predicate from "effect/Predicate";
import { Tool } from "effect/ai";

type Json = unknown;
type JsonObject = { [key: string]: Json };

const isNullSchema = (value: Json) =>
  Predicate.isObject(value) && value.type === "null" && Object.keys(value).length === 1;

const isBareAnyOf = (value: Json): value is { anyOf: Array<Json> } =>
  Predicate.isObject(value) && Array.isArray(value.anyOf) && Object.keys(value).length === 1;

// A `Schema.fromJsonString` fallback. Advertised beside object shapes, it invites stringified input.
const isJsonStringSchema = (value: Json) =>
  Predicate.isObject(value) &&
  value.type === "string" &&
  value.contentMediaType === "application/json";

const SAFE_INTEGER_BOUNDS: Record<string, number> = {
  maximum: Number.MAX_SAFE_INTEGER,
  minimum: Number.MIN_SAFE_INTEGER,
};

// Effect's `Schema.isTrimmed()` regex; decoding still enforces trimming.
const TRIMMED_STRING_PATTERN = "^\\S[\\s\\S]*\\S$|^\\S$|^$";

// Gemini rejects function declarations whose enums hold anything but strings.
const isNonStringEnum = (key: string, value: Json) =>
  key === "enum" && Array.isArray(value) && value.some((item) => typeof item !== "string");

const tagValuesOf = (branch: JsonObject, key: string): ReadonlyArray<string> | undefined => {
  const property = Predicate.isObject(branch.properties) ? branch.properties[key] : undefined;
  if (!Predicate.isObject(property) || !Array.isArray(property.enum) || property.enum.length === 0)
    return undefined;
  return property.enum.every((value): value is string => typeof value === "string")
    ? property.enum
    : undefined;
};

/** One object for a tagged union of objects: each property once, the tag listing every value. */
const mergeTaggedObjects = (branches: ReadonlyArray<Json>): JsonObject | undefined => {
  if (branches.length < 2) return undefined;
  const objects = branches.filter(
    (branch): branch is JsonObject & { properties: JsonObject } =>
      Predicate.isObject(branch) &&
      branch.type === "object" &&
      Predicate.isObject(branch.properties),
  );
  if (objects.length !== branches.length) return undefined;
  const tag = Object.keys(objects[0]!.properties).find((key) => {
    const groups = objects.map((object) => tagValuesOf(object, key));
    if (groups.some((group) => group === undefined)) return false;
    const values = groups.flatMap((group) => group!);
    return new Set(values).size === values.length;
  });
  if (tag === undefined) return undefined;
  const properties: JsonObject = {
    [tag]: { type: "string", enum: objects.flatMap((object) => tagValuesOf(object, tag)!) },
  };
  for (const object of objects) {
    for (const [name, property] of Object.entries(object.properties)) {
      if (name === tag) continue;
      const seen = properties[name];
      if (seen === undefined) properties[name] = property;
      else if (JSON.stringify(seen) !== JSON.stringify(property)) {
        const options = Predicate.isObject(seen) && isBareAnyOf(seen) ? seen.anyOf : [seen];
        if (!options.some((option) => JSON.stringify(option) === JSON.stringify(property)))
          properties[name] = { anyOf: [...options, property] };
      }
    }
  }
  const [first = [], ...others] = objects.map((object) =>
    Array.isArray(object.required) ? object.required : [],
  );
  const requiredByAll = first.filter(
    (name) => name !== tag && others.every((required) => required.includes(name)),
  );
  return { type: "object", properties, required: [tag, ...requiredByAll] };
};

/** Prefer the compact record form when a union accepts both `[{id, value}]` and `{[id]: value}`. */
const mergeKeyValueArrayWithRecord = (branches: ReadonlyArray<Json>): JsonObject | undefined => {
  if (branches.length !== 2) return undefined;
  const isRecordBranch = (node: Json): node is JsonObject =>
    Predicate.isObject(node) &&
    node.type === "object" &&
    (node.properties === undefined ||
      (Predicate.isObject(node.properties) && Object.keys(node.properties).length === 0)) &&
    Predicate.isObject(node.additionalProperties);
  const recordBranch = branches.find(isRecordBranch);
  const arrayBranch = branches.find(
    (node): node is JsonObject => Predicate.isObject(node) && node.type === "array",
  );
  if (recordBranch === undefined || arrayBranch === undefined) return undefined;
  const items = arrayBranch.items;
  if (
    !Predicate.isObject(items) ||
    items.type !== "object" ||
    !Predicate.isObject(items.properties)
  )
    return undefined;
  const keys = Object.keys(items.properties);
  if (keys.length !== 2 || !keys.includes("id") || !keys.includes("value")) return undefined;
  const idSchema = items.properties.id;
  if (!Predicate.isObject(idSchema) || idSchema.type !== "string") return undefined;
  if (JSON.stringify(items.properties.value) !== JSON.stringify(recordBranch.additionalProperties))
    return undefined;
  return recordBranch;
};

const compact = (schema: Json, optional: boolean): Json => {
  if (Array.isArray(schema)) return schema.map((item) => compact(item, false));
  if (!Predicate.isObject(schema)) return schema;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  let result: JsonObject = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "additionalProperties" && value === true) continue;
    if (SAFE_INTEGER_BOUNDS[key] === value) continue;
    if (key === "pattern" && value === TRIMMED_STRING_PATTERN) continue;
    if (isNonStringEnum(key, value)) continue;
    result[key] =
      key === "properties" && Predicate.isObject(value)
        ? Object.fromEntries(
            Object.entries(value).map(([name, property]) => [
              name,
              compact(property, !required.has(name)),
            ]),
          )
        : compact(value, false);
  }
  if (Array.isArray(result.anyOf)) {
    const branches = result.anyOf
      .flatMap((branch) => (isBareAnyOf(branch) ? branch.anyOf : [branch]))
      .filter((branch) => !(optional && isNullSchema(branch)) && !isJsonStringSchema(branch));
    const { anyOf: _anyOf, ...rest } = result;
    const only =
      branches.length === 1
        ? branches[0]
        : (mergeTaggedObjects(branches) ?? mergeKeyValueArrayWithRecord(branches));
    result = Predicate.isObject(only) ? { ...only, ...rest } : { ...rest, anyOf: branches };
  }
  return result;
};

/**
 * The input schema Co-op Code advertises for a tool. Drops JSON noise that every thread pays for:
 * `additionalProperties: true`, safe-integer bounds, trim-only patterns, nested `anyOf`,
 * JSON-string fallbacks, key-value array duplicates of records, and the `null` branch of optional
 * properties. A tagged union of objects becomes one object. Decoding still uses the full schema.
 */
export const advertisedJsonSchema = (tool: Tool.Any) => {
  const schema = compact(Tool.getJsonSchema(tool), false);
  // `preview_navigate` already exposes top-level `url`; narrow advertised `target` to dev-server ports.
  if (tool.name === "preview_navigate" && Predicate.isObject(schema)) {
    const properties = schema.properties;
    if (Predicate.isObject(properties) && Predicate.isObject(properties.target)) {
      const target = properties.target;
      const targetProps = target.properties;
      if (
        Predicate.isObject(targetProps) &&
        Predicate.isObject(targetProps.kind) &&
        Array.isArray(targetProps.kind.enum) &&
        targetProps.kind.enum.includes("environment-port")
      ) {
        const { url: _url, ...portProps } = targetProps;
        return {
          ...schema,
          properties: {
            ...properties,
            target: {
              ...target,
              properties: {
                ...portProps,
                kind: { type: "string", enum: ["environment-port"] },
              },
              required: ["kind", "port"],
            },
          },
        } as ReturnType<typeof Tool.getJsonSchema>;
      }
    }
  }
  return schema as ReturnType<typeof Tool.getJsonSchema>;
};
