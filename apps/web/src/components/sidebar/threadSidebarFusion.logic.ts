import { hasSilentOnPassThreadTag } from "@coop-code/contracts";
import type { SidebarThreadStatus } from "../Sidebar.logic";
import {
  DRAFT_FOLDER_ID,
  type SidebarFolderGroupViewModel,
  type SidebarFusionInputFolder,
  type SidebarFusionInputThread,
  type SidebarFusionViewModel,
  type SidebarLayoutMode,
  type SidebarThreadViewModel,
  type ThreadLiveAttention,
} from "./threadSidebarFusion.types";

export interface BuildSidebarViewModelInput {
  readonly mode: SidebarLayoutMode;
  readonly threads: readonly SidebarFusionInputThread[];
  readonly folders?: readonly SidebarFusionInputFolder[] | undefined;
  readonly searchQuery?: string | undefined;
  readonly extraMatchedThreadIds?: ReadonlySet<string> | undefined;
  readonly draftFolderName?: string | undefined;
  readonly activeThreadId?: string | null | undefined;
}

const ATTENTION_PRIORITY: Record<ThreadLiveAttention, number> = {
  approval: 0,
  error: 1,
  running: 2,
  idle: 3,
};

const PAIRED_WRAPPER_PATTERNS: readonly RegExp[] = [
  /^\*\*(.+)\*\*$/s,
  /^__(.+)__$/s,
  /^\*(.+)\*$/s,
  /^`(.+)`$/s,
  /^"(.+)"$/s,
  /^'(.+)'$/s,
  /^“(.+)”$/s,
  /^‘(.+)’$/s,
];

const BOILERPLATE_PREFIX_PATTERNS: readonly RegExp[] = [
  /^(?:你的角色|角色设定|系统提示|系统指令|系统角色)\s*[：:\-—]?\s*/,
  /^你是(?:一位|一个|一名)?[^，。,.!?！？：:\n]{0,40}[，。,.!?！？：:\s]+(?:请帮我|麻烦你?|请你?|帮我)?\s*/,
  /^(?:system|role|prompt|instruction|persona)(?:\s+prompt)?\s*[:：\-—]\s*/i,
  /^you\s+are\s+(?:a|an)\s+[^.!?\n,;]{1,60}[.!?,;:]\s*(?:please\s+)?(?:help\s+me\s+)?/i,
];

const LEADING_MARKDOWN_PATTERN = /^(?:[#*>+\-`]+|\d+[.)、])\s*/;

function stripPairedWrappers(value: string): string {
  let current = value.trim();
  let changed = true;
  while (changed && current.length >= 2) {
    changed = false;
    for (const pattern of PAIRED_WRAPPER_PATTERNS) {
      const match = pattern.exec(current);
      if (match?.[1] !== undefined) {
        current = match[1].trim();
        changed = true;
        break;
      }
    }
  }
  return current;
}

export function cleanThreadDisplayTitle(
  rawTitle: string,
  options?: { readonly isUserRenamed?: boolean | undefined },
): string {
  if (options?.isUserRenamed) {
    return rawTitle.trim() || rawTitle;
  }

  let current = rawTitle.replace(/\s+/g, " ").trim();
  let previous = "";

  while (current !== previous && current.length > 0) {
    previous = current;
    current = stripPairedWrappers(current);
    current = current.replace(LEADING_MARKDOWN_PATTERN, "").trim();
    for (const pattern of BOILERPLATE_PREFIX_PATTERNS) {
      current = current.replace(pattern, "").trim();
    }
    current = stripPairedWrappers(current);
  }

  if (current.length > 0) {
    return current;
  }
  const fallback = rawTitle.replace(/^[#\s]+/, "").trim();
  return fallback.length > 0 ? fallback : rawTitle;
}

export function resolveThreadLiveAttention(
  status: SidebarThreadStatus,
  tags?: readonly string[],
): ThreadLiveAttention {
  switch (status) {
    case "approval":
    case "input":
    case "request":
      return "approval";
    case "limited":
      return hasSilentOnPassThreadTag(tags) ? "error" : "approval";
    case "failed":
      return "error";
    case "preparing":
    case "working":
    case "waiting":
      return "running";
    case "ready":
      return "idle";
  }
}

function shouldIncludeInSpotlight(
  thread: Pick<
    SidebarThreadViewModel,
    "isArchived" | "liveState" | "tags" | "hasPendingRuntimeRequest"
  >,
): boolean {
  if (thread.isArchived) return false;
  if (!hasSilentOnPassThreadTag(thread.tags)) {
    return thread.liveState !== "idle";
  }
  const hasPendingRequest = thread.hasPendingRuntimeRequest ?? thread.liveState === "approval";
  return thread.liveState === "error" || hasPendingRequest;
}

export function isMeaningfulGitBranch(branch: string | null | undefined): boolean {
  if (!branch) return false;
  const normalized = branch.trim().toLowerCase();
  return normalized.length > 0 && normalized !== "main" && normalized !== "master";
}

interface MutableFolderBucket {
  readonly id: string;
  readonly name: string;
  readonly path?: string | undefined;
  readonly isDraft: boolean;
  readonly isPinned: boolean;
  readonly keepEmpty: boolean;
  readonly activeThreads: SidebarThreadViewModel[];
  readonly archivedThreads: SidebarThreadViewModel[];
  spotlightCount: number;
  lastActivityAt: number;
  hasActiveThread: boolean;
}

function compareThreadsByRecency(a: SidebarThreadViewModel, b: SidebarThreadViewModel): number {
  if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
  return a.id.localeCompare(b.id);
}

function compareSpotlightThreads(a: SidebarThreadViewModel, b: SidebarThreadViewModel): number {
  const priorityDiff = ATTENTION_PRIORITY[a.liveState] - ATTENTION_PRIORITY[b.liveState];
  if (priorityDiff !== 0) return priorityDiff;
  return compareThreadsByRecency(a, b);
}

function compareFolders(a: SidebarFolderGroupViewModel, b: SidebarFolderGroupViewModel): number {
  if (a.isDraft !== b.isDraft) return a.isDraft ? 1 : -1;
  if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
  if (a.lastActivityAt !== b.lastActivityAt) return b.lastActivityAt - a.lastActivityAt;
  const nameDiff = a.name.localeCompare(b.name);
  return nameDiff !== 0 ? nameDiff : a.id.localeCompare(b.id);
}

export function buildSidebarViewModel(input: BuildSidebarViewModelInput): SidebarFusionViewModel {
  const draftName = input.draftFolderName?.trim() || "Drafts";
  const normalizedQuery = input.searchQuery?.trim().toLowerCase() ?? "";
  const isSearching = normalizedQuery.length > 0;
  const inputFoldersById = new Map<string, SidebarFusionInputFolder>();
  for (const folder of input.folders ?? []) {
    inputFoldersById.set(folder.id, folder);
  }

  const matchedThreads: SidebarThreadViewModel[] = [];
  for (const thread of input.threads) {
    const inputFolder = thread.folderId ? inputFoldersById.get(thread.folderId) : undefined;
    const isDraft =
      !thread.folderId ||
      thread.isDraftFolder === true ||
      thread.folderId === DRAFT_FOLDER_ID ||
      inputFolder?.isDraft === true;
    const folderId = isDraft ? DRAFT_FOLDER_ID : thread.folderId!;
    const folderName = isDraft
      ? draftName
      : thread.folderName?.trim() || inputFolder?.name || folderId;
    const cleanTitle = cleanThreadDisplayTitle(thread.rawTitle, {
      isUserRenamed: thread.isUserRenamed,
    });
    const gitBranch = isMeaningfulGitBranch(thread.gitBranch)
      ? thread.gitBranch!.trim()
      : undefined;

    if (isSearching) {
      const matches =
        cleanTitle.toLowerCase().includes(normalizedQuery) ||
        thread.rawTitle.toLowerCase().includes(normalizedQuery) ||
        folderName.toLowerCase().includes(normalizedQuery) ||
        (thread.gitBranch?.toLowerCase().includes(normalizedQuery) ?? false) ||
        (input.extraMatchedThreadIds?.has(thread.id) ?? false);
      if (!matches) continue;
    }

    matchedThreads.push({
      id: thread.id,
      threadRef: thread.threadRef,
      rawTitle: thread.rawTitle,
      cleanTitle,
      folderId,
      folderName,
      folderPath: isDraft ? undefined : (thread.folderPath ?? inputFolder?.path),
      gitBranch,
      agentLabel: thread.agentLabel?.trim() || undefined,
      liveState: thread.liveState,
      tags: thread.tags,
      hasPendingRuntimeRequest: thread.hasPendingRuntimeRequest,
      isArchived: thread.isArchived,
      isPinned: thread.isPinned === true,
      updatedAt: thread.updatedAt,
      relativeTimeText: thread.relativeTimeText ?? "",
    });
  }

  const spotlightThreads = matchedThreads
    .filter(shouldIncludeInSpotlight)
    .toSorted(compareSpotlightThreads);
  const spotlightIds = new Set(spotlightThreads.map((thread) => thread.id));

  const buckets = new Map<string, MutableFolderBucket>();
  for (const folder of input.folders ?? []) {
    const isDraft = folder.isDraft === true || folder.id === DRAFT_FOLDER_ID;
    const id = isDraft ? DRAFT_FOLDER_ID : folder.id;
    if (buckets.has(id)) continue;
    buckets.set(id, {
      id,
      name: isDraft ? folder.name.trim() || draftName : folder.name,
      path: isDraft ? undefined : folder.path,
      isDraft,
      isPinned: isDraft ? false : folder.isPinned === true,
      keepEmpty: folder.keepEmpty === true,
      activeThreads: [],
      archivedThreads: [],
      spotlightCount: 0,
      lastActivityAt: 0,
      hasActiveThread: false,
    });
  }

  for (const thread of matchedThreads) {
    let bucket = buckets.get(thread.folderId);
    if (!bucket) {
      bucket = {
        id: thread.folderId,
        name: thread.folderName,
        path: thread.folderPath,
        isDraft: thread.folderId === DRAFT_FOLDER_ID,
        isPinned: false,
        keepEmpty: false,
        activeThreads: [],
        archivedThreads: [],
        spotlightCount: 0,
        lastActivityAt: 0,
        hasActiveThread: false,
      };
      buckets.set(thread.folderId, bucket);
    }

    if (thread.updatedAt > bucket.lastActivityAt) {
      bucket.lastActivityAt = thread.updatedAt;
    }
    if (input.activeThreadId && thread.id === input.activeThreadId) {
      bucket.hasActiveThread = true;
    }

    if (thread.isArchived) {
      bucket.archivedThreads.push(thread);
    } else if (input.mode === "project_tree" && spotlightIds.has(thread.id)) {
      bucket.spotlightCount += 1;
    } else {
      bucket.activeThreads.push(thread);
    }
  }

  const folders: SidebarFolderGroupViewModel[] = [];
  for (const bucket of buckets.values()) {
    const hasAnyThreads =
      bucket.activeThreads.length > 0 ||
      bucket.archivedThreads.length > 0 ||
      bucket.spotlightCount > 0;
    const folderNameMatches = isSearching && bucket.name.toLowerCase().includes(normalizedQuery);
    const shouldKeep =
      hasAnyThreads ||
      (bucket.isDraft && bucket.hasActiveThread) ||
      (bucket.keepEmpty && !isSearching) ||
      folderNameMatches;
    if (!shouldKeep) continue;

    folders.push({
      id: bucket.id,
      name: bucket.name,
      path: bucket.path,
      isDraft: bucket.isDraft,
      isPinned: bucket.isPinned,
      activeThreads: bucket.activeThreads.toSorted(compareThreadsByRecency),
      archivedThreads: bucket.archivedThreads.toSorted(compareThreadsByRecency),
      spotlightCount: bucket.spotlightCount,
      lastActivityAt: bucket.lastActivityAt,
      searchExpanded: isSearching && (hasAnyThreads || folderNameMatches),
      searchArchivedExpanded: isSearching && bucket.archivedThreads.length > 0,
    });
  }

  folders.sort(compareFolders);

  const streamActiveThreads = matchedThreads
    .filter((thread) => !thread.isArchived && !spotlightIds.has(thread.id))
    .toSorted(compareThreadsByRecency);
  const streamArchivedThreads = matchedThreads
    .filter((thread) => thread.isArchived)
    .toSorted(compareThreadsByRecency);

  return {
    mode: input.mode,
    spotlightThreads,
    folders,
    streamActiveThreads,
    streamArchivedThreads,
    totalVisibleCount: matchedThreads.length,
    isSearching,
  };
}
