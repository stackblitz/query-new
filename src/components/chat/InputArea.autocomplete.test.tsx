// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InputArea } from './InputArea';

vi.mock('@/lib/ghost-typer/autocomplete', () => ({
  CompiledAutocomplete: {
    load: async () => ({
      suggest: (text: string) => ({
        ghost: text.endsWith('a python fun') ? 'ction to' : text.endsWith('show me por') ? 'n videos' : '',
        prob: 1,
        steps: [],
      }),
    }),
  },
}));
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

async function typeInto(textarea: HTMLTextAreaElement, value: string) {
  fireEvent.change(textarea, { target: { value } });
  textarea.setSelectionRange(value.length, value.length);
  // Let the model load and the suggestion land.
  await act(async () => {});
}

function ghostText(container: HTMLElement) {
  return container.querySelector('[aria-hidden] > span:not(.invisible)')?.textContent ?? null;
}

describe('InputArea autocomplete', () => {
  beforeEach(() => {
    localStorage.setItem('autocomplete-enabled', 'true');
    window.matchMedia ??= ((query: string) => ({ matches: false, media: query })) as unknown as typeof window.matchMedia;
  });
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it('shows the ghost text right after the typed text, without an added space', async () => {
    const { container } = render(<InputArea onSend={vi.fn()} />);
    await typeInto(screen.getByRole('textbox') as HTMLTextAreaElement, 'write a python fun');
    expect(ghostText(container)).toBe('ction to');
  });

  it('Tab accepts the whole suggestion and keeps focus in the textbox', async () => {
    const { container } = render(<InputArea onSend={vi.fn()} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    textarea.focus();
    await typeInto(textarea, 'write a python fun');

    const notCancelled = fireEvent.keyDown(textarea, { key: 'Tab' });

    expect(notCancelled).toBe(false);
    expect(textarea.value).toBe('write a python function to');
    expect(ghostText(container)).toBeNull();
  });

  it('never shows a suggestion that finishes a blocked word', async () => {
    const { container } = render(<InputArea onSend={vi.fn()} />);
    await typeInto(screen.getByRole('textbox') as HTMLTextAreaElement, 'show me por');
    expect(ghostText(container)).toBeNull();
  });

  it('Tab without a suggestion keeps its default behavior', async () => {
    render(<InputArea onSend={vi.fn()} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    await typeInto(textarea, 'hello there');
    expect(fireEvent.keyDown(textarea, { key: 'Tab' })).toBe(true);
  });

  it('Escape dismisses the suggestion', async () => {
    const { container } = render(<InputArea onSend={vi.fn()} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    await typeInto(textarea, 'write a python fun');

    fireEvent.keyDown(textarea, { key: 'Escape' });

    expect(ghostText(container)).toBeNull();
    expect(textarea.value).toBe('write a python fun');
  });

  it('the Autocomplete toggle turns suggestions on', async () => {
    localStorage.clear();
    const { container } = render(<InputArea onSend={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Autocomplete' }));
    await typeInto(screen.getByRole('textbox') as HTMLTextAreaElement, 'write a python fun');

    expect(ghostText(container)).toBe('ction to');
  });

  it('shows no Beta badge when on', () => {
    render(<InputArea onSend={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Autocomplete' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByText(/beta/i)).toBeNull();
  });

  describe('the info icon', () => {
    beforeEach(() => vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }));
    afterEach(() => vi.unstubAllGlobals());

    it('explains, on focus, that it runs in the browser and sends nothing', async () => {
      render(<InputArea onSend={vi.fn()} />);
      const info = screen.getByRole('button', { name: 'How autocomplete works' });
      act(() => info.focus());
      const hint = await screen.findByRole('tooltip');
      expect(hint.textContent).toContain('runs in your browser');
      expect(hint.textContent).toContain("doesn't call a hosted AI model");
      expect(hint.textContent).toContain('nothing you type is sent anywhere');
    });

    it('opens on a tap and closes on a second tap', async () => {
      render(<InputArea onSend={vi.fn()} />);
      const info = screen.getByRole('button', { name: 'How autocomplete works' });
      const tap = () => {
        fireEvent.pointerDown(info, { pointerType: 'touch' });
        fireEvent.pointerUp(info, { pointerType: 'touch' });
        act(() => info.focus());
        fireEvent.click(info);
      };
      tap();
      await screen.findByRole('tooltip');
      tap();
      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    it("doesn't toggle autocomplete", () => {
      render(<InputArea onSend={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: 'How autocomplete works' }));
      expect(screen.getByRole('button', { name: 'Autocomplete' }).getAttribute('aria-pressed')).toBe('true');
    });
  });
});
