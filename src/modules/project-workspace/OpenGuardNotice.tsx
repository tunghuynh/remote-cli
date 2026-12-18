import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { getBootSkippedSessions, releaseSkippedSession } from '@/shared/openGuard';

/**
 * Says that a conversation was not reopened because its last open never
 * finished, and offers to open it anyway. Shown once per page load.
 */
export default function OpenGuardNotice({ onOpen }: { onOpen: (sessionId: string) => void }) {
  const { t } = useTranslation('common');
  const [dismissed, setDismissed] = useState(false);
  const [ids] = useState(() => [...getBootSkippedSessions()].slice(0, 3));
  if (dismissed || ids.length === 0) return null;

  return (
    <div
      role="status"
      className="fixed bottom-28 left-1/2 z-50 flex max-w-[92vw] -translate-x-1/2 flex-wrap items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 shadow-lg dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100"
    >
      <span>{t('openGuard.message')}</span>
      {ids.map((id) => (
        <button
          key={id}
          type="button"
          className="rounded border border-amber-400 px-2 py-0.5 font-medium hover:bg-amber-100 dark:border-amber-600 dark:hover:bg-amber-900"
          onClick={() => {
            releaseSkippedSession(id);
            setDismissed(true);
            onOpen(id);
          }}
        >
          {t('openGuard.openAnyway', { id: id.slice(0, 8) })}
        </button>
      ))}
      <button
        type="button"
        className="rounded px-2 py-0.5 hover:bg-amber-100 dark:hover:bg-amber-900"
        onClick={() => setDismissed(true)}
      >
        {t('openGuard.dismiss')}
      </button>
    </div>
  );
}
