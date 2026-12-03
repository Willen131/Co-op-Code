import {
  apiDelegationTargets,
  AuthProvidersManageScope,
  textGeneratorForSelection,
  type ApiDelegationSettings,
  type EnvironmentId,
  type ServerSettings,
} from "@coop-code/contracts";
import { useGT } from "gt-react";
import { useState } from "react";
import { toastManager } from "../components/ui/toast";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";

export function hasEnabledDelegationTarget(settings: ServerSettings) {
  return apiDelegationTargets(settings.apiDelegation).profiles.some(
    ({ instanceId }) => textGeneratorForSelection(settings, instanceId)?.enabled,
  );
}

export function useApiDelegationSettingsUpdate(environmentId: EnvironmentId) {
  const gt = useGT();
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [saving, setSaving] = useState(false);
  async function persistPatch(apiDelegation: Partial<ApiDelegationSettings>) {
    if (!canManage || saving) return false;
    setSaving(true);
    const result = await save({ environmentId, input: { patch: { apiDelegation } } }).finally(() =>
      setSaving(false),
    );
    if (result._tag === "Success") return true;
    toastManager.add({ type: "error", title: gt("Could not save API delegation settings.") });
    return false;
  }

  return { disabled: !canManage || saving, persistPatch };
}
