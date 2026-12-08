import { useProviderIdentity } from '@/modules/project-workspace/hooks/useProviderIdentity';
import type { LLMProvider, ProviderIdentity, ProviderIdentityKind } from '@/shared/types';

const KIND_STYLES: Record<ProviderIdentityKind, string> = {
  team: 'border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300',
  personal: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  gateway: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  'api-key': 'border-violet-500/40 bg-violet-500/10 text-violet-700 dark:text-violet-300',
  'oauth-token': 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  cloud: 'border-indigo-500/40 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300',
  unknown: '',
};

/** "tung@example.com" → "tung": the plan chip and the tooltip carry the rest, and the title has little room. */
export const shortIdentityLabel = (label: string): string => {
  const at = label.indexOf('@');
  return at > 0 ? label.slice(0, at) : label;
};

/**
 * The plan of an account login. Servers that predate the `plan` field still put it last in `detail`
 * ("max", or "email · team"), so read it from there rather than show no plan against them.
 */
const planOf = (identity: ProviderIdentity): string | undefined => {
  if (identity.plan) return identity.plan;
  if (identity.kind !== 'personal' && identity.kind !== 'team') return undefined;
  const last = identity.detail?.split(' · ').pop()?.trim();
  return last && /^[a-z]+$/i.test(last) ? last : undefined;
};

const planLabel = (plan: string): string => plan.charAt(0).toUpperCase() + plan.slice(1).toLowerCase();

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

  const plan = planOf(identity);

  return (
    <span
      title={[identity.label, identity.detail].filter(Boolean).join(' · ')}
      data-identity-kind={identity.kind}
      className={`flex min-w-0 max-w-40 items-center gap-1 rounded-full border px-1.5 py-px text-[10px] font-medium leading-tight ${KIND_STYLES[identity.kind]}`}
    >
      {plan && <span className="flex-shrink-0 font-semibold">{planLabel(plan)}</span>}
      {plan && <span aria-hidden="true" className="flex-shrink-0 opacity-50">·</span>}
      <span className="min-w-0 truncate">{shortIdentityLabel(identity.label)}</span>
    </span>
  );
}
