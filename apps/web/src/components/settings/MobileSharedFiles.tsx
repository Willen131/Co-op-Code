import { MOBILE_FILES_PATH, MobileFileEntries, type MobileFileRequest } from "@coop-code/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";
import { Button } from "../ui/button";
import { SettingsSection } from "./settingsLayout";

const decodeListing = Schema.decodeUnknownSync(MobileFileEntries);
type Location = { root?: string; parts: string[]; file?: boolean };
type Content =
  | { failed: true }
  | { listing: typeof MobileFileEntries.Type }
  | { file: { url: string; preview: string | null; image: boolean } };

export function MobileSharedFiles({ initialLocation }: { initialLocation?: Location } = {}) {
  const gt = useGT();
  const [location, setLocation] = useState<Location>(initialLocation ?? { parts: [] });
  const [result, setResult] = useState<{ location: Location; content: Content }>();
  const content = result?.location === location ? result.content : undefined;
  const listing = content && "listing" in content ? content.listing : undefined;
  const file = content && "file" in content ? content.file : undefined;
  const failed = content && "failed" in content;
  // oxlint-disable-next-line coop/no-unreasoned-state-sync -- Load the requested path and release its object URL on navigation.
  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    const request: typeof MobileFileRequest.Type = {
      action: location.root ? (location.file ? "read" : "list") : "roots",
      ...(location.root && { root: location.root }),
      path: location.parts.join("/"),
    };
    async function load() {
      const response = await fetch(MOBILE_FILES_PATH, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error();
      if (request.action !== "read") {
        const result = decodeListing(await response.json());
        if (!controller.signal.aborted) setResult({ location, content: { listing: result } });
      } else {
        const blob = await response.blob();
        let preview = null;
        if (blob.size <= 1024 * 1024) {
          try {
            const decoded = new TextDecoder("utf-8", { fatal: true }).decode(
              await blob.arrayBuffer(),
            );
            if (!decoded.includes("\0")) preview = decoded;
          } catch {
            /* Binary files are available for download. */
          }
        }
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setResult({
          location,
          content: { file: { url, preview, image: blob.type.startsWith("image/") } },
        });
      }
    }
    void load().catch(() => {
      if (!controller.signal.aborted) setResult({ location, content: { failed: true } });
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [location]);
  return (
    <SettingsSection title={gt("Read-only file sharing")}>
      <div className="grid gap-2 p-3">
        <div className="flex items-center gap-2">
          {location.root && (
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                setLocation(
                  location.parts.length
                    ? { root: location.root!, parts: location.parts.slice(0, -1) }
                    : { parts: [] },
                )
              }
            >
              {gt("Back")}
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={() => setLocation({ ...location })}>
            {gt("Refresh")}
          </Button>
        </div>
        <span className="break-all text-sm">
          {[location.root, ...location.parts].filter(Boolean).join(" / ")}
        </span>
        {failed ? (
          <p role="alert">{gt("File or folder unavailable.")}</p>
        ) : file ? (
          <>
            <a download={location.parts.at(-1)} href={file.url}>
              {gt("Download")}
            </a>
            {file.image && (
              <img className="max-w-full" src={file.url} alt={location.parts.at(-1) ?? ""} />
            )}
            {file.preview !== null && (
              <pre className="overflow-auto whitespace-pre-wrap break-all">{file.preview}</pre>
            )}
          </>
        ) : listing ? (
          listing.entries.length ? (
            listing.entries.map((entry) => (
              <button
                type="button"
                className="break-all rounded px-2 py-1 text-start hover:bg-muted"
                key={entry.name}
                onClick={() =>
                  setLocation(
                    location.root
                      ? {
                          root: location.root,
                          parts: [...location.parts, entry.name],
                          file: !entry.directory,
                        }
                      : { root: entry.name, parts: [] },
                  )
                }
              >
                {entry.name}
                {entry.directory ? "/" : ""}
              </button>
            ))
          ) : (
            <p>{gt("No shared files here.")}</p>
          )
        ) : (
          <p role="status">{gt("Loading…")}</p>
        )}
      </div>
    </SettingsSection>
  );
}
