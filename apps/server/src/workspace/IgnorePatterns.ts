/**
 * Gitignore-syntax matching for `.ignore` files, which git cannot evaluate for us. Patterns come
 * from the repository, so each runs as an NFA over the path (O(pattern × path)): a backtracking
 * regex stalls for seconds on `a*a*a*…b`. POSIX `[:class:]` names are not supported.
 */

export type IgnoreDecision = "ignored" | "included";

export interface IgnoreFile {
  /** The last pattern that matches decides; `undefined` when none does. */
  readonly decide: (relativePath: string, isFolder: boolean) => IgnoreDecision | undefined;
}

const TOKEN_CHAR = 0;
const TOKEN_ONE = 1;
const TOKEN_CLASS = 2;
const TOKEN_STAR = 3;
const TOKEN_ANY = 4;
/** A leading or inner `**` segment: nothing, or anything ending in `/`. */
const TOKEN_FOLDERS = 5;

const BYTE_BANG = 0x21;
const BYTE_STAR = 0x2a;
const BYTE_DASH = 0x2d;
const BYTE_DOT = 0x2e;
const BYTE_SLASH = 0x2f;
const BYTE_QUESTION = 0x3f;
const BYTE_LBRACKET = 0x5b;
const BYTE_BACKSLASH = 0x5c;
const BYTE_RBRACKET = 0x5d;
const BYTE_CARET = 0x5e;

const HASH_RUN_THRESHOLD = 4;

const utf8 = new TextEncoder();

// Reusable scratch buffers keep synchronous `decide()` calls allocation-free on ASCII paths.
let pathBuffer = new Uint8Array(1024);
let nfaCurr = new Int32Array(128);
let nfaNext = new Int32Array(128);
let nfaSeen = new Uint32Array(128);
let nfaGen = 0;

function ensurePathBuffer(minLength: number): Uint8Array {
  if (pathBuffer.length < minLength) {
    let size = pathBuffer.length;
    while (size < minLength) size *= 2;
    pathBuffer = new Uint8Array(size);
  }
  return pathBuffer;
}

function encodePathToBuffer(relativePath: string): number {
  const strLen = relativePath.length;
  let buf = ensurePathBuffer(strLen);
  for (let i = 0; i < strLen; i += 1) {
    const code = relativePath.charCodeAt(i);
    if (code >= 0x80) {
      // Any UTF-16 code unit expands to at most 3 UTF-8 bytes.
      buf = ensurePathBuffer(strLen * 3);
      return utf8.encodeInto(relativePath, buf).written;
    }
    buf[i] = code;
  }
  return strLen;
}

function ensureNfaCapacity(needed: number): void {
  if (nfaSeen.length >= needed) return;
  let size = nfaSeen.length;
  while (size < needed) size *= 2;
  nfaCurr = new Int32Array(size);
  nfaNext = new Int32Array(size);
  nfaSeen = new Uint32Array(size);
  nfaGen = 0;
}

function nextNfaGeneration(): number {
  if (nfaGen === 0xffffffff) {
    nfaSeen.fill(0);
    nfaGen = 1;
  } else {
    nfaGen += 1;
  }
  return nfaGen;
}

function bytesEqualAt(haystack: Uint8Array, offset: number, needle: Uint8Array): boolean {
  for (let i = 0; i < needle.length; i += 1) {
    if (haystack[offset + i] !== needle[i]) return false;
  }
  return true;
}

function hasByte(bytes: Uint8Array, target: number, fromIndex = 0): boolean {
  for (let i = fromIndex; i < bytes.length; i += 1) {
    if (bytes[i] === target) return true;
  }
  return false;
}

function lastSlashByteIndex(bytes: Uint8Array, len: number): number {
  for (let i = len - 1; i >= 0; i -= 1) {
    if (bytes[i] === BYTE_SLASH) return i;
  }
  return -1;
}

function asciiBytesToString(bytes: Uint8Array, fromIndex = 0): string | undefined {
  let out = "";
  for (let i = fromIndex; i < bytes.length; i += 1) {
    const byte = bytes[i]!;
    if (byte >= 0x80) return undefined;
    out += String.fromCharCode(byte);
  }
  return out;
}

type SingleRule =
  | {
      readonly kind:
        | "literal-segment"
        | "literal-anchored"
        | "suffix"
        | "segment-prefix"
        | "anchored-prefix"
        | "segment-contains";
      readonly literal: Uint8Array;
      readonly negated: boolean;
      readonly folderOnly: boolean;
    }
  | {
      readonly kind: "nfa";
      readonly tokenKinds: Uint8Array;
      readonly tokenData: Int32Array;
      readonly classTables: ReadonlyArray<Uint32Array>;
      readonly negated: boolean;
      readonly folderOnly: boolean;
    };

function parseClass(
  bytes: Uint8Array,
  start: number,
): { readonly table: Uint32Array; readonly end: number } | undefined {
  let index = start + 1;
  const negated = bytes[index] === BYTE_BANG || bytes[index] === BYTE_CARET;
  if (negated) index += 1;
  const ranges: number[] = [];
  for (let first = true; index < bytes.length; first = false) {
    let byte = bytes[index]!;
    if (byte === BYTE_RBRACKET && !first) {
      const table = new Uint32Array(8);
      for (let i = 0; i < ranges.length; i += 2) {
        const lo = ranges[i]!;
        const hi = ranges[i + 1]!;
        for (let b = lo; b <= hi; b += 1) table[b >>> 5]! |= 1 << (b & 31);
      }
      if (negated) {
        for (let w = 0; w < 8; w += 1) table[w] = ~table[w]!;
      }
      table[BYTE_SLASH >>> 5]! &= ~(1 << (BYTE_SLASH & 31));
      return { table, end: index };
    }
    if (byte === BYTE_BACKSLASH && index + 1 < bytes.length) byte = bytes[++index]!;
    if (
      bytes[index + 1] === BYTE_DASH &&
      index + 2 < bytes.length &&
      bytes[index + 2] !== BYTE_RBRACKET
    ) {
      let last = bytes[index + 2]!;
      index += 2;
      if (last === BYTE_BACKSLASH && index + 1 < bytes.length) last = bytes[++index]!;
      ranges.push(byte, last);
    } else {
      ranges.push(byte, byte);
    }
    index += 1;
  }
  return undefined;
}

function extractLiteralBytes(
  kinds: ReadonlyArray<number>,
  data: ReadonlyArray<number>,
  start: number,
  end: number,
): Uint8Array | undefined {
  if (end <= start) return undefined;
  const out = new Uint8Array(end - start);
  for (let i = start; i < end; i += 1) {
    if (kinds[i] !== TOKEN_CHAR) return undefined;
    out[i - start] = data[i]!;
  }
  return out;
}

function compileRule(
  kinds: ReadonlyArray<number>,
  data: ReadonlyArray<number>,
  classTables: ReadonlyArray<Uint32Array>,
  negated: boolean,
  folderOnly: boolean,
): SingleRule {
  const n = kinds.length;
  const anchoredLiteral = extractLiteralBytes(kinds, data, 0, n);
  if (anchoredLiteral) {
    return { kind: "literal-anchored", literal: anchoredLiteral, negated, folderOnly };
  }
  if (n >= 2 && kinds[n - 1] === TOKEN_ANY) {
    const prefix = extractLiteralBytes(kinds, data, 0, n - 1);
    if (prefix) return { kind: "anchored-prefix", literal: prefix, negated, folderOnly };
  }
  if (kinds[0] === TOKEN_FOLDERS) {
    const segment = extractLiteralBytes(kinds, data, 1, n);
    if (segment) return { kind: "literal-segment", literal: segment, negated, folderOnly };
    if (n >= 3 && kinds[1] === TOKEN_STAR) {
      const suffix = extractLiteralBytes(kinds, data, 2, n);
      if (suffix) return { kind: "suffix", literal: suffix, negated, folderOnly };
    }
    if (n >= 3 && kinds[n - 1] === TOKEN_STAR) {
      const prefix = extractLiteralBytes(kinds, data, 1, n - 1);
      if (prefix && !hasByte(prefix, BYTE_SLASH)) {
        return { kind: "segment-prefix", literal: prefix, negated, folderOnly };
      }
    }
    if (n >= 4 && kinds[1] === TOKEN_STAR && kinds[n - 1] === TOKEN_STAR) {
      const mid = extractLiteralBytes(kinds, data, 2, n - 1);
      if (mid && !hasByte(mid, BYTE_SLASH)) {
        return { kind: "segment-contains", literal: mid, negated, folderOnly };
      }
    }
  }
  return {
    kind: "nfa",
    tokenKinds: new Uint8Array(kinds),
    tokenData: new Int32Array(data),
    classTables,
    negated,
    folderOnly,
  };
}

function parseLine(rawLine: string): SingleRule | undefined {
  let line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  // Trailing spaces are dropped unless escaped.
  while (line.endsWith(" ") && !line.endsWith("\\ ")) line = line.slice(0, -1);
  if (line === "" || line.startsWith("#")) return undefined;
  const negated = line.startsWith("!");
  if (negated) line = line.slice(1);
  else if (line.startsWith("\\!") || line.startsWith("\\#")) line = line.slice(1);
  const folderOnly = line.endsWith("/") && !line.endsWith("\\/");
  if (folderOnly) line = line.slice(0, -1);
  if (line === "") return undefined;
  const anchored = line.slice(0, -1).includes("/");
  if (line.startsWith("/")) line = line.slice(1);

  const bytes = utf8.encode(line);
  const kinds: number[] = anchored ? [] : [TOKEN_FOLDERS];
  const data: number[] = anchored ? [] : [0];
  const classTables: Uint32Array[] = [];
  // A `[` that never closes leaves every later `[` unclosed too, so one failed scan settles them
  // all; rescanning the suffix for each would make `[[[[…` quadratic.
  let classesClose = true;
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index]!;
    if (byte === BYTE_STAR && bytes[index + 1] === BYTE_STAR) {
      const atSegmentStart = index === 0 || bytes[index - 1] === BYTE_SLASH;
      const next = bytes[index + 2];
      if (atSegmentStart && next === BYTE_SLASH) {
        kinds.push(TOKEN_FOLDERS);
        data.push(0);
        index += 2;
        continue;
      }
      if (atSegmentStart && next === undefined) {
        kinds.push(TOKEN_ANY);
        data.push(0);
        index += 1;
        continue;
      }
    }
    if (byte === BYTE_STAR) {
      kinds.push(TOKEN_STAR);
      data.push(0);
    } else if (byte === BYTE_QUESTION) {
      kinds.push(TOKEN_ONE);
      data.push(0);
    } else if (byte === BYTE_LBRACKET) {
      const parsed = classesClose ? parseClass(bytes, index) : undefined;
      if (!parsed) classesClose = false;
      if (parsed) {
        kinds.push(TOKEN_CLASS);
        data.push(classTables.length);
        classTables.push(parsed.table);
        index = parsed.end;
      } else {
        kinds.push(TOKEN_CHAR);
        data.push(byte);
      }
    } else if (byte === BYTE_BACKSLASH && index + 1 < bytes.length) {
      kinds.push(TOKEN_CHAR);
      data.push(bytes[++index]!);
    } else {
      kinds.push(TOKEN_CHAR);
      data.push(byte);
    }
  }
  return compileRule(kinds, data, classTables, negated, folderOnly);
}

/**
 * States are token positions. A `folders` token that has consumed part of a segment is `~position`
 * instead: it may only finish after the next `/`, so an inner globstar never matches `xbar` as `bar`.
 */
function matchesNfa(
  tokenKinds: Uint8Array,
  tokenData: Int32Array,
  classTables: ReadonlyArray<Uint32Array>,
  bytes: Uint8Array,
  pathLen: number,
): boolean {
  const tokenCount = tokenKinds.length;
  const stride = tokenCount + 1;
  ensureNfaCapacity(stride + tokenCount);

  let gen = nextNfaGeneration();
  let currLen = 0;
  for (let pos = 0; pos <= tokenCount && nfaSeen[pos] !== gen; pos += 1) {
    nfaSeen[pos] = gen;
    nfaCurr[currLen++] = pos;
    if (pos === tokenCount) break;
    const kind = tokenKinds[pos]!;
    if (kind !== TOKEN_STAR && kind !== TOKEN_ANY && kind !== TOKEN_FOLDERS) break;
  }

  for (let byteIndex = 0; byteIndex < pathLen; byteIndex += 1) {
    const byte = bytes[byteIndex]!;
    gen = nextNfaGeneration();
    let nextLen = 0;
    for (let i = 0; i < currLen; i += 1) {
      const state = nfaCurr[i]!;
      const pos = state < 0 ? ~state : state;
      if (pos >= tokenCount) continue;
      let target = -1;
      switch (tokenKinds[pos]!) {
        case TOKEN_CHAR:
          if (tokenData[pos] === byte) target = pos + 1;
          break;
        case TOKEN_ONE:
          if (byte !== BYTE_SLASH) target = pos + 1;
          break;
        case TOKEN_CLASS: {
          const table = classTables[tokenData[pos]!]!;
          if ((table[byte >>> 5]! & (1 << (byte & 31))) !== 0) target = pos + 1;
          break;
        }
        case TOKEN_STAR:
          if (byte !== BYTE_SLASH) target = pos;
          break;
        case TOKEN_ANY:
          target = pos;
          break;
        case TOKEN_FOLDERS:
          if (byte === BYTE_SLASH) {
            target = pos;
          } else {
            const seenIdx = stride + pos;
            if (nfaSeen[seenIdx] !== gen) {
              nfaSeen[seenIdx] = gen;
              nfaNext[nextLen++] = ~pos;
            }
          }
          break;
      }
      if (target >= 0) {
        for (let p = target; p <= tokenCount && nfaSeen[p] !== gen; p += 1) {
          nfaSeen[p] = gen;
          nfaNext[nextLen++] = p;
          if (p === tokenCount) break;
          const nextKind = tokenKinds[p]!;
          if (nextKind !== TOKEN_STAR && nextKind !== TOKEN_ANY && nextKind !== TOKEN_FOLDERS)
            break;
        }
      }
    }
    if (nextLen === 0) return false;
    const swap = nfaCurr;
    nfaCurr = nfaNext;
    nfaNext = swap;
    currLen = nextLen;
  }

  return nfaSeen[tokenCount] === gen;
}

function matchesSingleRule(
  rule: SingleRule,
  bytes: Uint8Array,
  pathLen: number,
  segStart: number,
): boolean {
  switch (rule.kind) {
    case "literal-segment": {
      const m = rule.literal.length;
      if (pathLen < m) return false;
      if (pathLen > m && bytes[pathLen - m - 1] !== BYTE_SLASH) return false;
      return bytesEqualAt(bytes, pathLen - m, rule.literal);
    }
    case "literal-anchored":
      return pathLen === rule.literal.length && bytesEqualAt(bytes, 0, rule.literal);
    case "suffix": {
      const m = rule.literal.length;
      return pathLen >= m && bytesEqualAt(bytes, pathLen - m, rule.literal);
    }
    case "segment-prefix": {
      const m = rule.literal.length;
      return pathLen - segStart >= m && bytesEqualAt(bytes, segStart, rule.literal);
    }
    case "anchored-prefix":
      return pathLen >= rule.literal.length && bytesEqualAt(bytes, 0, rule.literal);
    case "segment-contains": {
      const m = rule.literal.length;
      const maxStart = pathLen - m;
      if (segStart > maxStart) return false;
      const firstByte = rule.literal[0]!;
      for (let i = segStart; i <= maxStart; i += 1) {
        if (bytes[i] === firstByte && bytesEqualAt(bytes, i, rule.literal)) return true;
      }
      return false;
    }
    case "nfa":
      return matchesNfa(rule.tokenKinds, rule.tokenData, rule.classTables, bytes, pathLen);
  }
}

interface DecisionPair {
  file: IgnoreDecision | undefined;
  folder: IgnoreDecision | undefined;
}

type MatchStep =
  | { readonly kind: "literal-segment-set"; readonly entries: ReadonlyMap<string, DecisionPair> }
  | { readonly kind: "extension-set"; readonly entries: ReadonlyMap<string, DecisionPair> }
  | { readonly kind: "single"; readonly rule: SingleRule };

function literalSegmentKey(rule: SingleRule): string | undefined {
  if (rule.kind !== "literal-segment" || hasByte(rule.literal, BYTE_SLASH)) return undefined;
  return asciiBytesToString(rule.literal);
}

function extensionKey(rule: SingleRule): string | undefined {
  if (
    rule.kind !== "suffix" ||
    rule.literal.length < 2 ||
    rule.literal[0] !== BYTE_DOT ||
    hasByte(rule.literal, BYTE_DOT, 1) ||
    hasByte(rule.literal, BYTE_SLASH, 1)
  ) {
    return undefined;
  }
  return asciiBytesToString(rule.literal, 1);
}

function recordDecision(entries: Map<string, DecisionPair>, key: string, rule: SingleRule): void {
  const decision: IgnoreDecision = rule.negated ? "included" : "ignored";
  let pair = entries.get(key);
  if (!pair) {
    pair = { file: undefined, folder: undefined };
    entries.set(key, pair);
  }
  if (pair.folder === undefined) pair.folder = decision;
  if (!rule.folderOnly && pair.file === undefined) pair.file = decision;
}

function compileSteps(rules: ReadonlyArray<SingleRule>): ReadonlyArray<MatchStep> {
  const steps: MatchStep[] = [];
  for (let i = rules.length - 1; i >= 0;) {
    if (literalSegmentKey(rules[i]!) !== undefined) {
      let j = i - 1;
      while (j >= 0 && literalSegmentKey(rules[j]!) !== undefined) j -= 1;
      if (i - j >= HASH_RUN_THRESHOLD) {
        const entries = new Map<string, DecisionPair>();
        for (let k = i; k > j; k -= 1) {
          const rule = rules[k]!;
          recordDecision(entries, literalSegmentKey(rule)!, rule);
        }
        steps.push({ kind: "literal-segment-set", entries });
      } else {
        for (let k = i; k > j; k -= 1) steps.push({ kind: "single", rule: rules[k]! });
      }
      i = j;
      continue;
    }
    if (extensionKey(rules[i]!) !== undefined) {
      let j = i - 1;
      while (j >= 0 && extensionKey(rules[j]!) !== undefined) j -= 1;
      if (i - j >= HASH_RUN_THRESHOLD) {
        const entries = new Map<string, DecisionPair>();
        for (let k = i; k > j; k -= 1) {
          const rule = rules[k]!;
          recordDecision(entries, extensionKey(rule)!, rule);
        }
        steps.push({ kind: "extension-set", entries });
      } else {
        for (let k = i; k > j; k -= 1) steps.push({ kind: "single", rule: rules[k]! });
      }
      i = j;
      continue;
    }
    steps.push({ kind: "single", rule: rules[i]! });
    i -= 1;
  }
  return steps;
}

const EMPTY_IGNORE_FILE: IgnoreFile = {
  decide: () => undefined,
};

export function parseIgnoreFile(contents: string): IgnoreFile {
  const rules: SingleRule[] = [];
  for (const line of contents.split("\n")) {
    const parsed = parseLine(line);
    if (parsed) rules.push(parsed);
  }
  if (rules.length === 0) return EMPTY_IGNORE_FILE;
  const steps = compileSteps(rules);
  return {
    decide: (relativePath, isFolder) => {
      let pathLen = -1;
      let segStart = -1;
      let strLastSlash = -2;
      let strSegment: string | undefined;
      for (let i = 0; i < steps.length; i += 1) {
        const step = steps[i]!;
        if (step.kind === "literal-segment-set") {
          if (strLastSlash === -2) strLastSlash = relativePath.lastIndexOf("/");
          if (strSegment === undefined) {
            strSegment = strLastSlash < 0 ? relativePath : relativePath.slice(strLastSlash + 1);
          }
          const hit = step.entries.get(strSegment);
          const decision = hit ? (isFolder ? hit.folder : hit.file) : undefined;
          if (decision !== undefined) return decision;
          continue;
        }
        if (step.kind === "extension-set") {
          if (strLastSlash === -2) strLastSlash = relativePath.lastIndexOf("/");
          const lastDot = relativePath.lastIndexOf(".");
          if (lastDot > strLastSlash && lastDot + 1 < relativePath.length) {
            const hit = step.entries.get(relativePath.slice(lastDot + 1));
            const decision = hit ? (isFolder ? hit.folder : hit.file) : undefined;
            if (decision !== undefined) return decision;
          }
          continue;
        }
        const rule = step.rule;
        if (rule.folderOnly && !isFolder) continue;
        if (pathLen < 0) pathLen = encodePathToBuffer(relativePath);
        if (segStart < 0 && (rule.kind === "segment-prefix" || rule.kind === "segment-contains")) {
          segStart = lastSlashByteIndex(pathBuffer, pathLen) + 1;
        }
        if (matchesSingleRule(rule, pathBuffer, pathLen, segStart)) {
          return rule.negated ? "included" : "ignored";
        }
      }
      return undefined;
    },
  };
}
