import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { htmlToText, type NormalizedPosting } from "@quarry/domain";
import { openPipelineStore } from "@quarry/storage/node";
import { z } from "zod";
import { positiveNumber, requireOption, writeError, writeOut } from "../cli.ts";

export const EXPORT_CRITERION_DATA_HELP = `  export-criterion-data    Write the posting text the deployed criterion path reads, as D1 SQL.
    --store <path>           Store to read postings from (required)
    --out <path>             SQL file to write (default: data/criterion-postings.sql)
    --current <path>         What D1 holds now, as the JSON \`wrangler d1 execute --json\` prints for
                             SELECT id, content_hash FROM criterion_postings. Writes only the
                             changes against it instead of replacing the whole table.
    --max-changes <n>        With --current: write nothing and fail if more rows than this changed
`;

/** One posting as D1's `criterion_postings` holds it. */
export interface CriterionRow {
  readonly id: string;
  readonly contentHash: string;
  readonly title: string;
  readonly company: string;
  readonly locationsJson: string;
  readonly description: string;
}

/** What D1 holds now: each posting id with its content hash. */
export type CurrentRows = ReadonlyMap<string, string>;

export interface CriterionDelta {
  /** Postings D1 does not have yet, or has with different content. */
  readonly upserts: readonly CriterionRow[];
  /** Ids D1 has that the store no longer serves. */
  readonly removals: readonly string[];
  readonly added: number;
  readonly changed: number;
}

/**
 * Writes the posting text the Worker serves to D1, as a SQL file.
 *
 * The deployed criterion path reads descriptions from D1, because the browser cannot send them
 * and the search index deliberately carries none (ADR-0006, ADR-0029). This dumps exactly the
 * columns the D1 `PostingSource` reads, with the description already turned to plain text, so the
 * Worker does no HTML parsing. Run `schema.sql` once before the first load to create the table.
 *
 * Without `--current` it emits a `DELETE` first, so loading it replaces the set rather than
 * appending to it: that is the first load. With `--current` it emits only what changed. The daily
 * refresh needs that, because D1 Free allows 100,000 rows written a day, deletes and index entries
 * count, and replacing ~35,000 postings along with their primary-key index is well over it. A day
 * over the limit would leave the ask route unable to write its answer cache or its budget until
 * 00:00 UTC. `--max-changes` is the backstop against a delta big enough to do the same.
 *
 * Load it with:  npx wrangler d1 execute quarry-criteria --remote --file=<out>
 */
export async function exportCriterionDataCommand(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      store: { type: "string" },
      out: { type: "string" },
      current: { type: "string" },
      "max-changes": { type: "string" },
    },
    strict: true,
  });
  const storePath = requireOption(values.store, "--store");
  const out = values.out ?? "data/criterion-postings.sql";
  const maxChanges =
    values["max-changes"] === undefined
      ? undefined
      : positiveNumber(values["max-changes"], "--max-changes");

  const rows = readCriterionRows(storePath);

  if (values.current === undefined) {
    const lines = ["DELETE FROM criterion_postings;", ...rows.map((row) => insertStatement(row))];
    await writeFile(out, `${lines.join("\n")}\n`);
    writeOut(`Wrote ${rows.length} postings to ${out}\n`);
    return 0;
  }

  const current = parseCurrentRows(await readFile(values.current, "utf8"));
  const delta = criterionDelta(rows, current);
  const total = delta.upserts.length + delta.removals.length;
  const counts = `${delta.added} added, ${delta.changed} changed, ${delta.removals.length} removed`;
  if (maxChanges !== undefined && total > maxChanges) {
    writeError(
      `${total} postings changed (${counts}), more than --max-changes ${maxChanges}; wrote nothing\n`,
    );
    return 1;
  }
  await writeFile(out, renderDelta(delta));
  writeOut(`Wrote ${total} changes to ${out} (${counts})\n`);
  return 0;
}

function readCriterionRows(storePath: string): CriterionRow[] {
  const store = openPipelineStore(storePath);
  try {
    const rows = store.db
      .prepare(
        `SELECT p.id AS id, p.content_hash AS content_hash, b.company AS company,
                c.normalized_json AS normalized_json
           FROM postings p
           JOIN boards b ON b.id = p.board_id
           JOIN posting_contents c ON c.posting_id = p.id AND c.content_hash = p.content_hash
          WHERE b.status = 'active'
          ORDER BY p.id`,
      )
      .all() as {
      id: string;
      content_hash: string;
      company: string;
      normalized_json: string;
    }[];
    return rows.map((row) => {
      const posting = JSON.parse(row.normalized_json) as NormalizedPosting;
      return {
        id: row.id,
        contentHash: row.content_hash,
        title: posting.title,
        company: row.company,
        locationsJson: JSON.stringify(posting.locations),
        description: htmlToText(posting.descriptionHtml ?? ""),
      };
    });
  } finally {
    store.close();
  }
}

const WranglerResult = z
  .array(
    z.object({
      success: z.literal(true),
      results: z.array(z.object({ id: z.string(), content_hash: z.string() })),
    }),
  )
  .length(1);

/** Reads the `wrangler d1 execute --json` output of a single `SELECT id, content_hash`. */
export function parseCurrentRows(json: string): CurrentRows {
  const [result] = WranglerResult.parse(JSON.parse(json));
  return new Map((result?.results ?? []).map((row) => [row.id, row.content_hash]));
}

/** The rows to write so that D1, holding `current`, ends up holding exactly `rows`. */
export function criterionDelta(
  rows: readonly CriterionRow[],
  current: CurrentRows,
): CriterionDelta {
  const upserts: CriterionRow[] = [];
  let added = 0;
  let changed = 0;
  const kept = new Set<string>();
  for (const row of rows) {
    kept.add(row.id);
    const hash = current.get(row.id);
    if (hash === row.contentHash) continue;
    upserts.push(row);
    if (hash === undefined) added += 1;
    else changed += 1;
  }
  const removals = [...current.keys()].filter((id) => !kept.has(id)).sort();
  return { upserts, removals, added, changed };
}

/** The delta as SQL statements, removals first; empty when nothing changed. */
export function renderDelta(delta: CriterionDelta): string {
  const lines = [
    ...delta.removals.map((id) => `DELETE FROM criterion_postings WHERE id = ${quote(id)};`),
    ...delta.upserts.map((row) => insertStatement(row, "INSERT OR REPLACE")),
  ];
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

function insertStatement(row: CriterionRow, verb = "INSERT"): string {
  const values = [
    row.id,
    row.contentHash,
    row.title,
    row.company,
    row.locationsJson,
    row.description,
  ];
  return `${verb} INTO criterion_postings (id, content_hash, title, company, locations_json, description) VALUES (${values
    .map(quote)
    .join(", ")});`;
}

/** A SQL string literal: wrapped in single quotes, with any single quote inside doubled. */
function quote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}
