import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { resolveClaudeCodeExecutablePath } from '@/shared/claude-cli-path.js';
import type { ProviderIdentity } from '@/shared/types.js';
import { readObjectRecord, readOptionalString } from '@/shared/utils.js';

const AUTH_STATUS_TIMEOUT_MS = 5_000;

/** The fields of `claude auth status --json` the identity needs. Credentials are never part of it. */
type ClaudeAuthStatusJson = {
  loggedIn?: boolean;
  authMethod?: string;
  apiProvider?: string;
  email?: string;
  orgName?: string;
  subscriptionType?: string;
  apiKeySource?: string;
};

const CLOUD_PROVIDERS = new Set(['bedrock', 'vertex', 'foundry', 'anthropicAws', 'mantle']);
const TEAM_PLANS = new Set(['team', 'enterprise']);

const unknownIdentity: ProviderIdentity = { provider: 'claude', kind: 'unknown', label: 'Unknown' };

const joinDetail = (...parts: Array<string | undefined>): string | undefined => {
  const detail = parts.filter(Boolean).join(' · ');
  return detail || undefined;
};

/**
 * Turns `claude auth status --json` plus the host of ANTHROPIC_BASE_URL into the
 * identity the UI shows. A personal login reports an auto-generated
 * "<email>'s Organization", so only team and enterprise plans use the org name.
 */
export function mapClaudeAuthStatus(status: ClaudeAuthStatusJson, baseUrlHost?: string): ProviderIdentity {
  const plan = readOptionalString(status.subscriptionType);
  const email = readOptionalString(status.email);

  if (status.apiProvider && CLOUD_PROVIDERS.has(status.apiProvider)) {
    return { provider: 'claude', kind: 'cloud', label: status.apiProvider };
  }

  switch (status.authMethod) {
    case 'claude.ai': {
      const org = readOptionalString(status.orgName);
      if (plan && TEAM_PLANS.has(plan) && org) {
        return { provider: 'claude', kind: 'team', label: org, plan, detail: joinDetail(email, plan) };
      }
      return { provider: 'claude', kind: 'personal', label: email ?? 'Claude login', plan, detail: plan };
    }
    case 'oauth_token':
      if (baseUrlHost) {
        return { provider: 'claude', kind: 'gateway', label: baseUrlHost, detail: 'ANTHROPIC_AUTH_TOKEN' };
      }
      return { provider: 'claude', kind: 'oauth-token', label: 'API token' };
    case 'api_key':
      return {
        provider: 'claude',
        kind: 'api-key',
        label: 'API key',
        detail: readOptionalString(status.apiKeySource),
      };
    default:
      return unknownIdentity;
  }
}

/** The host of a base URL, or undefined when it is not a URL. The path, port and credentials are dropped. */
export function hostOfBaseUrl(value: unknown): string | undefined {
  const text = readOptionalString(value);
  if (!text) {
    return undefined;
  }
  try {
    return new URL(text).hostname || undefined;
  } catch {
    return undefined;
  }
}

const readSettingsEnv = async (settingsPath: string): Promise<Record<string, unknown>> => {
  try {
    const settings = readObjectRecord(JSON.parse(await readFile(settingsPath, 'utf8')));
    return readObjectRecord(settings?.env) ?? {};
  } catch {
    return {};
  }
};

/**
 * ANTHROPIC_BASE_URL as Claude Code would see it for a project: the process env first,
 * then the settings files, most specific first. A value only the wrapper injects into
 * the child process is invisible here.
 */
export async function resolveBaseUrlHost(
  cwd: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const fromEnv = hostOfBaseUrl(env.ANTHROPIC_BASE_URL);
  if (fromEnv) {
    return fromEnv;
  }

  const settingsFiles = [
    ...(cwd ? [path.join(cwd, '.claude', 'settings.local.json'), path.join(cwd, '.claude', 'settings.json')] : []),
    path.join(os.homedir(), '.claude', 'settings.json'),
  ];
  for (const settingsPath of settingsFiles) {
    const host = hostOfBaseUrl((await readSettingsEnv(settingsPath)).ANTHROPIC_BASE_URL);
    if (host) {
      return host;
    }
  }
  return undefined;
}

type RunAuthStatus = (cwd: string | undefined) => Promise<ClaudeAuthStatusJson | null>;

/** Runs the same Claude binary the chats use, so a wrapper in front of it answers for the project folder. */
const runAuthStatus: RunAuthStatus = (cwd) =>
  new Promise((resolve) => {
    const executable = resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH) ?? 'claude';
    execFile(
      executable,
      ['auth', 'status', '--json'],
      { cwd, timeout: AUTH_STATUS_TIMEOUT_MS, windowsHide: true, env: process.env },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        try {
          resolve(readObjectRecord(JSON.parse(stdout)) as ClaudeAuthStatusJson | null);
        } catch {
          resolve(null);
        }
      },
    );
  });

type ClaudeIdentityDependencies = {
  runAuthStatus?: RunAuthStatus;
  resolveBaseUrlHost?: (cwd: string | undefined) => Promise<string | undefined>;
};

/** Resolves who the Claude CLI is signed in as for a project folder; any failure yields an `unknown` identity. */
export async function resolveClaudeIdentity(
  cwd: string | undefined,
  dependencies: ClaudeIdentityDependencies = {},
): Promise<ProviderIdentity> {
  const run = dependencies.runAuthStatus ?? runAuthStatus;
  const resolveHost = dependencies.resolveBaseUrlHost ?? ((folder: string | undefined) => resolveBaseUrlHost(folder));
  const status = await run(cwd);
  if (!status || status.loggedIn === false) {
    return unknownIdentity;
  }
  return mapClaudeAuthStatus(status, await resolveHost(cwd));
}
