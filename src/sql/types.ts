import type { SchemaColumn } from "../column-schema";
import type { AggregationType } from "../column-vocabulary";
import type { FooterAggregateValues } from "../footer-aggregate-value";
import type { GridView } from "../grid-view";
import type { SqlFragment } from "./fragment";

export type SqlDialect = "postgres" | "snowflake";
export type SqlColumnType =
  | "text"
  | "number"
  | "date"
  | "timestamp"
  | "timestamptz"
  | "text[]";
export interface SqlGridColumn<TRow extends object = Record<string, unknown>>
  extends SchemaColumn<TRow> {
  sqlType?: SqlColumnType;
  /** Set false only when the SELECT output cannot be null, including after joins. */
  sqlNullable?: boolean;
}
export interface GridPage {
  limit: number;
  offset: number;
}
export interface GridRequest {
  view: GridView;
  page: GridPage;
}
/** One distinct value of `view.group`, over the filtered set rather than the page.
 *  `key` is null when the grouped value is null. Later per-group metrics can
 *  sit beside `count` without a second result. */
export interface GridGroup {
  key: string | null;
  count: number;
}
/** A footer metric. Chosen by the application, not read from the request body. */
export interface GridAggregateMetric {
  field: string;
  kind: AggregationType;
}
export interface GridResult<TRow> {
  rows: TRow[];
  total?: number;
  page: GridPage;
  /** Present only when the view groups. Ordered like the row grouping. */
  groups?: readonly GridGroup[];
  /** True when `groups` was cut at {@link MAX_GRID_GROUPS}. */
  groupsTruncated?: boolean;
  /** Aggregates over every filtered row, not the page. */
  aggregates?: FooterAggregateValues;
}
export interface GridQueryInput<TRow extends object> extends GridRequest {
  columns: readonly SqlGridColumn<TRow>[];
  count: boolean;
  maxLimit?: number;
  timeZone: string;
  /** Civil day rolling dates resolve against. Defaults to today in `timeZone`. */
  today?: string;
  aggregates?: readonly GridAggregateMetric[];
  signal?: AbortSignal;
}
/** Distinct groups returned with one page. Past this the summary is truncated. */
export const MAX_GRID_GROUPS = 500;
export interface GridSource<TRow extends object> {
  query(input: GridQueryInput<TRow>): Promise<GridResult<TRow>>;
}
export interface SqlSourceOptions {
  query: SqlFragment;
  /** Unique, non-null output column; may be absent from displayed columns. */
  rowKey: string;
}
