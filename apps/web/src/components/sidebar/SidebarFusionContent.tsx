import type { ContextMenuSource } from "@coop-code/contracts";
import { useGT } from "gt-react";
import { memo, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { SidebarFolderSection } from "./SidebarFolderSection";
import { SidebarFusionThreadRow } from "./SidebarFusionThreadRow";
import { SidebarSpotlightSection } from "./SidebarSpotlightSection";
import type {
  SidebarFolderGroupViewModel,
  SidebarFusionViewModel,
  SidebarThreadViewModel,
} from "./threadSidebarFusion.types";

export interface SidebarFusionContentProps {
  readonly forkRowKeys: ReadonlySet<string>;
  readonly jumpLabels: ReadonlyMap<string, string> | null;
  readonly onStartRename: (event: ReactMouseEvent, thread: SidebarThreadViewModel) => void;
  readonly viewModel: SidebarFusionViewModel;
  readonly activeThreadId: string | null;
  readonly renamingThreadKey: string | null;
  readonly renamingTitle: string;
  readonly isFolderExpanded: (folder: SidebarFolderGroupViewModel, index: number) => boolean;
  readonly isFolderArchivedExpanded: (folder: SidebarFolderGroupViewModel) => boolean;
  readonly onToggleFolder: (folderId: string) => void;
  readonly onToggleFolderArchived: (folderId: string) => void;
  readonly onNewThreadInFolder: (folder: SidebarFolderGroupViewModel) => void;
  readonly onFolderContextMenu?:
    | ((
        folder: SidebarFolderGroupViewModel,
        position: { x: number; y: number },
        source: ContextMenuSource,
      ) => void)
    | undefined;
  readonly onSelectThread: (event: ReactMouseEvent, thread: SidebarThreadViewModel) => void;
  readonly onToggleArchive: (thread: SidebarThreadViewModel) => void;
  readonly onThreadContextMenu: (
    thread: SidebarThreadViewModel,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  readonly onCommitRename: (thread: SidebarThreadViewModel, title: string) => void;
  readonly onCancelRename: () => void;
  readonly revealActiveRow?:
    | ((row: HTMLElement, threadKey: string) => (() => void) | undefined)
    | undefined;
  readonly draftBlock?: ReactNode;
  readonly attachTreeRef?: ((node: HTMLDivElement | null) => void) | undefined;
}

function findFolderIdForThread(
  folders: readonly SidebarFolderGroupViewModel[],
  threadId: string | null,
): string | null {
  if (threadId === null) return null;
  for (const folder of folders) {
    if (
      folder.activeThreads.some((thread) => thread.id === threadId) ||
      folder.archivedThreads.some((thread) => thread.id === threadId)
    ) {
      return folder.id;
    }
  }
  return null;
}

export const SidebarFusionContent = memo(function SidebarFusionContent(
  props: SidebarFusionContentProps,
) {
  const {
    viewModel,
    activeThreadId,
    renamingThreadKey,
    renamingTitle,
    isFolderExpanded,
    isFolderArchivedExpanded,
    onToggleFolder,
    onToggleFolderArchived,
    onNewThreadInFolder,
    onFolderContextMenu,
    onSelectThread,
    onToggleArchive,
    onThreadContextMenu,
    onCommitRename,
    onCancelRename,
    revealActiveRow,
    draftBlock,
    attachTreeRef,
  } = props;
  const gt = useGT();

  const handleMoreClick = useStableCallback(
    (thread: SidebarThreadViewModel, event: ReactMouseEvent<HTMLButtonElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      onThreadContextMenu(thread, { x: rect.right, y: rect.bottom }, "mouse");
    },
  );

  const renderEditingRow = (thread: SidebarThreadViewModel, navigationParent: string) => (
    <SidebarFusionThreadRow
      key={thread.id}
      thread={thread}
      isFork={props.forkRowKeys.has(thread.id)}
      layoutMode={viewModel.mode}
      jumpLabel={props.jumpLabels?.get(thread.id)}
      onStartRename={props.onStartRename}
      isActive={thread.id === activeThreadId}
      isRenaming={thread.id === renamingThreadKey}
      renamingTitle={thread.id === renamingThreadKey ? renamingTitle : ""}
      onSelect={onSelectThread}
      onToggleArchive={onToggleArchive}
      onContextMenu={onThreadContextMenu}
      onMoreClick={handleMoreClick}
      onCommitRename={onCommitRename}
      onCancelRename={onCancelRename}
      navigationParent={navigationParent}
      revealRef={thread.id === activeThreadId ? revealActiveRow : undefined}
    />
  );

  const activeFolderId = findFolderIdForThread(viewModel.folders, activeThreadId);
  const renamingFolderId = findFolderIdForThread(viewModel.folders, renamingThreadKey);
  const isEmpty = viewModel.spotlightThreads.length === 0 && viewModel.folders.length === 0;

  return (
    <div ref={attachTreeRef} className="flex flex-1 flex-col">
      {draftBlock ? <ul className="flex flex-col gap-px">{draftBlock}</ul> : null}
      <SidebarSpotlightSection
        threads={viewModel.spotlightThreads}
        forkRowKeys={props.forkRowKeys}
        jumpLabels={props.jumpLabels}
        onStartRename={props.onStartRename}
        renamingThreadKey={renamingThreadKey}
        renderEditingRow={renderEditingRow}
        activeThreadId={activeThreadId}
        onSelectThread={onSelectThread}
        onContextMenu={onThreadContextMenu}
        revealActiveRow={revealActiveRow}
      />
      {isEmpty ? (
        <p role="status" className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground">
          {viewModel.isSearching ? gt("No threads found") : gt("No threads yet")}
        </p>
      ) : (
        <div className="flex flex-col">
          {viewModel.folders.map((folder, index) => {
            const isRenamingFolder = folder.id === renamingFolderId;
            return (
              <SidebarFolderSection
                key={folder.id}
                folder={folder}
                expanded={isFolderExpanded(folder, index)}
                archivedExpanded={isFolderArchivedExpanded(folder)}
                layoutMode={viewModel.mode}
                forkRowKeys={props.forkRowKeys}
                jumpLabels={props.jumpLabels}
                activeThreadId={folder.id === activeFolderId ? activeThreadId : null}
                renamingThreadKey={isRenamingFolder ? renamingThreadKey : null}
                renamingTitle={isRenamingFolder ? renamingTitle : ""}
                onToggleFolder={onToggleFolder}
                onToggleArchived={onToggleFolderArchived}
                onNewThreadInFolder={onNewThreadInFolder}
                onFolderContextMenu={folder.isDraft ? undefined : onFolderContextMenu}
                onSelectThread={onSelectThread}
                onStartRename={props.onStartRename}
                onToggleArchive={onToggleArchive}
                onThreadContextMenu={onThreadContextMenu}
                onMoreClick={handleMoreClick}
                onCommitRename={onCommitRename}
                onCancelRename={onCancelRename}
                revealActiveRow={revealActiveRow}
              />
            );
          })}
        </div>
      )}
    </div>
  );
});
