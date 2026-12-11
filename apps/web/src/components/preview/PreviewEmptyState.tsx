import { T } from "gt-react";
import type { EnvironmentId, ScopedThreadRef } from "@coop-code/contracts";
import { parseUrl } from "@coop-code/shared/url";
import { Globe, History, RadioTower } from "lucide-react";

import type { BrowserHistoryEntry } from "~/browserHistoryStore";
import { DiscoveryList } from "../ui/discovery-list";

import { PreviewLocalServerCard } from "./PreviewLocalServerCard";
import { PreviewRecentUrlCard } from "./PreviewRecentUrlCard";
import { useDiscoveredLocalServers } from "./useDiscoveredLocalServers";

interface Props {
  threadRef: ScopedThreadRef;
  environmentId: EnvironmentId;
  configuredUrls?: ReadonlyArray<string> | undefined;
  recentEntries: ReadonlyArray<BrowserHistoryEntry>;
  onRemoveRecent: (url: string) => void;
  onOpenUrl: (url: string) => void;
}

export function PreviewEmptyState({
  threadRef,
  environmentId,
  configuredUrls,
  recentEntries,
  onRemoveRecent,
  onOpenUrl,
}: Props) {
  const servers = useDiscoveredLocalServers({
    environmentId,
    configuredUrls,
  });
  const recents = recentEntries.filter((entry) => parseUrl(entry.url) !== null).slice(0, 8);

  if (servers.length === 0 && recents.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center bg-canvas px-6 py-10 text-center">
        <div className="flex max-w-sm flex-col items-center gap-3 rounded-2xl bg-subcard px-8 py-7">
          <span className="flex size-10 items-center justify-center rounded-full border border-hairline bg-canvas text-text-secondary">
            <Globe className="size-4.5" strokeWidth={1.75} />
          </span>
          <h2 className="font-medium text-base text-text-primary">
            <T>No preview yet</T>
          </h2>
          <p className="text-sm leading-relaxed text-text-muted">
            <T>
              Type a URL above, or run a dev script. Local servers this thread starts will show up
              here automatically.
            </T>
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="scrollbar-gutter-both flex h-full min-h-0 overflow-y-auto bg-canvas px-5 py-8">
      <div className="mx-auto flex w-full max-w-xl flex-col gap-5">
        {recents.length > 0 ? (
          <div className="flex flex-col gap-3 rounded-2xl bg-subcard p-3.5">
            <div className="flex items-center gap-2 px-1 text-xs font-medium tracking-wide text-text-muted">
              <History className="size-3.5 shrink-0" />
              <h2>
                <T>Recently used</T>
              </h2>
            </div>
            <DiscoveryList>
              {recents.map((entry) => (
                <PreviewRecentUrlCard
                  key={entry.url}
                  threadRef={threadRef}
                  entry={entry}
                  onOpen={() => onOpenUrl(entry.url)}
                  onRemove={() => onRemoveRecent(entry.url)}
                />
              ))}
            </DiscoveryList>
          </div>
        ) : null}
        {servers.length > 0 ? (
          <div className="flex flex-col gap-3 rounded-2xl bg-subcard p-3.5">
            <div className="flex items-center gap-2 px-1 text-xs font-medium tracking-wide text-text-muted">
              <RadioTower className="size-3.5 shrink-0" />
              <h2>
                <T>Local servers</T>
              </h2>
            </div>
            <DiscoveryList>
              {servers.map((server) => (
                <PreviewLocalServerCard
                  key={`${server.host}:${server.port}`}
                  threadRef={threadRef}
                  server={server}
                  onOpen={() => onOpenUrl(server.requestedUrl)}
                />
              ))}
            </DiscoveryList>
            <p className="px-1 text-xs text-text-muted">
              <T>Select a live local server to open it in this browser tab.</T>
            </p>
          </div>
        ) : null}
      </div>
    </div>
  );
}
