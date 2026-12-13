import type { AggregationType } from "../column-vocabulary";
import { AGGREGATION_TYPES } from "../column-vocabulary";
import {
  isCalendarDay,
  NONE_SORT_KEY,
  relativeBucketBounds,
  resolveFilterDate,
  todayInTimeZone,
} from "../date-grouping";
import type { FilterCondition, FilterNode } from "../filter-engine";
import type { GridView } from "../grid-view";
import { groupSortDirection } from "../layout/model";
import { sqlDialect } from "./dialect";
import { GridConfigError } from "./errors";
import { identifier, joinSql, type SqlFragment, sql, syntax } from "./fragment";
import { columnMap, parseGridRequest } from "./request";
import type { GridAggregateMetric, SqlDialect, SqlGridColumn } from "./types";

export interface CompileGridOptions {
  dialect: SqlDialect;
  rowKey: string;
  timeZone?: string;
  /** Civil day rolling tokens and relative groups resolve against. */
  today?: string;
  aggregates?: readonly GridAggregateMetric[];
}
const TRUE = syntax("TRUE");
const FALSE = syntax("FALSE");
const numericOperators: Record<string, string> = {
  "=": "=",
  "≠": "<>",
  ">": ">",
  "<": "<",
  "≥": ">=",
  "≤": "<=",
};
const tokens = (value: string) =>
  value
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);

export interface CompiledGridQuery {
  where: SqlFragment;
  orderBy: SqlFragment;
  /** Text key of `view.group`, when the view groups. */
  groupKey?: SqlFragment;
  aggregates?: SqlFragment[];
}

export function compileGridQuery<TRow extends object>(
  view: GridView,
  columns: readonly SqlGridColumn<TRow>[],
  options: CompileGridOptions,
): CompiledGridQuery {
  const compiled = compileGridFragments(view, columns, options, {
    column: (col) => sql`grid.${identifier(col.accessorKey ?? col.id)}`,
    rowKey: sql`grid.${identifier(options.rowKey)}`,
  });
  return {
    where: compiled.where,
    orderBy: joinSql(compiled.orderBy, ", "),
    groupKey: compiled.groupKey,
    aggregates: compiled.aggregates,
  };
}

/** @internal Shared compiler for native SQL integrations. */
export function compileGridFragments<TRow extends object>(
  view: GridView,
  columns: readonly SqlGridColumn<TRow>[],
  options: Omit<CompileGridOptions, "rowKey">,
  references: {
    column: (column: SqlGridColumn<TRow>) => SqlFragment;
    rowKey: SqlFragment;
  },
): {
  where: SqlFragment;
  orderBy: SqlFragment[];
  groupKey?: SqlFragment;
  aggregates?: SqlFragment[];
} {
  view = parseGridRequest(
    { view, page: { limit: 1, offset: 0 } },
    columns,
  ).view;
  const map = columnMap(columns);
  const dialect = sqlDialect(options.dialect);
  const timeZone = options.timeZone ?? "UTC";
  try {
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    throw new GridConfigError(`Invalid timeZone: "${timeZone}"`);
  }
  const today = options.today ?? todayInTimeZone(timeZone);
  if (!isCalendarDay(today)) {
    throw new GridConfigError(
      `today must be YYYY-MM-DD, received "${options.today}"`,
    );
  }
  const column = (id: string) => {
    const found = map.get(id);
    if (!found) throw new GridConfigError(`Unknown column "${id}"`);
    return found;
  };
  const ref = (
    col: SqlGridColumn<TRow>,
    operation: "filter" | "sort" | "group",
  ) => {
    const javascript =
      (operation === "filter" && col.getFilterValue) ||
      (operation === "sort" && col.sortingFn) ||
      (operation === "group" && (col.getFilterValue || col.sortingFn));
    if (javascript) {
      throw new GridConfigError(
        `Column "${col.id}" has a JavaScript ${operation} function. Expose its value in the SELECT and use a SQL column definition.`,
      );
    }
    return references.column(col);
  };
  const empty = (x: SqlFragment, col: SqlGridColumn<TRow>): SqlFragment => {
    if (col.sqlType === "text[]" || col.type.filterType === "date")
      return sql`(${x} IS NULL)`;
    const text = dialect.asText(x);
    if (col.type.filterType === "numeric" || col.sqlType === "number")
      return sql`(${x} IS NULL OR lower(${text}) = 'nan')`;
    return sql`(${x} IS NULL OR ${dialect.trim(text)} = '')`;
  };
  const condition = ({ field, op, value }: FilterCondition): SqlFragment => {
    const col = column(field);
    const x = ref(col, "filter");
    const isEmpty = empty(x, col);
    if (op === "is empty") return isEmpty;
    if (op === "is not empty") return sql`NOT ${isEmpty}`;
    const type = col.type.filterType;
    if (type === "numeric") {
      if (value.trim() === "") return TRUE;
      const operator = numericOperators[op];
      return operator
        ? sql`(NOT ${isEmpty} AND ${x} ${syntax(operator)} ${dialect.numeric(value, col.type.ratioStored ?? false)})`
        : sql`NOT ${isEmpty}`;
    }
    if (type === "date") {
      // Compare the column to bounds. Casting the column to a day hides it
      // from an index; the cast belongs on the constant instead.
      const token = (input: string) =>
        input === "" ? "" : resolveFilterDate(input, today);
      const range = (from: string, to: string): SqlFragment => {
        const parts: SqlFragment[] = [];
        if (from)
          parts.push(
            sql`${x} >= ${dialect.dayStart(col.sqlType, from, timeZone)}`,
          );
        if (to)
          parts.push(sql`${x} < ${dialect.dayEnd(col.sqlType, to, timeZone)}`);
        return parts.length ? sql`(${joinSql(parts, " AND ")})` : TRUE;
      };
      try {
        if (op === "between") {
          const [fromToken = "", toToken = ""] = value.split("|");
          const from = token(fromToken);
          const to = token(toToken);
          if (from === null || to === null) return FALSE;
          if (!from && !to) return TRUE;
          if (from && to && from > to) return FALSE;
          return range(from, to);
        }
        const resolved = token(value);
        if (resolved === null) return FALSE;
        if (!resolved) return TRUE;
        if (op === "on") return range(resolved, resolved);
        if (op === "before")
          return sql`${x} < ${dialect.dayStart(col.sqlType, resolved, timeZone)}`;
        if (op === "after")
          return sql`${x} >= ${dialect.dayEnd(col.sqlType, resolved, timeZone)}`;
        return sql`${x} IS NOT NULL`;
      } catch (error) {
        throw new GridConfigError(
          `Column "${field}": ${(error as Error).message}`,
        );
      }
    }
    if (type === "enum" && col.type.setValued) {
      const wanted = tokens(value);
      if (!wanted.length) return TRUE;
      const overlap = dialect.overlaps(x, col.sqlType, wanted);
      return op === "is not" ? sql`NOT (${overlap})` : overlap;
    }
    const text = dialect.asText(x);
    let match: SqlFragment;
    if (
      col.multiSelect &&
      (op === "is" || op === "is not") &&
      value.includes(",")
    ) {
      const wanted = tokens(value);
      if (!wanted.length) match = TRUE;
      else {
        match = sql`lower(${text}) IN (${joinSql(
          wanted.map((token) => sql`${token}`),
          ", ",
        )})`;
        if (op === "is not") match = sql`NOT (${match})`;
      }
    } else if (op === "contains") match = dialect.contains(x, value);
    else if (op === "is" || op === "is not")
      match = sql`lower(${text}) ${syntax(op === "is" ? "=" : "<>")} lower(${value})`;
    else match = TRUE;
    return value.trim() === ""
      ? sql`(${isEmpty} OR (NOT ${isEmpty} AND ${match}))`
      : sql`(NOT ${isEmpty} AND ${match})`;
  };
  const node = (filter: FilterNode): SqlFragment => {
    if (filter.kind === "where") return condition(filter);
    if (!filter.of.length) return TRUE;
    return sql`(${joinSql(filter.of.map(node), filter.kind === "all" ? " AND " : " OR ")})`;
  };
  const predicates = [view.filter ? node(view.filter) : TRUE];
  if (view.search) {
    const searchable = columns.filter((col) => col.searchable);
    predicates.push(
      searchable.length
        ? sql`(${joinSql(
            searchable.map((col) =>
              dialect.contains(ref(col, "filter"), view.search),
            ),
            " OR ",
          )})`
        : FALSE,
    );
  }
  let groupKey: SqlFragment | undefined;
  const order: SqlFragment[] = [];
  if (view.group) {
    const grouped = column(view.group.field);
    const groupedValue = ref(grouped, "group");
    const mode = view.group.mode ?? "exact";
    if (grouped.type.filterType === "date") {
      let civil: SqlFragment;
      try {
        civil = dialect.civilDay(groupedValue, grouped.sqlType, timeZone);
      } catch (error) {
        throw new GridConfigError(
          `Column "${grouped.id}": ${(error as Error).message}`,
        );
      }
      const missing = dialect.asText(sql`${NONE_SORT_KEY}`);
      if (mode === "relative") {
        // Bucket ids match `dateGroupValue(..., "relative")` sort keys, so a
        // client header and a server count name the same group. Labels stay
        // with the caller; they are translated strings and cannot live in SQL.
        const bounds = relativeBucketBounds(today);
        const day = (ymd: string) => dialect.castDate(ymd);
        const on = (ymd: string) => sql`${civil} = ${day(ymd)}`;
        groupKey = sql`CASE WHEN ${civil} IS NULL THEN ${missing} WHEN ${on(bounds.today)} THEN '0' WHEN ${on(bounds.yesterday)} THEN '1' WHEN ${civil} >= ${day(bounds.weekStart)} AND ${civil} <= ${day(bounds.today)} THEN '2' WHEN ${civil} >= ${day(bounds.monthStart)} AND ${civil} < ${day(bounds.nextMonth)} THEN '3' ELSE '4' END`;
      } else {
        // A null day becomes the same sentinel `dateGroupValue` uses, so the
        // header key and the row key are one string.
        groupKey = sql`COALESCE(${dialect.dayKey(civil)}, ${missing})`;
      }
    } else if (mode === "relative") {
      throw new GridConfigError(
        "Relative grouping is only defined for date columns",
      );
    } else {
      groupKey = dialect.asText(groupedValue);
    }
    const dir = groupSortDirection(view.sort, view.group.field);
    // Descending puts a high sentinel first. Nulls follow that, rather than
    // the dialect default, which flips between ASC and DESC.
    const nulls = dir === "desc" ? " NULLS FIRST" : " NULLS LAST";
    order.push(
      sql`${dialect.lower(groupKey)} ${syntax(dir.toUpperCase())}${syntax(nulls)}`,
    );
  }
  for (const rule of view.sort) {
    if (view.group?.field === rule.field) continue;
    const col = column(rule.field);
    let expression = ref(col, "sort");
    let nullable = col.sqlNullable !== false;
    if (
      col.type.filterType === "enum" &&
      col.filterOptions &&
      !col.dynamicOptions
    ) {
      nullable = true;
      // Inline ranks: untyped bound params would make Postgres compare them as text.
      const cases = col.filterOptions.map(
        (option, index) =>
          sql`WHEN ${dialect.asText(expression)} = ${option.value} THEN ${syntax(String(index))}`,
      );
      expression = cases.length
        ? sql`CASE ${joinSql(cases, " ")} ELSE NULL END`
        : syntax("0 + 0");
    }
    order.push(
      sql`${expression} ${syntax(rule.dir.toUpperCase())}${syntax(nullable ? " NULLS LAST" : "")}`,
    );
  }
  order.push(sql`${references.rowKey} ASC NULLS LAST`);
  const seenAggregates = new Set<string>();
  const aggregates = (options.aggregates ?? []).map((metric) => {
    if (!AGGREGATION_TYPES.includes(metric.kind)) {
      throw new GridConfigError(`Unknown aggregation "${metric.kind}"`);
    }
    const aggregateId = `${metric.field}\u0000${metric.kind}`;
    if (seenAggregates.has(aggregateId)) {
      throw new GridConfigError(
        `Duplicate aggregate "${metric.kind}" on "${metric.field}"`,
      );
    }
    seenAggregates.add(aggregateId);
    const aggregated = map.get(metric.field);
    if (!aggregated?.type.aggregatable) {
      throw new GridConfigError(
        `Column "${metric.field}" cannot be aggregated`,
      );
    }
    const value = ref(aggregated, "filter");
    // Same emptiness rule as a numeric filter: null and NaN are not values,
    // so one NaN cannot turn the footer into NaN.
    const present = sql`CASE WHEN NOT ${empty(value, aggregated)} THEN ${value} END`;
    return aggregateExpression(metric.kind, present);
  });
  return {
    where: sql`(${joinSql(predicates, " AND ")})`,
    orderBy: order,
    groupKey,
    aggregates: aggregates.length > 0 ? aggregates : undefined,
  };
}

function aggregateExpression(
  kind: AggregationType,
  value: SqlFragment,
): SqlFragment {
  if (kind === "sum") return sql`sum(${value})`;
  if (kind === "avg") return sql`avg(${value})`;
  if (kind === "min") return sql`min(${value})`;
  if (kind === "max") return sql`max(${value})`;
  return sql`count(${value})`;
}
