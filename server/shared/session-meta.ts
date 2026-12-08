/** Colours a conversation can be marked with: names, not CSS, so every client picks its own shades. */
export const SESSION_COLORS = ['red', 'orange', 'amber', 'green', 'teal', 'blue', 'purple', 'pink'] as const;

export type SessionColor = (typeof SESSION_COLORS)[number];

export const SESSION_MAX_TAGS = 10;
export const SESSION_MAX_TAG_LENGTH = 24;
export const SESSION_MAX_NOTE_LENGTH = 2000;

/** What a conversation carries beyond its title, as stored: empty values are NULL. */
export type SessionMetaColumns = {
  color?: string | null;
  tags?: string | null;
  note?: string | null;
};

/** What clients receive: always all three fields, so a cleared value reaches them too. */
export type SessionMeta = {
  color: SessionColor | null;
  tags: string[];
  note: string;
};

export type SessionMetaInput = {
  color?: unknown;
  tags?: unknown;
  note?: unknown;
};

const isColor = (value: unknown): value is SessionColor =>
  typeof value === 'string' && (SESSION_COLORS as readonly string[]).includes(value);

/** Trims, drops empties and duplicates (case-insensitive) and caps the count and length of tags. */
export function normalizeTags(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string') {
      continue;
    }
    const tag = raw.trim().replace(/\s+/g, ' ').slice(0, SESSION_MAX_TAG_LENGTH);
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) {
      continue;
    }
    seen.add(key);
    tags.push(tag);
    if (tags.length >= SESSION_MAX_TAGS) {
      break;
    }
  }
  return tags;
}

/** The client-facing meta of a session row; a corrupt tags column reads as no tags. */
export function readSessionMeta(row: SessionMetaColumns): SessionMeta {
  let tags: string[] = [];
  if (row.tags) {
    try {
      tags = normalizeTags(JSON.parse(row.tags));
    } catch {
      tags = [];
    }
  }
  return {
    color: isColor(row.color) ? row.color : null,
    tags,
    note: row.note ?? '',
  };
}

/** Validates a request body into the values to store; throws a message for the first invalid field. */
export function parseSessionMetaInput(input: SessionMetaInput): SessionMeta {
  if (input.color !== null && input.color !== undefined && input.color !== '' && !isColor(input.color)) {
    throw new Error(`color must be one of: ${SESSION_COLORS.join(', ')}.`);
  }
  if (input.tags !== undefined && !Array.isArray(input.tags)) {
    throw new Error('tags must be an array of strings.');
  }
  if (input.note !== undefined && input.note !== null && typeof input.note !== 'string') {
    throw new Error('note must be a string.');
  }
  const note = typeof input.note === 'string' ? input.note.trim() : '';
  if (note.length > SESSION_MAX_NOTE_LENGTH) {
    throw new Error(`note must be at most ${SESSION_MAX_NOTE_LENGTH} characters.`);
  }
  return {
    color: isColor(input.color) ? input.color : null,
    tags: normalizeTags(input.tags),
    note,
  };
}
