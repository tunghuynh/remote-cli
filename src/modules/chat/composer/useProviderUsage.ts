import { useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { LLMProvider, ProviderUsageSnapshot } from '@/shared/types';

/**
 * The rate-limit windows the provider last reported for a project folder, or null when it reported
 * none (no session ran there yet, or the account has no such limits). Asked again whenever
 * `refreshKey` changes: the composer passes the token count, which moves after every turn, the
 * moment the provider's report can have changed.
 */
export function useProviderUsage(
  provider: LLMProvider | undefined,
  projectPath: string | undefined,
  refreshKey: unknown,
): ProviderUsageSnapshot | null {
  const [usage, setUsage] = useState<ProviderUsageSnapshot | null>(null);

  useEffect(() => {
    if (!provider || !projectPath) {
      return undefined;
    }

    let active = true;
    api.providers
      .usage(provider, projectPath)
      .then((response) => readApiJson<{ data: ProviderUsageSnapshot | null }>(response))
      .then((payload) => {
        if (active) {
          setUsage(payload.data);
        }
      })
      .catch(() => {
        // No bar is better than a wrong one.
      });
    return () => {
      active = false;
    };
  }, [provider, projectPath, refreshKey]);

  return provider && projectPath ? usage : null;
}
