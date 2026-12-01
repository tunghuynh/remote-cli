import { useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { LLMProvider, ProviderIdentity } from '@/shared/types';

const cache = new Map<string, ProviderIdentity>();

/**
 * Which account or proxy the provider uses for a project folder. Null until the
 * server answers and when it cannot tell, so callers simply render nothing.
 * Answers are remembered per provider and folder for the page's lifetime; the
 * server keeps its own short cache, so a re-signed-in account shows after a reload.
 */
export function useProviderIdentity(provider: LLMProvider | undefined, projectPath: string | undefined) {
  const key = provider && projectPath ? `${provider}:${projectPath}` : null;
  const [identity, setIdentity] = useState<ProviderIdentity | null>(key ? cache.get(key) ?? null : null);

  useEffect(() => {
    if (!key || !provider || !projectPath) {
      setIdentity(null);
      return undefined;
    }
    const cached = cache.get(key);
    if (cached) {
      setIdentity(cached);
      return undefined;
    }

    let active = true;
    setIdentity(null);
    api.providers
      .identity(provider, projectPath)
      .then((response) => readApiJson<{ data: ProviderIdentity }>(response))
      .then((payload) => {
        cache.set(key, payload.data);
        if (active) {
          setIdentity(payload.data);
        }
      })
      .catch(() => {
        // No badge is better than a wrong one.
      });
    return () => {
      active = false;
    };
  }, [key, provider, projectPath]);

  return identity;
}
