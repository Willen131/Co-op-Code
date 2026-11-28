import { useGT } from "gt-react";
import { useState, type FormEvent } from "react";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { randomUUID } from "../lib/utils";
import { normalizeChatSiteUrl, type ChatSite } from "./chatStorage";

export function ChatSiteDialog({
  site,
  onSave,
  onDelete,
  onClose,
}: {
  site: ChatSite;
  onSave: (site: ChatSite) => void;
  onDelete: (id: string) => void;
  onClose: () => void;
}) {
  const gt = useGT();
  const [name, setName] = useState(site.name);
  const [address, setAddress] = useState(site.url);
  const [error, setError] = useState(false);

  function save(event: FormEvent) {
    event.preventDefault();
    const url = normalizeChatSiteUrl(address);
    if (url === null) {
      setError(true);
      return;
    }
    onSave({ id: site.id || randomUUID(), name: name.trim() || new URL(url).hostname, url });
    onClose();
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <form onSubmit={save}>
          <DialogHeader>
            <DialogTitle>{site.id ? gt("Edit AI site") : gt("Add AI site")}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="grid gap-4">
              <label className="grid gap-1.5 text-sm">
                {gt("Name")}
                <Input value={name} onChange={(event) => setName(event.currentTarget.value)} />
              </label>
              <label className="grid gap-1.5 text-sm">
                {gt("URL")}
                <Input
                  value={address}
                  onChange={(event) => {
                    setAddress(event.currentTarget.value);
                    setError(false);
                  }}
                  required
                  placeholder="https://"
                />
              </label>
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {gt("Invalid URL")}
                </p>
              )}
            </div>
          </DialogPanel>
          <DialogFooter>
            {site.id && (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  onDelete(site.id);
                  onClose();
                }}
              >
                {gt("Delete")}
              </Button>
            )}
            <Button type="button" variant="outline" onClick={onClose}>
              {gt("Cancel")}
            </Button>
            <Button type="submit">{gt("Save")}</Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
