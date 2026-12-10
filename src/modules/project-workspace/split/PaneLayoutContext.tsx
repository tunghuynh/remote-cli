import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  type Dispatch,
  type ReactNode,
} from 'react';

import {
  paneLayoutReducer,
  type PaneLayoutAction,
  type PaneLayoutState,
} from '@/modules/project-workspace/split/paneLayout';
import { loadPaneLayout, savePaneLayout } from '@/modules/project-workspace/split/paneLayoutStorage';

export type PaneLayoutContextValue = {
  state: PaneLayoutState;
  dispatch: Dispatch<PaneLayoutAction>;
};

const SAVE_DEBOUNCE_MS = 300;

const PaneLayoutContext = createContext<PaneLayoutContextValue | null>(null);

/**
 * Holds the split chat layout for the whole workspace route, so both the
 * sidebar and the main region can read it and dispatch to it.
 */
export function PaneLayoutProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(paneLayoutReducer, undefined, loadPaneLayout);
  const loadedStateRef = useRef(state);
  const pendingRef = useRef<PaneLayoutState | null>(null);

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

  const value = useMemo(() => ({ state, dispatch }), [state]);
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
