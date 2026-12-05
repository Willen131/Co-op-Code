// @effect-diagnostics-next-line nodeBuiltinImport:off -- The process-local budget map uses synchronous, credential-free lookup keys.
import * as NodeCrypto from "node:crypto";
import type { TextGeneratorKind } from "@coop-code/contracts";

const outputParameter = /\bmax_(?:completion_|output_)?tokens\b/iu;
const otherFailure =
  /\bcontext\b|context[_-](?:length|window|limit)|combined token|(?:input|prompt)[_\s-]*(?:tokens?|length|size|limit)|(?:input|prompt)\s*(?:and|\+)\s*(?:output|completion)|tokens? (?:in|from) (?:the |your )?(?:prompt|messages|input)|authenticat|unauthori[sz]ed|permission|api[_ -]?key|billing|quota|credit|balance|model[_ -]not[_ -]found|unknown model|model\b.{0,100}\b(?:not found|does not exist)|insufficient[_ -]funds|unsupported[_ -]param|not supported|unrecognized|rate[_ -]?limit/iu;
const upperBound =
  /(?:<=|≤|less than or equal to|at most|no (?:more|greater) than|(?:cannot|must not|should not) exceed|(?:maximum|max|upper bound|limit)(?: (?:allowed|supported|permitted|value|number|length|of (?:output |completion )?tokens|output|tokens?|for (?:this|the) model)){0,4}(?:\s*(?:of|is|:|=))?)\s*((?:\d{1,3}(?:,\d{3})+|\d+))(?![\w,.]\d|\w)/iu;
const range = /\[\s*\d+\s*,\s*((?:\d{1,3}(?:,\d{3})+|\d+))\s*\]/u;
const exceeds =
  /\b(?:too (?:large|high)|above (?:the )?(?:allowed |maximum )?(?:limit|range|value)|exceed(?:s|ed)? (?:(?:the|its|this) )?(?:model(?:'s)? )?(?:maximum|allowed|permitted|supported|output|limit)|greater than (?:the )?(?:maximum|limit))\b/iu;

// Only field-to-constraint connective words may intervene; another parameter starts a different constraint.
const connectors = new Set(
  "must should cannot be is has an a the this model supports allows of for in out valid allowed supported permitted range from value input integer requested output tokens too large high above exceeds exceed maximum expected".split(
    " ",
  ),
);

function describesField(prefix: string) {
  return (
    prefix.length <= 180 &&
    prefix
      .toLowerCase()
      .split(/[\s:'",.()=\x60]+/u)
      .every((word) => !word || connectors.has(word) || /^\d+$/u.test(word))
  );
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

function validCap(n: number, sent: number) {
  return Number.isSafeInteger(n) && n >= 256 && n < sent ? n : undefined;
}

export function lowerExpertOutputLimit(body: string, sent: number): number | undefined {
  let message = body.trim();
  let param: unknown;
  let structuredCap: unknown;
  if (message.startsWith("{") || message.startsWith("[")) {
    let value: unknown;
    try {
      value = JSON.parse(message);
    } catch {
      return;
    }
    const root = object(value);
    if (!root || (Array.isArray(root.detail) && root.detail.length !== 1)) return;
    const singleDetail =
      Array.isArray(root.detail) && root.detail.length === 1 ? object(root.detail[0]) : undefined;
    const error = object(root.error) ?? singleDetail ?? root;
    param = error.param ?? (Array.isArray(error.loc) ? error.loc.at(-1) : undefined);
    if (
      param !== undefined &&
      param !== null &&
      (typeof param !== "string" || !/^max_(?:completion_|output_)?tokens$/iu.test(param))
    )
      return;
    if (
      [root.code, root.type, error.code, error.type, root.message, error.message, error.msg].some(
        (field) => typeof field === "string" && otherFailure.test(field),
      )
    )
      return;
    const detail = error.message ?? error.msg ?? root.detail ?? root.error;
    if (typeof detail !== "string") return;
    message = detail.trim();
    if (error.type === "less_than_equal" && param) structuredCap = object(error.ctx)?.le;
  }
  if (otherFailure.test(message)) return;
  const field = outputParameter.exec(message);
  if (!field && !param) return;
  if (typeof structuredCap === "number") return validCap(structuredCap, sent);
  const constraint = (field ? message.slice(field.index + field[0].length) : message).replace(
    /^[\s'"\x60:=(),-]+/u,
    "",
  );
  const comparison = /^(\d+)\s*>\s*(\d+)(?![\w,.]\d|\w)/u.exec(constraint);
  if (
    comparison &&
    Number(comparison[1]) === sent &&
    /\b(?:maximum|output limit)\b/iu.test(constraint)
  )
    return validCap(Number(comparison[2]), sent);
  const bound = range.exec(constraint) ?? upperBound.exec(constraint);
  if (bound && describesField(constraint.slice(0, bound.index)))
    return validCap(Number(bound[1]!.replaceAll(",", "")), sent);
  if (
    field &&
    /(?:maximum|upper bound|limit)(?: (?:allowed|value|for|of)){0,3}\s*['"\x60]?$/iu.test(
      message.slice(0, field.index),
    )
  ) {
    const value = /^(?:is\s+)?(\d+)(?![\w,.]\d|\w)/iu.exec(constraint);
    if (value) return validCap(Number(value[1]), sent);
  }
  const high = exceeds.exec(constraint);
  if (
    !high ||
    !describesField(constraint.slice(0, high.index)) ||
    /\d/u.test(constraint.slice(high.index))
  )
    return;
  return [8192, 4096, 2048, 1024].find((step) => step < sent);
}

export function expertOutputCacheKey(kind: TextGeneratorKind, base: URL, model: string) {
  // Deployment paths can contain opaque credentials; retain only the digest of the routing identity.
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify([kind, base.origin, base.pathname.replace(/\/+$/u, ""), model]))
    .digest("hex");
}

export class ExpertOutputCaps {
  private readonly entries = new Map<string, { cap: number; until: number }>();

  get(key: string, now: number) {
    const entry = this.entries.get(key);
    if (entry && entry.until > now) return entry.cap;
    if (entry) this.entries.delete(key);
    return undefined;
  }

  remember(key: string, cap: number, now: number) {
    const previous = this.get(key, now);
    this.entries.delete(key);
    if (this.entries.size >= 128) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key, { cap: Math.min(previous ?? cap, cap), until: now + 3_600_000 });
  }
}
