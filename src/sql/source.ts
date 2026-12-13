import type { AggregationType } from "../column-vocabulary";
import type { FooterAggregateValues } from "../footer-aggregate-value";
import { groupSortDirection } from "../layout/model";
import { compileGridQuery } from "./compiler";
import { sqlDialect } from "./dialect";
import { GridConfigError } from "./errors";
import {
  identifier,
  type SqlFragment,
  type SqlValue,
  sql,
  syntax,
} from "./fragment";
import { parseGridRequest } from "./request";
import {
  type GridGroup,
  type GridSource,
  MAX_GRID_GROUPS,
  type SqlDialect,
  type SqlSourceOptions,
} from "./types";

export type SqlExecutor = (
  text: string,
  values: SqlValue[],
  signal?: AbortSignal,
) => Promise<unknown[]>;
export function createSqlSource<TRow extends object>(
  options: SqlSourceOptions & { dialect: SqlDialect; execute: SqlExecutor },
): GridSource<TRow> {
  identifier(options.rowKey);
  return {
    async query(input) {
      input.signal?.throwIfAborted();
      const { view, page } = parseGridRequest(input, input.columns, {
        maxLimit: input.maxLimit,
      });
      const { where, orderBy, groupKey, aggregates } = compileGridQuery(
        view,
        input.columns,
        {
          dialect: options.dialect,
          rowKey: options.rowKey,
          timeZone: input.timeZone,
          today: input.today,
          aggregates: input.aggregates,
        },
      );
      const execute = async (query: ReturnType<typeof sql>) => {
        input.signal?.throwIfAborted();
        const { text, values } = query.toQuery(options.dialect);
        const rows = await options.execute(text, values, input.signal);
        input.signal?.throwIfAborted();
        return rows;
      };
      // Started in this order so the page query is the first statement a
      // driver observes. The awaits join afterwards; none of them depends on
      // another's rows.
      const rowsPromise = execute(
        sql`SELECT * FROM (${options.query}) AS grid WHERE ${where} ORDER BY ${orderBy} LIMIT ${page.limit} OFFSET ${page.offset}`,
      );
      const totalPromise = input.count
        ? execute(
            sql`SELECT count(*) AS "__grid_total" FROM (${options.query}) AS grid WHERE ${where}`,
          )
        : undefined;
      const groupDir = view.group
        ? groupSortDirection(view.sort, view.group.field)
        : "asc";
      const groupsPromise = groupKey
        ? execute(
            sql`SELECT "__grid_key", count(*) AS "__grid_count" FROM (SELECT ${groupKey} AS "__grid_key" FROM (${options.query}) AS grid WHERE ${where}) AS "__grid_grouped" GROUP BY "__grid_key" ORDER BY ${sqlDialect(options.dialect).lower(sql`${identifier("__grid_key")}`)} ${syntax(groupDir.toUpperCase())} ${syntax(groupDir === "desc" ? "NULLS FIRST" : "NULLS LAST")} LIMIT ${MAX_GRID_GROUPS + 1}`,
          )
        : undefined;
      const aggregatePromise = aggregates
        ? execute(
            sql`SELECT ${aggregateSelect(aggregates)} FROM (${options.query}) AS grid WHERE ${where}`,
          )
        : undefined;
      const [rowRecords, totals, groupRecords, aggregateRecords] =
        await Promise.all([
          rowsPromise,
          totalPromise ?? Promise.resolve(undefined),
          groupsPromise ?? Promise.resolve(undefined),
          aggregatePromise ?? Promise.resolve(undefined),
        ]);
      const rows = rowRecords as TRow[];
      const result: {
        rows: TRow[];
        page: typeof page;
        total?: number;
        groups?: GridGroup[];
        groupsTruncated?: boolean;
        aggregates?: FooterAggregateValues;
      } = { rows, page };
      if (totals) {
        result.total = readCount(
          (totals[0] as Record<string, unknown> | undefined)?.__grid_total,
          "Grid total",
        );
      }
      if (groupRecords) {
        const truncated = groupRecords.length > MAX_GRID_GROUPS;
        result.groups = groupRecords.slice(0, MAX_GRID_GROUPS).map((record) => {
          const row = record as Record<string, unknown>;
          const key = row.__grid_key;
          if (key !== null && typeof key !== "string") {
            throw new GridConfigError("Grid group key must be text or null");
          }
          return {
            key,
            count: readCount(row.__grid_count, "Grid group count"),
          };
        });
        result.groupsTruncated = truncated;
      }
      if (aggregateRecords && aggregates) {
        result.aggregates = readAggregates(
          aggregateRecords[0] as Record<string, unknown> | undefined,
          input.aggregates ?? [],
        );
      }
      return result;
    },
  };
}

function aggregateSelect(aggregates: readonly SqlFragment[]): SqlFragment {
  return aggregates
    .slice(1)
    .reduce(
      (query, expression, index) =>
        sql`${query}, ${expression} AS ${identifier(`__grid_agg_${index + 1}`)}`,
      sql`${aggregates[0]} AS ${identifier("__grid_agg_0")}`,
    );
}

function readCount(raw: unknown, label: string): number {
  const total =
    typeof raw === "number" ||
    typeof raw === "bigint" ||
    (typeof raw === "string" && /^-?\d+$/.test(raw))
      ? Number(raw)
      : NaN;
  if (!Number.isSafeInteger(total) || total < 0)
    throw new GridConfigError(`${label} must be a non-negative safe integer`);
  return total;
}

function readAggregates(
  row: Record<string, unknown> | undefined,
  metrics: readonly { field: string; kind: AggregationType }[],
): FooterAggregateValues {
  const aggregates: Record<
    string,
    Partial<Record<AggregationType, number | null>>
  > = {};
  metrics.forEach((metric, index) => {
    const raw = row?.[`__grid_agg_${index}`];
    let value: number | null;
    if (raw == null) value = null;
    else if (typeof raw === "number") value = raw;
    else if (typeof raw === "bigint" || typeof raw === "string")
      value = Number(raw);
    else value = Number.NaN;
    if (value !== null && !Number.isFinite(value)) {
      throw new GridConfigError(
        `Aggregate "${metric.kind}" of "${metric.field}" was not a finite number`,
      );
    }
    const current = aggregates[metric.field] ?? {};
    current[metric.kind] = value;
    aggregates[metric.field] = current;
  });
  return aggregates;
}
