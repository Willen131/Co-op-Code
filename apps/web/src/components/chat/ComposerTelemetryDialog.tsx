import type { EnvironmentId, ThreadId } from "@coop-code/contracts";
import { useGT, useMessages } from "gt-react";
import { useId, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { Dialog, DialogPanel, DialogPopup } from "../ui/dialog";
import {
  deriveComposerTelemetryDialogModel,
  type ComposerTelemetryDialogLogicInput,
  type TelemetryChangedFileRow,
  type TelemetryJumpTarget,
  type TelemetryTabId,
} from "./composerTelemetryDialog.logic";
import { TelemetryAnomalyBanner } from "./telemetry/TelemetryAnomalyBanner";
import { TelemetryDialogHeader } from "./telemetry/TelemetryDialogHeader";
import { TelemetryMetricStrip } from "./telemetry/TelemetryMetricStrip";
import { TelemetryOverviewTab } from "./telemetry/TelemetryOverviewTab";
import { TelemetrySubagentsTab } from "./telemetry/TelemetrySubagentsTab";
import { TelemetryTokenTab } from "./telemetry/TelemetryTokenTab";
import { TelemetryToolsTab } from "./telemetry/TelemetryToolsTab";

export interface ComposerTelemetryDialogProps extends Omit<
  ComposerTelemetryDialogLogicInput,
  "resolveMessage"
> {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly activeModelLabel?: string | null | undefined;
  readonly onSelectThread?:
    | ((threadId: ThreadId, environmentId?: EnvironmentId) => void)
    | undefined;
  readonly onOpenChangedFile?: ((file: TelemetryChangedFileRow) => void) | undefined;
  readonly onJumpToTarget?: ((target: TelemetryJumpTarget) => void) | undefined;
}

const TELEMETRY_TABS: readonly TelemetryTabId[] = ["overview", "tokens", "tools", "subagents"];

let rememberedTelemetryTab: TelemetryTabId = "overview";

function readRememberedTelemetryTab(): TelemetryTabId {
  return rememberedTelemetryTab;
}

function rememberTelemetryTab(next: TelemetryTabId): void {
  rememberedTelemetryTab = next;
}

export function ComposerTelemetryDialog(props: ComposerTelemetryDialogProps) {
  const {
    open,
    onOpenChange,
    activeModelLabel,
    onSelectThread,
    onOpenChangedFile,
    onJumpToTarget,
    ...logicInput
  } = props;
  const gt = useGT();
  const messages = useMessages();
  const idPrefix = useId();
  const [activeTab, setActiveTab] = useState<TelemetryTabId>(readRememberedTelemetryTab);
  const tabButtonRefs = useRef<Partial<Record<TelemetryTabId, HTMLButtonElement | null>>>({});

  const viewModel = deriveComposerTelemetryDialogModel({
    ...logicInput,
    resolveMessage: messages,
  });

  const selectTab = (next: TelemetryTabId) => {
    rememberTelemetryTab(next);
    setActiveTab(next);
  };

  const handleTabKeyDown = (index: number, event: React.KeyboardEvent<HTMLButtonElement>) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % TELEMETRY_TABS.length;
    else if (event.key === "ArrowLeft")
      nextIndex = (index - 1 + TELEMETRY_TABS.length) % TELEMETRY_TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = TELEMETRY_TABS.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const nextTab = TELEMETRY_TABS[nextIndex]!;
    selectTab(nextTab);
    tabButtonRefs.current[nextTab]?.focus();
  };

  const handleJumpToTarget = onJumpToTarget
    ? (target: TelemetryJumpTarget) => {
        onOpenChange(false);
        onJumpToTarget(target);
      }
    : undefined;

  const handleOpenChangedFile = onOpenChangedFile
    ? (file: TelemetryChangedFileRow) => {
        onOpenChange(false);
        onOpenChangedFile(file);
      }
    : undefined;

  const handleSelectThread = onSelectThread
    ? (threadId: ThreadId, environmentId?: EnvironmentId) => {
        onOpenChange(false);
        onSelectThread(threadId, environmentId);
      }
    : undefined;

  const tabItems: readonly { readonly id: TelemetryTabId; readonly label: string }[] = [
    { id: "overview", label: gt("Overview") },
    { id: "tokens", label: gt("Tokens") },
    { id: "tools", label: gt("Tools") },
    { id: "subagents", label: gt("Subagents") },
  ];

  const activeTabId = `${idPrefix}-tab-${activeTab}`;
  const activePanelId = `${idPrefix}-panel-${activeTab}`;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-[740px] max-h-[80vh] overflow-hidden">
        <TelemetryDialogHeader header={viewModel.header} activeModelLabel={activeModelLabel} />
        <TelemetryMetricStrip viewModel={viewModel} model={logicInput.model} />
        <TelemetryAnomalyBanner
          anomalies={viewModel.anomalies}
          now={logicInput.now}
          onJumpToTarget={handleJumpToTarget}
        />
        <div
          role="tablist"
          aria-label={gt("Telemetry sections")}
          className="flex shrink-0 items-center gap-5 border-b border-hairline px-6"
        >
          {tabItems.map((tab, index) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                ref={(node) => {
                  tabButtonRefs.current[tab.id] = node;
                }}
                id={`${idPrefix}-tab-${tab.id}`}
                data-slot={selected ? "dialog-action" : undefined}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={`${idPrefix}-panel-${tab.id}`}
                tabIndex={selected ? 0 : -1}
                onClick={() => selectTab(tab.id)}
                onKeyDown={(event) => handleTabKeyDown(index, event)}
                className={cn(
                  "-mb-px cursor-pointer border-b-2 py-2.5 text-xs font-medium whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60",
                  selected
                    ? "border-text-primary text-text-primary"
                    : "border-transparent text-text-muted hover:text-text-primary",
                )}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
        <DialogPanel>
          <div
            key={activeTab}
            role="tabpanel"
            id={activePanelId}
            aria-labelledby={activeTabId}
            className="pt-2"
          >
            {activeTab === "overview" ? (
              <TelemetryOverviewTab viewModel={viewModel} onJumpToTarget={handleJumpToTarget} />
            ) : activeTab === "tokens" ? (
              <TelemetryTokenTab viewModel={viewModel} model={logicInput.model} />
            ) : activeTab === "tools" ? (
              <TelemetryToolsTab
                viewModel={viewModel}
                now={logicInput.now}
                onJumpToTarget={handleJumpToTarget}
                onOpenChangedFile={handleOpenChangedFile}
              />
            ) : (
              <TelemetrySubagentsTab viewModel={viewModel} onSelectThread={handleSelectThread} />
            )}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
