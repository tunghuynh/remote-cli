import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useRemoteApi } from '@/modules/remote/hooks/useRemoteApi';
import { RemoteModalFrame } from '@/modules/remote/modals/RemoteModalFrame';
import { formatPairingCode, isPairingCodeComplete } from '@/modules/remote/utils/pairing-code';
import { REMOTE_PEERS_POLL_INTERVAL_MS } from '@/shared/constants';
import { Button, Input } from '@/shared/ui';
import type { RemoteHostKind, RemoteJoinProgress } from '@/shared/types';

// contracts.md section 4: a device name is at most 32 characters of [A-Za-z0-9 ._-].
const DEVICE_NAME_MAX_LENGTH = 32;
const sanitizeDeviceName = (value: string): string =>
  value.replace(/[^A-Za-z0-9 ._-]/g, '').slice(0, DEVICE_NAME_MAX_LENGTH);

type FailureKind = 'expired' | 'wrongCode' | 'full' | 'rejected' | 'hostCodeRejected' | 'generic';

const HOST_KIND_STORAGE_KEY = 'remote:pair-host-kind';
const HOST_CODE_PATTERN = /^\d{6}$/;

const readLastHostKind = (): RemoteHostKind => {
  try {
    return window.localStorage.getItem(HOST_KIND_STORAGE_KEY) === 'sdlc' ? 'sdlc' : 'remotecli';
  } catch {
    return 'remotecli';
  }
};

// The server's reason is a free-form code; map the families of reasons the user can act on to a message of their own.
const describeFailure = (reason: string | null): FailureKind => {
  const text = (reason ?? '').toLowerCase();
  if (/host.?code/.test(text)) return 'hostCodeRejected';
  if (/expire/.test(text)) return 'expired';
  if (/full|max|limit/.test(text)) return 'full';
  if (/sas|reject|lock|attempt|denied/.test(text)) return 'rejected';
  if (/code|invalid|not.?found|unknown|room/.test(text)) return 'wrongCode';
  return 'generic';
};

type PairControllerDialogProps = {
  onClose: () => void;
  /** Called once when the Host confirmed, so the screen re-reads the list of Hosts. */
  onPaired: () => void;
};

/**
 * Controller side of pairing (FR-4 to FR-7): type the code the Host shows, then read
 * the 6-digit verification code off this screen and type it on the Host. This side
 * only displays the verification code; nothing here can approve a pairing, which
 * is what makes a man in the middle detectable. Rendered by RemoteSettingsTab.
 */
export function PairControllerDialog({ onClose, onPaired }: PairControllerDialogProps) {
  const { t } = useTranslation('remote');
  const remote = useRemoteApi();
  // The code as shown, always normalised to XXXX-XXXX.
  const [code, setCode] = useState('');
  // The name this browser will be listed under on the Host.
  const [deviceName, setDeviceName] = useState(() => t('pairController.deviceNameDefault'));
  // The join being followed; null while the form is showing.
  const [joinId, setJoinId] = useState<string | null>(null);
  // The latest answer about that join (carries the verification code to show).
  const [progress, setProgress] = useState<RemoteJoinProgress | null>(null);
  // Why the server refused the code outright, shown on the form.
  const [formFailure, setFormFailure] = useState<FailureKind | null>(null);
  // Which product the Host runs; an sdlc Host adds a second code to type here.
  const [hostKind, setHostKind] = useState<RemoteHostKind>(readLastHostKind);
  // The 6-digit code an sdlc Host shows, typed while the join is awaiting it.
  const [hostCode, setHostCode] = useState('');
  const [hostCodeWrong, setHostCodeWrong] = useState(false);
  const [isSubmittingHostCode, setIsSubmittingHostCode] = useState(false);
  // Blocks a second submit while the join request is in flight.
  const [isStarting, setIsStarting] = useState(false);

  // The latest callback, so a parent re-render never restarts the polling below.
  const onPairedRef = useRef(onPaired);
  useEffect(() => {
    onPairedRef.current = onPaired;
  });

  useEffect(() => {
    if (joinId === null) return undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const follow = async () => {
      const result = await remote.readJoin(joinId);
      if (stopped) return;
      if (result.ok) {
        setProgress(result.data);
        if (result.data.state === 'done') {
          onPairedRef.current();
          return;
        }
        if (result.data.state === 'failed') return;
      } else if (result.status === 404 || result.status === 410) {
        // The server no longer knows this join: nothing more will happen.
        setProgress({ state: 'failed', sas: null, peerId: null, failure: null, attemptsLeft: null });
        return;
      }
      timer = setTimeout(() => void follow(), REMOTE_PEERS_POLL_INTERVAL_MS);
    };
    void follow();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [joinId, remote]);

  const handleJoin = async (event: FormEvent) => {
    event.preventDefault();
    if (!isPairingCodeComplete(code) || deviceName.trim() === '' || isStarting) return;
    setFormFailure(null);
    try {
      window.localStorage.setItem(HOST_KIND_STORAGE_KEY, hostKind);
    } catch {
      // Remembering the choice is a convenience only.
    }
    setHostCode('');
    setHostCodeWrong(false);
    setIsStarting(true);
    const result = await remote.joinHost(code, deviceName.trim(), hostKind);
    setIsStarting(false);
    if (result.ok) {
      setProgress(null);
      setJoinId(result.data);
    } else {
      setFormFailure(describeFailure(result.code ?? (result.status === 404 ? 'not_found' : null)));
    }
  };

  const handleHostCode = async (event: FormEvent) => {
    event.preventDefault();
    if (joinId === null || !HOST_CODE_PATTERN.test(hostCode) || isSubmittingHostCode) return;
    setIsSubmittingHostCode(true);
    const result = await remote.confirmHostCode(joinId, hostCode);
    setIsSubmittingHostCode(false);
    setHostCode('');
    // A correct code moves the join on; the polling above shows the result. A wrong one keeps asking until the Host aborts.
    setHostCodeWrong(!(result.ok && result.data.ok));
  };

  const resetToForm = () => {
    setHostCode('');
    setHostCodeWrong(false);
    setJoinId(null);
    setProgress(null);
    setFormFailure(null);
  };

  const failed = progress?.state === 'failed';
  const done = progress?.state === 'done';

  let body;
  if (joinId === null) {
    body = (
      <form onSubmit={handleJoin} className="space-y-4">
        <div className="space-y-1.5">
          <label htmlFor="remote-pair-code" className="text-sm font-medium text-foreground">
            {t('pairController.codeLabel')}
          </label>
          <Input
            id="remote-pair-code"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            autoFocus
            className="font-mono tracking-widest"
            placeholder={t('pairController.codePlaceholder')}
            value={code}
            onChange={(event) => setCode(formatPairingCode(event.target.value))}
          />
          <p className="text-xs text-muted-foreground">{t('pairController.codeHelp')}</p>
        </div>
        <fieldset className="space-y-1.5">
          <legend className="text-sm font-medium text-foreground">{t('pairController.hostKindLabel')}</legend>
          <div className="flex gap-4">
            {(['remotecli', 'sdlc'] as const).map((kind) => (
              <label key={kind} className="flex items-center gap-2 text-sm text-foreground">
                <input
                  type="radio"
                  name="remote-pair-host-kind"
                  value={kind}
                  checked={hostKind === kind}
                  onChange={() => setHostKind(kind)}
                />
                {t(`pairController.hostKind.${kind}`)}
              </label>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">{t('pairController.hostKindHelp')}</p>
        </fieldset>
        <div className="space-y-1.5">
          <label htmlFor="remote-pair-device-name" className="text-sm font-medium text-foreground">
            {t('pairController.deviceNameLabel')}
          </label>
          <Input
            id="remote-pair-device-name"
            autoComplete="off"
            maxLength={DEVICE_NAME_MAX_LENGTH}
            value={deviceName}
            onChange={(event) => setDeviceName(sanitizeDeviceName(event.target.value))}
          />
          <p className="text-xs text-muted-foreground">{t('pairController.deviceNameHelp')}</p>
        </div>
        {formFailure && (
          <p role="alert" className="text-sm text-destructive">
            {t(`pairController.failure.${formFailure}`)}
          </p>
        )}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button type="button" variant="outline" onClick={onClose}>
            {t('pairController.close')}
          </Button>
          <Button type="submit" disabled={!isPairingCodeComplete(code) || deviceName.trim() === '' || isStarting}>
            {t('pairController.join')}
          </Button>
        </div>
      </form>
    );
  } else {
    body = (
      <div className="space-y-4">
        {done && <p className="text-sm text-foreground">{t('pairController.done')}</p>}
        {failed && (
          <p role="alert" className="text-sm text-destructive">
            {t(`pairController.failure.${describeFailure(progress?.failure ?? null)}`)}
            {hostKind === 'sdlc' && ` ${t('pairController.hostKindRetryHint')}`}
          </p>
        )}
        {!done && !failed && progress?.state === 'awaiting-host-code' && (
          <form onSubmit={handleHostCode} className="space-y-2">
            <label htmlFor="remote-pair-host-code" className="text-sm font-medium text-foreground">
              {t('pairController.hostCodeLabel')}
            </label>
            <Input
              id="remote-pair-host-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              maxLength={6}
              className="font-mono tracking-widest"
              value={hostCode}
              onChange={(event) => setHostCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
            />
            <p className="text-xs text-muted-foreground">{t('pairController.hostCodeHelp')}</p>
            {hostCodeWrong && (
              <p role="alert" className="text-sm text-destructive">
                {t('pairController.hostCodeWrong', { count: progress.attemptsLeft ?? 0 })}
              </p>
            )}
            <Button type="submit" disabled={!HOST_CODE_PATTERN.test(hostCode) || isSubmittingHostCode}>
              {t('pairController.hostCodeSubmit')}
            </Button>
          </form>
        )}
        {!done && !failed && progress?.sas && (
          <div className="space-y-2">
            <output
              aria-label={t('pairController.sasLabel')}
              className="block text-center font-mono text-4xl font-semibold tracking-[0.3em] text-foreground"
            >
              {`${progress.sas.slice(0, 3)} ${progress.sas.slice(3)}`}
            </output>
            <p className="text-sm text-muted-foreground">{t('pairController.sasHelp')}</p>
            <p className="text-sm text-muted-foreground">{t('pairController.waitingHost')}</p>
          </div>
        )}
        {!done && !failed && !progress?.sas && progress?.state !== 'awaiting-host-code' && (
          <p className="text-sm text-muted-foreground">{t('pairController.joining')}</p>
        )}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          {failed && (
            <Button type="button" variant="outline" onClick={resetToForm}>
              {t('pairController.tryAgain')}
            </Button>
          )}
          <Button type="button" variant={done ? 'default' : 'outline'} onClick={onClose}>
            {t('pairController.close')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <RemoteModalFrame title={t('pairController.title')} onClose={onClose}>
      {body}
    </RemoteModalFrame>
  );
}
