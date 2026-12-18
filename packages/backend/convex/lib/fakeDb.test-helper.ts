import type {
  DefaultFunctionArgs,
  RegisteredAction,
  RegisteredMutation,
  RegisteredQuery,
} from "convex/server";

type Row = Record<string, unknown> & { _id: string };
type Range = {
  eq: (field: string, value: unknown) => Range;
  gt: (field: string, value: number | string) => Range;
  gte: (field: string, value: number | string) => Range;
  lt: (field: string, value: number | string) => Range;
  lte: (field: string, value: number | string) => Range;
};
type SearchFilter = {
  search: (field: string, text: string) => SearchFilter;
  eq: (field: string, value: unknown) => SearchFilter;
};

function fieldValue(row: Record<string, unknown>, path: string): unknown {
  return path.split(".").reduce<unknown>((value, key) =>
    value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined, row);
}

export function fakeDb(seed: Record<string, Array<Record<string, unknown>>> = {}) {
  const tables = new Map<string, Row[]>();
  let nextId = 0;

  const rowsOf = (table: string) => {
    let rows = tables.get(table);
    if (!rows) tables.set(table, rows = []);
    return rows;
  };
  const insert = (table: string, value: Record<string, unknown>) => {
    const _id = `${table}:${nextId++}`;
    rowsOf(table).push({ ...structuredClone(value), _id, _creationTime: nextId });
    return _id;
  };
  const find = (id: string) => {
    for (const rows of tables.values()) {
      const row = rows.find((candidate) => candidate._id === id);
      if (row) return row;
    }
    return null;
  };
  const results = (rows: Row[]) => ({
    order: (direction: "asc" | "desc") => results(direction === "desc" ? [...rows].reverse() : rows),
    collect: async () => rows,
    first: async () => rows[0] ?? null,
    take: async (count: number) => rows.slice(0, count),
    paginate: async ({ cursor, numItems }: { cursor: string | null; numItems: number }) => {
      const start = Number(cursor ?? 0);
      const end = start + numItems;
      return { page: rows.slice(start, end), isDone: end >= rows.length, continueCursor: String(end) };
    },
    unique: async () => {
      if (rows.length > 1) throw new Error("unique() matched more than one row");
      return rows[0] ?? null;
    },
    [Symbol.asyncIterator]: async function* () {
      for (const row of rows) yield row;
    },
  });

  for (const [table, rows] of Object.entries(seed)) {
    for (const row of rows) insert(table, row);
  }

  const db = {
    query: (table: string) => ({
      ...results(rowsOf(table)),
      withIndex: (_index: string, range?: (q: Range) => Range) => {
        const conditions: Array<(row: Row) => boolean> = [];
        const compare = (field: string, value: number | string, accept: (order: number) => boolean) => {
          conditions.push((row) => {
            const current = fieldValue(row, field);
            return typeof current === typeof value && accept(current! < value ? -1 : current! > value ? 1 : 0);
          });
          return builder;
        };
        const builder: Range = {
          eq: (field, value) => {
            conditions.push((row) => fieldValue(row, field) === value);
            return builder;
          },
          gt: (field, value) => compare(field, value, (order) => order > 0),
          gte: (field, value) => compare(field, value, (order) => order >= 0),
          lt: (field, value) => compare(field, value, (order) => order < 0),
          lte: (field, value) => compare(field, value, (order) => order <= 0),
        };
        range?.(builder);
        return results(rowsOf(table).filter((row) => conditions.every((matches) => matches(row))));
      },
      withSearchIndex: (_index: string, filter: (q: SearchFilter) => SearchFilter) => {
        const conditions: Array<(row: Row) => boolean> = [];
        const builder: SearchFilter = {
          search: (field, text) => {
            const terms = text.toLocaleLowerCase().split(/\s+/).filter(Boolean);
            conditions.push((row) => {
              const value = fieldValue(row, field);
              const words = (typeof value === "string" ? value : "").toLocaleLowerCase().split(/\s+/);
              return terms.every((term) => words.some((word) => word.startsWith(term)));
            });
            return builder;
          },
          eq: (field, value) => {
            conditions.push((row) => fieldValue(row, field) === value);
            return builder;
          },
        };
        filter(builder);
        return results(rowsOf(table).filter((row) => conditions.every((matches) => matches(row))));
      },
    }),
    get: async (id: string) => find(id),
    insert: async (table: string, value: Record<string, unknown>) => insert(table, value),
    patch: async (id: string, value: Record<string, unknown>) => {
      const row = find(id);
      if (!row) throw new Error(`No row ${id}`);
      Object.assign(row, value);
    },
    delete: async (id: string) => {
      for (const rows of tables.values()) {
        const index = rows.findIndex((row) => row._id === id);
        if (index >= 0) rows.splice(index, 1);
      }
    },
  };

  return { db, rows: rowsOf };
}

type Visibility = "public" | "internal";
type Registered<Args extends DefaultFunctionArgs, Result> =
  | RegisteredQuery<Visibility, Args, Result>
  | RegisteredMutation<Visibility, Args, Result>
  | RegisteredAction<Visibility, Args, Result>;

export function handlerOf<Args extends DefaultFunctionArgs, Result>(registered: Registered<Args, Result>) {
  return (registered as unknown as { _handler: (ctx: unknown, args: Args) => Result })._handler;
}
