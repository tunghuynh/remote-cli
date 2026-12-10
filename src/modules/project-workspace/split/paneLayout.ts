/**
 * Pure model of the split chat layout. It knows only ids: turning a pane's
 * `{ projectId, sessionId }` into a Project and a session happens in the view.
 *
 * Invariants kept by every action:
 * - the pane count matches the preset (1 / 2 / 3 / 4);
 * - a non-null `sessionId` appears in at most one pane;
 * - `focusedPaneId` names an existing pane;
 * - `colSizes` has one entry per column, sums to 1, and each entry is at least
 *   `MIN_COL_FRACTION`. In 2x2 both rows share the two column sizes.
 */

export type PanePreset = 'single' | 'cols2' | 'cols3' | 'grid2x2';

export type Pane = {
  id: string;
  /** null = an empty pane. */
  projectId: string | null;
  /** null with a project = a new chat in that project. */
  sessionId: string | null;
};

export type PaneLayoutState = {
  preset: PanePreset;
  panes: Pane[];
  focusedPaneId: string;
  colSizes: number[];
};

export type PaneLayoutAction =
  | { type: 'setPreset'; preset: PanePreset }
  | { type: 'focusPane'; paneId: string }
  | { type: 'closePane'; paneId: string }
  /** Show a session: focus the pane that already holds it, or fill the focused pane. */
  | { type: 'openSession'; projectId: string; sessionId: string }
  /**
   * "Open in new pane": focus the pane that already holds the session, else
   * fill an empty pane of a split, else add a pane (up to four), else replace
   * the focused one. The single layout always grows, so the result is on screen.
   */
  | { type: 'openInNewPane'; projectId: string; sessionId: string }
  /** The empty pane's "New chat in <project>": the pane becomes a new chat and is focused. */
  | { type: 'startNewChat'; paneId: string; projectId: string }
  /** A session was established or forked inside a pane. */
  | { type: 'sessionReplaced'; paneId: string; sessionId: string }
  | { type: 'sessionRemoved'; sessionId: string }
  | { type: 'projectRemoved'; projectId: string }
  /** The URL went to `/` (e.g. sidebar "New chat"): the focused pane becomes a new chat. */
  | { type: 'selectionCleared'; projectId: string | null }
  | { type: 'setColSizes'; colSizes: number[] };

export const PANE_PRESETS: readonly PanePreset[] = ['single', 'cols2', 'cols3', 'grid2x2'];

export const MIN_COL_FRACTION = 0.15;

const PANE_COUNT: Record<PanePreset, number> = { single: 1, cols2: 2, cols3: 3, grid2x2: 4 };
const COLUMN_COUNT: Record<PanePreset, number> = { single: 1, cols2: 2, cols3: 3, grid2x2: 2 };

export function paneCountForPreset(preset: PanePreset): number {
  return PANE_COUNT[preset];
}

export function columnCountForPreset(preset: PanePreset): number {
  return COLUMN_COUNT[preset];
}

function presetForPaneCount(count: number): PanePreset {
  if (count >= 4) return 'grid2x2';
  if (count === 3) return 'cols3';
  if (count === 2) return 'cols2';
  return 'single';
}

function equalColumns(count: number): number[] {
  return Array.from({ length: count }, () => 1 / count);
}

/** Returns `count` fractions that sum to 1, each at least MIN_COL_FRACTION. Bad input → equal columns. */
export function normalizeColSizes(sizes: readonly unknown[] | null | undefined, count: number): number[] {
  if (count <= 1) return [1];
  if (!Array.isArray(sizes) || sizes.length !== count) return equalColumns(count);
  if (!sizes.every((size) => typeof size === 'number' && Number.isFinite(size) && size >= 0)) {
    return equalColumns(count);
  }
  const total = (sizes as number[]).reduce((sum, size) => sum + size, 0);
  if (!Number.isFinite(total) || total <= 0) return equalColumns(count);

  const minimum = Math.min(MIN_COL_FRACTION, 1 / count);
  const fractions = (sizes as number[]).map((size) => size / total);
  // Lift columns below the minimum and take the difference from the others, in proportion.
  const lifted = fractions.map((fraction) => Math.max(fraction, minimum));
  const excess = lifted.reduce((sum, fraction) => sum + fraction, 0) - 1;
  if (excess <= 1e-12) return fractions;
  const reducible = lifted.reduce((sum, fraction) => sum + (fraction - minimum), 0);
  return lifted.map((fraction) => fraction - (fraction - minimum) * (excess / reducible));
}

/**
 * Moves the boundary between two neighbouring columns to `boundary` (a
 * fraction of the container width) and keeps every other column as it was.
 */
export function moveColumnBoundary(colSizes: readonly number[], index: number, boundary: number): number[] {
  const left = colSizes[index];
  const right = colSizes[index + 1];
  if (left === undefined || right === undefined) return [...colSizes];
  const start = colSizes.slice(0, index).reduce((sum, size) => sum + size, 0);
  const pair = left + right;
  const minimum = Math.min(MIN_COL_FRACTION, pair / 2);
  const nextLeft = Math.min(Math.max(boundary - start, minimum), pair - minimum);
  const next = [...colSizes];
  next[index] = nextLeft;
  next[index + 1] = pair - nextLeft;
  return next;
}

function nextPaneId(panes: readonly Pane[]): string {
  const used = new Set(panes.map((pane) => pane.id));
  for (let n = 1; ; n += 1) {
    const id = `pane-${n}`;
    if (!used.has(id)) return id;
  }
}

export function createDefaultPaneLayout(): PaneLayoutState {
  return {
    preset: 'single',
    panes: [{ id: 'pane-1', projectId: null, sessionId: null }],
    focusedPaneId: 'pane-1',
    colSizes: [1],
  };
}

function resizePanes(panes: readonly Pane[], focusedPaneId: string, count: number): Pane[] {
  const next = [...panes];
  while (next.length < count) {
    next.push({ id: nextPaneId(next), projectId: null, sessionId: null });
  }
  while (next.length > count) {
    // Drop the last pane that is not the focused one.
    const dropIndex = next.length - 1 - [...next].reverse().findIndex((pane) => pane.id !== focusedPaneId);
    next.splice(dropIndex, 1);
  }
  return next;
}

function updatePanes(state: PaneLayoutState, update: (pane: Pane) => Pane): PaneLayoutState {
  let changed = false;
  const panes = state.panes.map((pane) => {
    const next = update(pane);
    if (next !== pane) changed = true;
    return next;
  });
  return changed ? { ...state, panes } : state;
}

export function paneLayoutReducer(state: PaneLayoutState, action: PaneLayoutAction): PaneLayoutState {
  switch (action.type) {
    case 'setPreset': {
      if (action.preset === state.preset) return state;
      return {
        ...state,
        preset: action.preset,
        panes: resizePanes(state.panes, state.focusedPaneId, PANE_COUNT[action.preset]),
        colSizes: equalColumns(COLUMN_COUNT[action.preset]),
      };
    }

    case 'focusPane': {
      if (action.paneId === state.focusedPaneId) return state;
      if (!state.panes.some((pane) => pane.id === action.paneId)) return state;
      return { ...state, focusedPaneId: action.paneId };
    }

    case 'closePane': {
      const index = state.panes.findIndex((pane) => pane.id === action.paneId);
      if (index < 0) return state;
      if (state.panes.length === 1) {
        const only = state.panes[0]!;
        return {
          preset: 'single',
          panes: [{ ...only, sessionId: null }],
          focusedPaneId: only.id,
          colSizes: [1],
        };
      }
      const panes = state.panes.filter((pane) => pane.id !== action.paneId);
      const focusedPaneId =
        state.focusedPaneId === action.paneId
          ? (panes[index] ?? panes[index - 1])!.id
          : state.focusedPaneId;
      const preset = presetForPaneCount(panes.length);
      return {
        preset,
        panes,
        focusedPaneId,
        colSizes:
          preset === state.preset ? state.colSizes : equalColumns(COLUMN_COUNT[preset]),
      };
    }

    case 'openSession': {
      const holder = state.panes.find((pane) => pane.sessionId === action.sessionId);
      if (holder) {
        return holder.id === state.focusedPaneId ? state : { ...state, focusedPaneId: holder.id };
      }
      return updatePanes(state, (pane) =>
        pane.id === state.focusedPaneId
          ? { ...pane, projectId: action.projectId, sessionId: action.sessionId }
          : pane,
      );
    }

    case 'openInNewPane': {
      const holder = state.panes.find((pane) => pane.sessionId === action.sessionId);
      if (holder) {
        return holder.id === state.focusedPaneId ? state : { ...state, focusedPaneId: holder.id };
      }
      const fill = (target: PaneLayoutState, paneId: string): PaneLayoutState => ({
        ...target,
        focusedPaneId: paneId,
        panes: target.panes.map((pane) =>
          pane.id === paneId ? { ...pane, projectId: action.projectId, sessionId: action.sessionId } : pane,
        ),
      });
      const empty = state.preset === 'single' ? undefined : state.panes.find((pane) => pane.projectId === null);
      if (empty) return fill(state, empty.id);
      if (state.panes.length < PANE_COUNT.grid2x2) {
        const grown = paneLayoutReducer(state, { type: 'setPreset', preset: presetForPaneCount(state.panes.length + 1) });
        return fill(grown, grown.panes[grown.panes.length - 1]!.id);
      }
      return fill(state, state.focusedPaneId);
    }

    case 'startNewChat': {
      if (!state.panes.some((pane) => pane.id === action.paneId)) return state;
      return {
        ...state,
        focusedPaneId: action.paneId,
        panes: state.panes.map((pane) =>
          pane.id === action.paneId ? { ...pane, projectId: action.projectId, sessionId: null } : pane,
        ),
      };
    }

    case 'sessionReplaced': {
      const target = state.panes.find((pane) => pane.id === action.paneId);
      // A session always belongs to a project: a pane emptied in the meantime
      // (its project was removed) ignores a late "session established".
      if (!target || target.projectId === null || target.sessionId === action.sessionId) return state;
      return updatePanes(state, (pane) => {
        if (pane.id === action.paneId) return { ...pane, sessionId: action.sessionId };
        if (pane.sessionId === action.sessionId) return { ...pane, sessionId: null };
        return pane;
      });
    }

    case 'sessionRemoved':
      return updatePanes(state, (pane) =>
        pane.sessionId === action.sessionId ? { ...pane, sessionId: null } : pane,
      );

    case 'projectRemoved':
      return updatePanes(state, (pane) =>
        pane.projectId === action.projectId ? { ...pane, projectId: null, sessionId: null } : pane,
      );

    case 'selectionCleared':
      return updatePanes(state, (pane) =>
        pane.id === state.focusedPaneId &&
        (pane.projectId !== action.projectId || pane.sessionId !== null)
          ? { ...pane, projectId: action.projectId, sessionId: null }
          : pane,
      );

    case 'setColSizes': {
      const colSizes = normalizeColSizes(action.colSizes, COLUMN_COUNT[state.preset]);
      const unchanged = colSizes.every((size, index) => Math.abs(size - (state.colSizes[index] ?? -1)) < 1e-9);
      return unchanged ? state : { ...state, colSizes };
    }

    default:
      return state;
  }
}

export function selectFocusedPane(state: PaneLayoutState): Pane {
  return state.panes.find((pane) => pane.id === state.focusedPaneId) ?? state.panes[0]!;
}

export function selectPaneSessionIds(state: PaneLayoutState): Set<string> {
  const ids = new Set<string>();
  for (const pane of state.panes) {
    if (pane.sessionId) ids.add(pane.sessionId);
  }
  return ids;
}
