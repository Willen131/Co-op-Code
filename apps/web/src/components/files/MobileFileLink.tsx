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
  if (navigator.userAgent.includes("CoopMobileFiles/1")) {
    const query = new URLSearchParams({
      root: location.root,
      path: location.path,
      kind: location.directory ? "directory" : "file",
    });
    return (
      <div className="grid gap-3 p-4">
        <span className="break-all text-sm">{absolutePath}</span>
        <a className="text-primary underline" href={`/mobile/shared-file?${query}`}>
          {gt("Open file")}
        </a>
      </div>
    );
  }
  return (
    <div className="min-h-0 overflow-auto">
      <MobileSharedFiles
        initialLocation={{
          root: location.root,
          parts: location.path ? location.path.split("/") : [],
          file: !location.directory,
        }}
      />
    </div>
  );
}
