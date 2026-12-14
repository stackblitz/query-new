import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';
import type { OrgYaml } from '@/lib/org-config/schema';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

const ORG = 'org-a';

// The stored org.yaml; undefined = none saved.
let stored: OrgYaml | undefined;
vi.mock('@/lib/org-config/current', () => ({ getOrgSection: async (_orgId: string, name: keyof OrgYaml) => stored?.[name] }));
const orgSections = (orgYaml: string) => parseOrgConfigFiles({ orgYaml }).org;
// The stored secrets by ref; any other resolves to `resolved <ref>`.
const secretValues: Record<string, string> = {};
vi.mock('@/lib/org-config/secrets', () => ({ resolveSecretRef: async (ref: string) => secretValues[ref] ?? `resolved ${ref}` }));

const { fetchToolWidgetData } = await import('./index');

const linearWidget = { kind: 'tool' as const, tool: 'list_linear_projects', args: {} };
const projects = { data: { projects: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };

afterEach(() => {
  stored = undefined;
  for (const ref of Object.keys(secretValues)) delete secretValues[ref];
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('fetchToolWidgetData', () => {
  it('refuses to refresh a widget whose connector the org config leaves off, without calling it', async () => {
    vi.stubEnv('LINEAR_API_KEY', 'lin_env');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    stored = orgSections('');
    await expect(fetchToolWidgetData(ORG, linearWidget, [], {})).rejects.toThrow(
      "list_linear_projects is not configured for this org, so this widget can't refresh",
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refreshes with the stored integration\'s secret', async () => {
    const fetchSpy = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(projects)));
    vi.stubGlobal('fetch', fetchSpy);
    stored = orgSections('integrations:\n  linear:\n    apiKeyRef: secret:LINEAR\n');
    expect(await fetchToolWidgetData(ORG, linearWidget, [], {})).toMatchObject({ rows: [] });
    expect((fetchSpy.mock.calls[0][1]?.headers as Record<string, string>).Authorization).toBe('resolved secret:LINEAR');
  });

  // A key saved with a line break inside it (two lines pasted): fetch refuses the header and its
  // error quotes the value, which refresh shows an editor and certification the agent.
  describe('takes a stored key with a line break out of the tool\'s error', () => {
    // fetch's own header check (undici), without a request.
    const headerCheckingFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      new Headers(init?.headers);
      return new Response('{}');
    });
    const front = { kind: 'tool' as const, tool: 'list_recent_conversations', args: {} };

    it.each([
      ['Linear', '\n', linearWidget, 'integrations:\n  linear:\n    apiKeyRef: secret:LINEAR\n', 'secret:LINEAR', 'Headers.append: "[redacted]" is an invalid header value.'],
      ['Front', '\r\n', front, 'integrations:\n  front:\n    tokenRef: secret:FRONT\n    inboxIds: [inb_1]\n', 'secret:FRONT', 'Headers.append: "Bearer [redacted]" is an invalid header value.'],
    ])('%s, broken by %j', async (_, lineBreak, widget, orgYaml, ref, message) => {
      const key = `zz_key_FIRSTLINE${lineBreak}SECONDLINE`;
      secretValues[ref] = key;
      stored = orgSections(orgYaml);
      vi.stubGlobal('fetch', headerCheckingFetch);
      const error = await fetchToolWidgetData(ORG, widget, [], {}).then(
        () => expect.unreachable(),
        (err: unknown) => err as Error,
      );
      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toBe(message);
      expect(error.stack).not.toContain('FIRSTLINE');
    });

    // With no stored config the deployment's own org reads the env, never the resolver.
    it('Linear, read from the env', async () => {
      vi.stubEnv('LINEAR_API_KEY', 'zz_key_FIRSTLINE\nSECONDLINE');
      vi.stubGlobal('fetch', headerCheckingFetch);
      const error = await fetchToolWidgetData(SINGLE_ORG_ID, linearWidget, [], {}).then(
        () => expect.unreachable(),
        (err: unknown) => err as Error,
      );
      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toBe('Headers.append: "[redacted]" is an invalid header value.');
      expect(error.stack).not.toContain('FIRSTLINE');
    });

    it('and each of its lines, when the error breaks the key its own way', async () => {
      secretValues['secret:LINEAR'] = 'zz_key_FIRSTLINE\r\nSECONDLINE';
      stored = orgSections('integrations:\n  linear:\n    apiKeyRef: secret:LINEAR\n');
      vi.stubGlobal('fetch', async () => {
        throw new Error('Linear refused the key "zz_key_FIRSTLINE\nSECONDLINE" (zz_key_FIRSTLINE\\r\\nSECONDLINE)');
      });
      await expect(fetchToolWidgetData(ORG, linearWidget, [], {})).rejects.toThrow(/^Linear refused the key "\[redacted\]\n\[redacted\]" \(\[redacted\]\\r\\n\[redacted\]\)$/);
    });

    // fetch trims the value before it quotes it, and a line this short isn't taken out on its own.
    it('and the trimmed key, when it was saved with a space around it', async () => {
      secretValues['secret:LINEAR'] = 'zz_key_FIRSTLINE\nabc ';
      stored = orgSections('integrations:\n  linear:\n    apiKeyRef: secret:LINEAR\n');
      vi.stubGlobal('fetch', headerCheckingFetch);
      await expect(fetchToolWidgetData(ORG, linearWidget, [], {})).rejects.toThrow(
        /^Headers\.append: "\[redacted\]" is an invalid header value\.$/,
      );
    });
  });

  // fetch's timeout rejects with a DOMException, whose `message` has a getter only.
  describe('returns an error whose message can\'t be assigned', () => {
    it('unchanged, when it quotes no secret', async () => {
      secretValues['secret:LINEAR'] = 'zz_key_VALID';
      stored = orgSections('integrations:\n  linear:\n    apiKeyRef: secret:LINEAR\n');
      const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      vi.stubGlobal('fetch', async () => {
        throw timeout;
      });
      const error = await fetchToolWidgetData(ORG, linearWidget, [], {}).then(
        () => expect.unreachable(),
        (err: unknown) => err,
      );
      expect(error).toBe(timeout);
      expect(timeout.message).toBe('The operation was aborted due to timeout');
    });

    it('without the secret, when it quotes one', async () => {
      secretValues['secret:LINEAR'] = 'zz_key_VALID';
      stored = orgSections('integrations:\n  linear:\n    apiKeyRef: secret:LINEAR\n');
      const refused = new DOMException('Refused zz_key_VALID', 'NetworkError');
      vi.stubGlobal('fetch', async () => {
        throw refused;
      });
      const error = await fetchToolWidgetData(ORG, linearWidget, [], {}).then(
        () => expect.unreachable(),
        (err: unknown) => err as DOMException,
      );
      expect(error).toBe(refused);
      expect(error.name).toBe('NetworkError');
      expect(error.message).toBe('Refused [redacted]');
    });
  });
});
