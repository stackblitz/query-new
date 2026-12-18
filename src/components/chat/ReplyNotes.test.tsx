// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { applyUserNote } from '@/lib/tool-activity';
import { ReplyNotes } from './ReplyNotes';

afterEach(cleanup);

describe('ReplyNotes', () => {
  // A steered message shows only here: its bubble is dropped (withoutNotesShownInReplies).
  it('reads a picked @mention by name, while it waits and once the agent read it', () => {
    const stored = 'and @[Jane Doe](jane@acme.com) too';
    const { rerender } = render(<ReplyNotes pending={[{ id: 'n1', content: stored }]} />);
    expect(screen.getByText('and @Jane Doe too')).toBeTruthy();
    rerender(<ReplyNotes activities={applyUserNote([], { messageId: 'n1', content: stored })} />);
    expect(screen.getByText('and @Jane Doe too')).toBeTruthy();
    expect(screen.queryByText(/jane@acme\.com/)).toBeNull();
  });
});
