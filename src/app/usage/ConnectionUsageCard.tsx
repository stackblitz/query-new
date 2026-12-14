import { Card, CardContent } from '@/components/ui/card';
import type { ConnectionUsageRow } from '@/lib/warehouse/connection-usage';
import { formatQueryBytes, formatQuerySeconds } from '@/lib/warehouse/usage-format';

/**
 * Warehouse usage per connection over the last 30 days (W.11, W.12):
 * queries, query time and bytes, the last only from engines that report them.
 * Read-only; null when it couldn't be read.
 */
export function ConnectionUsageCard({ rows }: { rows: ConnectionUsageRow[] | null }) {
  return (
    <Card>
      <CardContent className="space-y-2 text-sm">
        <p className="font-medium">Warehouse usage by connection (last 30 days)</p>
        {!rows ? (
          <p className="text-muted-foreground">Unavailable (see server logs)</p>
        ) : rows.length === 0 ? (
          <p className="text-muted-foreground">No warehouse queries in the last 30 days</p>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[480px]" aria-label="Warehouse usage by connection">
                <thead>
                  <tr className="border-b text-muted-foreground">
                    <th className="text-left py-2 pr-4 font-medium">Connection</th>
                    <th className="text-right py-2 px-4 font-medium">Queries</th>
                    <th className="text-right py-2 px-4 font-medium">Query time</th>
                    <th className="text-right py-2 pl-4 font-medium">Bytes processed</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.connectionId} className="border-b last:border-0">
                      <th scope="row" className="text-left py-2 pr-4 font-medium">
                        {r.connectionId}
                      </th>
                      <td className="text-right py-2 px-4 tabular-nums">{r.queries.toLocaleString('en-US')}</td>
                      <td className="text-right py-2 px-4 tabular-nums">{formatQuerySeconds(r.durationMs)}</td>
                      <td className="text-right py-2 pl-4 tabular-nums">{formatQueryBytes(r.bytesProcessed)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="text-xs text-muted-foreground">Bytes only where the engine reports them (BigQuery, ClickHouse); — for the others.</p>
          </>
        )}
      </CardContent>
    </Card>
  );
}
