import { describe, expect, test } from "bun:test";
import { ColumnTypes } from "../examples/column-types";
import {
  applyView,
  col,
  emptyGridView,
  FILTER_OP,
  type FilterOp,
  type GridView,
  where,
} from "../src";

const { on, before, after, between } = FILTER_OP;

// A DATE column filters client-side over loaded rows via the filter engine.
// These tests pin the operator semantics a user relies on: on/before/after are
// strict day comparisons, between is an inclusive range, and rows without a
// date never satisfy an active date condition (so the filter actually narrows).

type Row = { firstSeen: string | null };

const columns = [
  col<Row>({ id: "firstSeen", label: "First Seen", type: ColumnTypes.DATE }),
];

const rows: Row[] = [
  { firstSeen: "2026-01-10" },
  { firstSeen: "2026-03-26" },
  { firstSeen: "2026-06-08T14:42:55.000Z" }, // datetime — compared by day
  { firstSeen: null }, // no date
];

const view = (op: FilterOp, value: string): GridView => ({
  ...emptyGridView(),
  filter: where("firstSeen", op, value),
});

const days = (result: Row[]) => result.map((r) => r.firstSeen);

describe("date filter operators", () => {
  test("'on' matches the exact calendar day, including for datetimes", () => {
    expect(days(applyView(rows, view(on, "2026-06-08"), columns))).toEqual([
      "2026-06-08T14:42:55.000Z",
    ]);
  });

  test("'before' is strictly earlier and excludes null-date rows", () => {
    expect(days(applyView(rows, view(before, "2026-03-26"), columns))).toEqual([
      "2026-01-10",
    ]);
  });

  test("'after' is strictly later", () => {
    expect(days(applyView(rows, view(after, "2026-03-26"), columns))).toEqual([
      "2026-06-08T14:42:55.000Z",
    ]);
  });

  test("'between' is an inclusive from|to range", () => {
    expect(
      days(applyView(rows, view(between, "2026-01-10|2026-03-26"), columns)),
    ).toEqual(["2026-01-10", "2026-03-26"]);
  });

  test("'between' supports an open-ended (from-only) range", () => {
    expect(
      days(applyView(rows, view(between, "2026-03-26|"), columns)),
    ).toEqual(["2026-03-26", "2026-06-08T14:42:55.000Z"]);
  });

  test("an empty value is a no-op (does not filter anything out)", () => {
    expect(applyView(rows, view(on, ""), columns)).toHaveLength(rows.length);
    expect(applyView(rows, view(between, "|"), columns)).toHaveLength(
      rows.length,
    );
  });

  test("rolling tokens resolve against the supplied day and stay unresolved in the view", () => {
    const today = "2026-03-26";
    expect(
      days(applyView(rows, view(on, "today"), columns, { today })),
    ).toEqual(["2026-03-26"]);
    expect(
      days(applyView(rows, view(on, "today-1"), columns, { today })),
    ).toEqual([]);
    expect(
      days(applyView(rows, view(before, "today"), columns, { today })),
    ).toEqual(["2026-01-10"]);
    expect(
      days(applyView(rows, view(after, "today+1"), columns, { today })),
    ).toEqual(["2026-06-08T14:42:55.000Z"]);
    expect(
      days(
        applyView(rows, view(between, "today-30|today"), columns, { today }),
      ),
    ).toEqual(["2026-03-26"]);
    expect(view(on, "today-7").filter).toEqual(
      where("firstSeen", on, "today-7"),
    );
    expect(applyView(rows, view(on, "tomorrow"), columns, { today })).toEqual(
      [],
    );
    expect(
      applyView(rows, view(between, "today+1|today"), columns, { today }),
    ).toEqual([]);
  });
});
