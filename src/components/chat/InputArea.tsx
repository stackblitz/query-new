'use client';

import { useState, useRef, useEffect, useLayoutEffect, useCallback } from 'react';
import { toast } from 'sonner';
import { Info } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { TapTooltip } from '@/components/ui/tap-tooltip';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { ImageAttachment, FileAttachment } from '@/types';
import { useAutocomplete } from '@/hooks/useAutocomplete';
import { useSpeechInput } from '@/hooks/useSpeechInput';
import { useModelMode } from '@/hooks/useModelMode';
import { ModelPicker } from '@/components/chat/ModelPicker';
import { SourcesPicker, type SourcesValue } from '@/components/chat/SourcesPicker';
import {
  ComposerShell,
  ComposerField,
  ComposerToolbar,
  ComposerSend,
  COMPOSER_FIELD_BOX,
  COMPOSER_ICON,
  COMPOSER_ACTION,
} from '@/components/chat/Composer';
import type { SteerResult } from '@/hooks/useChat';
import { MentionField, type MentionTarget } from '@/components/document/MentionField';
import { mentionsAsText } from '@/lib/comments/mentions';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

const MAX_IMAGES = 5;
const MAX_FILES = 5;
const MAX_IMAGE_SIZE = 5 * 1024 * 1024; // 5MB
const MAX_TEXT_FILE_SIZE = 5 * 1024 * 1024; // 5MB
const MAX_PDF_SIZE = 20 * 1024 * 1024; // 20MB
// Matches MAX_CHAT_MESSAGE_LENGTH in src/lib/chat/request-limits.ts (kept apart so zod stays server-side).
const MAX_MESSAGE_LENGTH = 100_000;
const ACCEPTED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] as const;
const ACCEPTED_FILE_TYPES = ['application/pdf', 'text/plain', 'text/csv'] as const;
export const SOURCES_LOCKED_REASON = 'Sources stay as they are while the analysis runs: it uses the ones it started with';
type AcceptedMediaType = typeof ACCEPTED_IMAGE_TYPES[number];
type AcceptedFileType = typeof ACCEPTED_FILE_TYPES[number];

// One composer for every page (home, chat, dashboard sidebar, workflows,
// /double-agent), built on the shared frame in ./Composer, which sizes itself
// from its own width rather than the viewport. Width is always the container's;
// each variant's column only caps it.

// `default` (the panels) and `chat` (a conversation's page): the chat
// composer is compact and sits low, on the conversation's 1000px column with
// its 16/24px gutters, with a lighter outline and Autocomplete inside it.
// `landing` is `default` on the home page's 64rem column, as wide as the
// dashboards and apps below it.
type InputAreaVariant = 'default' | 'landing' | 'chat';
const ROOT: Record<InputAreaVariant, string> = {
  default: 'bg-background p-3 sm:p-4 pb-6',
  landing: 'bg-background p-3 sm:p-4 pb-6',
  chat: 'bg-background pt-1 pb-3',
};
const COLUMN: Record<InputAreaVariant, string> = {
  default: 'flex flex-col gap-2 mx-auto w-full max-w-[820px]',
  landing: 'flex flex-col gap-2 mx-auto w-full max-w-5xl',
  chat: 'flex flex-col gap-2 mx-auto w-full max-w-[1000px] px-4 sm:px-6',
};
// Room for two lines before the field starts to grow (one in a conversation);
// the skeleton reserves it too. Both breakpoints, to replace the field box's
// own `min-h-*` pair.
const FIELD_MIN_H: Record<InputAreaVariant, string> = {
  default: 'min-h-[84px] @xl:min-h-[84px]',
  landing: 'min-h-[84px] @xl:min-h-[84px]',
  chat: 'min-h-12 @xl:min-h-12',
};
// The chat composer's outline matches the chart cards'.
const SHELL: Record<InputAreaVariant, string | undefined> = {
  default: undefined,
  landing: undefined,
  chat: 'border-border shadow-[0_2px_10px_rgb(0_0_0/0.05)]',
};

interface InputAreaProps {
  onSend: (
    message: string,
    images?: ImageAttachment[],
    files?: FileAttachment[],
    sendOptions?: { notifyOnComplete?: boolean },
  ) => void;
  onStop?: () => void;
  /**
   * Send text into the run that's going instead of queueing it behind. Only
   * offered while `canSteer`; without it, sending during a run always queues.
   */
  onSteer?: (message: string) => Promise<SteerResult>;
  /** A run is executing (not merely queued) and can take a steer. */
  canSteer?: boolean;
  isLoading?: boolean;
  disabled?: boolean;
  placeholder?: string;
  /**
   * Text to put in the composer without sending, e.g. a fix prompt from a
   * certification review. Applied once per nonce, replacing what's typed.
   */
  draft?: { text: string; nonce: number };
  /** Called with the composer's text as it changes, e.g. to search alongside it. */
  onInputChange?: (text: string) => void;
  variant?: InputAreaVariant;
  /** The session's Sources (useChat's connectionIds); the picker shows only with two or more connections. */
  sources?: SourcesValue;
  /**
   * Offers an @ list of people to mention (MentionField). A message that
   * mentions someone invites them to the conversation as a viewer (POST /api/chat).
   */
  mentionTarget?: MentionTarget;
}

export function InputArea({
  onSend,
  onStop,
  onSteer,
  canSteer = false,
  isLoading = false,
  disabled = false,
  placeholder = 'Ask about your data...',
  draft,
  onInputChange,
  variant = 'default',
  sources,
  mentionTarget,
}: InputAreaProps) {
  const [input, setInput] = useState('');
  useEffect(() => {
    onInputChange?.(input);
  }, [input, onInputChange]);
  // Adjusted during render (not in an effect) so the draft lands in the same
  // commit as the click that produced it.
  const [appliedDraftNonce, setAppliedDraftNonce] = useState<number | undefined>(undefined);
  if (draft && draft.nonce !== appliedDraftNonce) {
    setAppliedDraftNonce(draft.nonce);
    setInput(draft.text);
  }
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const [files, setFiles] = useState<FileAttachment[]>([]);
  const [autocompleteEnabled, setAutocompleteEnabled] = useState(false);
  // Armed via the send-button caret menu. Sticky across sends — someone who wants
  // to be pinged once usually wants it for the whole sitting — but the send button
  // shows a bell while it's on so it's never a silent surprise.
  const [notifyOnComplete, setNotifyOnComplete] = useState(false);
  const [queuedMessage, setQueuedMessage] = useState<{
    text: string;
    images?: ImageAttachment[];
    files?: FileAttachment[];
    notifyOnComplete?: boolean;
  } | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const prevIsLoadingRef = useRef(isLoading);
  // Read after an awaited steer, when the render's isLoading may be stale.
  const isLoadingRef = useRef(isLoading);
  useEffect(() => {
    isLoadingRef.current = isLoading;
  }, [isLoading]);
  const { suggestion, acceptNextWord, acceptAll, clearSuggestion } = useAutocomplete(mentionTarget ? mentionsAsText(input) : input, autocompleteEnabled);
  const { isRecording, interimTranscript, toggleRecording, browserSupportsSpeechRecognition } =
    useSpeechInput({
      onAppend: (text) => setInput((prev) => prev + text),
    });
  const { model, setModel, available: availableModels } = useModelMode();
  // Admin-only: everyone else never sees it in the toolbar.
  const showModelPicker = availableModels.length > 1;

  // Load autocomplete preference from localStorage
  useEffect(() => {
    const stored = localStorage.getItem('autocomplete-enabled');
    if (stored === 'true') setAutocompleteEnabled(true);
  }, []);

  // Restore queued message from localStorage (survives page refresh)
  useEffect(() => {
    const stored = localStorage.getItem('queued-prompt');
    if (stored) {
      setQueuedMessage({ text: stored });
      localStorage.removeItem('queued-prompt');
    }
  }, []);

  // Auto-send queued message when loading ends
  useEffect(() => {
    if (prevIsLoadingRef.current && !isLoading && queuedMessage) {
      onSend(queuedMessage.text, queuedMessage.images, queuedMessage.files, {
        notifyOnComplete: queuedMessage.notifyOnComplete,
      });
      setQueuedMessage(null);
      localStorage.removeItem('queued-prompt');
    }
    prevIsLoadingRef.current = isLoading;
  }, [isLoading, queuedMessage, onSend]);

  const toggleAutocomplete = () => {
    setAutocompleteEnabled((prev) => {
      const next = !prev;
      localStorage.setItem('autocomplete-enabled', String(next));
      if (!next) clearSuggestion();
      return next;
    });
  };

  // Sync overlay styles with textarea's computed styles so text aligns exactly.
  // Must run after mount (overlayRef is always in DOM now, not conditionally rendered).
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    const overlay = overlayRef.current;
    if (!textarea || !overlay) return;
    const s = window.getComputedStyle(textarea);
    overlay.style.paddingTop = s.paddingTop;
    overlay.style.paddingBottom = s.paddingBottom;
    overlay.style.paddingLeft = s.paddingLeft;
    overlay.style.paddingRight = s.paddingRight;
    overlay.style.fontSize = s.fontSize;
    overlay.style.lineHeight = s.lineHeight;
    overlay.style.fontFamily = s.fontFamily;
    overlay.style.letterSpacing = s.letterSpacing;
    overlay.style.wordSpacing = s.wordSpacing;
    // Match border so inset-0 + border accounts for the same offset as the textarea
    overlay.style.borderWidth = s.borderWidth;
    overlay.style.borderStyle = 'solid';
    overlay.style.borderColor = 'transparent';
    overlay.style.boxSizing = s.boxSizing;
  }, []);

  // Focus a freshly applied draft so it can be edited or sent right away.
  const draftNonce = draft?.nonce;
  useEffect(() => {
    if (draftNonce === undefined) return;
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  }, [draftNonce]);

  // Auto-resize textarea
  useEffect(() => {
    const textarea = textareaRef.current;
    if (textarea) {
      textarea.style.height = 'auto';
      // ComposerField's `max-h-[40vh]` caps it.
      textarea.style.height = `${textarea.scrollHeight}px`;
    }
  }, [input]);

  const addImages = useCallback((imageFiles: File[]) => {
    for (const file of imageFiles) {
      if (images.length >= MAX_IMAGES) {
        toast.error(`You can attach up to ${MAX_IMAGES} images per message`);
        break;
      }
      if (file.size > MAX_IMAGE_SIZE) {
        toast.error(`${file.name} must be 5 MB or smaller`);
        continue;
      }
      if (!ACCEPTED_IMAGE_TYPES.includes(file.type as AcceptedMediaType)) {
        toast.error(`Can't attach ${file.name}. Use a JPEG, PNG, GIF, or WebP image.`);
        continue;
      }

      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result as string;
        const base64 = result.split(',')[1];
        const attachment: ImageAttachment = {
          id: crypto.randomUUID(),
          base64,
          mediaType: file.type as AcceptedMediaType,
          name: file.name,
        };
        setImages((prev) => {
          if (prev.length >= MAX_IMAGES) return prev;
          return [...prev, attachment];
        });
      };
      reader.readAsDataURL(file);
    }
  }, [images.length]);

  const addFiles = useCallback((docFiles: File[]) => {
    for (const file of docFiles) {
      if (files.length >= MAX_FILES) {
        toast.error(`You can attach up to ${MAX_FILES} files per message`);
        break;
      }

      const fileType = file.type || inferMimeType(file.name);
      if (!ACCEPTED_FILE_TYPES.includes(fileType as AcceptedFileType)) {
        toast.error(`Can't attach ${file.name}. Use a PDF, TXT, or CSV file.`);
        continue;
      }

      const isPdf = fileType === 'application/pdf';
      const maxSize = isPdf ? MAX_PDF_SIZE : MAX_TEXT_FILE_SIZE;
      const maxLabel = isPdf ? '20 MB' : '5 MB';
      if (file.size > maxSize) {
        toast.error(`${file.name} must be ${maxLabel} or smaller`);
        continue;
      }

      if (isPdf) {
        const reader = new FileReader();
        reader.onload = () => {
          const result = reader.result as string;
          const base64 = result.split(',')[1];
          const attachment: FileAttachment = {
            id: crypto.randomUUID(),
            content: base64,
            mediaType: 'application/pdf',
            encoding: 'base64',
            name: file.name,
          };
          setFiles((prev) => {
            if (prev.length >= MAX_FILES) return prev;
            return [...prev, attachment];
          });
        };
        reader.readAsDataURL(file);
      } else {
        const reader = new FileReader();
        reader.onload = () => {
          const text = reader.result as string;
          const attachment: FileAttachment = {
            id: crypto.randomUUID(),
            content: text,
            mediaType: fileType as 'text/plain' | 'text/csv',
            encoding: 'text',
            name: file.name,
          };
          setFiles((prev) => {
            if (prev.length >= MAX_FILES) return prev;
            return [...prev, attachment];
          });
        };
        reader.readAsText(file);
      }
    }
  }, [files.length]);

  const handlePickedFiles = useCallback((fileList: FileList | File[]) => {
    const allFiles = Array.from(fileList);
    const imageFiles: File[] = [];
    const docFiles: File[] = [];

    for (const file of allFiles) {
      const mimeType = file.type || inferMimeType(file.name);
      if (mimeType.startsWith('image/')) {
        imageFiles.push(file);
      } else {
        docFiles.push(file);
      }
    }

    if (imageFiles.length > 0) addImages(imageFiles);
    if (docFiles.length > 0) addFiles(docFiles);
  }, [addImages, addFiles]);

  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;

    const pastedFiles: File[] = [];
    for (let i = 0; i < items.length; i++) {
      const file = items[i].getAsFile();
      if (file) pastedFiles.push(file);
    }

    if (pastedFiles.length > 0) {
      e.preventDefault();
      handlePickedFiles(pastedFiles);
    }
  }, [handlePickedFiles]);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer?.files) {
      handlePickedFiles(e.dataTransfer.files);
    }
  }, [handlePickedFiles]);

  const removeImage = (id: string) => {
    setImages((prev) => prev.filter((img) => img.id !== id));
  };

  const removeFile = (id: string) => {
    setFiles((prev) => prev.filter((f) => f.id !== id));
  };

  // Text-only: the agent takes a steer as a plain user turn.
  const steerAvailable = !!onSteer && canSteer && images.length === 0 && files.length === 0;

  // Merges into a message already queued rather than replacing it: a steer that
  // falls back here can land after the user queued another one with ⌥Enter.
  const queueForLater = (text: string, msgImages?: ImageAttachment[], msgFiles?: FileAttachment[]) => {
    setQueuedMessage((prev) => {
      const next = prev
        ? {
            ...prev,
            text: `${prev.text}\n\n${text}`,
            images: [...(prev.images ?? []), ...(msgImages ?? [])],
            files: [...(prev.files ?? []), ...(msgFiles ?? [])],
          }
        : { text, images: msgImages, files: msgFiles, notifyOnComplete };
      localStorage.setItem('queued-prompt', next.text);
      return next;
    });
  };

  const steer = async (text: string) => {
    const result = await onSteer!(text);
    if (result === 'fallback') {
      // The run ended first: send it the ordinary way.
      if (isLoadingRef.current) queueForLater(text);
      else onSend(text, undefined, undefined, { notifyOnComplete });
    } else if (result === 'failed') {
      setInput((prev) => (prev ? prev : text));
    }
  };

  // `queue` forces the old behaviour while a run is going: hold the message and
  // send it as the next run once this one finishes.
  const handleSubmit = (opts?: { queue?: boolean }) => {
    if ((!input.trim() && images.length === 0 && files.length === 0) || disabled) return;

    const text = input.trim();
    // Checked before the composer clears, so an oversized paste isn't lost.
    if (text.length > MAX_MESSAGE_LENGTH) {
      toast.error(`Message must be ${MAX_MESSAGE_LENGTH.toLocaleString()} characters or fewer`);
      return;
    }
    const msgImages = images.length > 0 ? images : undefined;
    const msgFiles = files.length > 0 ? files : undefined;

    if (isLoading && steerAvailable && !opts?.queue) {
      void steer(text);
    } else if (isLoading) {
      queueForLater(text, msgImages, msgFiles);
    } else {
      onSend(text, msgImages, msgFiles, { notifyOnComplete });
    }

    setInput('');
    setImages([]);
    setFiles([]);
    clearSuggestion();
  };

  const handleEditQueued = () => {
    if (!queuedMessage) return;
    setInput(queuedMessage.text);
    if (queuedMessage.images) setImages(queuedMessage.images);
    if (queuedMessage.files) setFiles(queuedMessage.files);
    setQueuedMessage(null);
    localStorage.removeItem('queued-prompt');
    setTimeout(() => textareaRef.current?.focus(), 0);
  };

  const handleCancelQueue = () => {
    setQueuedMessage(null);
    localStorage.removeItem('queued-prompt');
  };

  const handleStop = () => {
    setQueuedMessage(null);
    localStorage.removeItem('queued-prompt');
    onStop?.();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // Tab: accept full suggestion. Only while one is showing, so Tab still
    // moves focus otherwise (and Shift+Tab always does).
    if (e.key === 'Tab' && suggestion && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const textarea = textareaRef.current;
      if (textarea && textarea.selectionStart === textarea.value.length) {
        e.preventDefault();
        const text = acceptAll();
        if (text) setInput((prev) => prev + text);
        return;
      }
    }
    if (e.key === 'ArrowRight' && suggestion) {
      const textarea = textareaRef.current;
      const isAtEnd = textarea && textarea.selectionStart === textarea.value.length;
      if (isAtEnd) {
        e.preventDefault();
        if (e.metaKey) {
          // Cmd+Right: accept full suggestion
          const text = acceptAll();
          if (text) setInput((prev) => prev + text);
        } else {
          // Right Arrow: accept one word
          const word = acceptNextWord();
          if (word) setInput((prev) => prev + word);
        }
        return;
      }
    }
    if (e.key === 'Escape' && suggestion) {
      e.preventDefault();
      clearSuggestion();
      return;
    }
    // ⌘. / Ctrl+. cycles the model without leaving the keyboard.
    if (e.key === '.' && (e.metaKey || e.ctrlKey) && showModelPicker) {
      e.preventDefault();
      const next = availableModels[(availableModels.indexOf(model) + 1) % availableModels.length];
      setModel(next);
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      // Predictive-text and IME keyboards (GBoard, pinyin, kana) fire Enter to
      // commit a candidate; sending there would ship a half-typed message.
      if (e.nativeEvent.isComposing) return;
      // Gated on pointer type, which is the only signal available: there is no
      // way to detect a soft keyboard. A coarse primary pointer means the
      // likely keyboard is on-screen and has no Shift+Enter, so Enter-to-send
      // would leave no way to type a newline at all; there, Enter inserts one
      // and the send button is the only way to submit. The hint below the
      // composer is gated on the same signal (`pointer-fine:`) so the two can't
      // disagree.
      if (window.matchMedia('(pointer: coarse)').matches) return;
      e.preventDefault();
      // ⌥Enter while a run is going: send after it finishes instead of into it.
      if (!isRecording) handleSubmit({ queue: e.altKey });
    }
  };

  const attachButton = (
    <Button
      type="button"
      variant="toolbar"
      size="round"
      onClick={() => fileInputRef.current?.click()}
      disabled={disabled || !!queuedMessage || (images.length >= MAX_IMAGES && files.length >= MAX_FILES)}
      title="Attach images or documents"
      // `title` never surfaces on touch, so without this the control is
      // unlabelled for VoiceOver.
      aria-label="Attach images or documents"
    >
      <ImageIcon className={COMPOSER_ICON} />
    </Button>
  );

  const fileInput = (
    <input
      ref={fileInputRef}
      type="file"
      accept="image/jpeg,image/png,image/gif,image/webp,.pdf,.csv,.txt,application/pdf,text/plain,text/csv"
      multiple
      className="hidden"
      onChange={(e) => {
        if (e.target.files) handlePickedFiles(e.target.files);
        e.target.value = '';
      }}
    />
  );

  const micButton = browserSupportsSpeechRecognition ? (
    <Button
      type="button"
      variant="toolbar"
      size="round"
      onClick={() => toggleRecording(input)}
      disabled={disabled || !!queuedMessage}
      className={
        isRecording
          ? 'text-red-500 hover:text-red-600 bg-red-50 hover:bg-red-100 dark:bg-red-950/30'
          : undefined
      }
      title={isRecording ? 'Stop recording' : 'Start voice input'}
      aria-label={isRecording ? 'Stop recording' : 'Start voice input'}
      aria-pressed={isRecording}
    >
      <MicIcon isRecording={isRecording} className={COMPOSER_ICON} />
    </Button>
  ) : null;

  const fieldValue = isRecording && interimTranscript
    ? input + (input.endsWith(' ') || input === '' ? '' : ' ') + interimTranscript
    : input;
  const fieldProps = {
    ref: textareaRef,
    className: FIELD_MIN_H[variant],
    onKeyDown: handleKeyDown,
    onPaste: handlePaste,
    placeholder: isRecording ? 'Listening...' : placeholder,
    readOnly: isRecording,
    disabled: disabled || !!queuedMessage,
    style: { caretColor: 'auto', background: 'transparent', position: 'relative', zIndex: 1 } as const,
    rows: 1,
  };
  const textField = (
  <div className="relative">
    {mentionTarget ? (
      // The box shows "@Jane Doe"; `input` holds the stored "@[Jane Doe](jane@acme.com)" that is sent.
      <MentionField
        {...fieldProps}
        as={ComposerField}
        target={mentionTarget}
        value={fieldValue}
        onValueChange={(v) => { if (!isRecording) setInput(v); }}
        notifyHint={(names) => `Notifies ${names}, and invites anyone who can't see this chat yet as a viewer`}
      />
    ) : (
      <ComposerField
        {...fieldProps}
        value={fieldValue}
        onChange={(e) => { if (!isRecording) setInput(e.target.value); }}
      />
    )}
    <div
      ref={overlayRef}
      aria-hidden
      className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words box-border"
      style={{ zIndex: 0, visibility: suggestion ? 'visible' : 'hidden' }}
    ><span className="invisible">{mentionTarget ? mentionsAsText(input) : input}</span>{suggestion && <span className="text-placeholder">{suggestion}</span>}</div>
  </div>
  );

  // Notify-when-done and send-after-this-run. A bell rather than a caret on the
  // send button, so the send button stays one round target; it's filled while
  // notify is armed (sticky across sends), so that's never a silent surprise.
  const sendOptions = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant={notifyOnComplete ? 'default' : 'toolbar'}
          size="round"
          disabled={disabled}
          aria-label="Send options"
          title={notifyOnComplete ? 'Send options (notifying when done)' : 'Send options'}
          className={notifyOnComplete ? 'hover:bg-primary/85' : undefined}
        >
          <BellIcon className={COMPOSER_ICON} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="top" className="w-64">
        {isLoading && steerAvailable && (
          <>
            <DropdownMenuItem
              onClick={() => handleSubmit({ queue: true })}
              disabled={!input.trim()}
              className="gap-2"
            >
              <ClockIcon className="h-4 w-4 shrink-0" />
              <span className="flex-1">Send after this run</span>
              <kbd className="text-[10px] text-placeholder">⌥↵</kbd>
            </DropdownMenuItem>
            <p className="px-2 pb-1.5 text-[11px] leading-snug text-muted-foreground">
              Press Enter to add your message to the running analysis. The agent will read it at its next step.
            </p>
          </>
        )}
        <DropdownMenuItem
          onClick={() => setNotifyOnComplete((prev) => !prev)}
          className="gap-2"
        >
          <BellIcon className="h-4 w-4 shrink-0" />
          <span className="flex-1">Notify me when done</span>
          {notifyOnComplete && <CheckIcon className="h-4 w-4 shrink-0" />}
        </DropdownMenuItem>
        <p className="px-2 py-1.5 text-[11px] leading-snug text-muted-foreground">
          {notifyOnComplete
            ? 'You’ll get a Slack DM when each run finishes.'
            : 'Get a Slack DM when the run finishes, so you can walk away.'}
        </p>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const sendControl =
    isLoading && !input.trim() && images.length === 0 && files.length === 0 ? (
      <Button
        onClick={handleStop}
        variant="secondary"
        size="round-lg"
        aria-label="Stop"
        title="Stop"
        className={COMPOSER_ACTION}
      >
        <StopIcon className="size-4" />
      </Button>
    ) : (
      <ComposerSend
        onClick={() => handleSubmit()}
        disabled={(!input.trim() && images.length === 0 && files.length === 0) || disabled}
        title={isLoading && steerAvailable ? 'Add to the running analysis' : isLoading ? 'Send when this run finishes' : 'Send'}
        aria-label={isLoading && steerAvailable ? 'Add to the running analysis' : isLoading ? 'Send when this run finishes' : 'Send'}
      />
    );

  const autocompleteToggle = (
    <span className="flex shrink-0 items-center gap-0.5">
      <button
        type="button"
        onClick={toggleAutocomplete}
        aria-pressed={autocompleteEnabled}
        title="Autocomplete"
        // Padding is the touch target; steps down at `md` like button.tsx.
        className={`flex shrink-0 items-center gap-1.5 px-3 py-2 md:px-2 md:py-0.5 rounded-full text-xs transition-colors ${
          autocompleteEnabled
            ? 'bg-primary text-primary-foreground'
            : 'bg-muted text-muted-foreground hover:bg-border'
        }`}
      >
        <SparklesIcon className="h-3 w-3" />
        {/* In a narrow chat composer (the dashboard's chat pane) the pill keeps
            to its icon, so Send never runs out of room; sr-only keeps its name. */}
        <span className={variant === 'chat' ? 'sr-only @sm:not-sr-only' : undefined}>Autocomplete</span>
      </button>
      {/* Hidden with the pill's label in a narrow chat composer, for the same room. */}
      <AutocompleteInfo className={variant === 'chat' ? 'hidden @sm:flex' : undefined} />
    </span>
  );

  const keyHint =
    isLoading && steerAvailable
      ? 'Enter to add to the running analysis, ⌥Enter to send after it, Shift+Enter for new line'
      : suggestion
        ? 'Tab to accept, → for one word, Esc to dismiss'
        : null;

  return (
    <div
      onDragOver={handleDragOver}
      onDrop={handleDrop}
      className={ROOT[variant]}
    >
      <div className={COLUMN[variant]}>
        {fileInput}
        {/* Image previews */}
        {images.length > 0 && (
          <div className="flex flex-wrap gap-2 px-1">
            {images.map((img) => (
              <div key={img.id} className="relative group">
                <img
                  src={`data:${img.mediaType};base64,${img.base64}`}
                  alt={img.name || 'Attached image'}
                  className="h-16 w-16 object-cover rounded-field border border-input"
                />
                <button
                  onClick={() => removeImage(img.id)}
                  aria-label={`Remove ${img.name || 'image'}`}
                  // Hover-gated on touch means an attachment you can never
                  // remove. Always visible, and thumb-sized, below `md` — the
                  // breakpoint `button.tsx` uses for its touch floor.
                  className="absolute -top-1.5 -right-1.5 h-6 w-6 md:h-5 md:w-5 rounded-full bg-primary text-primary-foreground flex items-center justify-center text-xs opacity-100 md:opacity-0 md:group-hover:opacity-100 transition-opacity"
                >
                  &times;
                </button>
              </div>
            ))}
          </div>
        )}

        {/* File attachment chips */}
        {files.length > 0 && (
          <div className="flex flex-wrap gap-2 px-1">
            {files.map((file) => (
              <div
                key={file.id}
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-field bg-muted border border-input text-sm group"
              >
                <FileIcon className="h-4 w-4 text-muted-foreground shrink-0" />
                <span className="text-foreground truncate max-w-[150px]">
                  {file.name}
                </span>
                <button
                  onClick={() => removeFile(file.id)}
                  aria-label={`Remove ${file.name}`}
                  // Same touch-target reasoning as the image remove button.
                  className="ml-0.5 h-6 w-6 md:h-4 md:w-4 rounded-full text-placeholder hover:text-foreground flex items-center justify-center text-xs opacity-100 md:opacity-0 md:group-hover:opacity-100 transition-opacity"
                >
                  &times;
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Queued message indicator */}
        {queuedMessage && (
          <div className="flex items-center gap-2 px-3 py-2 bg-muted rounded-field border border-input">
            <svg className="h-3.5 w-3.5 text-placeholder shrink-0 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
              <path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83" />
            </svg>
            <span className="text-xs text-muted-foreground shrink-0">Queued</span>
            <span className="text-sm text-foreground truncate flex-1">{mentionsAsText(queuedMessage.text)}</span>
            <button
              onClick={handleEditQueued}
              // Padding is the touch target here; steps down at `md` like button.tsx.
              className="p-2.5 md:p-1 rounded-full text-placeholder hover:text-yellow-500 hover:bg-yellow-50 dark:hover:bg-yellow-900/20 transition-colors shrink-0"
              title="Edit queued message"
            >
              <QueueEditIcon className="h-3.5 w-3.5" />
            </button>
            <button
              onClick={handleCancelQueue}
              className="p-2.5 md:p-1 rounded-full text-placeholder hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors shrink-0"
              title="Cancel queued message"
            >
              <XIcon className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* One card: the field, then a toolbar with attach (and the admin
            model picker) bottom left, send options, mic and send bottom right. */}
        <ComposerShell className={SHELL[variant]}>
          {textField}
          <ComposerToolbar>
            {attachButton}
            {showModelPicker && <ModelPicker />}
            {sources && (
              <SourcesPicker
                value={sources.value}
                onChange={sources.onChange}
                disabled={disabled}
                // A message sent during a run steers it (or waits for it), and a steer keeps the run's
                // Sources (steer/route.ts): changed picks here would show what the run isn't using.
                lockedReason={isLoading ? SOURCES_LOCKED_REASON : undefined}
              />
            )}
            {/* Only when Enter does something non-obvious: steering a running
                analysis, or accepting a suggestion. Gated on `pointer: fine`, the
                same predicate `handleKeyDown` uses, not on a width breakpoint: a
                tablet or a landscape phone matches `sm` but has no Shift+Enter, and
                there Enter inserts a newline. CSS rather than JS state, so there's
                nothing to hydrate and nothing to mismatch. Inside the toolbar row,
                whose height the buttons set, so showing it doesn't move the page.
                `title` because a narrow composer truncates it. */}
            {keyHint && (
              <p title={keyHint} className="hidden pointer-fine:block min-w-0 flex-1 truncate px-2 text-[11px] text-placeholder text-center">
                {keyHint}
              </p>
            )}
            <div className="ml-auto flex items-center gap-1 @xl:gap-1.5">
              {variant === 'chat' && autocompleteToggle}
              {sendOptions}
              {micButton}
              {sendControl}
            </div>
          </ComposerToolbar>
        </ComposerShell>
      </div>
      {variant !== 'chat' && <div className="flex justify-center mt-5">{autocompleteToggle}</div>}
    </div>
  );
}

/**
 * Loading placeholder with the composer's exact box: built from the same
 * constants, so the page doesn't jump when the real one mounts and the two
 * can't drift apart.
 */
export function InputAreaSkeleton({ variant = 'default' }: { variant?: InputAreaVariant } = {}) {
  return (
    <div className={ROOT[variant]} aria-hidden>
      <div className={COLUMN[variant]}>
        <ComposerShell className={SHELL[variant]}>
          <div className={cn(COMPOSER_FIELD_BOX, FIELD_MIN_H[variant])}>
            <Skeleton className="h-[22px] @xl:h-[27px] w-1/2 rounded-full" />
          </div>
          <ComposerToolbar>
            <Skeleton className="size-9 rounded-full" />
            <div className="ml-auto flex items-center gap-1 @xl:gap-1.5">
              {variant === 'chat' && <Skeleton className="h-8 md:h-5 w-28 rounded-full" />}
              <Skeleton className="size-9 rounded-full" />
              <Skeleton className="size-9 rounded-full" />
              <Skeleton className={`size-10 ${COMPOSER_ACTION} rounded-full`} />
            </div>
          </ComposerToolbar>
        </ComposerShell>
      </div>
      {/* The Autocomplete toggle's height, which steps down at `md`. */}
      {variant !== 'chat' && (
        <div className="flex justify-center mt-5">
          <Skeleton className="h-8 md:h-5 w-28 rounded-full" />
        </div>
      )}
    </div>
  );
}

function inferMimeType(filename: string): string {
  const ext = filename.toLowerCase().split('.').pop();
  switch (ext) {
    case 'pdf': return 'application/pdf';
    case 'csv': return 'text/csv';
    case 'txt': return 'text/plain';
    case 'jpg':
    case 'jpeg': return 'image/jpeg';
    case 'png': return 'image/png';
    case 'gif': return 'image/gif';
    case 'webp': return 'image/webp';
    default: return '';
  }
}

function BellIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M10.268 21a2 2 0 0 0 3.464 0" />
      <path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326" />
    </svg>
  );
}

function CheckIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

function StopIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="currentColor"
      className={className}
    >
      <rect x="6" y="6" width="12" height="12" rx="2" />
    </svg>
  );
}

function ImageIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
      <circle cx="9" cy="9" r="2" />
      <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
    </svg>
  );
}

function FileIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
    </svg>
  );
}

function MicIcon({ className, isRecording }: { className?: string; isRecording?: boolean }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`${className ?? 'h-5 w-5'} ${isRecording ? 'animate-pulse' : ''}`}
    >
      <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
      <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
      <line x1="12" x2="12" y1="19" y2="22" />
    </svg>
  );
}

function QueueEditIcon({ className }: { className?: string }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
      <path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z" />
    </svg>
  );
}

function ClockIcon({ className }: { className?: string }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 6v6l4 2" />
    </svg>
  );
}

function XIcon({ className }: { className?: string }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  );
}

/** How autocomplete works, beside its toggle. */
function AutocompleteInfo({ className }: { className?: string }) {
  return (
    <TapTooltip
      hint={
        <>
          Suggests the rest of your prompt as you type, from a small word-prediction model that runs in your browser.
          It doesn&apos;t call a hosted AI model, and nothing you type is sent anywhere to make a suggestion. Tab
          accepts one.
        </>
      }
    >
      <button
        type="button"
        aria-label="How autocomplete works"
        className={cn('flex shrink-0 items-center justify-center rounded-full p-2 md:p-0.5 text-muted-foreground hover:text-foreground transition-colors', className)}
      >
        <Info className="h-3.5 w-3.5" />
      </button>
    </TapTooltip>
  );
}

function SparklesIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z" />
      <path d="M20 3v4" />
      <path d="M22 5h-4" />
      <path d="M4 17v2" />
      <path d="M5 18H3" />
    </svg>
  );
}
