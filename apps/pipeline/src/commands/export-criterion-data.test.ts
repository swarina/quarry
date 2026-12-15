import { describe, expect, it } from "vitest";
import {
  type CriterionRow,
  criterionDelta,
  parseCurrentRows,
  renderDelta,
} from "./export-criterion-data.ts";

function row(id: string, contentHash: string, title = `Role ${id}`): CriterionRow {
  return {
    id,
    contentHash,
    title,
    company: "Acme",
    locationsJson: "[]",
    description: "Text",
  };
}

describe("parseCurrentRows", () => {
  it("reads what wrangler d1 execute --json prints for one SELECT", () => {
    const json = JSON.stringify([
      {
        results: [
          { id: "a", content_hash: "h1" },
          { id: "b", content_hash: "h2" },
        ],
        success: true,
        meta: { rows_read: 2 },
      },
    ]);
    expect(parseCurrentRows(json)).toEqual(
      new Map([
        ["a", "h1"],
        ["b", "h2"],
      ]),
    );
  });

  it("rejects a failed query rather than reading it as an empty table", () => {
    expect(() => parseCurrentRows(JSON.stringify([{ results: [], success: false }]))).toThrow();
  });

  it("rejects output from more than one statement", () => {
    const one = { results: [], success: true };
    expect(() => parseCurrentRows(JSON.stringify([one, one]))).toThrow();
  });
});

describe("criterionDelta", () => {
  it("writes only postings that are new, changed, or gone", () => {
    const current = new Map([
      ["same", "h1"],
      ["edited", "old"],
      ["gone", "h3"],
    ]);
    const delta = criterionDelta(
      [row("same", "h1"), row("edited", "new"), row("fresh", "h4")],
      current,
    );
    expect(delta.upserts.map((r) => r.id)).toEqual(["edited", "fresh"]);
    expect(delta.removals).toEqual(["gone"]);
    expect(delta.added).toBe(1);
    expect(delta.changed).toBe(1);
  });

  it("writes nothing when D1 already matches the store", () => {
    const delta = criterionDelta([row("a", "h1")], new Map([["a", "h1"]]));
    expect(renderDelta(delta)).toBe("");
  });
});

describe("renderDelta", () => {
  it("deletes removed ids and upserts the rest, quoting every value", () => {
    const sql = renderDelta(
      criterionDelta([row("new", "h1", "It's a role")], new Map([["old's", "h0"]])),
    );
    expect(sql).toBe(
      [
        "DELETE FROM criterion_postings WHERE id = 'old''s';",
        "INSERT OR REPLACE INTO criterion_postings (id, content_hash, title, company, locations_json, description) VALUES ('new', 'h1', 'It''s a role', 'Acme', '[]', 'Text');",
        "",
      ].join("\n"),
    );
  });
});
