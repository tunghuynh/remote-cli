import type { LLMProvider, Project, ProjectSession } from '@/shared/types';

const DEFAULT_PROVIDER: LLMProvider = 'claude';

/** The provider a session row runs on; rows from older servers may carry none. */
function getSessionProvider(session: ProjectSession): LLMProvider {
  const provider = session.__provider ?? session.provider;
  return typeof provider === 'string' && provider.trim()
    ? provider as LLMProvider
    : DEFAULT_PROVIDER;
}

/** A copy of the session with `__provider` always set. */
export function normalizeSessionProvider(session: ProjectSession): ProjectSession {
  return { ...session, __provider: getSessionProvider(session) };
}

/**
 * A session of the loaded project pages, shaped like a selected session
 * (provider and owning project stamped). Only the named project is searched.
 * Used by the projects state and by the split chat area to resolve a pane
 * without a request.
 */
export function findLoadedSession(
  projects: readonly Project[],
  projectId: string,
  sessionId: string,
): ProjectSession | null {
  const project = projects.find((candidate) => candidate.projectId === projectId);
  const match = project?.sessions?.find((session) => session.id === sessionId);
  return match ? { ...normalizeSessionProvider(match), __projectId: projectId } : null;
}
