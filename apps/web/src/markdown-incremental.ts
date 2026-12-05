import type { Root, RootContent } from "mdast";
import type { Parser as UnifiedParser, Plugin } from "unified";

type Parser = UnifiedParser<Root>;

interface ParsedPrefix {
  source: string;
  offset: number;
  line: number;
  children: RootContent[];
}

function hasDefinitions(node: Root | RootContent): boolean {
  return (
    node.type === "definition" ||
    node.type === "footnoteDefinition" ||
    ("children" in node && node.children.some((child) => hasDefinitions(child)))
  );
}

function shiftPositions(node: Root | RootContent, offset: number, lines: number): void {
  if (node.position) {
    for (const point of [node.position.start, node.position.end]) {
      if (point.offset !== undefined) point.offset += offset;
      point.line += lines;
    }
  }
  if ("children" in node) {
    for (const child of node.children) shiftPositions(child, offset, lines);
  }
}

function cloneMdastValue<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      out[i] = cloneMdastValue(value[i]);
    }
    return out as unknown as T;
  }
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key in source) {
    if (Object.hasOwn(source, key)) {
      out[key] = cloneMdastValue(source[key]);
    }
  }
  return out as T;
}

function cloneMdastNodes(nodes: ReadonlyArray<RootContent>): RootContent[] {
  const out = new Array<RootContent>(nodes.length);
  for (let i = 0; i < nodes.length; i += 1) {
    out[i] = cloneMdastValue(nodes[i]!);
  }
  return out;
}

// Cache completed fences followed by blank lines; document-wide definitions require a full parse.
function createIncrementalMarkdownParser(parse: Parser): Parser {
  let cached: ParsedPrefix | undefined;

  return (source, file) => {
    // Streaming CR may become CRLF; parsing a suffix separately would strip an internal BOM.
    if (source.includes("\r") || source.includes("\uFEFF")) return parse(source, file);

    const prefix = cached && source.startsWith(cached.source) ? cached : undefined;
    let root: Root;
    if (prefix) {
      root = parse(source.slice(prefix.offset), file);
      if (hasDefinitions(root)) return parse(source, file);
      shiftPositions(root, prefix.offset, prefix.line - 1);
      if (root.position) root.position.start = { line: 1, column: 1, offset: 0 };
      // Remark mutates nodes; give each render a clone of the pristine cache.
      root.children.unshift(...cloneMdastNodes(prefix.children));
    } else {
      root = parse(source, file);
      if (hasDefinitions(root)) return root;
    }

    for (let index = root.children.length - 1; index >= 0; index--) {
      const node = root.children[index];
      if (node?.type !== "code") continue;
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) continue;
      if (prefix && end < prefix.offset) break;
      const value = source.slice(start, end);
      const opening = /^ {0,3}(`{3,}|~{3,})[^\n]*\n/.exec(value)?.[1];
      if (!opening) continue;
      const lastLine = value.slice(value.lastIndexOf("\n") + 1);
      const closing = new RegExp(`^ {0,3}${opening[0]}{${opening.length},}[ \\t]*$`);
      const separator = /^\n[ \t]*\n/.exec(source.slice(end))?.[0];
      if (!closing.test(lastLine) || !separator) continue;
      const offset = end + separator.length;
      const cachedChildren =
        prefix && index + 1 >= prefix.children.length
          ? [
              ...prefix.children,
              ...cloneMdastNodes(root.children.slice(prefix.children.length, index + 1)),
            ]
          : cloneMdastNodes(root.children.slice(0, index + 1));
      cached = {
        source: source.slice(0, offset),
        offset,
        line: node.position!.end.line + 2,
        children: cachedChildren,
      };
      break;
    }
    return root;
  };
}

/** Use one cache per streaming renderer; extra syntax plugins require the normal parser. */
export function createIncrementalMarkdownPlugin(): Plugin<[], Root> {
  let parser: Parser | undefined;
  return function () {
    const original = this.parser;
    if (!original) return;
    parser ??= createIncrementalMarkdownParser((source, file) => original(source, file) as Root);
    const parseDocument = parser;
    // ReactMarkdown and list recovery parse nested text second; only the outer document parse uses the cache.
    let documentParsed = false;
    this.parser = (source, file) => {
      if (documentParsed || source.startsWith("coop-markdown-inline-prefix:")) {
        return original(source, file);
      }
      documentParsed = true;
      try {
        return parseDocument(source, file);
      } catch (error) {
        documentParsed = false;
        throw error;
      }
    };
    return () => {
      documentParsed = false;
    };
  };
}
