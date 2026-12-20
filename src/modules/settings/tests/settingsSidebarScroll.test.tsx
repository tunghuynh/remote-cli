import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { test } from 'vitest';

import '@/modules/i18n';
import SettingsSidebar from '@/modules/settings/SettingsSidebar';

/**
 * The settings menu has more entries than a short window can show. jsdom has no
 * layout, so this pins the classes that make the list scroll inside the dialog
 * (the dialog clips anything that overflows it): the column may shrink below
 * its content and its list scrolls on its own.
 */
test('the desktop settings menu scrolls when its entries do not fit', () => {
  const { container } = render(<SettingsSidebar activeTab="agents" onChange={() => {}} />);
  const aside = container.querySelector('aside');
  const nav = aside?.querySelector('nav');
  assert.ok(aside && nav);
  assert.ok(aside.classList.contains('min-h-0'));
  assert.ok(nav.classList.contains('overflow-y-auto'));
  assert.ok(nav.classList.contains('min-h-0'));
});
