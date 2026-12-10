# Split chat panes

*Two to four chats side by side, each with its own project and session. One pane is focused, and the focused pane is the one the URL and the sidebar follow. The single layout is the app as it was before panes existed.*

This document covers the `project-workspace` module's `split/` folder, the pane hooks in `ChatInterface`, and the one realtime core that all panes share. It assumes the run model of [the realtime stream](./02-realtime-stream.md) and the store of [the message store](./04-message-store-and-lazy-loading.md).

---

## Mental model

Eight rules. If you can apply them, most of the code reads as obvious.

1. **A pane is `{ projectId, sessionId }`.** A `sessionId` of `null` with a project is a new chat in that project. A `projectId` of `null` is an empty pane.
2. **The layout is a pure reducer.** `paneLayoutReducer` in `split/paneLayout.ts` knows only ids. It never reads a project or a session object.
3. **The layout is saved per device** under `remotecli.splitLayout.v1`. It is held in `PaneLayoutProvider` (`split/PaneLayoutContext.tsx`), together with `isCompact`, which is measured and never saved.
4. **The single layout mirrors the global selection.** With one pane, the chat renders from the URL-driven selection, as it always did. Its pane copies that selection so a later split starts from it.
5. **In a split, the focused pane drives the URL.** Focusing a pane or opening a session in it pushes the URL, and the global selection follows.
6. **Outside navigation becomes layout actions.** A sidebar click, a deep link or a push notification changes the URL. `SplitFocusSync` turns that into `openSession` or `selectionCleared`, so the layout follows the URL.
7. **Each pane renders its own `ChatInterface`** from its own `{ project, session }`. Panes do not share a selection, a draft or a new-chat counter.
8. **One realtime core serves the whole workspace.** Frames are stored once, and each pane listens for its own session. See [the realtime stream](./02-realtime-stream.md#the-pieces).

## The pieces

| File | Role |
| --- | --- |
| `src/modules/project-workspace/split/paneLayout.ts` | The pure model: `paneLayoutReducer`, `PaneLayoutAction`, `normalizeColSizes`, `moveColumnBoundary`, `selectFocusedPane`. |
| `src/modules/project-workspace/split/paneLayoutStorage.ts` | `loadPaneLayout` and `savePaneLayout`, the `remotecli.splitLayout.v1` key and `parsePaneLayout`, which validates stored data. |
| `src/modules/project-workspace/split/PaneLayoutContext.tsx` | `PaneLayoutProvider` and `usePaneLayout`. Saves the layout 300 ms after the last change, and on unmount. |
| `src/modules/project-workspace/split/SplitChatArea.tsx` | The chat tab's content. Renders the panes, resolves them, runs the URL sync (`SplitFocusSync`) and the split → single handoff. |
| `src/modules/project-workspace/split/PaneFrame.tsx` | One pane's frame: focus outline, running dot, needs-approval icon, close button. |
| `src/modules/project-workspace/split/PaneChipBar.tsx` | The compact-mode switcher: one chip per pane. |
| `src/modules/project-workspace/split/EmptyPane.tsx` | An empty pane's "New chat in <project>" picker. |
| `src/modules/project-workspace/split/ColumnDivider.tsx` | A column boundary. A pointer drag shows the new sizes live and saves them on release; each arrow-key step saves at once. |
| `src/modules/project-workspace/split/LayoutSwitcher.tsx` | The preset control (1, 2, 3, 2×2) in the workspace header. |
| `src/modules/project-workspace/utils/loadedSessions.ts` | `findLoadedSession`: a session from the loaded project pages, with its provider and project stamped. |
| `src/modules/project-workspace/ProjectWorkspaceRoute.tsx` | Mounts `PaneLayoutProvider`, computes `visibleSessionIds`, and provides `SplitPaneActionsContext`. |
| `src/modules/project-workspace/WorkspaceMain.tsx` | Renders `SplitChatArea` with `isMobile`, and hides the switcher in compact mode. |
| `src/shared/context/SplitPaneActionsContext.tsx` | The "Open in new pane" action, in `shared` so the sidebar can read it. |
| `src/modules/chat/ChatInterface.tsx` | The pane props `isFocusedPane`, `paneId`, `draftPaneId`, `onActivatePane`. |

## The layout model

### States and presets

The preset decides the pane count and the column count. `setPreset` resets the column sizes to equal.

| Preset | Panes | Columns | Layout |
| --- | --- | --- | --- |
| `single` | 1 | 1 | One chat, rendered from the global selection. |
| `cols2` | 2 | 2 | Side by side. |
| `cols3` | 3 | 3 | Side by side. |
| `grid2x2` | 4 | 2 | Two rows of two. Both rows share the two column sizes. |

### Actions

| Action | Effect |
| --- | --- |
| `setPreset` | Grows or shrinks the pane list. Shrinking drops the last pane that is not focused. |
| `focusPane` | Makes a pane focused. Ignored for an unknown id. |
| `closePane` | Removes the pane. Closing the only pane empties it and returns to `single`. |
| `openSession` | Focuses the pane that already holds the session. Otherwise it fills the focused pane. |
| `openInNewPane` | Focuses the holder. Otherwise fills an empty pane of a split, adds a pane (up to four), or replaces the focused pane. The single layout always grows, so the session is on screen. |
| `startNewChat` | Turns an empty pane into a new chat of a project, and focuses it. |
| `sessionReplaced` | A session was established or forked inside a pane. The session moves into that pane. |
| `sessionRemoved` | A session was deleted here. It is cleared from every pane. |
| `projectRemoved` | A project was removed. Its panes are emptied. |
| `selectionCleared` | The URL went to `/` (sidebar "New chat"). The focused pane becomes a new chat. |
| `setColSizes` | Stores column sizes after normalising them. |

### Invariants

Every action keeps these, and `parsePaneLayout` rejects stored data that breaks them.

- The pane count matches the preset.
- A non-null `sessionId` appears in at most one pane.
- `focusedPaneId` names an existing pane.
- `colSizes` has one entry per column, sums to 1, and each entry is at least `MIN_COL_FRACTION` (0.15, or `1 / count` when that is smaller).

`moveColumnBoundary` moves one boundary between two neighbouring columns and keeps the others. The pointer drag and the arrow keys both call it.

## The URL, the global selection and the layout

```mermaid
flowchart LR
  P["Focused pane"] -->|"push: navigate or handleProjectSelect"| U["URL and global selection"]
  U -->|"pull: openSession or selectionCleared"| L["Layout reducer"]
  O["Sidebar, deep link, push notification"] --> U
  L --> P
```

`SplitFocusSync` in `split/SplitChatArea.tsx` does both directions. It is mounted only while a split is on screen, so its first run decides which side wins.

**Pull (URL → layout)**, in a `useEffect` declared before the push:

- A push this component made (`pushedPathRef`) is skipped, so a focus move cannot undo itself.
- On the first run, a session in the URL wins over the saved layout. A bare `/` keeps the layout. When the split started from the single layout (`layoutWins`), the layout wins even on the first run.
- A bare `/` later means "New chat": the `selectionCleared` action.
- A session already in a pane focuses that pane. Otherwise the session is looked up with `resolveSession` and opened with `openSession`.

**Push (layout → URL)**, in a second `useEffect`:

- A focused pane with a session navigates to `/session/<id>`. A focused new chat calls `handleProjectSelect`.
- A focus-only change uses `replace`, so Back leaves the workspace instead of walking through pane clicks.

The React Router `navigate` is kept in a ref, not in the effect's dependencies. Otherwise every location change would re-run the push and undo an outside navigation.

## The split → single handoff

When the split closes to one pane, the global selection may still show the session that was closed. Three values handle that:

- `handoffFrom` holds the global session id that the selection has to move away from. It is set during render, on the same render that sees the change, so the closed session never shows in the remaining pane.
- While `isHandingOff` is true, the remaining pane renders from its own resolution (`resolveOwn`), not from the selection.
- An effect then hands the survivor to the URL once: `navigate` to `/session/<id>`, or `handleProjectSelect` for a new chat. The handoff ends when the selection moves. A session the lookup reported as not found (`null`) is not handed over; the pane becomes a new chat in its project instead.

While the handoff is pending, the mirror effect (single layout → pane) does nothing.

## Per-pane resolution

`PaneSlot` decides what each pane renders.

1. **Loaded session.** `findLoadedSession(projects, projectId, sessionId)` searches only the named project's loaded pages.
2. **Lookup.** If the session is not loaded, the split area calls `resolveSession` from `useProjectsState` and keeps the result by requested id. `undefined` means no result yet (the lookup is running or has not started). `null` means not found or the request failed.
3. **Stable objects.** `useStableObject` keeps the previous project and session objects while their fields a chat depends on are unchanged. A background upsert rebuilds the project list, and some chat effects still run on object identity. The single layout passes the objects through unchanged.
4. **Not found.** When the lookup returns `null`, the pane shows `splitPanes.sessionNotFound` with a Retry button and a Close button. Retry clears the cached result and asks again.
5. **Empty pane.** A pane with no project renders `EmptyPane`, which offers the default project (the global selection's project) first.

When the pane's session is resolved under a different id (a provider alias), the pane is switched to the canonical id with `sessionReplaced`, if it still shows the alias.

## Per-pane callbacks

Callbacks that the single layout gets from the workspace are wrapped per pane in a split.

| Callback | In a split | Why |
| --- | --- | --- |
| `onSessionEstablished` | `registerOptimisticSession(…, { select: false })`, then `sessionReplaced` | The new session belongs to this pane. The global selection does not move. |
| `onNavigateToSession` (fork, sub-session) | `sessionReplaced` | The conversation replaces the one in the same pane, as it does without panes. |
| `onFileOpen` | Bound to the pane's own project | The editor shows the file's project. `useEditorSidebar.handleFileOpen` takes an optional `project` and stores its `projectId` and `projectName`. |
| `newSessionTrigger` | `usePaneNewSessionTriggers` | A global "New chat" resets only the focused pane. Other panes keep their counter. |
| `externalMessageUpdate` | `sessionTranscriptUpdates[sessionId]` | A transcript change reaches only the pane showing that session. |
| `visibleSessionIds` | Set in `ProjectWorkspaceRoute` | A session on screen in a pane gets no attention mark. The set is keyed by its ids, so focus changes keep it stable. |
| `draftPaneId` | `useDraftPaneIds` | Decides whose draft a new chat uses. See below. |

**Drafts.** A new chat's draft is keyed by `project:<projectId>` (the plain draft) or `project:<projectId>#<paneId>`. `useDraftPaneIds` decides once, when a pane becomes a new chat of a project: the first pane takes the plain draft, so a project's first new chat keeps the draft it had before the split. The choice stays while the pane remains that new chat. When a pane goes away, `SplitChatArea` clears its `#<paneId>` draft with `writeDraftText`, so the next pane with that id starts empty. The plain draft is never cleared this way.

## ChatInterface pane props

`ChatInterface` takes four props for a pane. Without them it behaves as the single chat.

| Prop | Effect |
| --- | --- |
| `isFocusedPane` (default true) | Only the focused pane registers the palette operations, handles the global Escape, and writes the global selected provider (`writeSelectedProvider`). It also owns frames that carry no session id (`isFocusedView` for `useChatRealtimeHandlers`). |
| `paneId` | Turns on the pane rules: the draft key includes the pane id, a pane does not take a provider-wide `bypassPermissions` choice, and Escape needs focus inside the pane (or nowhere). |
| `draftPaneId` | Overrides the id that scopes the new-chat draft. `null` means the project's plain draft. Defaults to `paneId`. |
| `onActivatePane` | Called on pointer-down and key-down (capture). Not on focus, so a panel that focuses itself (an agent's question) does not steal the focused pane. |

Escape in a split stops only the focused pane's run, and only when focus is inside that pane or nowhere. Focus moved by a URL change alone never stops another pane's run.

## Realtime

All panes share one `RealtimeIngestionCore`, created by `useRealtimeIngestion` in `WorkspaceMain` and provided through `RealtimeIngestionContext`. Each `ChatInterface` subscribes to the core for its own session. A standalone `ChatInterface` (no workspace) runs a core of its own. The core's stores, buffers, sounds and pending prompts are described in [the realtime stream](./02-realtime-stream.md#the-pieces).

Pane-specific points:

- A pending permission prompt is kept per session. `PaneChipBar` and `PaneFrame` read the count of their own session with `usePendingPermissions`, so a waiting prompt shows on its pane even when the pane is not focused.
- `SplitChatArea` passes each pane an `isRunning` flag from `useBusySessionIdSet`, and `PaneFrame` and `PaneChipBar` show it as a running dot.

## Compact mode

A split goes compact when the workspace is on a phone, or when the width per pane is below `COMPACT_MIN_PANE_WIDTH` (380 px).

- The rule is in `SplitChatArea`: `isMobile`, or `containerWidth / panes < 380`. The width comes from a `ResizeObserver` on the split container. A width of 0 (a hidden tab) is ignored, so the last real width stays.
- Only one pane shows at a time. Hidden panes stay mounted (`PaneFrame` adds `hidden`), so their chats keep their state and their streams.
- `PaneChipBar` lists one chip per pane, with its title, a running dot, a needs-approval icon and a close button.
- The layout switcher is hidden. The preset is kept, so leaving compact mode restores the split.
- "Open in new pane" is withheld. `ProjectWorkspaceRoute` provides `SplitPaneActionsContext` only when the workspace is neither compact nor on a phone, so the sidebar's session menu shows the item only where a split can be made. The context lives in `src/shared/context/SplitPaneActionsContext.tsx` because the sidebar cannot import the workspace module.
- `isCompact` is held in `PaneLayoutProvider` for the header and the sidebar to read. It is not saved.

## Known limits

- **A session deleted from another client is not cleared from panes.** The removal action (`sessionRemoved`) runs only when this client deletes a session. No server event reports a deletion from another client, so the pane keeps the stale id until it is closed.
- **Switching between one pane and two may refetch a transcript once.** The cause has not been traced.
- **Not built yet:** dragging a session into a pane, unread-activity badges (a pane shows only a running dot and a needs-approval icon), keyboard shortcuts for moving between panes, and maximising a pane.

## Gotchas and why the code looks like this

| Gotcha | Why it matters |
| --- | --- |
| A split pane must read its own `{ project, session }`, never the global selection. | Reading the selection in a pane shows the focused session in every pane. `PaneSlot` uses the selection only for the single layout or while a handoff is pending. |
| A session appears in at most one pane. | Opening a session that a pane already holds focuses that pane. Moving a session into another pane clears the old one. |
| Focus moves replace the history entry. | Otherwise Back walks through every pane click, not out of the workspace. |
| A pane activates on pointer-down or key-down, not on focus. | A panel that focuses itself must not steal the focused pane. |
| `SplitFocusSync` declares the pull effect before the push effect. | In one commit, an outside navigation is taken in before the focused pane could push over it. |
| The split → single handoff is decided during render. | A late effect would show the closed session in the remaining pane for one frame. |
| Hidden compact panes stay mounted. | Unmounting would stop their streams and lose their chat state. |
| Pane ids are reused (`pane-1`, `pane-2`, …). | A pane that goes away clears its `#<paneId>` draft so the next pane with that id starts empty. |
| The global selected provider is written only by the focused pane. | The stored default follows the pane the user is working in, not whichever pane last changed its provider. |
| A pane does not take the provider-wide `bypassPermissions` choice. | Skipping approvals must be chosen per pane. |
| The stored layout is validated, and invalid data falls back silently to one empty pane. | A bad or old value never breaks the workspace, but it also never shows a warning. |
| The layout is saved 300 ms after the last change. | A change made just before the page closes may not be saved. |
| `isCompact` is measured, not saved. | A phone shows one pane whatever was saved. |

## Coupling

| If you change… | …also check |
| --- | --- |
| A reducer action or invariant in `paneLayout.ts` | `paneLayout.test.ts`, and `parsePaneLayout` in `paneLayoutStorage.ts`, which checks the same rules; every `dispatch` call in `SplitChatArea` and `ProjectWorkspaceRoute` |
| The storage key or the stored shape (`remotecli.splitLayout.v1`, `STORAGE_VERSION`) | `paneLayoutStorage.ts`, `paneLayoutStorage.test.ts`. A new shape needs a new key or a new version, or old saves are read as broken |
| `SplitFocusSync` (push or pull) | `splitChatArea.test.tsx`, the sidebar's `openSession` path, and the `/session/:sessionId` route that the push navigates to |
| `COMPACT_MIN_PANE_WIDTH` or the compact rule | `WorkspaceMain` (the switcher), `ProjectWorkspaceRoute` (`SplitPaneActionsContext`), `PaneChipBar`, `PaneFrame` (`hidden`) |
| `SplitPaneActionsContext` | `SessionOptions` (the "Open in new pane" item; `sessionOpenInPane.test.tsx`), the provider in `ProjectWorkspaceRoute` |
| `findLoadedSession`, `resolveSession` or `resolvedSessions` | `PaneSlot` resolution, the lookup effect in `SplitChatArea`, the not-found state, `resolveSession` in `useProjectsState` |
| `draftPaneId` or the draft key format (`project:<id>#<paneId>`) | `useChatComposerState` (`newChatDraftScope`), the draft clean-up in `SplitChatArea`. A new format orphans drafts saved under the old one |
| `isFocusedPane`, `paneId`, `onActivatePane` in `ChatInterface` | palette registration, the global Escape handler, `chatInterfaceMultiPane.test.tsx` |
| `visibleSessionIds` | `markSessionAttention` and `clearSessionAttention` in `useProjectsState` |
| `sessionRemoved` or `projectRemoved` | `onSessionRemoved` and `onProjectRemoved` calls in `useProjectsState`, the props in `ProjectWorkspaceRoute` |
| The realtime core (`realtimeIngestionCore.ts`) | Views and `usePendingPermissions` in `PaneFrame` and `PaneChipBar`; the realtime section of [02](./02-realtime-stream.md) |
| `useEditorSidebar.handleFileOpen` (the optional `project`) | `CodeEditorHeader` (`projectName`), `editorFileProject.test.tsx` |
| The `splitPanes.*` strings | every locale's `common.json` under `src/modules/i18n/locales/` |

Related: [the realtime stream](./02-realtime-stream.md) for the shared core and the permission rules, [the message store](./04-message-store-and-lazy-loading.md) for the per-session slots that every pane reads, and [the index](./README.md) for the rest of the set.
