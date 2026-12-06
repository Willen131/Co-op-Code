import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { FolderPlusIcon, PlusIcon, SearchIcon, Settings2Icon, XIcon } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { cn } from "~/lib/utils";
import { useSidebar } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { SidebarLayoutMode } from "./threadSidebarFusion.types";
import "./sidebarTopControls.css";

const TOP_NAV_TYPOGRAPHY_STYLE = { fontSize: "14.5px", lineHeight: 1.4 } as const;

export interface SidebarTopControlsProps {
  layoutMode: SidebarLayoutMode;
  onLayoutModeChange: (mode: SidebarLayoutMode) => void;
  hasProjects: boolean;
  projectScope: ReactNode;
  onNewProject: () => void;
  onNewThread: (event: ReactMouseEvent) => void;
  newThreadActive: boolean;
  newThreadShortcutLabel: string | null | undefined;
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  onSearchKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  isSearching: boolean;
  searchResultCount: number;
  activeSearchResultIndex: number;
  onClearSearch: () => void;
}

export function SidebarTopControls({
  layoutMode,
  onLayoutModeChange,
  hasProjects,
  projectScope,
  onNewProject,
  onNewThread,
  newThreadActive,
  newThreadShortcutLabel,
  searchInputRef,
  searchQuery,
  onSearchQueryChange,
  onSearchKeyDown,
  isSearching,
  searchResultCount,
  activeSearchResultIndex,
  onClearSearch,
}: SidebarTopControlsProps) {
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebar();
  const resultsVisible = isSearching && searchResultCount > 0;
  // Shrinking results can remove the active option; never leave aria-activedescendant pointing at it.
  const activeResultExists = resultsVisible && activeSearchResultIndex < searchResultCount;
  const newThreadLabel = newThreadShortcutLabel
    ? gt("New thread ({shortcut})", { shortcut: newThreadShortcutLabel })
    : gt("New thread");

  return (
    <div className="mb-2.5 flex flex-col gap-1">
      <div className="flex min-h-8 items-center justify-between gap-1.5">
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                data-sidebar-new-thread=""
                aria-label={gt("New thread")}
                onClick={onNewThread}
                style={TOP_NAV_TYPOGRAPHY_STYLE}
                className={cn(
                  "inline-flex h-8 shrink-0 items-center gap-2.25 rounded-md px-2 py-1.5 font-medium text-(--sidebar-fusion-text-active) transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                  newThreadActive
                    ? "bg-(--sidebar-fusion-input-bg)"
                    : "hover:bg-(--sidebar-fusion-input-bg)",
                )}
              />
            }
          >
            <PlusIcon className="size-[16.5px] shrink-0" strokeWidth={1.75} aria-hidden />
            <span>{gt("New")}</span>
          </TooltipTrigger>
          <TooltipPopup side="top">{newThreadLabel}</TooltipPopup>
        </Tooltip>

        <div className="flex h-8 min-w-0 items-center gap-1">
          <div role="group" aria-label={gt("Sidebar view")} data-sidebar-view-switch="">
            <button
              type="button"
              data-sidebar-view-option=""
              aria-pressed={layoutMode === "project_tree"}
              onClick={() => onLayoutModeChange("project_tree")}
              className="focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
            >
              {gt("Projects", { $context: "sidebar view mode" })}
            </button>
            <button
              type="button"
              data-sidebar-view-option=""
              aria-pressed={layoutMode === "status_stream"}
              onClick={() => onLayoutModeChange("status_stream")}
              className="focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
            >
              {gt("Stream", { $context: "sidebar view mode" })}
            </button>
          </div>
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={gt("Add project")}
                  onClick={onNewProject}
                  className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-(--sidebar-fusion-muted) transition-colors hover:bg-(--sidebar-fusion-input-bg) hover:text-(--sidebar-fusion-text-active) focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                />
              }
            >
              <FolderPlusIcon className="size-4" strokeWidth={1.75} aria-hidden />
            </TooltipTrigger>
            <TooltipPopup side="top">{gt("Add project")}</TooltipPopup>
          </Tooltip>
        </div>
      </div>

      <div className="flex items-center gap-1">
        <div
          data-sidebar-search-row=""
          style={TOP_NAV_TYPOGRAPHY_STYLE}
          className="flex h-8 min-w-0 flex-1 items-center gap-2.25 rounded-md border border-transparent bg-transparent px-2 py-1.5 font-medium text-(--sidebar-fusion-text-active) transition-colors hover:border-(--sidebar-fusion-border) hover:bg-(--sidebar-fusion-input-bg) focus-within:border-(--sidebar-fusion-border) focus-within:bg-(--sidebar-fusion-input-bg)"
        >
          <SearchIcon
            className="size-[16.5px] shrink-0 text-(--sidebar-fusion-muted)"
            strokeWidth={1.75}
            aria-hidden
          />
          <input
            ref={searchInputRef}
            type="search"
            value={searchQuery}
            onChange={(event) => onSearchQueryChange(event.currentTarget.value)}
            onKeyDown={onSearchKeyDown}
            placeholder={gt("Search", { $context: "search field placeholder" })}
            aria-label={gt("Search threads")}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={resultsVisible}
            aria-controls={resultsVisible ? "sidebar-thread-search-results" : undefined}
            aria-activedescendant={
              activeResultExists
                ? `sidebar-thread-search-result-${activeSearchResultIndex}`
                : undefined
            }
            style={TOP_NAV_TYPOGRAPHY_STYLE}
            className="min-w-0 flex-1 bg-transparent font-normal text-(--sidebar-fusion-text-active) placeholder:text-(--sidebar-fusion-muted) focus:outline-none [&::-webkit-search-cancel-button]:hidden"
          />
          {isSearching ? (
            <button
              type="button"
              aria-label={gt("Clear thread search")}
              onClick={() => {
                onClearSearch();
                searchInputRef.current?.focus();
              }}
              className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-(--sidebar-fusion-muted) transition-colors hover:text-(--sidebar-fusion-text-active) focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <XIcon className="size-3.5" strokeWidth={1.75} aria-hidden />
            </button>
          ) : null}
        </div>
        {hasProjects ? <div className="flex shrink-0 items-center">{projectScope}</div> : null}
      </div>

      <Link
        to="/settings/presets"
        onClick={() => {
          if (isMobile) setOpenMobile(false);
        }}
        style={TOP_NAV_TYPOGRAPHY_STYLE}
        className="group/customize inline-flex h-8 w-full items-center gap-2.25 rounded-md px-2 py-1.5 font-medium text-(--sidebar-fusion-text) transition-colors hover:bg-(--sidebar-fusion-input-bg) hover:text-(--sidebar-fusion-text-active) focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <Settings2Icon
          className="size-[16.5px] shrink-0 text-(--sidebar-fusion-muted) transition-colors group-hover/customize:text-current"
          strokeWidth={1.75}
          aria-hidden
        />
        <span>{gt("Presets")}</span>
      </Link>
    </div>
  );
}
