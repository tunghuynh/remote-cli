import { useState } from 'react';
import type { TFunction } from 'i18next';

import { Button, Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { WorkspacePathField } from '@/modules/project-creation-wizard';

type NewConversationFolderDialogProps = {
  /** Starts the conversation in the folder; rejects with the reason (shown under the field) when it cannot. */
  onStart: (path: string) => Promise<void>;
  onClose: () => void;
  t: TFunction;
};

/** Asks for a folder, like `cd <folder>` before `claude`: the chat opens there, and the folder becomes a project if it was not one. */
export default function NewConversationFolderDialog({ onStart, onClose, t }: NewConversationFolderDialogProps) {
  const [path, setPath] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isStarting, setIsStarting] = useState(false);

  const start = async () => {
    const trimmed = path.trim();
    if (!trimmed) {
      setError(t('newConversation.pathRequired', 'Enter the path of a folder.'));
      return;
    }
    setError(null);
    setIsStarting(true);
    try {
      await onStart(trimmed);
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('newConversation.failed', 'Could not open that folder.'));
      setIsStarting(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !isStarting) onClose(); }}>
      <DialogContent aria-describedby="new-conversation-folder-help" className="w-[calc(100vw-2rem)] max-w-lg p-5">
        <DialogTitle className="not-sr-only text-base font-semibold text-foreground">
          {t('newConversation.folderTitle', 'New conversation in a folder')}
        </DialogTitle>
        <div className="mt-3 space-y-3">
          <p id="new-conversation-folder-help" className="text-sm text-muted-foreground">
            {t('newConversation.folderHelp', 'The chat starts in this folder, as if you ran claude from it.')}
          </p>
          <WorkspacePathField value={path} disabled={isStarting} onChange={setPath} onAdvanceToConfirm={() => void start()} />
          {error && <p role="alert" className="text-xs text-red-500">{error}</p>}
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="outline" onClick={onClose} disabled={isStarting}>{t('actions.cancel')}</Button>
            <Button onClick={() => void start()} disabled={isStarting}>
              {isStarting ? t('newConversation.starting', 'Opening…') : t('newConversation.start', 'Start conversation')}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
