import { MOBILE_FILES_PATH, MobileLocatedFile } from "@coop-code/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";
import { MobileSharedFiles } from "../settings/MobileSharedFiles";

const decode = Schema.decodeUnknownSync(MobileLocatedFile);

export function MobileFileLink({ absolutePath }: { absolutePath: string }) {
  const gt = useGT();
  const [location, setLocation] = useState<typeof MobileLocatedFile.Type | null>();
  // oxlint-disable-next-line coop/no-unreasoned-state-sync -- Resolve links against the desktop's current sharing roots and abort when the file tab closes.
  useEffect(() => {
    const controller = new AbortController();
    async function locate() {
      const response = await fetch(MOBILE_FILES_PATH, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "locate", path: absolutePath }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error();
      const value = decode(await response.json());
      if (!controller.signal.aborted) setLocation(value);
    }
    void locate().catch(() => {
      if (!controller.signal.aborted) setLocation(null);
    });
    return () => controller.abort();
  }, [absolutePath]);
  if (!location)
    return (
      <p
        className="p-4 text-sm text-muted-foreground"
        role={location === null ? "alert" : "status"}
      >
        {location === null ? gt("File or folder unavailable.") : gt("Loading…")}
      </p>
    );
  const isNativeFilesBridge = navigator.userAgent.includes("CoopMobileFiles/1");
  const baseQuery = {
    root: location.root,
    path: location.path,
    kind: location.directory ? "directory" : "file",
  };
  const previewHref = `/mobile/shared-file?${new URLSearchParams({ ...baseQuery, mode: "preview" })}`;
  const revealHref = `/mobile/shared-file?${new URLSearchParams({ ...baseQuery, mode: "reveal" })}`;
  const initialLocation = {
    root: location.root,
    parts: location.path ? location.path.split("/") : [],
    file: !location.directory,
  };
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
      {isNativeFilesBridge && (
        <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-border/60 bg-muted/30 px-3 py-2 text-xs">
          <span className="min-w-0 flex-1 break-all font-mono text-muted-foreground">
            {absolutePath}
          </span>
          <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1">
            {location.directory ? (
              <a className="whitespace-nowrap font-medium text-primary underline" href={revealHref}>
                {gt("Open folder")}
              </a>
            ) : (
              <>
                <a
                  className="whitespace-nowrap font-medium text-primary underline"
                  href={previewHref}
                >
                  {gt("Native preview")}
                </a>
                <a
                  className="whitespace-nowrap font-medium text-primary underline"
                  href={revealHref}
                >
                  {gt("Reveal in Files")}
                </a>
              </>
            )}
          </div>
        </div>
      )}
      <div className="min-h-0 min-w-0 flex-1 overflow-auto">
        <MobileSharedFiles initialLocation={initialLocation} />
      </div>
    </div>
  );
}
