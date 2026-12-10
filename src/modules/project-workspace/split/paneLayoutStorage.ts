import {
  columnCountForPreset,
  createDefaultPaneLayout,
  normalizeColSizes,
  PANE_PRESETS,
  paneCountForPreset,
  type Pane,
  type PaneLayoutState,
  type PanePreset,
} from '@/modules/project-workspace/split/paneLayout';

/** Saved per device: the layout is not synced across devices. */
export const PANE_LAYOUT_STORAGE_KEY = 'remotecli.splitLayout.v1';

const STORAGE_VERSION = 1;
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,200}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function isNullableId(value: unknown): value is string | null {
  return value === null || isId(value);
}

function parsePane(value: unknown): Pane | null {
  if (!isRecord(value)) return null;
  const { id, projectId, sessionId } = value;
  if (!isId(id) || !isNullableId(projectId) || !isNullableId(sessionId)) return null;
  if (sessionId !== null && projectId === null) return null;
  return { id, projectId, sessionId };
}

/** Validates stored data. Anything invalid gives the default single-pane layout. */
export function parsePaneLayout(value: unknown): PaneLayoutState {
  const fallback = createDefaultPaneLayout();
  if (!isRecord(value) || value.version !== STORAGE_VERSION) return fallback;

  const preset = value.preset as PanePreset;
  if (!PANE_PRESETS.includes(preset)) return fallback;

  if (!Array.isArray(value.panes) || value.panes.length !== paneCountForPreset(preset)) return fallback;
  const panes: Pane[] = [];
  for (const raw of value.panes) {
    const pane = parsePane(raw);
    if (!pane) return fallback;
    panes.push(pane);
  }

  if (new Set(panes.map((pane) => pane.id)).size !== panes.length) return fallback;
  const sessionIds = panes.flatMap((pane) => (pane.sessionId ? [pane.sessionId] : []));
  if (new Set(sessionIds).size !== sessionIds.length) return fallback;

  const focusedPaneId = value.focusedPaneId;
  if (typeof focusedPaneId !== 'string' || !panes.some((pane) => pane.id === focusedPaneId)) return fallback;

  const colSizes = normalizeColSizes(
    Array.isArray(value.colSizes) ? value.colSizes : null,
    columnCountForPreset(preset),
  );

  return { preset, panes, focusedPaneId, colSizes };
}

export function loadPaneLayout(): PaneLayoutState {
  try {
    const raw = window.localStorage.getItem(PANE_LAYOUT_STORAGE_KEY);
    if (!raw) return createDefaultPaneLayout();
    return parsePaneLayout(JSON.parse(raw));
  } catch {
    return createDefaultPaneLayout();
  }
}

export function savePaneLayout(state: PaneLayoutState): void {
  try {
    window.localStorage.setItem(
      PANE_LAYOUT_STORAGE_KEY,
      JSON.stringify({ version: STORAGE_VERSION, ...state }),
    );
  } catch {
    // Storage unavailable (private mode, quota): the layout just is not remembered.
  }
}
