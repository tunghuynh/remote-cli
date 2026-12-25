import { sessionsDb } from '@/modules/database/index.js';
import { normalizeSessionName } from '@/shared/utils.js';

const MAX_OPENING_NAME_WORDS = 4;

/** What one session's artifacts say about its name. */
export type SessionTitles = {
  /** The provider's own title: the one given in its CLI, else the one it generated. */
  native?: string;
  /** The first message of the conversation: the stand-in while the provider has no title. */
  opening?: string;
  /** Names indexing could have derived from the first message, normalized. */
  openingNames: Set<string>;
  /** Names indexing could have derived from anything else in the artifacts, normalized. */
  otherNames: Set<string>;
};

export function createSessionTitles(): SessionTitles {
  return { openingNames: new Set(), otherNames: new Set() };
}

/**
 * The name a chat started in RemoteCLI carries until its provider has a title:
 * the first words of the message that opened it.
 */
export function buildOpeningName(message: string): string | undefined {
  return message.trim().split(/\s+/).filter(Boolean).slice(0, MAX_OPENING_NAME_WORDS).join(' ') || undefined;
}

/** Records the names a message or title could have produced. */
export function addDerivableName(names: Set<string>, text: unknown): void {
  if (typeof text !== 'string') {
    return;
  }

  for (const candidate of [text, buildOpeningName(text)]) {
    const name = normalizeSessionName(candidate, '');
    if (name) {
      names.add(name);
    }
  }
}

/** A name that says nothing, such as "Untitled Claude Session". */
export function isPlaceholderSessionName(name: string | null | undefined): boolean {
  return !name || /^Untitled( \w+)? Session$/.test(name);
}

/** Whether naming this row takes the messages of its transcript, not only its title. */
export function needsSessionMessages(
  session: { name_source: string | null; custom_name: string | null } | null,
): boolean {
  return !session || session.name_source === null || isPlaceholderSessionName(session.custom_name);
}

/**
 * Brings the stored name of one indexed session in line with its artifacts.
 *
 * A name chosen in RemoteCLI stays. Otherwise the provider's own title wins,
 * and without one the session keeps its name, the first message filling a
 * missing one. The latest message never names a session.
 *
 * A row indexed before `name_source` existed is classified here: a name that
 * nothing in the artifacts could have produced was typed by the user.
 */
export function reconcileSessionName(sessionId: string, titles: SessionTitles): void {
  const session = sessionsDb.getSessionById(sessionId);
  if (!session || session.name_source === 'user') {
    return;
  }

  const current = session.custom_name;
  const isPlaceholder = isPlaceholderSessionName(current);
  let fallback = isPlaceholder ? titles.opening : current;

  if (session.name_source === null && !isPlaceholder) {
    const stored = normalizeSessionName(current ?? '', '');
    if (!titles.openingNames.has(stored)) {
      if (!titles.otherNames.has(stored)) {
        sessionsDb.keepSessionName(sessionId);
        return;
      }
      // A chat started in RemoteCLI was only ever named from its first message,
      // however the CLI recorded it, so that name stays. A session found on disk
      // could have been named from its latest message.
      if (session.session_id === session.provider_session_id) {
        fallback = titles.opening ?? current;
      }
    }
  }

  sessionsDb.setDerivedSessionName(
    sessionId,
    normalizeSessionName(titles.native ?? fallback ?? undefined, current ?? 'Untitled Session'),
  );
}
