// Database adapters, Snowflake's included. Adapters live in
// ./adapters, their settings schemas in ./settings (org.yaml `connections`
// validates with them, W.6), and ./connections resolves an org's connections;
// nothing here is wired into the agent tools or the settings UI yet (W.9, W.10).

export * from './types';
export { DIALECTS, getDialect, type Dialect, type Grammar, type FormatterLanguage } from './dialects';
export { scanSql, scanSqlWithVariants, sourceIndex, type LexRules, type ScanResult } from './sql-lexer';
export { checkReadOnlySql, assertReadOnlySql, SqlRefusedError, type ReadOnlyVerdict } from './read-only';
export { applyRowLimit, topLevelRowLimit, type RowLimited, type TopLevelLimit } from './row-limit';
export { toJsonSafe, int64ToJson, decimalToJson, dateOnly, dedupeColumnNames } from './normalize';
export { QueryTimeoutError, ResultTooLargeError } from './errors';
export { DEFAULT_RESULT_MAX_BYTES, LARGE_RESULT_MAX_BYTES, ResultBudget, estimateBytes } from './result-size';
export { CheckList, DeadlineError, beforeDeadline, redactSecrets, filterTables, likeToRegExp, connectionHostProblem } from './checks';
export { TENANT_HOST_POLICY, HostRefusedError, type HostPolicy } from '@/lib/net/host-policy';
