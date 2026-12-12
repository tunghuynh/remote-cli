import { createContext, useContext } from 'react';

/** What the split chat workspace lets other modules do with its panes. */
type SplitPaneActions = {
  /** Shows the session in another pane (see the layout's "openInNewPane"). */
  openInNewPane: (projectId: string, sessionId: string) => void;
};

/**
 * Provided by the project-workspace module while panes can be split (not in
 * compact mode); read by the sidebar's session menu. A shared context because
 * the sidebar cannot import the workspace module, which renders it (so it
 * lives in shared although the workspace owns it).
 */
export const SplitPaneActionsContext = createContext<SplitPaneActions | null>(null);

/** The split pane actions, or null where panes cannot be split right now. */
export function useSplitPaneActions(): SplitPaneActions | null {
  return useContext(SplitPaneActionsContext);
}
