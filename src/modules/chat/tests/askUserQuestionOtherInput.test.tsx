import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import { test, vi } from 'vitest';

import '@/modules/i18n';
import { AskUserQuestionPanel } from '@/modules/chat/tools/InteractiveRenderers/AskUserQuestionPanel';
import type { PendingPermissionRequest } from '@/shared/types';

function renderPanel(onDecision = vi.fn()) {
  const request = {
    requestId: 'req_ask',
    toolName: 'AskUserQuestion',
    input: {
      questions: [{
        question: 'Which way?',
        options: [{ label: 'First', description: 'the first' }, { label: 'Second', description: 'the second' }],
      }],
    },
  } as unknown as PendingPermissionRequest;
  render(<AskUserQuestionPanel request={request} onDecision={onDecision} />);
  return onDecision;
}

test('the Other answer field has nothing laid over the text being typed', () => {
  renderPanel();
  fireEvent.click(screen.getByText('Other...'));

  const input = screen.getByRole('textbox');
  // A key label inside the field's wrapper used to sit on top of the end of the typed text.
  assert.equal(input.parentElement?.querySelector('kbd'), null);
});

test('Enter is still advertised on the submit button and still submits the typed answer', () => {
  const onDecision = renderPanel();
  fireEvent.click(screen.getByText('Other...'));

  const submit = screen.getByRole('button', { name: /^Submit/ });
  assert.match(submit.textContent ?? '', /Enter/);

  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'something else' } });
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });

  assert.equal(onDecision.mock.calls.length, 1);
  const [requestId, decision] = onDecision.mock.calls[0] as [string, { allow?: boolean; updatedInput?: { answers?: Record<string, unknown> } }];
  assert.equal(requestId, 'req_ask');
  assert.equal(decision.allow, true);
  assert.match(JSON.stringify(decision.updatedInput?.answers), /something else/);
});
