import { renderBootFailure } from '@/shared/transport/boot-failure';
import { prepareTargetMode } from '@/shared/transport/target-bootstrap';

// Boot is split in two. In a Remote tab the transport bootstrap must finish
// (storage stand-in installed, session received from the Controller page)
// before any application module is evaluated; in Local mode it returns at once.
// The application itself lives in app-entry.tsx. A failure on either step shows
// a plain message instead of leaving a blank page.
//
// A tapped push notification can reach the page while the large application chunk is still
// loading, and a message nobody is listening for is lost. So the token listener starts first,
// as soon as the mode is known; a Remote tab has no notifications and skips it.
void prepareTargetMode()
  .then(async () => {
    const { isTargetMode } = await import('@/shared/transport/target-context');
    if (!isTargetMode()) {
      const notificationDeepLink = await import('@/shared/notificationDeepLink');
      notificationDeepLink.captureNotificationTokenFromLocation();
      notificationDeepLink.listenForNotificationOpenMessages();
    }
    return import('@/app-entry');
  })
  .catch(renderBootFailure);
