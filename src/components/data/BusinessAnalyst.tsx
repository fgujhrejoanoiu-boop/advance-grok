import { useEffect, useRef, useState } from "react";
import { DATA_LIMITS, DATA_ROUTES, type DataCard, type DataTable } from "../../../shared/data-surface";
import { analystQuery, previewSql } from "../../../shared/analyst-question";
import { t } from "@/lib/i18n";
import { OFFICE_WORKER_BUDGET_MS } from "@/lib/office-limits";
import { api, type Bot } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";

type Props = {
  bot: Bot;
  tables: DataTable[];
  cards: DataCard[];
  onResult: (id: string | null) => void;
};

function parseFile(file: File, signal: AbortSignal): Promise<string> {
  if (file.size > DATA_LIMITS.importBytesMax) return Promise.reject(new Error(t("analyst.size")));
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("../../lib/analyst-file.worker.ts", import.meta.url), { type: "module" });
    const close = () => {
      clearTimeout(timer);
      worker.terminate();
      signal.removeEventListener("abort", abort);
    };
    const abort = () => { close(); reject(new DOMException("Aborted", "AbortError")); };
    const timer = setTimeout(() => { close(); reject(new Error(t("analyst.size"))); }, OFFICE_WORKER_BUDGET_MS);
    signal.addEventListener("abort", abort, { once: true });
    worker.onerror = () => { close(); reject(new Error(t("analyst.format"))); };
    worker.onmessage = ({ data }: MessageEvent<{ csv?: string; error?: string }>) => {
      close();
      if (data.csv !== undefined) resolve(data.csv);
      else reject(new Error(t(data.error === "size" ? "analyst.size" : data.error === "empty" ? "analyst.empty" : "analyst.format")));
    };
    worker.postMessage(file);
  });
}

export function BusinessAnalyst({ bot, tables, cards, onResult }: Props) {
  const dispatch = useStoreDispatch();
  const picker = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const [selected, setSelected] = useState("");
  const [question, setQuestion] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const table = tables.find(({ name }) => name === selected) ?? tables.at(-1);
  useEffect(() => () => request.current?.abort(), []);
  async function perform(action: (signal: AbortSignal) => Promise<void>) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setWorking(true);
    setError("");
    setNotice("");
    try { await action(controller.signal); }
    catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setWorking(false);
    }
  }
  function importFile(files: FileList | null) {
    if (!files?.length) return;
    const file = files[0]!;
    if (files.length !== 1 || !/\.(xlsx|csv)$/i.test(file.name)) { setError(t("analyst.format")); return; }
    void perform(async (signal) => {
      const csv = await parseFile(file, signal);
      const { table, cardId } = await api<{ table: string; cardId: string }>(DATA_ROUTES.importFile(bot.id), {
        method: "POST", body: JSON.stringify({ filename: file.name, csv }), signal,
      });
      setSelected(table);
      onResult(cardId);
      dispatch({ type: "loadDataSheet", botId: bot.id, onError: setError });
    });
  }
  async function preview(source: DataTable, signal: AbortSignal) {
    const sql = previewSql(source);
    const saved = cards.find((card) => card.kind === "table" && card.sql === sql && card.status === "ready");
    if (saved) return saved;
    const { card } = await api<{ card: DataCard }>(DATA_ROUTES.run(bot.id), {
      method: "POST", body: JSON.stringify({ sql, title: source.name }), signal,
    });
    if (card.error) throw new Error(card.error.message);
    return card;
  }
  function selectTable(name: string) {
    const next = tables.find((item) => item.name === name);
    if (!next) return;
    void perform(async (signal) => {
      const card = await preview(next, signal);
      setSelected(name);
      onResult(card.id);
    });
  }
  function ask() {
    const text = question.trim();
    if (!text || !table) return;
    void perform(async (signal) => {
      const run = (body: object) => api<{ card: DataCard }>(DATA_ROUTES.run(bot.id), {
        method: "POST", body: JSON.stringify(body), signal,
      });
      const query = analystQuery(text, table);
      if (query) {
        const { card } = await run(query);
        onResult(card.id);
        if (card.error) throw new Error(card.error.message);
      } else {
        const source = await preview(table, signal);
        onResult(null);
        dispatch({ type: "send", botId: bot.id, threadId: bot.threadId, text, dataContext: { cardId: source.id },
          onError: () => { setQuestion(text); setNotice(""); setError(t("analyst.sendFailed")); } });
        setNotice(t("analyst.sent"));
      }
      setQuestion("");
    });
  }
  return <section aria-label={t("analyst.title")} className="space-y-2 px-3 py-2 text-[13px]">
    <input hidden type="file" accept=".csv,.xlsx" ref={picker} onChange={(event) => {
      importFile(event.target.files); event.target.value = "";
    }} />
    <button type="button" disabled={working} className="w-full rounded-lg border border-dashed border-hairline p-3 text-ink-secondary hover:bg-inset"
      onDragOver={(event) => { event.preventDefault(); event.stopPropagation(); }}
      onDrop={(event) => { event.preventDefault(); event.stopPropagation(); importFile(event.dataTransfer.files); }}
      onClick={() => picker.current?.click()}>{t("analyst.drop")}</button>
    {table && <>
      <label className="flex items-center gap-2 text-ink-secondary">{t("analyst.table")}
        <select className="min-w-0 truncate rounded-lg bg-inset p-1 text-ink" disabled={working} value={table.name} onChange={(event) => selectTable(event.target.value)}>
          {tables.map(({ name }) => <option key={name}>{name}</option>)}
        </select>
      </label>
      <details className="text-[12px] text-ink-secondary">
        <summary className="cursor-pointer">{t("analyst.columns", { count: table.columns.length })}</summary>
        <dl className="mt-1 grid max-h-24 grid-cols-[1fr_auto] gap-x-3 overflow-auto">
          {table.columns.map((column) => <div className="contents" key={column.name}>
            <dt className="break-all">{column.name}</dt><dd className="font-mono">{column.type}</dd>
          </div>)}
        </dl>
      </details>
      <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); ask(); }}>
        <input aria-label={t("analyst.question")} placeholder={t("analyst.question")} maxLength={2000}
          className="min-w-0 flex-1 rounded-lg bg-inset px-2 text-ink" value={question} disabled={working}
          onChange={(event) => setQuestion(event.target.value)} />
        <button className="ui-button" type="submit" disabled={working || !question.trim()}>{t("analyst.ask")}</button>
      </form>
    </>}
    {error && <p role="alert" className="text-danger">{error}</p>}
    {(working || notice) && <p role="status" className="text-ink-secondary">{working ? t("data.loading") : notice}</p>}
  </section>;
}
