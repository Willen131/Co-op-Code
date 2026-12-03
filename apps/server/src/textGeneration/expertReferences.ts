import { HUNK_HEADER, headerPath } from "../pullRequest/pullRequestReviewGuideNormalize.ts";

function* sourceReferences(text: string) {
  if (!text.includes("source-")) return;
  const previous = new Map<number, number>();
  const afterClosingTicks = new Map<number, number>();
  for (const run of text.matchAll(/`+/gu)) {
    const width = run[0].length;
    const opening = previous.get(width);
    if (opening !== undefined) afterClosingTicks.set(opening, run.index + width);
    previous.set(width, run.index);
  }
  const tokens =
    /`+|"(?:\\.|[^"\\\n])*"|(?<!\w)'(?:\\.|[^'\\\n])*'|(?<![\w./\\[-])(?:\[(source-\d+)\]|(source-\d+))(?![\w/\\\]-]|\.[\p{L}\p{N}_])/gu;
  for (let token = tokens.exec(text); token; token = tokens.exec(text)) {
    const id = token[1] ?? token[2];
    if (id) {
      const bracketed = token[1] !== undefined;
      yield { id, bracketed, offset: token.index + Number(bracketed) };
    } else if (token[0].startsWith("`")) {
      tokens.lastIndex = afterClosingTicks.get(token.index) ?? tokens.lastIndex;
    }
  }
}

export function cleanExpertReferences(text: string, hasSource: (id: string) => boolean) {
  let last = 0;
  let result = "";
  for (const { id, offset } of sourceReferences(text)) {
    if (!hasSource(id)) {
      result += text.slice(last, offset) + "uncited";
      last = offset + id.length;
    }
  }
  return last ? result + text.slice(last) : text;
}

function* patchTextSections(patch: string) {
  const lines = patch.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  let gitHeader = false;
  for (let i = 0; i < lines.length;) {
    const line = lines[i++]!;
    if (line.startsWith("diff --git ")) {
      gitHeader = true;
      continue;
    }
    if (line.startsWith("@@")) {
      const range = HUNK_HEADER.exec(line);
      gitHeader = false;
      if (!range) yield line;
      let oldRemaining = range ? Number(range[2] ?? 1) : Infinity;
      let newRemaining = range ? Number(range[4] ?? 1) : Infinity;
      const oldText: string[] = [];
      const newText: string[] = [];
      while (i < lines.length && (oldRemaining !== 0 || newRemaining !== 0)) {
        const row = lines[i]!;
        if (row === "\\ No newline at end of file") {
          i++;
          continue;
        }
        const prefix = row[0] ?? " ";
        if (prefix !== "-" && prefix !== "+" && prefix !== " ") break;
        const content = row.slice(1);
        if (prefix !== "+") {
          oldText.push(content);
          oldRemaining--;
        }
        if (prefix !== "-") {
          newText.push(content);
          newRemaining--;
        }
        i++;
      }
      // Only contiguous rows on the same side can share a Markdown code span.
      yield oldText.join("\n");
      yield newText.join("\n");
      continue;
    }
    if (line.startsWith("--- ")) {
      const next = lines[i];
      if (next?.startsWith("+++ ")) {
        const truncatedPaths =
          i + 1 === lines.length &&
          (line === "--- /dev/null" || headerPath(line, "a/") !== null) &&
          (next === "+++ /dev/null" || headerPath(next, "b/") !== null);
        if (gitHeader || lines[i + 1]?.startsWith("@@") || truncatedPaths) {
          gitHeader = false;
          i++;
          continue;
        }
      } else if (i === lines.length && (gitHeader || headerPath(line, "a/") !== null)) {
        continue;
      }
    }
    if (gitHeader && /^(?:rename|copy) (?:from|to) /u.test(line)) continue;
    yield line.replace(/^[+ -]/u, "");
  }
}

export function hasMissingExpertReference(
  text: string,
  hasSource: (id: string) => boolean,
  context: "prose" | "excerpt" | "patch",
) {
  const parts = context === "patch" ? patchTextSections(text) : [text];
  for (const part of parts) {
    for (const { id, bracketed } of sourceReferences(part)) {
      if ((bracketed || context === "prose") && !hasSource(id)) return true;
    }
  }
  return false;
}
