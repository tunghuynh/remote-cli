import { useProviderIdentity } from '@/modules/project-workspace/hooks/useProviderIdentity';
import type { LLMProvider, ProviderIdentityKind } from '@/shared/types';

const KIND_STYLES: Record<ProviderIdentityKind, string> = {
  team: 'border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300',
  personal: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  gateway: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  'api-key': 'border-violet-500/40 bg-violet-500/10 text-violet-700 dark:text-violet-300',
  'oauth-token': 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  cloud: 'border-indigo-500/40 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300',
  unknown: '',
};

/**
 * Rendered beside the project name in the workspace title: the organization, email or
 * proxy the provider uses for this folder, with the plan or token source as its tooltip.
 * Renders nothing while loading or when the account cannot be told.
 */
export default function ProviderIdentityBadge({
  provider,
  projectPath,
}: {
  provider: LLMProvider;
  projectPath: string | undefined;
}) {
  const identity = useProviderIdentity(provider, projectPath);
  if (!identity || identity.kind === 'unknown') {
    return null;
  }

  return (
    <span
      title={[identity.label, identity.detail].filter(Boolean).join(' · ')}
      data-identity-kind={identity.kind}
      className={`max-w-40 flex-shrink-0 truncate rounded-full border px-1.5 py-px text-[10px] font-medium leading-tight ${KIND_STYLES[identity.kind]}`}
    >
      {identity.label}
    </span>
  );
}
