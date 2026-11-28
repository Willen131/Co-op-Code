import { normalizePreviewUrl } from "@coop-code/shared/preview";
import * as Schema from "effect/Schema";
import { useEffect, useState } from "react";
import {
  getLocalStorageItem,
  readLocalStorageValue,
  removeLocalStorageItem,
  setLocalStorageItem,
  useLocalStorage,
  writeLocalStorageValue,
} from "../hooks/useLocalStorage";

export function normalizeChatSiteUrl(value: string): string | null {
  try {
    const url = new URL(normalizePreviewUrl(value));
    return url.username || url.password ? null : url.href;
  } catch {
    return null;
  }
}

const ChatSiteSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  url: Schema.String.check(Schema.makeFilter((url) => normalizeChatSiteUrl(url) === url)),
});
export type ChatSite = typeof ChatSiteSchema.Type;

const presets: readonly ChatSite[] = [
  { id: "chatgpt", name: "ChatGPT", url: "https://chatgpt.com/" },
  { id: "gemini", name: "Gemini", url: "https://gemini.google.com/" },
  { id: "claude", name: "Claude", url: "https://claude.ai/" },
  { id: "deepseek", name: "DeepSeek", url: "https://chat.deepseek.com/" },
];
const workspaceSite: ChatSite = {
  id: "aws-quick",
  name: "AWS Quick",
  url: "https://profile.aws.amazon.com/#/discovery/quicksight?autologin=true",
};
const defaultSites = [...presets, workspaceSite];
export const NEW_CHAT_SITE: ChatSite = { id: "", name: "", url: "" };

const SITE_STORAGE_KEY = "coop.chat.sites.v3";
const LEGACY_SITE_KEY = "coop.chat.sites.v1";
const PREVIOUS_SITE_KEY = "coop.chat.sites.v2";
const siteList = Schema.Array(ChatSiteSchema);
const nullableSites = Schema.NullOr(siteList);

function missingSites(sites: readonly ChatSite[], candidates: readonly ChatSite[]) {
  return candidates.filter(
    ({ id, url }) => !sites.some((site) => site.id === id || site.url === url),
  );
}

function readLegacySites(): readonly ChatSite[] | null {
  if (readLocalStorageValue(SITE_STORAGE_KEY, null, nullableSites) !== null) return null;
  const previous = readLocalStorageValue(PREVIOUS_SITE_KEY, null, nullableSites);
  if (previous !== null) {
    return previous.filter(
      (site) =>
        !(
          site.id === "claude-desktop" &&
          site.url === "https://claude.ai/code" &&
          site.name === "Claude Desktop · Remote Control"
        ),
    );
  }
  const legacy = readLocalStorageValue(LEGACY_SITE_KEY, null, nullableSites);
  return legacy === null ? null : [...legacy, ...missingSites(legacy, [workspaceSite])];
}

export function useChatSites() {
  const [migratedSites] = useState(readLegacySites);
  const [sites, setSites] = useLocalStorage(
    SITE_STORAGE_KEY,
    migratedSites ?? defaultSites,
    siteList,
  );

  // oxlint-disable-next-line coop/no-unreasoned-state-sync -- Save migrated bookmarks before retiring their old keys.
  useEffect(() => {
    try {
      if (getLocalStorageItem(SITE_STORAGE_KEY, siteList) === null) {
        if (migratedSites === null) return;
        setLocalStorageItem(SITE_STORAGE_KEY, migratedSites, siteList);
      }
      removeLocalStorageItem(LEGACY_SITE_KEY);
      removeLocalStorageItem(PREVIOUS_SITE_KEY);
    } catch (error) {
      console.warn("Could not migrate Chat sites", error);
    }
  }, [migratedSites]);

  return {
    sites,
    saveSite: (site: ChatSite) =>
      setSites((current) =>
        current.some(({ id }) => id === site.id)
          ? current.map((entry) => (entry.id === site.id ? site : entry))
          : [...current, site],
      ),
    removeSite: (id: string) => setSites((current) => current.filter((site) => site.id !== id)),
    hasMissingPresets: missingSites(sites, defaultSites).length > 0,
    restorePresets: () =>
      setSites((current) => [...current, ...missingSites(current, defaultSites)]),
  };
}

export const TAB_STORAGE_KEY = "coop.chat.tabs.v1";
export const chatTabList = Schema.Array(
  Schema.Struct({ ...ChatSiteSchema.fields, zoomLevel: Schema.optional(Schema.Finite) }),
);
export type ChatTab = (typeof chatTabList.Type)[number];
export const EMPTY_CHAT_TABS: readonly ChatTab[] = [];

export function closeAllChatTabs(): void {
  writeLocalStorageValue(TAB_STORAGE_KEY, EMPTY_CHAT_TABS, EMPTY_CHAT_TABS, chatTabList);
}
