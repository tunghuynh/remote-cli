import React from 'react';
import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/shared/ui/Collapsible';

const renderSection = (defaultOpen = false) =>
  render(
    <Collapsible defaultOpen={defaultOpen}>
      <CollapsibleTrigger>toggle</CollapsibleTrigger>
      <CollapsibleContent>
        <p>body text</p>
      </CollapsibleContent>
    </Collapsible>,
  );

describe('collapsible content', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders nothing of a closed body, so the browser has nothing to lay out', () => {
    const { container, queryByText } = renderSection(false);

    expect(queryByText('body text')).toBeNull();
    expect(container.querySelector('[data-state="closed"].grid-rows-\\[0fr\\]')).not.toBeNull();
  });

  it('renders the body of a section that starts open', () => {
    const { getByText } = renderSection(true);

    expect(getByText('body text')).toBeTruthy();
  });

  it('mounts the body when opened, keeps it through the closing animation, then drops it', () => {
    vi.useFakeTimers();
    const { getByText, queryByText } = renderSection(false);

    fireEvent.click(getByText('toggle'));
    expect(getByText('body text')).toBeTruthy();

    fireEvent.click(getByText('toggle'));
    expect(getByText('body text')).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(queryByText('body text')).toBeNull();
  });

  it('keeps the body when the section reopens during the closing animation', () => {
    vi.useFakeTimers();
    const { getByText } = renderSection(true);

    fireEvent.click(getByText('toggle'));
    fireEvent.click(getByText('toggle'));
    act(() => {
      vi.advanceTimersByTime(300);
    });

    expect(getByText('body text')).toBeTruthy();
  });
});
