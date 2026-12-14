'use client';

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { AppWindow, Check, Copy, Eye, EyeOff, KeyRound, Loader2, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { formatDate as formatShownDate } from '@/lib/format-date';

interface TokenSummary {
  id: string;
  name: string;
  prefix: string;
  lastUsedAt: string | null;
  createdAt: string;
  /** Set for an app that signed in with OAuth; null for a personal token. */
  oauthClientName: string | null;
}

function formatDate(value: string | null): string {
  if (!value) return 'Never';
  return formatShownDate(value);
}

/**
 * The URL to advertise as the connector endpoint.
 *
 * `mcpUrl` is derived server-side from the request host, which is right as long
 * as the app actually sees the client-facing Host — but a proxy that rewrites
 * it, or a render outside a request scope, falls back to the production host,
 * and a preview then tells you to connect to prod. In the browser there is no
 * ambiguity: the origin the user is reading this on IS the origin their MCP
 * client has to call. So prefer `window.location.origin` and keep the server
 * value for the pre-hydration paint, which keeps the markup matching.
 */
const noSubscribe = () => () => {};

function useAdvertisedMcpUrl(serverUrl: string): string {
  return useSyncExternalStore(
    noSubscribe,
    () => `${window.location.origin}/mcp`,
    () => serverUrl,
  );
}

/**
 * Personal MCP / API tokens: create, list, revoke. Apps that signed in with
 * OAuth are listed with them, to disconnect the same way.
 *
 * The raw secret exists only in `justCreated` — it is returned once by the API
 * and never retrievable again, so the UI has to make copying it feel
 * consequential rather than incidental.
 */
export function McpTokenManager({ mcpUrl, productName }: { mcpUrl: string; productName: string }) {
  const [tokens, setTokens] = useState<TokenSummary[]>([]);
  const [canCreate, setCanCreate] = useState(false);
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [justCreated, setJustCreated] = useState<{
    name: string;
    token: string;
    prefix: string;
  } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [revealed, setRevealed] = useState(false);
  const url = useAdvertisedMcpUrl(mcpUrl);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/tokens');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'Could not load tokens');
      setTokens(data.tokens ?? []);
      setCanCreate(Boolean(data.can_create));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not load tokens');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  const handleCreate = async () => {
    const trimmed = name.trim();
    if (!trimmed) return;

    setCreating(true);
    try {
      const res = await fetch('/api/tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmed }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'Could not create token');
      setJustCreated({
        name: data.token.name,
        token: data.token.token,
        prefix: data.token.prefix,
      });
      setRevealed(false);
      setName('');
      void load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not create token');
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (token: TokenSummary) => {
    const question = token.oauthClientName
      ? `Disconnect "${token.name}"? It stops working immediately, until you connect it again.`
      : `Revoke "${token.name}"? Any connector or script using it stops working immediately.`;
    if (!confirm(question)) {
      return;
    }
    try {
      const res = await fetch(`/api/tokens/${token.id}`, { method: 'DELETE' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error ?? 'Could not revoke token');
      }
      toast.success(`${token.oauthClientName ? 'Disconnected' : 'Revoked'} "${token.name}"`);
      setTokens((prev) => prev.filter((t) => t.id !== token.id));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not revoke token');
    }
  };

  const copy = async (value: string, key: string) => {
    await navigator.clipboard.writeText(value);
    setCopied(key);
    setTimeout(() => setCopied(null), 2000);
  };

  // Plain `add`, no `timeout`: analysisTimeoutMs is under Claude Code's 60s
  // first-byte timer, so the default entry is already correct. `add` has no
  // flag for `timeout` — if that deadline is ever raised near 60s this has to
  // go back to `add-json`.
  const setupCommand = (token: string) =>
    `claude mcp add --transport http query-new ${url} --header "Authorization: Bearer ${token}"`;

  const claudeCodeCommand = justCreated ? setupCommand(justCreated.token) : '';
  // Masking is about shoulder-surfing, screenshots and screen-shares — the one
  // moment the secret is on screen is also when people are most likely to be
  // sharing it. It is display-only: the real value still backs both Copy
  // buttons, so what lands on the clipboard is always the working token.
  // The prefix comes from the create response, so the masked form matches the
  // token list below character for character rather than re-deriving the rule.
  const maskedToken = justCreated ? `${justCreated.prefix}${'•'.repeat(32)}` : '';
  const shownToken = revealed ? justCreated?.token ?? '' : maskedToken;
  const shownCommand =
    revealed || !justCreated
      ? claudeCodeCommand
      : claudeCodeCommand.replace(justCreated.token, maskedToken);
  // Same command with a placeholder, so the steps are useful before a token
  // exists and after the one-time reveal is dismissed.
  const claudeCodeTemplate = setupCommand('<token>');

  return (
    <div className="space-y-5">
      <div className="space-y-2 text-sm text-muted-foreground">
        {/* The card description above already says what this is for; repeating
            it here just pushes the endpoint further down the page. */}
        <div className="flex items-center gap-2">
          <code className="min-w-0 rounded bg-muted px-2 py-1 text-xs">{url}</code>
          <Button variant="ghost" size="sm" onClick={() => copy(url, 'url')}>
            {copied === 'url' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          </Button>
        </div>
      </div>

      <div className="space-y-3 rounded-md border border-border bg-muted/30 p-4">
        <p className="text-sm font-medium">How to add it</p>
        <ol className="space-y-2 text-xs text-muted-foreground list-decimal pl-4">
          <li>
            <span className="font-medium text-foreground">Web / desktop / mobile apps:</span>{' '}
            Settings → Connectors → Add custom connector → paste the URL above, with no header.
            Then select Connect and sign in to {productName}. No token needed: each person signs in
            as themselves, so don&apos;t share a connector set up with your own token.
          </li>
          <li>
            <span className="font-medium text-foreground">Command line and scripts:</span> generate a
            token below and copy it (it is shown only once), then run this in your terminal,
            replacing <code>&lt;token&gt;</code>:
            <div className="mt-1.5 flex items-center gap-2">
              <code className="min-w-0 flex-1 rounded bg-muted px-2 py-1.5">
                {claudeCodeTemplate}
              </code>
              <Button
                size="sm"
                variant="outline"
                onClick={() => copy(claudeCodeTemplate, 'template')}
              >
                {copied === 'template' ? (
                  <Check className="h-3.5 w-3.5" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
              </Button>
            </div>
            <p className="mt-1.5">
              No extra timeout to set. An analysis that takes longer than 30 seconds comes back as
              a link to follow up on, so the call always answers well inside the 60-second limit
              some clients enforce.
            </p>
          </li>
          <li>
            Ask {productName} a question about company data. Conversations started this way show up in your
            history with an <span className="font-medium text-foreground">MCP</span> badge.
          </li>
        </ol>
      </div>

      {justCreated && (
        <div className="space-y-3 rounded-md border border-amber-500/40 bg-amber-500/5 p-4">
          <p className="text-sm font-medium">
            Copy your token now — it will not be shown again.
          </p>
          <p className="text-xs text-muted-foreground">
            Hidden by default. Copy puts the real token on your clipboard; use the eye only if you
            need to read it out.
          </p>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 rounded bg-muted px-2 py-1.5 text-xs">
              {shownToken}
            </code>
            <Button
              size="sm"
              variant="outline"
              onClick={() => setRevealed((v) => !v)}
              aria-label={revealed ? 'Hide token' : 'Show token'}
              title={revealed ? 'Hide token' : 'Show token'}
            >
              {revealed ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            </Button>
            <Button
              size="sm"
              aria-label="Copy token"
              title="Copy token"
              onClick={() => copy(justCreated.token, 'token')}
            >
              {copied === 'token' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            </Button>
          </div>
          <div className="space-y-1.5">
            <p className="text-xs text-muted-foreground">
              The token acts as you. Keep it to yourself: web, desktop and mobile apps sign in
              instead.
            </p>
            <p className="text-xs text-muted-foreground">Command line example:</p>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 rounded bg-muted px-2 py-1.5 text-xs">
                {shownCommand}
              </code>
              <Button
                size="sm"
                variant="outline"
                aria-label="Copy command"
                title="Copy command"
                onClick={() => copy(claudeCodeCommand, 'cmd')}
              >
                {copied === 'cmd' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              </Button>
            </div>
          </div>
          <Button size="sm" variant="ghost" onClick={() => setJustCreated(null)}>
            I&apos;ve saved it
          </Button>
        </div>
      )}

      {canCreate && (
        <div className="flex flex-wrap gap-2">
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleCreate();
            }}
            placeholder="Token name (e.g. Work laptop)"
            maxLength={60}
            className="w-64"
          />
          <Button onClick={handleCreate} disabled={creating || !name.trim()}>
            {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
            Generate token
          </Button>
        </div>
      )}

      {!canCreate && !loading && (
        <p className="text-sm text-muted-foreground">
          MCP tokens aren&apos;t enabled for your account yet.
        </p>
      )}

      {loading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : tokens.length === 0 ? (
        <p className="text-sm text-muted-foreground">No tokens or connected apps yet.</p>
      ) : (
        <div className="divide-y rounded-md border">
          {tokens.map((token) => (
            <div key={token.id} className="flex items-center justify-between gap-3 p-3">
              <div className="flex min-w-0 items-center gap-3">
                {token.oauthClientName ? (
                  <AppWindow className="h-4 w-4 shrink-0 text-muted-foreground" />
                ) : (
                  <KeyRound className="h-4 w-4 shrink-0 text-muted-foreground" />
                )}
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{token.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {/* A grant's prefix changes on every refresh, so it identifies nothing. */}
                    {token.oauthClientName ? 'Signed in' : <code>{token.prefix}…</code>} · {token.oauthClientName ? 'connected' : 'created'}{' '}
                    {formatDate(token.createdAt)} · last used {formatDate(token.lastUsedAt)}
                  </p>
                </div>
              </div>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => handleRevoke(token)}
                aria-label={`${token.oauthClientName ? 'Disconnect' : 'Revoke'} ${token.name}`}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
