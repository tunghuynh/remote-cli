import os from 'node:os';
import path from 'node:path';
import { readFile } from 'node:fs/promises';

import { sessionsDb } from '@/modules/database/index.js';
import { isVisibleCodexUserMessage } from '@/modules/providers/list/codex/codex-sessions.provider.js';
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
} from '@/shared/utils.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';

type ParsedSession = {
  sessionId: string;
  projectPath: string;
};

/**
 * Session indexer for Codex transcript artifacts.
 */
export class CodexSessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly provider = 'codex' as const;
  private readonly codexHome = path.join(os.homedir(), '.codex');

  /**
   * Scans ~/.codex/sessions and upserts discovered sessions into DB.
   */
  async synchronize(since?: Date): Promise<number> {
    const threadNames = await this.readThreadNames();
    const files = await findFilesRecursivelyCreatedAfter(
      path.join(this.codexHome, 'sessions'),
      '.jsonl',
      since ?? null
    );

    let processed = 0;
    for (const filePath of files) {
      if (await this.indexSessionFile(filePath, threadNames)) {
        processed += 1;
      }
    }

    this.applyThreadNames(threadNames);
    return processed;
  }

  /**
   * Parses and upserts one Codex session JSONL file.
   */
  async synchronizeFile(filePath: string): Promise<string | null> {
    if (!filePath.endsWith('.jsonl')) {
      return null;
    }

    return this.indexSessionFile(filePath, await this.readThreadNames());
  }

  /**
   * Re-reads the name of one indexed session from the Codex artifacts.
   */
  async refreshSessionName(sessionId: string): Promise<void> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session?.jsonl_path || !session.provider_session_id) {
      return;
    }

    const threadNames = await this.readThreadNames();
    const titles = await this.readSessionTitles(
      session.jsonl_path,
      session.provider_session_id,
      threadNames.get(session.provider_session_id),
      true
    );
    if (titles) {
      reconcileSessionName(sessionId, titles);
    }
  }

  private get threadIndexPath(): string {
    return path.join(this.codexHome, 'session_index.jsonl');
  }

  /** The current name of each named thread. A rename appends a row, so the last one counts. */
  private readThreadNames(): Promise<Map<string, string>> {
    return buildLookupMap(this.threadIndexPath, 'id', 'thread_name', 'last');
  }

  /** A rename only appends to the index, so threads indexed earlier pick it up here. */
  private applyThreadNames(threadNames: Map<string, string>): void {
    for (const [threadId, threadName] of threadNames) {
      const session = sessionsDb.getSessionByProviderSessionId(threadId);
      // Rows not classified yet keep their name until their transcript is read.
      if (session?.provider !== this.provider || session.name_source !== 'auto') {
        continue;
      }

      const name = normalizeSessionName(threadName, 'Untitled Codex Session');
      if (name !== session.custom_name) {
        sessionsDb.setDerivedSessionName(session.session_id, name);
      }
    }
  }

  /**
   * Upserts the row of one rollout, then names it from what Codex says.
   */
  private async indexSessionFile(
    filePath: string,
    threadNames: Map<string, string>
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
        threadNames.get(parsed.sessionId),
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
      normalizeSessionName(initialName, 'Untitled Codex Session'),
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
   * Extracts session metadata from one Codex JSONL session file.
   */
  private async processSessionFile(filePath: string): Promise<ParsedSession | null> {
    const parsed = await extractFirstValidJsonlData(filePath, (rawData) => {
      const data = rawData as Record<string, unknown>;
      const payload = data.payload as Record<string, unknown> | undefined;
      const sessionId = typeof payload?.id === 'string' ? payload.id : undefined;
      const projectPath = typeof payload?.cwd === 'string' ? payload.cwd : undefined;

      if (!sessionId || !projectPath) {
        return null;
      }

      return {
        sessionId,
        projectPath,
        isSubagent: payload ? this.isSubagentSessionMeta(payload) : false,
      };
    });

    if (!parsed || parsed.isSubagent) {
      return null;
    }

    // A thread a session was edited off is left on disk on purpose, but it is
    // nobody's conversation any more. Re-indexing it would add a sidebar entry
    // for the version the user edited away from — and for a session that was
    // itself discovered from disk, whose app id is its original thread id, it
    // would hand the row back to that thread.
    if (sessionsDb.isProviderSessionSuperseded(parsed.sessionId, this.provider)) {
      return null;
    }

    return parsed;
  }

  /**
   * Returns true when a session_meta payload belongs to a Codex sub-agent
   * thread (Codex >=0.144 collaboration spawn_agent, review, compact, etc.).
   * Sub-agent rollouts live in the same sessions tree as user sessions, so
   * they must be skipped here to stay out of the sidebar — the Codex
   * equivalent of the Claude synchronizer's subagent transcript skip.
   * Top-level sessions carry thread_source "user" and a string source
   * ("exec"/"cli"); sub-agents carry thread_source "subagent" and an object
   * source keyed by "subagent".
   */
  private isSubagentSessionMeta(payload: Record<string, unknown>): boolean {
    if (payload.thread_source === 'subagent') {
      return true;
    }

    const source = payload.source;
    return typeof source === 'object' && source !== null && 'subagent' in source;
  }

  /**
   * Reads what Codex says about one thread's name.
   *
   * The thread name is the title; the rollout is only needed, and only read,
   * with `withMessages`. Returns null when it cannot be read.
   */
  private async readSessionTitles(
    filePath: string,
    threadId: string,
    threadName: string | undefined,
    withMessages: boolean
  ): Promise<SessionTitles | null> {
    const titles = createSessionTitles();
    titles.native = threadName;
    addDerivableName(titles.otherNames, threadName);
    if (!withMessages) {
      return titles;
    }

    // Indexing used to take the first name a thread was ever given.
    const firstNames = await buildLookupMap(this.threadIndexPath, 'id', 'thread_name');
    addDerivableName(titles.otherNames, firstNames.get(threadId));

    let content: string;
    try {
      content = await readFile(filePath, 'utf8');
    } catch {
      return null;
    }

    for (const line of content.split('\n')) {
      if (!line.includes('"user_message"') && !line.includes('"last_agent_message"')) {
        continue;
      }

      let data: Record<string, unknown>;
      try {
        data = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      const payload = data.payload as Record<string, unknown> | undefined;
      if (data.type !== 'event_msg' || !payload) {
        continue;
      }

      if (isVisibleCodexUserMessage(payload)) {
        const prompt = payload.message as string;
        addDerivableName(titles.opening ? titles.otherNames : titles.openingNames, prompt);
        titles.opening ??= prompt;
      } else if (payload.type === 'task_complete') {
        addDerivableName(titles.otherNames, payload.last_agent_message);
      }
    }

    return titles;
  }
}
