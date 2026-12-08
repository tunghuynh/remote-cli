import { useState } from 'react';
import { X } from 'lucide-react';

import { api } from '@/shared/api';
import { Button, Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { cn } from '@/shared/utils';
import {
  SESSION_COLORS,
  SESSION_COLOR_FILL,
  SESSION_MAX_NOTE_LENGTH,
  SESSION_MAX_TAGS,
  SESSION_MAX_TAG_LENGTH,
  announceSessionMeta,
  type SessionMeta,
} from '@/shared/session-meta';

type SessionMetaDialogProps = {
  sessionId: string;
  sessionName: string;
  meta: SessionMeta;
  onClose: () => void;
};

/** Edits a conversation's colour, tags and note, and announces the result once the server accepts it. */
export default function SessionMetaDialog({ sessionId, sessionName, meta, onClose }: SessionMetaDialogProps) {
  const [color, setColor] = useState(meta.color);
  const [tags, setTags] = useState(meta.tags);
  const [note, setNote] = useState(meta.note);
  const [tagDraft, setTagDraft] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const addTag = (raw: string) => {
    const tag = raw.trim().slice(0, SESSION_MAX_TAG_LENGTH);
    setTagDraft('');
    if (!tag || tags.length >= SESSION_MAX_TAGS) return;
    if (tags.some((existing) => existing.toLowerCase() === tag.toLowerCase())) return;
    setTags([...tags, tag]);
  };

  const save = async () => {
    // A tag typed but not yet confirmed with Enter still counts.
    const pending = tagDraft.trim().slice(0, SESSION_MAX_TAG_LENGTH);
    const nextTags = pending && tags.length < SESSION_MAX_TAGS
      && !tags.some((existing) => existing.toLowerCase() === pending.toLowerCase())
      ? [...tags, pending]
      : tags;

    setIsSaving(true);
    setError(null);
    try {
      const response = await api.updateSessionMeta(sessionId, { color, tags: nextTags, note });
      if (!response.ok) {
        setError('Could not save. Please try again.');
        return;
      }
      const body = await response.json().catch(() => null) as { data?: Partial<SessionMeta> } | null;
      announceSessionMeta({
        sessionId,
        meta: { color, tags: body?.data?.tags ?? nextTags, note },
      });
      onClose();
    } catch {
      setError('Could not save. Please try again.');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent aria-describedby="session-meta-description" className="max-h-[90dvh] w-[calc(100vw-2rem)] max-w-md overflow-y-auto p-5">
        <DialogTitle className="not-sr-only text-base font-semibold text-foreground">Tags, colour &amp; note</DialogTitle>
        <p id="session-meta-description" className="mt-0.5 truncate text-xs text-muted-foreground" title={sessionName}>{sessionName}</p>

        <div className="mt-4 space-y-5">
          <div>
            <p className="mb-2 text-xs font-medium text-muted-foreground">Colour</p>
            <div className="-m-1 flex flex-wrap items-center gap-2.5 p-1" role="radiogroup" aria-label="Colour">
              <button
                type="button"
                role="radio"
                aria-checked={color === null}
                aria-label="No colour"
                onClick={() => setColor(null)}
                className={cn('flex h-7 w-7 items-center justify-center rounded-full border border-border text-muted-foreground', color === null && 'ring-2 ring-primary')}
              >
                <X className="h-3.5 w-3.5" />
              </button>
              {SESSION_COLORS.map((name) => (
                <button
                  key={name}
                  type="button"
                  role="radio"
                  aria-checked={color === name}
                  aria-label={name}
                  onClick={() => setColor(name)}
                  className={cn('h-7 w-7 rounded-full', SESSION_COLOR_FILL[name], color === name && 'ring-2 ring-primary ring-offset-2 ring-offset-background')}
                />
              ))}
            </div>
          </div>

          <div>
            <p className="mb-2 text-xs font-medium text-muted-foreground">Tags</p>
            <div className="flex flex-wrap gap-1.5">
              {tags.map((tag) => (
                <span key={tag} className="flex items-center gap-1 rounded-md bg-muted px-2 py-1 text-xs">
                  {tag}
                  <button type="button" aria-label={`Remove tag ${tag}`} onClick={() => setTags(tags.filter((existing) => existing !== tag))}>
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}
            </div>
            <input
              type="text"
              value={tagDraft}
              maxLength={SESSION_MAX_TAG_LENGTH}
              placeholder={tags.length >= SESSION_MAX_TAGS ? 'Tag limit reached' : 'Add a tag, press Enter'}
              disabled={tags.length >= SESSION_MAX_TAGS}
              onChange={(event) => setTagDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ',') {
                  event.preventDefault();
                  addTag(tagDraft);
                }
              }}
              className="mt-2 w-full rounded-lg border border-border bg-background px-3 py-2 text-base focus:outline-none focus:ring-1 focus:ring-primary sm:text-sm"
            />
          </div>

          <div>
            <p className="mb-2 text-xs font-medium text-muted-foreground">Note</p>
            <textarea
              value={note}
              maxLength={SESSION_MAX_NOTE_LENGTH}
              rows={4}
              onChange={(event) => setNote(event.target.value)}
              aria-label="Note"
              className="w-full resize-none rounded-lg border border-border bg-background px-3 py-2 text-base focus:outline-none focus:ring-1 focus:ring-primary sm:text-sm"
            />
          </div>

          {error && <p role="alert" className="text-xs text-red-500">{error}</p>}

          <div className="flex flex-wrap justify-end gap-2 pt-1">
            <Button variant="outline" onClick={onClose} disabled={isSaving}>Cancel</Button>
            <Button onClick={() => void save()} disabled={isSaving}>{isSaving ? 'Saving…' : 'Save'}</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
