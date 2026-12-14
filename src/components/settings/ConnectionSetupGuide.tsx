import ReactMarkdown from 'react-markdown';
import type { FormValues } from '@/lib/warehouse/forms';
import { setupGuideFor } from '@/lib/warehouse/guides';
import type { ConnectionType } from '@/lib/warehouse/settings';
import { MARKDOWN_COMPONENTS } from './markdown-components';

/**
 * The engine's setup guide, its SQL naming what the form holds so
 * far: beside the Connect fields, or folded under them on a narrow screen.
 * Links and images show as their text, since the guide quotes what was typed.
 */
export function ConnectionSetupGuide({ type, values, folded }: { type: ConnectionType; values: FormValues; folded: boolean }) {
  const guide = (
    <ReactMarkdown components={MARKDOWN_COMPONENTS} disallowedElements={['a', 'img']} unwrapDisallowed>
      {setupGuideFor(type, values)}
    </ReactMarkdown>
  );
  if (folded) {
    return (
      <details aria-label="Setup guide" className="rounded-md border p-3 [&_pre]:break-words [&_pre]:whitespace-pre-wrap">
        <summary className="cursor-pointer text-sm font-medium">Setup guide: create a read-only user</summary>
        {guide}
      </details>
    );
  }
  return (
    <aside aria-label="Setup guide" className="max-h-[36rem] min-w-0 overflow-y-auto rounded-md border p-4 [&_pre]:break-words [&_pre]:whitespace-pre-wrap">
      {guide}
    </aside>
  );
}
