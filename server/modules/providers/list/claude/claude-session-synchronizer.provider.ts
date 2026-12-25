import os from 'node:os';
import path from 'node:path';
import { readFile } from 'node:fs/promises';

import { sessionsDb } from '@/modules/database/index.js';
import {
  addDerivableName,
  createSessionTitles,
  isPlaceholderSessionName,
  needsSessionMessages,
  reconcileSessionName,
  type SessionTitles,
} from '@/modules/providers/shared/session-name.js';
import {
  buildLookupMap,
  extractFirstValidJsonlData,
  findFilesRecursivelyCreatedAfter,
  normalizeSessionName,
  readFileTimestamps,
  readOptionalString,
} from '@/shared/utils.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';

type ParsedSession = {
  sessionId: string;
  projectPath: string;
};

/** A tag or an interrupt notice at the start marks text the CLI wrote rather than text someone typed. */
const CLI_WRITTEN_TEXT = /^\s*(<[a-z][\w-]*[\s>]|\[Request interrupted)/;

/** A command with no arguments, such as `/model`: it operates the CLI and names no conversation. */
const BARE_COMMAND = /^\/\S+$/;

/** The text someone typed, from the content of a row, or undefined when the CLI wrote it itself. */
function readTypedPrompt(content: unknown): string | undefined {
  const texts: unknown[] = Array.isArray(content)
    ? content.map((block) => (block?.type === 'text' ? block.text : undefined))
    : [content];

  for (const text of texts) {
    if (typeof text !== 'string' || !text.trim()) {
      continue;
    }

    // A slash command is stored as tags around what was typed.
    const command = /<command-name>([^<]+)<\/command-name>/.exec(text)?.[1]?.trim();
    if (command) {
      const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
      return args ? `${command} ${args}` : command;
    }

    if (!CLI_WRITTEN_TEXT.test(text)) {
      return text;
    }
  }

  return undefined;
}

/**
 * Session indexer for Claude transcript artifacts.
 */
export class ClaudeSessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly provider = 'claude' as const;
  private readonly claudeHome = path.join(os.homedir(), '.claude');

  /**
   * Returns true when a JSONL file is a subagent transcript or tool result
   * rather than a top-level session.
   *
   * Claude stores subagent transcripts under a `subagents/` directory and
   * tool results under a `tool-results/` directory, e.g.
   * `~/.claude/projects/<encoded-cwd>/<session-id>/subagents/agent-<id>.jsonl`.
   * Those files repeat the parent session's `sessionId`, so indexing them as
   * standalone sessions overwrites the parent row's `jsonl_path` and corrupts
   * the main session record. The recursive scan in `synchronize()` reaches
   * them, so both entry points must skip them.
   */
  private isSubagentTranscript(filePath: string): boolean {
    const pathParts = path.normalize(filePath).split(path.sep);
    return pathParts.includes('subagents') || pathParts.includes('tool-results');
  }

  /**
   * Scans ~/.claude/projects and upserts discovered sessions into DB.
   */
  async synchronize(since?: Date): Promise<number> {
    const historyPrompts = await this.readHistoryPrompts();
    const files = await findFilesRecursivelyCreatedAfter(
      path.join(this.claudeHome, 'projects'),
      '.jsonl',
      since ?? null
    );

    let processed = 0;
    for (const filePath of files) {
      if (this.isSubagentTranscript(filePath)) {
        continue;
      }

      if (await this.indexSessionFile(filePath, historyPrompts)) {
        processed += 1;
      }
    }

    return processed;
  }

  /**
   * Parses and upserts one Claude session JSONL file.
   */
  async synchronizeFile(filePath: string): Promise<string | null> {
    if (!filePath.endsWith('.jsonl')) {
      return null;
    }
    if (this.isSubagentTranscript(filePath)) {
      return null;
    }

    return this.indexSessionFile(filePath, await this.readHistoryPrompts());
  }

  /**
   * Re-reads the name of one indexed session from its transcript.
   */
  async refreshSessionName(sessionId: string): Promise<void> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session?.jsonl_path || !session.provider_session_id) {
      return;
    }

    const historyPrompts = await this.readHistoryPrompts();
    const titles = await this.readSessionTitles(
      session.jsonl_path,
      session.provider_session_id,
      historyPrompts.get(session.provider_session_id),
      true
    );
    if (titles) {
      reconcileSessionName(sessionId, titles);
    }
  }

  /** The first prompt typed into each session of the Claude CLI. */
  private readHistoryPrompts(): Promise<Map<string, string>> {
    return buildLookupMap(path.join(this.claudeHome, 'history.jsonl'), 'sessionId', 'display');
  }

  /**
   * Upserts the row of one transcript, then names it from what the transcript says.
   */
  private async indexSessionFile(
    filePath: string,
    historyPrompts: Map<string, string>
  ): Promise<string | null> {
    const parsed = await this.processSessionFile(filePath);
    if (!parsed) {
      return null;
    }

    // App-created sessions are keyed by an app id, so disk-discovered provider
    // ids must be resolved through the provider-id mapping first.
    const existing = sessionsDb.getSessionByProviderSessionId(parsed.sessionId)
      ?? sessionsDb.getSessionById(parsed.sessionId);
    // A name the user chose is final, so there is nothing to read for it.
    const titles = existing?.name_source === 'user'
      ? null
      : await this.readSessionTitles(
        filePath,
        parsed.sessionId,
        historyPrompts.get(parsed.sessionId),
        needsSessionMessages(existing)
      );

    // createSession only names a row that has no name; renaming one is reconcileSessionName's job.
    const initialName = existing && !isPlaceholderSessionName(existing.custom_name)
      ? existing.custom_name ?? undefined
      : titles?.native ?? titles?.opening;
    const timestamps = await readFileTimestamps(filePath);
    const sessionId = sessionsDb.createSession(
      parsed.sessionId,
      this.provider,
      parsed.projectPath,
      normalizeSessionName(initialName, 'Untitled Claude Session'),
      timestamps.createdAt,
      timestamps.updatedAt,
      filePath
    );

    if (titles) {
      reconcileSessionName(sessionId, titles);
    }

    return sessionId;
  }

  /**
   * Extracts session metadata from one Claude JSONL session file.
   */
  private async processSessionFile(filePath: string): Promise<ParsedSession | null> {
    return extractFirstValidJsonlData(filePath, (rawData) => {
      const data = rawData as Record<string, unknown>;
      const sessionId = typeof data.sessionId === 'string' ? data.sessionId : undefined;
      const projectPath = typeof data.cwd === 'string' ? data.cwd : undefined;

      if (!sessionId || !projectPath) {
        return null;
      }

      return {
        sessionId,
        projectPath,
      };
    });
  }

  /**
   * Reads what one transcript says about its session's name.
   *
   * Claude's own title is the `custom-title` of a manual `/rename`, else the
   * `ai-title` it generates; the last row of each counts. The two are written
   * side by side, so taking whichever comes last would lose the rename.
   *
   * A transcript runs to many megabytes and is re-read as it grows, so without
   * `withMessages` only its title rows are parsed. Returns null on a missing or
   * unreadable file so sync can continue.
   */
  private async readSessionTitles(
    filePath: string,
    sessionId: string,
    historyPrompt: string | undefined,
    withMessages: boolean
  ): Promise<SessionTitles | null> {
    let content: string;
    try {
      content = await readFile(filePath, 'utf8');
    } catch {
      return null;
    }

    const titles = createSessionTitles();
    const markers = withMessages
      ? ['-title"', '"user"', '"last-prompt"', '"queue-operation"']
      : ['-title"'];
    let customTitle: string | undefined;
    let aiTitle: string | undefined;
    let firstPrompt: string | undefined;
    let firstCommand: string | undefined;
    // A session driven by the SDK records the first message as queued, in the
    // words typed, before the `user` row that spells a command out differently.
    const readMessage = (content: unknown) => {
      const prompt = readTypedPrompt(content);
      if (!prompt) {
        return;
      }

      if (BARE_COMMAND.test(prompt.trim())) {
        firstCommand ??= prompt;
      } else if (!firstPrompt) {
        firstPrompt = prompt;
        addDerivableName(titles.openingNames, prompt);
        return;
      }
      addDerivableName(titles.otherNames, prompt);
    };

    for (const line of content.split('\n')) {
      if (!markers.some((marker) => line.includes(marker))) {
        continue;
      }

      let data: Record<string, unknown>;
      try {
        data = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      const isOwnRow = data.sessionId === sessionId;
      if (data.type === 'custom-title' && isOwnRow) {
        customTitle = readOptionalString(data.customTitle) ?? customTitle;
        addDerivableName(titles.otherNames, data.customTitle);
      } else if (data.type === 'ai-title' && isOwnRow) {
        aiTitle = readOptionalString(data.aiTitle) ?? aiTitle;
        addDerivableName(titles.otherNames, data.aiTitle);
      } else if (data.type === 'last-prompt' && isOwnRow) {
        addDerivableName(titles.otherNames, data.lastPrompt);
      } else if (data.type === 'queue-operation' && isOwnRow) {
        readMessage(data.content);
      } else if (data.type === 'user' && !data.isSidechain && !data.isMeta && !data.isCompactSummary) {
        readMessage((data.message as { content?: unknown } | undefined)?.content);
      }
    }

    // The history log holds only what was typed into the terminal, which for a
    // resumed conversation is not its start: it fills in when the transcript cannot.
    addDerivableName(titles.openingNames, historyPrompt);
    titles.native = customTitle ?? aiTitle;
    titles.opening = firstPrompt ?? historyPrompt ?? firstCommand;
    return titles;
  }
}
