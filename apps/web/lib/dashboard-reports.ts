import type { Report } from "../components/models";
import type { paymentDetailReader } from "./payment-detail";

export type ReportSnapshot = {
  result?: { query: string; report: Report; updatedAt: number };
  failure?: { query: string; message: string };
  refreshing: boolean;
};

// The dashboard owns one active query. Polls, tab resumes and manual refreshes
// share a read, while navigation invalidates even a response already in flight.
export function dashboardReports(
  read: (query: string, signal: AbortSignal) => Promise<Report>,
  details: ReturnType<typeof paymentDetailReader>,
  publish: (state: ReportSnapshot) => void,
) {
  let active: string | undefined;
  let flight: { controller: AbortController; done: Promise<void> } | undefined;
  let result: ReportSnapshot["result"];
  let previousSearch = "";
  let debounce: ReturnType<typeof setTimeout> | undefined;

  function cancel() {
    clearTimeout(debounce);
    flight?.controller.abort();
    flight = undefined;
  }

  async function load(query: string, signal: AbortSignal) {
    const selection = details.revision;
    publish({ result, refreshing: true });
    try {
      const report = await read(query, signal);
      if (signal.aborted) return;
      result = { query, report, updatedAt: Date.now() };
      publish({ result, refreshing: false });
      void details.report(report.payments, selection);
    } catch (error) {
      if (signal.aborted) return;
      if ((error as { scopeError?: string }).scopeError) result = undefined;
      details.failed(selection);
      publish({ result, failure: { query, message: (error as Error).message }, refreshing: false });
    }
  }

  function refresh() {
    clearTimeout(debounce);
    if (!active) return Promise.resolve();
    if (!flight) {
      const controller = new AbortController();
      const done = load(active, controller.signal).finally(() => {
        if (!controller.signal.aborted) flight = undefined;
      });
      flight = { controller, done };
    }
    return flight.done;
  }

  return {
    watch(query: string) {
      cancel();
      active = query;
      // Only pause for typing. A zero-delay task still coalesces same-turn navigation.
      const search = new URLSearchParams(query).get("search") || "";
      debounce = setTimeout(refresh, search && search !== previousSearch ? 200 : 0);
      previousSearch = search;
      return () => {
        active = undefined;
        cancel();
      };
    },
    refresh,
    changed(deletedApp?: string) {
      if (result && deletedApp) {
        const { report } = result;
        result = { ...result, report: { ...report, apps: report.apps.filter(app => app.id !== deletedApp) } };
      }
      // A read started before the write may still carry the old payment or app.
      cancel();
      return refresh();
    },
  };
}

// App metadata is workspace-wide, the chart covers an app and date range,
// and only an exact filter/page match may supply rows or the CSV count.
export function reportView({ result, failure }: ReportSnapshot, query: string) {
  const previous = new URLSearchParams(result?.query);
  const current = new URLSearchParams(query);
  const workspace = previous.get("appRef") === current.get("appRef") ? result?.report : undefined;
  const sameRange = previous.get("app") === current.get("app") && previous.get("days") === current.get("days");
  return {
    workspace,
    transactions: result?.query === query ? workspace : undefined,
    summary: sameRange ? workspace : undefined,
    error: failure?.query === query ? failure.message : undefined,
  };
}
