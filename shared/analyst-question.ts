import type { DataRunRequest, DataTable, OmbChartSpec } from "./data-surface.ts";

const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
type TableName = Pick<DataTable, "name" | "sqlName">;
const relation = (table: TableName) => table.sqlName && (table.sqlName !== table.name || table.name.includes(".")) ? table.sqlName : quote(table.name);
export const previewSql = (table: TableName) => `SELECT * FROM ${relation(table)}`;

const aggregates: Record<string, NonNullable<OmbChartSpec["agg"]>> = {
  total: "sum", sum: "sum", average: "avg", mean: "avg", minimum: "min", maximum: "max",
};

export function analystQuery(question: string, table: DataTable): DataRunRequest | undefined {
  const words = question.trim().replace(/[?.!]+$/, "").replace(/^(?:what is|what's|show me|show) (?:the )?/i, "");
  const from = relation(table);
  const title = question.trim().slice(0, 200);
  if (/^(?:how many rows(?: are there)?|row count|count rows)$/i.test(words)) {
    return { title, sql: `SELECT count(*) AS "Rows" FROM ${from}` };
  }
  const match = /^(total|sum|average|mean|minimum|maximum) (?:of )?(.+?)(?: by (.+))?$/i.exec(words);
  if (!match) return;
  const column = (label: string) => table.columns.find(({ name }) => name.toLowerCase() === label.trim().toLowerCase());
  const metric = column(match[2]!);
  const group = match[3] ? column(match[3]) : undefined;
  if (!metric || (match[3] && !group)) return;
  const aggregate = aggregates[match[1]!.toLowerCase()]!;
  if (!group) return { title, sql: `SELECT ${aggregate}(${quote(metric.name)}) AS "Value" FROM ${from}` };
  return {
    title, sql: previewSql(table),
    chart: { type: "bar", x: group.name, y: metric.name, agg: aggregate, sort: "-y" },
  };
}
