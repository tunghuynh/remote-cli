import { resolveClaudeIdentity } from '@/modules/providers/list/claude/claude-identity.provider.js';
import type { LLMProvider, ProviderIdentity } from '@/shared/types.js';

const CACHE_TTL_MS = 60_000;

type Resolver = (cwd: string | undefined) => Promise<ProviderIdentity>;

type ProviderIdentityServiceOptions = {
  resolvers?: Partial<Record<LLMProvider, Resolver>>;
  now?: () => number;
};

/**
 * Which account or proxy a provider uses for a project folder, cached per provider
 * and folder so the status popup and the title badge answer at once. Providers
 * without a resolver report `unknown`.
 */
export class ProviderIdentityService {
  private readonly resolvers: Partial<Record<LLMProvider, Resolver>>;
  private readonly now: () => number;
  private readonly cache = new Map<string, { expiresAt: number; identity: Promise<ProviderIdentity> }>();

  constructor(options: ProviderIdentityServiceOptions = {}) {
    this.resolvers = options.resolvers ?? { claude: (cwd) => resolveClaudeIdentity(cwd) };
    this.now = options.now ?? Date.now;
  }

  getIdentity(provider: LLMProvider, cwd: string | undefined): Promise<ProviderIdentity> {
    const key = `${provider}:${cwd ?? ''}`;
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > this.now()) {
      return cached.identity;
    }

    const resolver = this.resolvers[provider];
    const identity = resolver
      ? resolver(cwd).catch((): ProviderIdentity => ({ provider, kind: 'unknown', label: 'Unknown' }))
      : Promise.resolve<ProviderIdentity>({ provider, kind: 'unknown', label: 'Unknown' });
    this.cache.set(key, { expiresAt: this.now() + CACHE_TTL_MS, identity });
    return identity;
  }
}

export const providerIdentityService = new ProviderIdentityService();
