# Offline edition scenario archive

The runner discovers `*.e2e.ts`. These 12 multi-environment and Issues scenarios retain their original fixtures and assertions as `*.offline.ts` beside their helpers. Restore the suffix when the corresponding entry point ships again.

## The local Issues route redirects to chat

- [issues-failed-refresh-keeps-loaded-comments](issues-failed-refresh-keeps-loaded-comments.offline.ts)
- [issues-invalid-host-keeps-page](issues-invalid-host-keeps-page.offline.ts)
- [issues-refresh-discards-pending-older-comments](issues-refresh-discards-pending-older-comments.offline.ts)
- [issues-refresh-reads-new-azure-state](issues-refresh-reads-new-azure-state.offline.ts)
- [issues-shortcut-toggles-right-panel](issues-shortcut-toggles-right-panel.offline.ts)
- [issues-shows-failed-refresh](issues-shows-failed-refresh.offline.ts)

## This flow requires adding an environment in Settings > Connections, which this edition does not ship

- [github-closing-pr-after-first-page](github-closing-pr-after-first-page.offline.ts)
- [issues-retry-keeps-pending-environment](issues-retry-keeps-pending-environment.offline.ts)
- [machine-switch-keeps-selected-models](machine-switch-keeps-selected-models.offline.ts)
- [removed-environment-closes-its-toasts](removed-environment-closes-its-toasts.offline.ts)

## This flow requires remote pairing with a second environment, disabled by the local edition

- [mention-finds-older-linked-thread](mention-finds-older-linked-thread.offline.ts)
- [removing-environment-clears-permission-notice](removing-environment-clears-permission-notice.offline.ts)
