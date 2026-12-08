import { Loader2 } from 'lucide-react';

import { useRestartServer } from '@/shared/hooks/useRestartServer';

type RestartServerButtonProps = {
  label: string;
  busyLabel: string;
  failedLabel: string;
  hint?: string;
  className?: string;
};

const DEFAULT_CLASS =
  'inline-flex items-center justify-center gap-2 rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white ' +
  'transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-blue-400';

/**
 * Restarts the server and reloads the page when it is back. Rendered only where the server reports that a supervisor
 * starts it again (`restartSupported`), after an update or while a restart is pending.
 */
export function RestartServerButton({ label, busyLabel, failedLabel, hint, className }: RestartServerButtonProps) {
  const { state, error, restart } = useRestartServer();
  const busy = state === 'restarting';

  return (
    <div className="space-y-1">
      <button
        type="button"
        onClick={() => void restart()}
        disabled={busy}
        data-testid="restart-server"
        className={className || DEFAULT_CLASS}
      >
        {busy ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" />
            {busyLabel}
          </>
        ) : (
          label
        )}
      </button>
      {hint && !busy && <p className="text-xs text-muted-foreground">{hint}</p>}
      {state === 'failed' && (
        <p role="alert" className="text-xs text-destructive">
          {failedLabel}
          {error ? `: ${error}` : ''}
        </p>
      )}
    </div>
  );
}
