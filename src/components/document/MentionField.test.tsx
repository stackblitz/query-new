// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { activeMention, insertMention, MentionField, mentionableUrl, unlinkedMentions, type MentionTarget } from './MentionField';
import { ASSISTANT_NAME } from '@/lib/paper/assistant';

describe('activeMention', () => {
  it('finds the @ token the caret ends', () => {
    expect(activeMention('hey @th', 7)).toEqual({ start: 4, query: 'th' });
    expect(activeMention('@', 1)).toEqual({ start: 0, query: '' });
    expect(activeMention('mail a@b', 8)).toBeNull();
    expect(activeMention('@th done', 8)).toBeNull();
  });

  it('keeps going through a name in any script', () => {
    expect(activeMention('hi @Ém', 6)).toEqual({ start: 3, query: 'Ém' });
    expect(activeMention('@李', 2)).toEqual({ start: 0, query: '李' });
    // Combining marks: Devanagari vowel signs and viramas, a decomposed é.
    expect(activeMention('@प्रिया', 7)).toEqual({ start: 0, query: 'प्रिया' });
    expect(activeMention('@Jose\u0301', 6)).toEqual({ start: 0, query: 'Jose\u0301' });
    expect(activeMention('é@x', 3)).toBeNull();
    // An emoji's presentation selector is a mark, but the emoji ends there.
    expect(activeMention('❤️@Ja', 5)).toEqual({ start: 2, query: 'Ja' });
  });
});

describe('insertMention', () => {
  it('replaces the whole token and puts the caret after a space', () => {
    expect(insertMention('hey @jan, ok', 4, 7, 'Jane')).toEqual({ text: 'hey @Jane , ok', caret: 10 });
    expect(insertMention('@ja', 0, 3, 'Jane')).toEqual({ text: '@Jane ', caret: 6 });
    expect(insertMention('@प्रि ok', 0, 3, 'Priya')).toEqual({ text: '@Priya ok', caret: 7 });
  });
});

describe('mentionableUrl', () => {
  it("asks the comments endpoint for a comment's target, and the chat's own for a session", () => {
    expect(mentionableUrl({ messageId: 'm1', shareId: 'sh1' }, 'ja')).toBe('/api/comments/mentionable?q=ja&messageId=m1&shareId=sh1');
    expect(mentionableUrl({ sessionId: 's1' }, 'ja ne')).toBe('/api/sessions/s1/mentionable?q=ja+ne');
  });
});

describe('unlinkedMentions', () => {
  it('lists @words that mention nobody, but not mentions or the assistant', () => {
    expect(unlinkedMentions('@jane and @[Jane](j@a.com) and @query and @j@a.com.', 'query')).toEqual(['@jane']);
    expect(unlinkedMentions('@Émile', 'query')).toEqual(['@Émile']);
    expect(unlinkedMentions('@प्रिया', 'query')).toEqual(['@प्रिया']);
    expect(unlinkedMentions('❤️@jane', 'query')).toEqual(['@jane']);
  });
});

const PEOPLE = [
  { email: 'dw@example.com', name: 'Dana Whitfield' },
  { email: 'theo@example.com', name: null },
];

function Box({ initial = '', target = { messageId: 'm1' }, assistant, onStored, onKeyDown, maxLength }: { initial?: string; target?: MentionTarget; assistant?: string; onStored?: (v: string) => void; onKeyDown?: (e: React.KeyboardEvent) => void; maxLength?: number }) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <MentionField aria-label="Comment" target={target} assistant={assistant} onKeyDown={onKeyDown} maxLength={maxLength} value={value} onValueChange={(v) => { setValue(v); onStored?.(v); }} />
      <button onClick={() => setValue('')}>Clear</button>
    </>
  );
}

function type(text: string) {
  const box = screen.getByRole('combobox', { name: 'Comment' }) as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: text, selectionStart: text.length, selectionEnd: text.length } });
  return box;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('MentionField', () => {
  function stubPeople() {
    const fetchMock = vi.fn(async (_url: string) => ({ ok: true, json: async () => ({ people: PEOPLE }) }) as Response);
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('suggests matching people as you type @th, and picking one shows their name and stores a named mention', async () => {
    const fetchMock = stubPeople();
    const onStored = vi.fn();
    render(<Box onStored={onStored} />);
    const box = type('@th');
    const option = await screen.findByRole('option', { name: /Dana Whitfield/ });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/comments/mentionable?q=th&messageId=m1');
    expect(screen.getByRole('option', { name: /theo@example.com/ })).toBeTruthy();

    fireEvent.keyDown(box, { key: 'Enter' });
    expect(box.value).toBe('@Dana Whitfield ');
    expect(onStored).toHaveBeenLastCalledWith('@[Dana Whitfield](dw@example.com) ');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.getByText('Notifies Dana Whitfield')).toBeTruthy();
    void option;
  });

  it('moves through the list with the arrow keys and picks with Tab', async () => {
    stubPeople();
    const onStored = vi.fn();
    render(<Box onStored={onStored} />);
    const box = type('can you check @th');
    await screen.findByRole('option', { name: /Dana/ });
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    fireEvent.keyDown(box, { key: 'Tab' });
    expect(box.value).toBe('can you check @theo@example.com ');
    expect(onStored).toHaveBeenLastCalledWith('can you check @theo@example.com ');
  });

  it("closes the list on Escape, without the box's own Escape (a paper reply's cancel)", async () => {
    stubPeople();
    const onKeyDown = vi.fn();
    render(<Box onKeyDown={onKeyDown} />);
    const box = type('@th');
    await screen.findByRole('listbox');
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onKeyDown).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(onKeyDown).toHaveBeenCalledTimes(1);
  });

  it('warns about an @name typed without picking it', async () => {
    stubPeople();
    render(<Box />);
    const box = type('@jane can you verify this data?');
    fireEvent.blur(box);
    expect(screen.getByText("@jane isn't linked to anyone, so nobody is notified. Type @ and pick a name from the list.")).toBeTruthy();
  });

  it('leaves the box less room for what named mentions add to the stored comment', () => {
    render(<Box initial="@[Dana Whitfield](dw@example.com)" maxLength={100} />);
    const box = screen.getByRole('combobox', { name: 'Comment' }) as HTMLTextAreaElement;
    // 33 stored characters show as 15.
    expect(box.value).toBe('@Dana Whitfield');
    expect(box.getAttribute('maxlength')).toBe('82');
  });

  it('picks nobody when the named mention would make the stored comment too long', async () => {
    stubPeople();
    const onStored = vi.fn();
    render(<Box maxLength={60} onStored={onStored} />);
    const text = `${'x'.repeat(30)} @th`;
    const box = type(text);
    await screen.findByRole('option', { name: /Dana/ });
    onStored.mockClear();
    // 30 + " " + 33 + " " would be 65 stored characters.
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onStored).not.toHaveBeenCalled();
    expect(box.value).toBe(text);
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('lets a deletion through that re-forms a mention past maxLength', () => {
    const onStored = vi.fn();
    // 19 + 7 = 26 stored characters; deleting the "s" stores 19 + 1 + 19 = 39.
    render(<Box initial="@[Jane](j@acme.com) @Janes" maxLength={30} onStored={onStored} />);
    const box = type('@Jane @Jane');
    expect(box.value).toBe('@Jane @Jane');
    expect(onStored).toHaveBeenLastCalledWith('@[Jane](j@acme.com) @[Jane](j@acme.com)');
  });

  it('offers the assistant first on a paper, whatever the case typed', async () => {
    stubPeople();
    render(<Box target={{ paperId: 'p1' }} assistant={ASSISTANT_NAME} />);
    type('@q');
    const options = await screen.findAllByRole('option');
    expect(options[0].textContent).toContain(`@${ASSISTANT_NAME}`);
    type('@Qu');
    expect((await screen.findAllByRole('option'))[0].textContent).toContain(`@${ASSISTANT_NAME}`);
  });

  it("in a chat, says who a pick will invite as a viewer, and uses the caller's hint", async () => {
    const fetchMock = vi.fn(async (_url: string) => ({ ok: true, json: async () => ({ people: [{ ...PEOPLE[0], hasAccess: false }, { ...PEOPLE[1], hasAccess: true }] }) }) as Response);
    vi.stubGlobal('fetch', fetchMock);
    function ChatBox() {
      const [value, setValue] = useState('');
      return <MentionField aria-label="Comment" target={{ sessionId: 's1' }} notifyHint={(names) => `Invites ${names}`} value={value} onValueChange={setValue} />;
    }
    render(<ChatBox />);
    const box = type('@th');
    expect((await screen.findByRole('option', { name: /Dana/ })).textContent).toContain('dw@example.com · Invites them as a viewer');
    expect(fetchMock.mock.calls[0][0]).toBe('/api/sessions/s1/mentionable?q=th');
    expect(screen.getByRole('option', { name: /theo/ }).textContent).not.toContain('Invites');
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(screen.getByText('Invites Dana Whitfield')).toBeTruthy();
  });

  it("passes the caller's ref the field", () => {
    const ref = { current: null as HTMLTextAreaElement | null };
    render(<MentionField aria-label="Comment" target={{}} value="" onValueChange={() => {}} ref={ref} />);
    expect(ref.current).toBe(screen.getByRole('combobox', { name: 'Comment' }));
  });

  it('shows the names of a stored comment being edited, and follows a value cleared from outside', async () => {
    stubPeople();
    render(<Box initial="ok @[Dana Whitfield](dw@example.com)" />);
    const box = screen.getByRole('combobox', { name: 'Comment' }) as HTMLTextAreaElement;
    expect(box.value).toBe('ok @Dana Whitfield');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Clear' })));
    await waitFor(() => expect(box.value).toBe(''));
  });
});
