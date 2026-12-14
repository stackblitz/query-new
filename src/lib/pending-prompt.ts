export interface PendingPrompt {
  prompt: string;
  mode: 'chat' | 'dashboard';
  title?: string;
  /** Carries "notify me when done" across the homepage → /dashboard/[id] hop. */
  notifyOnComplete?: boolean;
  /** The composer's Sources picks, for the dashboard chat's first message; none = every connection. */
  connectionIds?: string[];
}

const KEY_PREFIX = 'query-new-pending-prompt-';

function generateNonce(): string {
  return Math.random().toString(36).slice(2, 8);
}

export function writePendingPrompt(data: PendingPrompt): string | null {
  const nonce = generateNonce();
  try {
    localStorage.setItem(`${KEY_PREFIX}${nonce}`, JSON.stringify(data));
    return nonce;
  } catch {
    return null;
  }
}

export function readPendingPrompt(nonce: string): PendingPrompt | null {
  const key = `${KEY_PREFIX}${nonce}`;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    localStorage.removeItem(key);
    const parsed = JSON.parse(raw);
    if (parsed && (parsed.mode === 'chat' || parsed.mode === 'dashboard') && typeof parsed.prompt === 'string') {
      return parsed as PendingPrompt;
    }
    return null;
  } catch {
    return null;
  }
}

export function cleanupPendingPrompt(nonce: string): void {
  try {
    localStorage.removeItem(`${KEY_PREFIX}${nonce}`);
  } catch {
    // ignore
  }
}

export function buildHashFragment(nonce: string): string {
  return `#pn=${nonce}`;
}

export function parseHashFragment(hash: string): string | null {
  const match = hash.match(/^#pn=([a-z0-9]+)$/);
  return match ? match[1] : null;
}
