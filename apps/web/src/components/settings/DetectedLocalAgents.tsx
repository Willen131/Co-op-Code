import { useAtomValue, RegistryContext } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useContext, useState } from "react";
import { useGT } from "gt-react";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  isManagedDriverAllowed,
  type EnvironmentId,
  type LocalAgentTool,
} from "@coop-code/contracts";
import {
  useEnvironmentSettings,
  usePersistEnvironmentProviderInstanceMutation,
} from "../../hooks/useSettings";
import { useAtomCommand } from "../../state/use-atom-command";
import { agentSessionScan } from "../../state/agentSessions";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { toastManager } from "../ui/toast";

const fields = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const NAMES = {
  "claude-cli": "Claude Code CLI",
  "gemini-cli": "Gemini CLI",
  "agy-cli": "Antigravity CLI",
  "antigravity-ide": "Antigravity IDE",
  "antigravity-desktop": "Antigravity Desktop",
  "claude-desktop": "Claude Desktop",
};

function acpArgs(tool: LocalAgentTool) {
  return tool.launchArgs ?? (tool.kind === "agy-cli" ? ["acp"] : ["--acp"]);
}
function matchesLocalCommand(config: unknown, tool: LocalAgentTool) {
  const { commandPath, commandArgs } = fields(config);
  const args = acpArgs(tool);
  return (
    !!tool.launchPath &&
    commandPath === tool.launchPath &&
    Array.isArray(commandArgs) &&
    commandArgs.length === args.length &&
    args.every((value, i) => value === commandArgs[i])
  );
}

export function DetectedLocalAgents({
  environmentId,
  readOnly,
}: {
  environmentId: EnvironmentId;
  readOnly: boolean;
}) {
  const gt = useGT();
  const query = agentSessionScan({ environmentId, input: { toolsOnly: true } });
  const result = useAtomValue(query);
  const registry = useContext(RegistryContext);
  const settings = useEnvironmentSettings(environmentId);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const persist = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const tools = AsyncResult.getOrElse(result, () => null)?.localTools ?? [];
  function target(tool: LocalAgentTool) {
    const claude = tool.kind === "claude-cli";
    const match =
      !claude &&
      Object.entries(settings.providerInstances).find(
        ([, instance]) =>
          instance.driver === "acpRegistry" && matchesLocalCommand(instance.config, tool),
      );
    return {
      instanceId: ProviderInstanceId.make(claude ? "claudeAgent" : match ? match[0] : tool.kind),
      driver: ProviderDriverKind.make(claude ? "claudeAgent" : "acpRegistry"),
    };
  }
  async function add(tool: LocalAgentTool) {
    if (!tool.launchPath || busy || readOnly || !tool.kind.endsWith("-cli")) return;
    const { instanceId, driver } = target(tool);
    if (!isManagedDriverAllowed(config?.managedPolicy, driver)) return;
    const existing = settings.providerInstances[instanceId];
    if (existing && existing.driver !== driver) return;
    setBusy(true);
    const registerAgent = async () => {
      const launch =
        tool.kind === "claude-cli"
          ? { binaryPath: tool.launchPath }
          : {
              source: "local",
              commandPath: tool.launchPath,
              commandArgs: acpArgs(tool),
            };
      const result = await persist({
        operation: "upsert",
        instanceId,
        instance: {
          ...existing,
          driver,
          displayName: existing?.displayName ?? NAMES[tool.kind],
          enabled: true,
          config: { ...fields(existing?.config), ...launch, enabled: true },
        },
      });
      if (result._tag === "Failure")
        toastManager.add({ type: "error", title: gt("Could not update provider instance") });
      else await refreshProviders({ environmentId, input: { instanceId } });
    };
    return registerAgent().finally(() => {
      setBusy(false);
    });
  }
  return (
    <SettingsSection
      title={gt("Detected local agents")}
      headerAction={
        <Button
          size="xs"
          variant="ghost"
          disabled={result.waiting}
          onClick={() => registry.refresh(query)}
        >
          {gt("Refresh")}
        </Button>
      }
    >
      {tools.map((tool) => {
        const { instanceId, driver } = target(tool);
        const existing = settings.providerInstances[instanceId];
        const usable =
          tool.kind.endsWith("-cli") &&
          tool.launchPath &&
          isManagedDriverAllowed(config?.managedPolicy, driver);
        const matches =
          (tool.kind === "claude-cli" && !existing) ||
          (existing?.driver === driver &&
            existing.enabled !== false &&
            fields(existing.config).enabled !== false &&
            (tool.kind === "claude-cli"
              ? !fields(existing.config).binaryPath ||
                fields(existing.config).binaryPath === tool.launchPath
              : matchesLocalCommand(existing.config, tool)));
        return (
          <SettingsRow
            key={tool.kind}
            title={NAMES[tool.kind]}
            description={tool.executable}
            control={
              usable ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={
                    busy || readOnly || matches || (!!existing && existing.driver !== driver)
                  }
                  onClick={() => void add(tool)}
                >
                  {matches ? gt("Enabled") : gt("Enable")}
                </Button>
              ) : tool.kind === "claude-desktop" ? (
                <span className="text-xs text-muted-foreground">{gt("Installed.")}</span>
              ) : undefined
            }
          />
        );
      })}
      {!tools.length && (
        <SettingsRow
          title={
            result._tag === "Failure"
              ? gt("Could not detect local agents")
              : result.waiting || result._tag === "Initial"
                ? gt("Loading")
                : gt("No local CLI found")
          }
        />
      )}
    </SettingsSection>
  );
}
