import { describe, it, expect } from "vitest";
import { D1Journal, MemoryJournal } from "../src/journal";

describe("MemoryJournal", () => {
  it("records, lists newest first, filters and gets by id", async () => {
    const j = new MemoryJournal();
    const a = await j.record({ kind: "automation", target: "1", action: "create", before: null, after: { x: 1 }, summary: "a" });
    await j.record({ kind: "script", target: "s", action: "update", summary: "b", revertible: false });
    expect(a).toBe(1);
    expect((await j.list()).map((c) => c.id)).toEqual([2, 1]);
    expect((await j.list({ kind: "automation" })).map((c) => c.id)).toEqual([1]);
    expect(await j.get(2)).toMatchObject({ revertible: false });
    expect(await j.get(9)).toBeNull();
  });
});

describe("D1Journal", () => {
  it("binds parameters and parses stored JSON", async () => {
    const calls: { sql: string; args: unknown[] }[] = [];
    const row = { id: 3, at: "t", kind: "k", target: "x", action: "update", before: '{"a":1}', after: null, summary: "s", revertible: 1 };
    const batches: number[] = [];
    const db = {
      batch: async (statements: unknown[]) => {
        batches.push(statements.length);
        return [];
      },
      prepare(sql: string) {
        return {
          sql,
          bind(...args: unknown[]) {
            calls.push({ sql, args });
            return {
              run: async () => ({ meta: { last_row_id: 3 } }),
              all: async () => ({ results: [row] }),
              first: async () => row,
            };
          },
        };
      },
    } as unknown as D1Database;
    const j = new D1Journal(db);
    expect(await j.record({ kind: "k", target: "x", action: "update", before: { a: 1 }, summary: "s" })).toBe(3);
    expect(calls[0]!.args.slice(1, 6)).toEqual(["k", "x", "update", '{"a":1}', null]);
    const [listed] = await j.list({ kind: "k", limit: 5 });
    expect(listed).toMatchObject({ id: 3, before: { a: 1 }, after: null, revertible: true });
    expect(calls[1]!.sql).toContain("WHERE kind = ?");
    expect(calls[1]!.args).toEqual(["k", 5]);
    expect((await j.get(3))!.id).toBe(3);
    expect(batches).toEqual([2]);
  });
});
