import { describe, expect, it } from "vitest";
import { utils, write } from "xlsx";
import { analystCsv } from "./analyst-file";
import { parseTableFile } from "./table-data";

describe("business analyst import", () => {
  it("preserves quoted CSV, numbers and embedded newlines", async () => {
    const csv = 'Region,Amount,Notes\r\n"West, US",1.25,"line 1\nline 2"';
    expect(await analystCsv(new File([csv], "Sales.CSV"))).toBe(csv);
  });

  it("reads the first Excel worksheet with numbers and dates suitable for SQL", async () => {
    const workbook = utils.book_new();
    utils.book_append_sheet(workbook, utils.aoa_to_sheet([
      ["Region", "Amount", "Date"], ["West", 12.75, new Date("2026-01-02T00:00:00Z")],
    ]), "Orders");
    utils.book_append_sheet(workbook, utils.aoa_to_sheet([["Other"]]), "Notes");
    const bytes = write(workbook, { type: "buffer", bookType: "xlsx" });
    const csv = await analystCsv(new File([bytes], "Sales.xlsx"));
    expect(parseTableFile(csv, ",")).toEqual({
      headers: ["Region", "Amount", "Date"], rows: [["West", "12.75", "2026-01-02T00:00:00.000Z"]],
    });
  });

  it("rejects malformed, header-only, and oversized files", async () => {
    await expect(analystCsv(new File(["broken"], "bad.xlsx"))).rejects.toThrow("format");
    await expect(analystCsv(new File(["a,b\n1,2,3"], "bad.csv"))).rejects.toThrow("columns");
    await expect(analystCsv(new File(["a,b"], "empty.csv"))).rejects.toThrow("empty");
    await expect(analystCsv(new File([new Uint8Array(10 * 1024 * 1024 + 1)], "big.csv"))).rejects.toThrow("size");
  });
});
