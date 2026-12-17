// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InputArea } from './InputArea';

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/hooks/useModelMode', () => ({
  useModelMode: () => ({ model: 'default', setModel: vi.fn(), available: ['default'] }),
}));
vi.mock('@/hooks/useSpeechInput', () => ({
  useSpeechInput: () => ({
    isRecording: false,
    interimTranscript: '',
    toggleRecording: vi.fn(),
    browserSupportsSpeechRecognition: false,
  }),
}));

function typeIn(box: HTMLTextAreaElement, text: string) {
  fireEvent.change(box, { target: { value: text, selectionStart: text.length, selectionEnd: text.length } });
}

describe('InputArea @mentions', () => {
  beforeEach(() => {
    window.matchMedia ??= ((query: string) => ({ matches: false, media: query })) as unknown as typeof window.matchMedia;
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ people: [{ email: 'jane@acme.com', name: 'Jane Doe', hasAccess: false }] }) }) as Response));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("picks a person with Enter while the list is open, then sends the stored mention on the next Enter", async () => {
    const onSend = vi.fn();
    render(<InputArea variant="chat" onSend={onSend} mentionTarget={{ sessionId: 's1' }} />);
    const box = screen.getByRole('combobox') as HTMLTextAreaElement;
    typeIn(box, 'thoughts @ja');
    await screen.findByRole('option', { name: /Jane Doe/ });

    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    expect(box.value).toBe('thoughts @Jane Doe ');
    expect(screen.getByText(/Notifies Jane Doe, and invites anyone who can't see this chat yet as a viewer/)).toBeTruthy();

    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('thoughts @[Jane Doe](jane@acme.com)', undefined, undefined, expect.anything());
  });

  it('keeps the plain composer without a mention target', () => {
    render(<InputArea onSend={vi.fn()} />);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByRole('textbox')).toBeTruthy();
  });
});
