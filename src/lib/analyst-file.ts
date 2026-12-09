import { read, utils } from "xlsx";
import Papa from "papaparse";
import { DATA_LIMITS } from "../../shared/data-surface";
import { assertOfficeZipInflates, clampSheetRange, WORKBOOK_EXPANDED_MAX_BYTES } from "./office-limits";
import { parseTableFile } from "./table-data";

export async function analystCsv(file: File): Promise<string> {
  if (file.size > DATA_LIMITS.importBytesMax) throw new Error("size");
  let csv: string;
  if (/\.csv$/i.test(file.name)) {
    csv = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
  } else if (/\.xlsx$/i.test(file.name)) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    await assertOfficeZipInflates(bytes, WORKBOOK_EXPANDED_MAX_BYTES);
    const book = read(bytes, { type: "array", sheets: 0, dense: true, cellDates: true, sheetRows: 100_002 });
    const sheet = book.Sheets[book.SheetNames[0] ?? ""];
    if (!sheet?.["!ref"]) throw new Error("empty");
    const bounds = clampSheetRange(utils.decode_range(sheet["!fullref"] ?? sheet["!ref"]), 100_001);
    if (bounds.columnsCut || bounds.rowsCut) throw new Error("size");
    const rows = utils.sheet_to_json<Array<string | number | boolean | Date>>(sheet, {
      header: 1, raw: true, defval: "", blankrows: false, range: bounds.range,
    });
    csv = Papa.unparse(rows.map((row) => row.map((cell) => cell instanceof Date ? cell.toISOString() : cell)));
  } else {
    throw new Error("format");
  }
  if (new Blob([csv]).size > DATA_LIMITS.importBytesMax) throw new Error("size");
  const { headers, rows } = parseTableFile(csv, ",");
  if (!headers.some((header) => header.trim()) || !rows.length) throw new Error("empty");
  return csv;
}
