import { useGT } from "gt-react";
import { useState } from "react";
import { ChatSiteDialog } from "../../browser/ChatSiteDialog";
import {
  closeAllChatTabs,
  NEW_CHAT_SITE,
  useChatSites,
  type ChatSite,
} from "../../browser/chatStorage";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function ChatBrowserSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { sites, saveSite, removeSite, hasMissingPresets, restorePresets } = useChatSites();
  const [editing, setEditing] = useState<ChatSite | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const clearSiteData = window.desktopBridge?.clearChatSiteData;

  async function clear() {
    if (!clearSiteData || clearing) return;
    setClearing(true);
    try {
      closeAllChatTabs();
      await clearSiteData();
      setConfirmClear(false);
      toastManager.add({ type: "success", title: gt("Chat site data cleared") });
    } catch {
      toastManager.add({ type: "error", title: gt("Could not clear Chat site data") });
    } finally {
      setClearing(false);
    }
  }

  return (
    <SettingsPageContainer>
      <SettingsSection
        {...setting("chat-ai-sites")}
        headerAction={
          <Button size="sm" variant="outline" onClick={() => setEditing(NEW_CHAT_SITE)}>
            {gt("Add AI site")}
          </Button>
        }
      >
        {sites.map((site) => (
          <SettingsRow
            key={site.id}
            title={site.name}
            description={<span className="break-all">{site.url}</span>}
            control={
              <Button
                size="sm"
                variant="outline"
                aria-label={gt("Edit") + " " + site.name}
                onClick={() => setEditing(site)}
              >
                {gt("Edit")}
              </Button>
            }
          />
        ))}
        <SettingsRow
          {...setting("chat-restore-presets")}
          description={gt("Add missing presets and keep your saved sites.")}
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={!hasMissingPresets}
              onClick={restorePresets}
            >
              {gt("Restore presets")}
            </Button>
          }
        />
      </SettingsSection>
      {clearSiteData && (
        <SettingsSection title={gt("Site data")}>
          <SettingsRow
            {...setting("chat-site-data")}
            description={gt("Sign-ins are saved in the desktop Chat browser across restarts.")}
            control={
              <Button size="sm" variant="outline" onClick={() => setConfirmClear(true)}>
                {gt("Clear site data")}
              </Button>
            }
          />
        </SettingsSection>
      )}
      {editing && (
        <ChatSiteDialog
          site={editing}
          onSave={saveSite}
          onDelete={removeSite}
          onClose={() => setEditing(null)}
        />
      )}
      <AlertDialog
        open={confirmClear}
        onOpenChange={(open) => {
          if (!clearing) setConfirmClear(open);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt("Clear Chat site data?")}</AlertDialogTitle>
            <AlertDialogDescription>
              {gt(
                "This closes Chat tabs and clears their cookies and site storage. You will need to sign in again.",
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={clearing} />}>
              {gt("Cancel")}
            </AlertDialogClose>
            <Button variant="destructive" disabled={clearing} onClick={() => void clear()}>
              {gt("Clear site data")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsPageContainer>
  );
}
