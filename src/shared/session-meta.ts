/** Colours a conversation can be marked with; the names match the server's list. */
export const SESSION_COLORS = ['red', 'orange', 'amber', 'green', 'teal', 'blue', 'purple', 'pink'] as const;
export type SessionColor = (typeof SESSION_COLORS)[number];

export const SESSION_MAX_TAGS = 10;
export const SESSION_MAX_TAG_LENGTH = 24;
export const SESSION_MAX_NOTE_LENGTH = 2000;

export type SessionMeta = {
  color: SessionColor | null;
  tags: string[];
  note: string;
};

/** Solid fill per colour, for the stripe and the swatches. Full class names so Tailwind keeps them. */
export const SESSION_COLOR_FILL: Record<SessionColor, string> = {
  red: 'bg-red-500',
  orange: 'bg-orange-500',
  amber: 'bg-amber-500',
  green: 'bg-green-500',
  teal: 'bg-teal-500',
  blue: 'bg-blue-500',
  purple: 'bg-purple-500',
  pink: 'bg-pink-500',
};

/**
 * A conversation's colour as its row's left border. A border on the rounded row follows the row's corners, so it
 * reads as a soft edge rather than a hard bar; the status dot sits in the list's gutter, clear of it.
 */
export const SESSION_COLOR_STRIPE: Record<SessionColor, string> = {
  red: 'border-l-[3px] border-l-red-500',
  orange: 'border-l-[3px] border-l-orange-500',
  amber: 'border-l-[3px] border-l-amber-500',
  green: 'border-l-[3px] border-l-green-500',
  teal: 'border-l-[3px] border-l-teal-500',
  blue: 'border-l-[3px] border-l-blue-500',
  purple: 'border-l-[3px] border-l-purple-500',
  pink: 'border-l-[3px] border-l-pink-500',
};

export const SESSION_META_EVENT = 'remotecli:session-meta';

export type SessionMetaEventDetail = { sessionId: string; meta: SessionMeta };

export function isSessionColor(value: unknown): value is SessionColor {
  return typeof value === 'string' && (SESSION_COLORS as readonly string[]).includes(value);
}

/** Reads the meta fields off any session-shaped object; missing fields mean "none". */
export function readSessionMeta(source: { color?: unknown; tags?: unknown; note?: unknown } | null | undefined): SessionMeta {
  return {
    color: isSessionColor(source?.color) ? source.color : null,
    tags: Array.isArray(source?.tags) ? source.tags.filter((tag): tag is string => typeof tag === 'string') : [],
    note: typeof source?.note === 'string' ? source.note : '',
  };
}

export function hasSessionMeta(meta: SessionMeta): boolean {
  return meta.color !== null || meta.tags.length > 0 || meta.note !== '';
}

/**
 * Tells the app a session's meta changed. The save is a plain PUT with no
 * server broadcast (a broadcast would reload the transcript), so every view
 * that shows meta listens for this to stay current.
 */
export function announceSessionMeta(detail: SessionMetaEventDetail): void {
  window.dispatchEvent(new CustomEvent<SessionMetaEventDetail>(SESSION_META_EVENT, { detail }));
}

export function subscribeSessionMeta(listener: (detail: SessionMetaEventDetail) => void): () => void {
  const handler = (event: Event) => listener((event as CustomEvent<SessionMetaEventDetail>).detail);
  window.addEventListener(SESSION_META_EVENT, handler);
  return () => window.removeEventListener(SESSION_META_EVENT, handler);
}
