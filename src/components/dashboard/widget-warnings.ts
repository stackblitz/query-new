import { toast } from 'sonner';
import type { PortabilityWarning } from '@/lib/dashboards/portable';

const SHOWN_WARNINGS = 5;

/**
 * Shows the warnings a dashboard write returned (duplicate, restore: each widget
 * left unbound from its connection), in the import note's format.
 * Otherwise the widget fails only at its next refresh, which reads as a data bug.
 * The toast stays until dismissed: it names widgets to fix, too long to read in 4s.
 * It names the first SHOWN_WARNINGS and counts the rest: sonner puts the close
 * button on the toast's top edge and caps no height, so a toast taller than the
 * screen (a bottom-center one grows upward) could no longer be closed.
 * Returns whether there was anything to show, so the caller skips its success toast.
 */
export function toastWidgetWarnings(done: string, warnings: Pick<PortabilityWarning, 'widget' | 'detail'>[] | undefined): boolean {
  if (!warnings?.length) return false;
  const more = warnings.length - SHOWN_WARNINGS;
  toast.warning(
    `${done} with ${warnings.length} note(s): ` +
      warnings.slice(0, SHOWN_WARNINGS).map((w) => `${w.widget} — ${w.detail}`).join('; ') +
      (more > 0 ? `; and ${more} more` : ''),
    { duration: Infinity, closeButton: true },
  );
  return true;
}
