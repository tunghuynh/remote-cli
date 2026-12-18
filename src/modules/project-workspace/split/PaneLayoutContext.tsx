import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
} from 'react';

import { getBootSkippedSessions } from '@/shared/openGuard';
import {
  paneLayoutReducer,
  type PaneLayoutAction,
  type PaneLayoutState,
} from '@/modules/project-workspace/split/paneLayout';
import { loadPaneLayout, savePaneLayout } from '@/modules/project-workspace/split/paneLayoutStorage';

export type PaneLayoutContextValue = {
  state: PaneLayoutState;
  dispatch: Dispatch<PaneLayoutAction>;
  /** True on a phone or when panes would be too narrow: one pane on screen at a time. Not saved. */
  isCompact: boolean;
  setCompact: (isCompact: boolean) => void;
};

const SAVE_DEBOUNCE_MS = 300;

/**
 * The saved layout, minus any conversation whose last open never finished (see
 * `openGuard`): restoring it would freeze the page again. A pane that held one
 * keeps its project and becomes a new chat.
 */
function loadPaneLayoutForBoot(): PaneLayoutState {
  let layout = loadPaneLayout();
  for (const sessionId of getBootSkippedSessions()) {
    layout = paneLayoutReducer(layout, { type: 'sessionRemoved', sessionId });
  }
  return layout;
}

const PaneLayoutContext = createContext<PaneLayoutContextValue | null>(null);

/**
 * Holds the split chat layout for the whole workspace route, so both the
 * sidebar and the main region can read it and dispatch to it.
 */
export function PaneLayoutProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(paneLayoutReducer, undefined, loadPaneLayoutForBoot);
  // Measured by the split chat area; the header and the sidebar read it to hide
  // controls that only make sense with panes side by side.
  const [isCompact, setCompact] = useState(false);
  const loadedStateRef = useRef(state);
  const pendingRef = useRef<PaneLayoutState | null>(null);

  // A layout that lost a conversation to the guard is saved at once, so the
  // next load does not bring it back.
  useEffect(() => {
    if (getBootSkippedSessions().size > 0) savePaneLayout(loadedStateRef.current);
  }, []);

  useEffect(() => {
    // Do not write back the state that was just loaded.
    if (state === loadedStateRef.current) return undefined;
    pendingRef.current = state;
    const timer = window.setTimeout(() => {
      pendingRef.current = null;
      savePaneLayout(state);
    }, SAVE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [state]);

  useEffect(
    () => () => {
      if (pendingRef.current) savePaneLayout(pendingRef.current);
    },
    [],
  );

  const value = useMemo(() => ({ state, dispatch, isCompact, setCompact }), [isCompact, state]);
  return <PaneLayoutContext.Provider value={value}>{children}</PaneLayoutContext.Provider>;
}

export function usePaneLayout(): PaneLayoutContextValue {
  const value = useContext(PaneLayoutContext);
  if (!value) throw new Error('usePaneLayout must be used inside PaneLayoutProvider');
  return value;
}

/** For components that also render without the provider (e.g. in isolated tests). */
export function useOptionalPaneLayout(): PaneLayoutContextValue | null {
  return useContext(PaneLayoutContext);
}
