# Split chat panes: 2 to 4 chats side by side

**Date**: 2026-12-11
**Severity**: High
**Component**: project-workspace (split panes), chat realtime ingestion
**Status**: Ongoing. Code committed locally on `feat/split-chat-panes`, not pushed, manual checklist not run

## What Happened

The workspace can now show 2, 3 or 4 chats at once (2 columns, 3 columns, or a 2x2 grid), and the panes can belong to different projects. A session menu item, "Open in new pane", fills an empty pane or adds one (up to four). On a phone, or when a pane would be narrower than 380px, the split collapses to the focused pane with a chip bar to switch or close the others. Six commits on `feat/split-chat-panes`, from 28809ee to b7432f0, on top of 7fe7807 (v1.3.5).

## The Brutal Truth

The first version of this was never going to work with the existing design. Every chat view subscribed to the socket and wrote every frame into the shared store, so two panes meant duplicate rows, mixed stream text and two sounds per completion. Fixing that took a rewrite of the realtime path, and it touched code that every single-chat user depends on. The review kept finding bugs that the tests had not caught, and several came from trusting a library callback's identity. I am glad the review caught them, and I am annoyed that the first draft had them.

The manual checklist has not been run. The live app is the production service, it needs the owner's login, and the steps send real agent messages. So "green" here means the unit and component tests pass, not that the feature works in the real app.

## Technical Details

- Gates: `npm run typecheck` clean. `npm run test:client`: 280 files, 2293 tests passing. `npm run build:client` built.
- Server `npm test`: 3326 pass, 14 skipped, 1 fail. The failure is `fake relay passes the relay conformance scenarios`, an environment guard: `relay/` dev deps are not installed in this worktree. No file under `server/` changed.

## Architecture

One `RealtimeIngestionCore` is mounted by `WorkspaceMain`. It writes the store once per frame, keeps stream buffers keyed by session id, plays sounds once, and keeps pending permission prompts per session. Each `ChatInterface` subscribes only to its own session. The old per-instance buffer was also the cause of a single-pane bug: background stream deltas landed in the buffer of whichever session the view showed.

Each pane owns `{projectId, sessionId}`. The focused pane is the only one that pushes the URL, and the URL and global selection only pull focus back through `SplitFocusSync`. The layout is a pure reducer, saved per device under `remotecli.splitLayout.v1`.

## Bugs the Review Caught

- **URL push undid outside navigation.** React Router's `navigate` changes identity on every location change, so the push effect re-ran and reverted a sidebar click or deep link. Fix: `navigate` is held in a ref, not in the effect dependencies.
- **Closing the focused pane showed the closed session in the survivor.** The global selection still pointed at it for one render. Fix: a split-to-single handoff decided during render (`handoffFrom`), with the survivor resolved from its own pane until the URL catches up.
- **"Open in new pane" could strand a phone inside a split, or do nothing from the home screen.** Fix: `SplitPaneActionsContext` is provided only when the workspace is neither compact nor on a phone, so the menu item appears only where a split can be made.
- **Drafts jumped between panes.** Two new chats in one project shared a draft key. Fix: a pane-scoped key (`project:<id>#<paneId>`), with the first pane keeping the plain draft so existing drafts survive. A closed pane clears its scoped draft.

## Lessons Learned

- Do not put a shared realtime listener inside a view. Every extra mount multiplies writes, and the bugs look like data corruption, not like a duplicate listener.
- Never use router `navigate` (or any callback) as an effect dependency when the effect itself calls it. Read it through a ref.
- A render-time derived value beats an effect when the wrong value is visible for even one frame.
- Keep the "fully green" claim scoped. Unit tests on a fake socket do not prove the production app.

## Still Open

- The real-app manual checklist: 3 panes across 2 projects with 2 streaming, permission approval in an unfocused pane, cross-project file links, Escape scope, reload restore, deletion, and mobile. Owner: the developer with the login. Run before any release.
- Known gaps (documented in `docs/architecture/09-split-chat-panes.md`): a session deleted from another client stays in its pane, and switching 1 to 2 panes may refetch a transcript once.
- No push, no release, no container or service deploy. Next: push the branch after the manual run, then decide on the release.
