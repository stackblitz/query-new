// Warehouse usage as the Usage and platform pages print it. No
// imports: the platform console is a client component.

/** Query time in seconds, as Settings → Databases' Usage tab prints it ("98.1 s"). */
export function formatQuerySeconds(durationMs: number): string {
  return `${(durationMs / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })} s`;
}

/** Bytes in binary units with the engines' console labels (10 GiB reads "10 GB"); "—" when the engine reported none. */
export function formatQueryBytes(bytes: number | null): string {
  if (bytes === null) return '—';
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const text = Number.isInteger(v) || v >= 100 ? String(Math.round(v)) : v.toFixed(1).replace(/\.0$/, '');
  return `${text} ${units[i]}`;
}
