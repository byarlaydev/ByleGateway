"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Button,
  Field,
  Input,
  Label,
  Dialog,
  DialogBackdrop,
  DialogPanel,
  DialogTitle,
} from "@headlessui/react";
import {
  SquaresFour,
  ArrowsLeftRight,
  Stack,
  Key,
  BookOpen,
  GearSix,
  ArrowUpRight,
  ArrowRight,
  Plus,
  MagnifyingGlass,
  DownloadSimple,
  X,
  Copy,
  Check,
  SignOut,
  ArrowClockwise,
  ShieldCheck,
  Code,
  CaretRight,
  CaretLeft,
  List,
  CalendarBlank,
  FunnelSimple,
  UserCircle,
  WarningCircle,
  CreditCard,
  Trash,
} from "@phosphor-icons/react";
import { AppTools, AuditLog, MfaSettings, PaymentTimeline, SetupChecklist } from "./gateway-tools";
import { gatewayApiOrigin, integrationGuide, integrationPrompt } from "../lib/integration-prompt";
import { McpSetup } from "./mcp-setup";
import { McpApps } from "./mcp-apps";
import { WebhookAllowlist } from "./webhook-allowlist";
import { EnvironmentSwitch } from "./environment-switch";
import {
  dashboardPath,
  defaultRange,
  environmentForHost,
  gateways,
  historyDays,
  type AppScope,
} from "../lib/workspace";
import PaymentQr from "./payment-qr";
import { Summary, money, type Report } from "./report";
import { Brand } from "./brand";
import { Filter, Modal, Status } from "./controls";
import type { App, Payment } from "./models";

const nav = [
  { label: "Overview", icon: SquaresFour },
  { label: "Transactions", icon: ArrowsLeftRight },
  { label: "Needs attention", icon: WarningCircle },
  { label: "API keys", icon: Key },
  { label: "Integration", icon: BookOpen },
  { label: "Settings", icon: GearSix },
];
const ranges = [
  { value: "7", label: "Last 7 days" },
  { value: "30", label: "Last 30 days" },
  { value: historyDays, label: "Last 365 days" },
];
const statuses = [
  "All statuses",
  "SUCCESS",
  "PENDING",
  "FAILED",
  "CREATING",
  "CANCELLED",
  "EXPIRED",
  "REFUNDED",
].map((value) => ({
  value,
  label: value === "SUCCESS" ? "Successful" : value[0] + value.slice(1).toLowerCase(),
}));
function transactionCount(app: App) {
  return Number(app.payment_count) === 1 ? "1 transaction" : money(app.payment_count || 0) + " transactions";
}
const when = (date: string) =>
  new Date(date).toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Asia/Yangon",
  });
async function api(path: string, method = "GET", body?: unknown) {
  const response = await fetch("/api/" + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  if (response.status === 401) window.location.reload();
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.message || "Request failed"), {
    scopeError: data.scopeError,
  });
  return data;
}

type Secret = { key: string; app: string; mcpExpiresAt?: string };
export default function Dashboard({
  now,
  initialPage,
  initialScope: scope,
  delegated,
}: {
  now: number;
  delegated: boolean;
  initialScope?: AppScope;
  initialPage: "Overview" | "Transactions" | "API keys";
}) {
  const [page, setPage] = useState<string>(initialPage);
  const [drawer, openDrawer] = useState(false);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("All statuses");
  const [range, setRange] = useState(defaultRange(initialPage));
  const [appFilter, setAppFilter] = useState("all");
  const [adding, setAdding] = useState(false);
  const [allowlistFor, setAllowlistFor] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<App | null>(null);
  const [deleting, setDeleting] = useState<App | null>(null);
  const [confirmation, setConfirmation] = useState("");
  const [detail, setDetail] = useState<Payment | null>(null);
  const [secret, setSecret] = useState<Secret | null>(null);
  const [saved, setSaved] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [busy, setBusy] = useState(false);
  const [pageIndex, setPageIndex] = useState(1);
  const [report, setReport] = useState<Report | null>(null);
  const [reportError, setReportError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdated, setLastUpdated] = useState(now);
  const [gatewayOrigin, setGatewayOrigin] = useState("");
  const loadId = useRef(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const hasDialog = Boolean(adding || detail || secret || revoking || deleting);
  const overview = page === "Overview";
  const keys = page === "API keys";
  const reporting = overview || page === "Transactions" || page === "Needs attention";
  const reportQuery = new URLSearchParams({
    days: range,
    ...(scope ? { appRef: scope.ref } : { app: appFilter }),
    search,
    status: status === "All statuses" ? "" : status,
    attention: String(page === "Needs attention"),
    page: String(pageIndex),
    limit: overview ? "5" : "25",
  }).toString();
  const load = useCallback(async () => {
    const id = ++loadId.current;
    setRefreshing(true);
    try {
      const data: Report = await api("admin/overview?" + reportQuery);
      if (id !== loadId.current) return;
      setReport(data);
      if (pageIndex > 1 && !data.payments.length) setPageIndex(1);
      setLastUpdated(Date.now());
      setReportError("");
      setDetail((old) => (old ? data.payments.find((p) => p.id === old.id) || old : null));
    } catch (e) {
      if (id === loadId.current) {
        setReportError((e as Error).message);
        if ((e as { scopeError?: string }).scopeError) setReport(null);
      }
    } finally {
      if (id === loadId.current) setRefreshing(false);
    }
  }, [reportQuery, pageIndex]);
  useEffect(() => {
    setGatewayOrigin(window.location.origin);
  }, []);
  useEffect(() => {
    const timer = setTimeout(load, 200);
    const resume = () => { if (!document.hidden) void load(); };
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pageshow", resume);
    const refresh = setInterval(() => {
      if (!document.hidden) void load();
    }, 30000);
    return () => {
      clearTimeout(timer);
      clearInterval(refresh);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("pageshow", resume);
      loadId.current++;
    };
  }, [load, keys]);
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (
        e.key === "/" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        searchRef.current &&
        !document.querySelector('[role="dialog"],[role="listbox"]') &&
        !["INPUT", "TEXTAREA", "SELECT"].includes((e.target as HTMLElement).tagName)
      ) {
        e.preventDefault();
        searchRef.current.focus();
      }
    }
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, []);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 3200);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    if (!secret || saved) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [secret, saved]);

  function navigate(label: string, filters?: { app?: string; days?: string; status?: string }) {
    const path = dashboardPath(label === "Transactions", label === "API keys", scope);
    if (window.location.pathname + window.location.search !== path)
      window.history.replaceState(null, "", path);
    setPage(label);
    openDrawer(false);
    setPageIndex(1);
    setError("");
    setSearch("");
    setStatus(filters?.status ?? "All statuses");
    setRange(filters?.days ?? defaultRange(label));
    setAppFilter(filters?.app ?? "all");
    window.scrollTo(0, 0);
  }
  function showSecret(app: string, key: string, mcpExpiresAt?: string) {
    setSecret({ app, key, mcpExpiresAt });
    setShowToken(false);
    setSaved(false);
    setAdding(false);
    setName("");
    setError("");
  }
  function close() {
    if (busy || (secret && !saved)) return;
    setAdding(false);
    setRevoking(null);
    setDeleting(null);
    setConfirmation("");
    setDetail(null);
    setSecret(null);
    setName("");
    setError("");
    setToast("");
  }
  async function action(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setToast("Copied to clipboard");
    } catch {
      setError("Clipboard unavailable. Select and copy the text manually.");
    }
  }
  function submit(e: React.FormEvent) {
    e.preventDefault();
    void action(async () => {
      const app = await api("admin/apps", "POST", { name: name.trim() });
      showSecret(app.name, app.key);
      await load();
    });
  }
  function claimSecret(app: App, kind: "key" | "webhook-secret") {
    void action(async () => {
      try {
        const result = await api(`admin/apps/${app.id}/claim-${kind}`, "POST", {});
        showSecret(app.name, kind === "key" ? result.key : result.secret);
      } finally {
        await load();
      }
    });
  }
  function removeApp(e: React.FormEvent) {
    e.preventDefault();
    if (!deleting || confirmation !== deleting.name) return;
    void action(async () => {
      await api("admin/apps/" + deleting.id, "DELETE", { name: confirmation });
      setDeleting(null);
      setConfirmation("");
      if (scope) {
        window.location.replace(backToApps);
        return;
      }
      setReport((old) => old && { ...old, apps: old.apps.filter((app) => app.id !== deleting.id) });
      setToast("Application deleted. Transaction history kept.");
      await load();
    });
  }
  function logout() {
    void action(async () => {
      await api("session", "DELETE");
      window.location.replace("/login");
    });
  }
  function exportCsv() {
    void action(async () => {
      const response = await fetch("/api/admin/payments/export?" + reportQuery);
      if (!response.ok) throw Error("Export failed. Try again.");
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = "byle-transactions.csv";
      link.click();
      URL.revokeObjectURL(url);
      setToast("Matching transactions exported");
    });
  }

  const apiOrigin = gatewayOrigin && gatewayApiOrigin(gatewayOrigin);
  const prompt = gatewayOrigin && integrationPrompt(gatewayOrigin);
  const code = `// Set GATEWAY_URL=${apiOrigin} on your server
const response = await fetch(
  process.env.GATEWAY_URL + '/v1/payments',
  {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + process.env.GATEWAY_KEY,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      orderId: 'order-1049',
      amount: 25000,
      currency: 'MMK'
    })
  }
);
if (!response.ok) throw new Error('Payment request failed');
const payment = await response.json();`;
  const backToApps = scope ? "https://" + gateways[scope.home].host + dashboardPath(false, true) : "";
  if (!report)
    return (
      <main className="centered">
        <section className="state-card panel">
          <Brand />
          {!reportError && <span className="spinner" />}
          <h1>{scope ? (reportError ? "App unavailable" : "Opening app…") :
            (reportError ? "Workspace unavailable" : "Loading payments…")}</h1>
          {reportError && (
            <>
              <p className="form-error" role="alert">
                {reportError}
              </p>
              {scope && <a className="primary" href={backToApps} referrerPolicy="no-referrer">
                <CaretLeft /> Back to apps
              </a>}
              <button className={scope ? "text-link" : "primary"} onClick={load} disabled={refreshing}>
                Retry
              </button>
            </>
          )}
          <button className="text-link" disabled={busy} onClick={logout}>
            Sign out
          </button>
        </section>
      </main>
    );

  const { apps, configured, total, mode, payments } = report;
  const environment = gatewayOrigin ? environmentForHost(new URL(gatewayOrigin).host) : null;
  const modeLabel = mode === "live" ? "Live" : mode === "sandbox" ? "Sandbox" : "Setup required";

  const sidebar = (
    <>
      <div className="side-head">
        <a href="/" aria-label="Byle Gateway home">
          <Brand />
        </a>
        <button
          className="icon-button menu-trigger"
          onClick={() => openDrawer(false)}
          aria-label="Close navigation"
        >
          <X />
        </button>
      </div>
      <nav aria-label="Workspace">
        {nav.map(({ label, icon: Icon }, i) => (
          <div key={label}>
            {(i === 0 || i === 3) && (
              <div className="nav-section">{i === 0 ? "Workspace" : "Manage"}</div>
            )}
            <button
              aria-current={page === label ? "page" : undefined}
              onClick={() => navigate(label)}
            >
              <Icon weight={page === label ? "fill" : "regular"} />
              {label}
            </button>
          </div>
        ))}
      </nav>
      <div className="sidebar-bottom">
        <button className="provider" onClick={() => navigate("Settings")}>
          <CreditCard />
          <span>
            MyanMyanPay<small>{configured ? "Provider configured" : "Setup required"}</small>
          </span>
          <i className={configured ? "configured" : ""} />
        </button>
        <div className="owner">
          <UserCircle weight="duotone" />
          <span>Workspace owner</span>
          <button
            className="icon-button"
            disabled={busy}
            aria-label="Sign out"
            title="Sign out"
            onClick={logout}
          >
            <SignOut />
          </button>
        </div>
      </div>
    </>
  );

  return (
    <div className={scope ? "workspace app-workspace" : "workspace"}>
      {!scope && <>
      <aside className="sidebar">{sidebar}</aside>
      <Dialog open={drawer} onClose={openDrawer} className="dialog">
        <DialogBackdrop className="veil" />
        <DialogPanel className="sidebar mobile-sidebar">
          <DialogTitle className="sr-only">Navigation</DialogTitle>
          {sidebar}
        </DialogPanel>
      </Dialog>
      </>}
      <div className="main">
        {scope ? (
          <header className="app-header">
            <div>
              <a href={backToApps} referrerPolicy="no-referrer" className="text-link">
                <CaretLeft /> Back to apps
              </a>
              <Brand />
              <button className="text-link" disabled={busy} onClick={logout}>
                <SignOut /> Sign out
              </button>
            </div>
          </header>
        ) : (
        <header className="topbar">
          <button
            className="icon-button menu-trigger"
            aria-label="Open navigation"
            onClick={() => openDrawer(true)}
          >
            <List />
          </button>
          <div className="crumb">
            <SquaresFour />
            <span>Workspace</span>
            <CaretRight />
            {page}
          </div>
          <div className="small-brand">
            <Brand />
          </div>
          <div className="top-actions">
            <span className={"badge " + (mode === "live" ? "green" : "yellow")}>
              <i />{modeLabel}
            </span>
            <button
              title="Integration guide"
              className="icon-button"
              aria-label="Open integration documentation"
              onClick={() => navigate("Integration")}
            >
              <BookOpen />
            </button>
            <Button
              className="primary add-app"
              onClick={() => {
                setAdding(true);
                setError("");
              }}
              aria-label="Add application"
            >
              <Plus weight="bold" />
              <span>Add application</span>
            </Button>
          </div>
        </header>
        )}
        <main className="content">
          {scope && (
            <section className="app-focus">
              <div className="app-identity">
                <span className="app-icon" aria-hidden="true">{apps[0].name[0]}</span>
                <div>
                  <h1>{apps[0].name}</h1>
                  <span className="app-origin">{apiOrigin}</span>
                </div>
                {environment && environment === mode && (
                  <EnvironmentSwitch current={environment} name={apps[0].name} scope={scope} transactions={!keys} />
                )}
              </div>
              <nav className="app-sections" aria-label="App sections">
                <button aria-current={keys ? "page" : undefined} onClick={() => navigate("API keys")}>
                  <Key /> Keys &amp; webhooks
                </button>
                <button aria-current={!keys ? "page" : undefined} onClick={() => navigate("Transactions")}>
                  <ArrowsLeftRight /> Transactions
                </button>
              </nav>
            </section>
          )}
          {(!scope || !keys) && <div className="page-heading">
            <div>
              {!scope && <h1>{page}</h1>}
              {reporting && (
                <div className="fresh">
                  <span>
                    Updated{" "}
                    {new Date(lastUpdated).toLocaleTimeString("en-GB", {
                      timeZone: "Asia/Yangon",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}{" "}
                    MMT
                  </span>
                  <button
                    className="icon-button"
                    disabled={refreshing}
                    aria-label="Refresh report"
                    title="Refresh report"
                    onClick={load}
                  >
                    <ArrowClockwise />
                  </button>
                </div>
              )}
            </div>
            {page === "API keys" && (
              <Button className="secondary" onClick={() => setAllowlistFor("")}>
                <ShieldCheck /> Webhook allowlist
              </Button>
            )}
            {reporting && (
              <div className="filters">
                {!scope && <Filter
                  label="Filter application"
                  icon={Stack}
                  value={appFilter}
                  onChange={(v) => {
                    setAppFilter(v);
                    setPageIndex(1);
                  }}
                  options={[
                    { value: "all", label: "All applications" },
                    ...apps.map((a) => ({ value: a.id, label: a.name })),
                  ]}
                />}
                <Filter
                  label="Date range"
                  icon={CalendarBlank}
                  value={range}
                  options={ranges}
                  onChange={(v) => {
                    setRange(v);
                    setPageIndex(1);
                  }}
                />
              </div>
            )}
          </div>}
          {reportError && (
            <div className="form-error" role="alert">
              Couldn’t update the report. Showing the last results.{" "}
              <button className="text-link" onClick={load} disabled={refreshing}>
                Retry
              </button>
            </div>
          )}
          {error && !hasDialog && (
            <div className="form-error" role="alert">
              {error}
              <button
                className="icon-button"
                aria-label="Dismiss error"
                onClick={() => setError("")}
              >
                <X />
              </button>
            </div>
          )}
          {reporting && (
            <>
              {page === "Needs attention" && (
                <p className="context">
                  Review delayed confirmations, reconciliation errors and failed webhook deliveries.
                </p>
              )}
              {page !== "Needs attention" && (
                <Summary
                  report={report}
                  days={Number(range)}
                  end={lastUpdated}
                  showTransactions={
                    overview
                      ? (value) =>
                          navigate("Transactions", { app: appFilter, days: range, status: value })
                      : undefined
                  }
                />
              )}
              <section className="panel transactions">
                <div className="table-head">
                  <div>
                    <h2>
                      {overview ? "Recent transactions" : "Payments"}{" "}
                      <span className="count">{money(total)}</span>
                    </h2>

                  </div>
                  <div className="table-tools">
                    <label className="search">
                      <MagnifyingGlass />
                      <input
                        ref={searchRef}
                        aria-label="Search transactions"
                        placeholder="Search transactions"
                        value={search}
                        onChange={(e) => {
                          setSearch(e.target.value);
                          setPageIndex(1);
                        }}
                      />
                      {search ? (
                        <button
                          className="icon-button"
                          aria-label="Clear search"
                          onClick={() => {
                            setSearch("");
                            setPageIndex(1);
                          }}
                        >
                          <X />
                        </button>
                      ) : (
                        <kbd>/</kbd>
                      )}
                    </label>
                    <Filter
                      label="Filter status"
                      icon={FunnelSimple}
                      value={status}
                      options={statuses}
                      onChange={(v) => {
                        setStatus(v);
                        setPageIndex(1);
                      }}
                    />
                    <button
                      className="secondary export"
                      onClick={exportCsv}
                      disabled={busy || !total}
                      aria-label="Export CSV"
                    >
                      <DownloadSimple />
                      <span>Export CSV</span>
                    </button>
                  </div>
                </div>
                <table>
                  <thead>
                    <tr>
                      <th>Order ID</th>
                      <th>Application</th>
                      <th>Status</th>
                      <th>Date and time</th>
                      <th>Amount</th>
                      <th>
                        <span className="sr-only">Details</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {payments.slice(0, overview ? 5 : 25).map((p) => (
                      <tr
                        key={p.id}
                        onClick={() => {
                          setError("");
                          setDetail(p);
                        }}
                      >
                        <td className="order">
                          <button aria-label={"View " + p.order_id} title={p.order_id}>
                            {p.order_id}
                          </button>
                        </td>
                        <td className="app-cell">
                          <span title={p.app_name}>{p.app_name}</span>
                        </td>
                        <td className="state">
                          <Status status={p.status} />
                        </td>
                        <td className="date">{when(p.created_at)}</td>
                        <td className="amount">
                          {money(p.amount)} <small>MMK</small>
                        </td>
                        <td className="go">
                          <CaretRight />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {!payments.length && (
                  <div className="empty">
                    <MagnifyingGlass />
                    <h3>No matching payments</h3>
                    {range !== historyDays && page !== "Needs attention" && (
                      <button
                        className="text-link"
                        onClick={() => {
                          setRange(historyDays);
                          setPageIndex(1);
                        }}
                      >
                        Search the last 365 days
                      </button>
                    )}
                    {search || status !== "All statuses" || appFilter !== "all" ? (
                      <button
                        className="text-link"
                        onClick={() => {
                          setSearch("");
                          setStatus("All statuses");
                          setAppFilter("all");
                          setRange(defaultRange(page));
                          setPageIndex(1);
                        }}
                      >
                        Clear filters
                      </button>
                    ) : (
                      <p>
                        {page === "Needs attention"
                          ? "No issues found for this period."
                          : "No payments in this date range."}
                      </p>
                    )}
                  </div>
                )}
                <div className="table-footer">
                  <span>
                    {total
                      ? (pageIndex - 1) * 25 +
                        1 +
                        "–" +
                        ((pageIndex - 1) * 25 + Math.min(overview ? 5 : 25, payments.length)) +
                        " of " +
                        money(total)
                      : "0 transactions"}
                  </span>
                  {overview ? (
                    <button className="text-link" onClick={() => navigate("Transactions", { app: appFilter })}>
                      View all transactions <ArrowRight />
                    </button>
                  ) : (
                    total > 25 && (
                      <div className="pagination">
                        <button
                          className="icon-button"
                          aria-label="Previous page"
                          disabled={pageIndex === 1}
                          onClick={() => setPageIndex(pageIndex - 1)}
                        >
                          <CaretLeft />
                        </button>
                        <span>
                          Page {pageIndex} of {Math.ceil(total / 25)}
                        </span>
                        <button
                          className="icon-button"
                          aria-label="Next page"
                          disabled={pageIndex * 25 >= total}
                          onClick={() => setPageIndex(pageIndex + 1)}
                        >
                          <CaretRight />
                        </button>
                      </div>
                    )
                  )}
                </div>
              </section>
              {overview && (
                <div className="lower">
                  <section className="panel apps-card">
                    <div className="card-heading">
                      <h2>
                        Applications <span className="count">{apps.length}</span>
                      </h2>
                      <button
                        className="icon-button"
                        onClick={() => navigate("API keys")}
                        aria-label="Manage API keys"
                      >
                        <ArrowUpRight />
                      </button>
                    </div>
                    {apps.slice(0, 3).map((a) => (
                      <button
                        className="app-shortcut"
                        key={a.id}
                        onClick={() => navigate("Transactions", { app: a.id })}
                      >
                        <span className="app-icon">{a.name[0]}</span>
                        <span>
                          {a.name}
                          <small>{transactionCount(a)}</small>
                        </span>
                        <CaretRight />
                      </button>
                    ))}
                    {!apps.length && (
                      <button className="text-link" onClick={() => setAdding(true)}>
                        Add your first application
                      </button>
                    )}
                  </section>
                  <SetupChecklist compact />
                </div>
              )}
            </>
          )}
          {page === "API keys" && (
            <section className="panel management">
              {!scope && <div className="card-heading">
                <div>
                  <h2>
                    Connected apps <span className="count">{apps.length}</span>
                  </h2>
                  <p>
                    {apps.some(a => a.appRef)
                      ? "Choose Live or Sandbox on an app to view its keys, webhook and transactions. Payments keep their current routing."
                      : "Select an app to view its transactions. Keys are shown once."}
                  </p>
                </div>
                <ShieldCheck />
              </div>}
              {apps.length === 0 && (
                <div className="empty">
                  <Stack />
                  <h3>No applications yet</h3>
                  <button className="text-link" onClick={() => setAdding(true)}>
                    Add your first application
                  </button>
                </div>
              )}
              {apps.map((a) => (
                <section key={a.id} className="app-row">
                  <div className="app-main">
                    {!scope && <span className="app-icon" aria-hidden="true">{a.name[0]}</span>}
                    <div className="app-title">
                      {scope ? <h2>API key</h2> : (
                        <button onClick={() => a.appRef && environment && environment === mode
                          ? window.location.assign(dashboardPath(true, false, { ref: a.appRef, home: environment }))
                          : navigate("Transactions", { app: a.id })}>
                          {a.name}
                          <ArrowUpRight />
                        </button>
                      )}
                      <code>{a.key_prefix}••••••••</code>
                    </div>
                    <Status status={a.active ? "ACTIVE" : "REVOKED"} />
                    {!scope && a.appRef && environment && environment === mode && (
                      <EnvironmentSwitch fromList name={a.name} current={environment} scope={{ ref: a.appRef, home: environment }} />
                    )}
                    <div className="app-actions">
                      {a.active && a.key_claimable && (
                        <button className="primary" disabled={busy} onClick={() => claimSecret(a, "key")}>
                          <Key /> Reveal key
                        </button>
                      )}
                      {a.active && a.webhook_secret_claimable && (
                        <button
                          className="primary"
                          disabled={busy}
                          onClick={() => claimSecret(a, "webhook-secret")}
                        >
                          <ShieldCheck /> Reveal signing secret
                        </button>
                      )}
                      <button
                        className="secondary"
                        disabled={!a.active}
                        onClick={() => {
                          setError("");
                          setRevoking(a);
                        }}
                      >
                        Revoke key
                      </button>
                      <button
                        className="secondary danger"
                        onClick={() => {
                          setError("");
                          setToast("");
                          setConfirmation("");
                          setDeleting(a);
                        }}
                      >
                        <Trash size={16} /> Delete app
                      </button>
                    </div>
                  </div>
                  <div className="app-meta">
                    <span>{transactionCount(a)}</span>
                    <span>Created {when(a.created_at)}</span>
                    {a.appRef === null && <span>Use a unique app name to match environments.</span>}
                  </div>
                  <AppTools
                    app={a}
                    onAllowlist={scope ? undefined : setAllowlistFor}
                    onChange={load}
                    onSecret={(key) => showSecret(a.name, key)}
                    onError={setError}
                  />
                </section>
              ))}
            </section>
          )}
          {page === "Integration" && (
            <section className="integration-grid">
              <McpSetup origin={gatewayOrigin} copy={copy} />
              <McpApps
                origin={gatewayOrigin}
                environment={environment ? gateways[environment].label : modeLabel}
                copy={copy}
                api={api}
                onToken={(token, expiresAt) => showSecret("MCP", token, expiresAt)}
              />
              <div className="panel guide agent-prompt">
                <div className="card-heading">
                  <div>
                    <h2>AI integration prompt</h2>
                  </div>
                  <button
                    className="secondary"
                    disabled={!gatewayOrigin}
                    onClick={() => copy(prompt)}
                  >
                    <Copy size={14} /> Copy integration prompt
                  </button>
                </div>
                <p>
                  Paste this prompt into your connected coding agent. It uses Byle’s MCP tools to
                  implement MMQR checkout and test signed webhooks with sample data.
                </p>
                <details>
                  <summary>Preview prompt</summary>
                  <textarea
                    aria-label="AI agent integration prompt"
                    readOnly
                    rows={16}
                    value={prompt}
                  />
                </details>
                <p className="mcp-example">
                  Using an agent without MCP?{" "}
                  <button
                    className="text-link"
                    disabled={!gatewayOrigin}
                    onClick={() => copy(integrationGuide(gatewayOrigin))}
                  >
                    Copy standalone guide
                  </button>
                </p>
              </div>
              <div className="panel guide">
                <span className="step">Step 1</span>
                <h2>Store your API key</h2>
                <p>
                  Add an application, copy its secret key, and keep it in your app’s server
                  environment. Never put it in browser code.
                </p>
                <span className="step">Step 2</span>
                <h2>Create a payment</h2>
                <p>
                  Send an integer MMK amount and your unique order ID. The response includes a
                  hosted checkout URL and an EMVCo QR string. Send your customer to checkout_url or
                  render the QR in your own app.
                </p>
                <span className="step">Step 3</span>
                <h2>Confirm payment</h2>
                <p>
                  Read <code>GET /v1/payments/:id</code> from your server. Fulfill only when status
                  is <code>SUCCESS</code> and the amount matches your order. Use{" "}
                  <code>POST /v1/payments/:id/refresh</code> to reconcile delayed callbacks.
                </p>
                <a
                  className="text-link"
                  href="https://docs.myanmyanpay.com/sdk-node/"
                  target="_blank"
                  rel="noreferrer"
                >
                  MyanMyanPay documentation <ArrowUpRight size={16} />
                </a>
              </div>
              <div className="panel code-panel">
                <div className="card-heading">
                  <span>
                    <Code size={17} /> Server-side JavaScript
                  </span>
                  <button className="secondary" onClick={() => copy(code)}>
                    <Copy size={14} />
                    Copy
                  </button>
                </div>
                <pre>
                  <code>{code}</code>
                </pre>
                <div className="code-note">
                  Full setup, API reference, failure recovery, and examples are included in{" "}
                  <code>docs/INTEGRATION.md</code>.
                </div>
              </div>
            </section>
          )}
          {page === "Settings" && <SetupChecklist />}
          {page === "Settings" && (
            <section className="panel settings">
              <div className="card-heading">
                <div>
                  <h2>Gateway configuration</h2>
                  <p>Credentials stay on the server, in your environment file.</p>
                </div>
                <GearSix size={24} />
              </div>
              {[
                ["Workspace", "Personal · single owner"],
                ["Frontend", "Next.js"],
                ["Payment API", "NestJS"],
                ["Database", "PostgreSQL"],
                ["Provider", "MyanMyanPay · MMQR"],
                [
                  "Provider connection",
                  configured ? "Credentials configured" : "Credentials required",
                ],
                ["Currency", "MMK · whole kyat"],
                ["Timezone", "Asia/Yangon"],
              ].map(([label, value]) => (
                <div className="setting-row" key={label}>
                  <span>{label}</span>
                  <strong>{value}</strong>
                </div>
              ))}
              <div className="setup-note">
                <ShieldCheck size={22} />
                <p>
                  Set MyanMyanPay credentials and your provider API URL in <code>.env</code>, then
                  restart. Configure the callback URL as <code>PUBLIC_API_URL/webhooks/mmpay</code>.
                  See the README for deployment instructions.
                </p>
              </div>
            </section>
          )}
          {page === "Settings" && (delegated ? (
            <section className="panel mfa-settings">
              <h2>Two-factor authentication</h2>
              <p>Live and Sandbox share one sign-in. Manage your authenticator and recovery codes in Live settings.</p>
            </section>
          ) : <MfaSettings />)}
          {page === "Settings" && <AuditLog />}
        </main>
      </div>
      {allowlistFor !== null && (
        <WebhookAllowlist
          apps={apps}
          environment={mode === "unconfigured" ? "this gateway" : modeLabel}
          suggested={allowlistFor}
          api={api}
          onClose={() => setAllowlistFor(null)}
        />
      )}
      {toast && !hasDialog && allowlistFor === null && (
        <div role="status" className="toast">
          <Check />
          {toast}
        </div>
      )}
      {hasDialog && (
        <Modal
          title={
            secret
              ? secret.mcpExpiresAt ? "Save your MCP token" : "Save your secret"
              : detail
                ? "Transaction details"
                : revoking
                  ? "Revoke API key?"
                  : deleting
                    ? "Delete application?"
                    : "Add application"
          }
          locked={busy || Boolean(secret && !saved)}
          drawer={Boolean(detail)}
          onClose={close}
          error={error}
          toast={toast}
        >
          {secret ? (
            <>
              {secret.mcpExpiresAt ? (
                <>
                  <p>
                    Save this token as <code>BYLE_MCP_TOKEN</code> in your agent’s environment.
                    Keep it out of chats and source code. It expires on {when(secret.mcpExpiresAt)} MMT.
                  </p>
                  {showToken && <code className="secret">{secret.key}</code>}
                  <div className="action-row">
                    <button className="secondary" onClick={() => setShowToken(!showToken)}>
                      {showToken ? "Hide token" : "Show token"}
                    </button>
                    <button className="secondary" onClick={() => copy(secret.key)}>
                      <Copy /> Copy token
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <p>
                    Save the {secret.key.startsWith("whsec_") ? "webhook signing secret" : "API key"}{" "}
                    for <strong>{secret.app}</strong> in {modeLabel}. You won’t be able to view it again.
                  </p>
                  <code className="secret">{secret.key}</code>
                  <div className="action-row">
                    <button className="secondary" onClick={() => copy(secret.key)}>
                      <Copy />
                      Copy secret
                    </button>
                    <button
                      className="secondary"
                      onClick={() =>
                        copy(
                          (secret.key.startsWith("whsec_") ? "GATEWAY_WEBHOOK_SECRET" : "GATEWAY_KEY") +
                            "=" +
                            secret.key,
                        )
                      }
                    >
                      <Code />
                      Copy .env
                    </button>
                  </div>
                </>
              )}
              <label className="ack">
                <input
                  type="checkbox"
                  checked={saved}
                  onChange={(e) => setSaved(e.target.checked)}
                />
                I’ve saved this secret securely
              </label>
              <button className="primary wide" disabled={busy || !saved} onClick={close}>
                Done
              </button>
            </>
          ) : detail ? (
            <>
              <div className="detail-title">
                <span>{money(detail.amount)} MMK</span>
                <Status status={detail.status} />
              </div>
              {[
                ["Order ID", detail.order_id],
                ["Application", detail.app_name],
                ["Payment ID", detail.id],
                ["Created", when(detail.created_at) + " MMT"],
                ["Description", detail.description || "—"],
              ].map(([label, value]) => (
                <div key={label} className="setting-row">
                  <span>{label}</span>
                  <strong>{value}</strong>
                </div>
              ))}
              {detail.qr && ["PENDING", "CREATING"].includes(detail.status) && (
                <PaymentQr
                  value={detail.qr}
                  expiresAt={
                    detail.checkout_expires_at ||
                    new Date(Date.parse(detail.created_at) + 900000).toISOString()
                  }
                  orderId={detail.order_id}
                />
              )}
              <button
                className="secondary wide"
                disabled={busy}
                onClick={() =>
                  action(async () => {
                    const updated = await api("admin/payments/" + detail.id + "/refresh", "POST");
                    setDetail({ ...updated, app_name: detail.app_name });
                    await load();
                    setToast("Payment status updated");
                  })
                }
              >
                <ArrowClockwise />
                {busy ? "Checking provider…" : "Refresh from provider"}
              </button>
              <PaymentTimeline payment={detail} onError={setError} />
            </>
          ) : deleting ? (
            <form onSubmit={removeApp}>
              <p>
                This will permanently remove <strong>{deleting.name}</strong> from {modeLabel},
                revoke its API key and disable its webhooks. Transaction history will stay
                available.
              </p>
              <Field>
                <Label className="confirmation-label">
                  Type <strong>{deleting.name}</strong> to confirm
                </Label>
                <Input
                  data-autofocus
                  required
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  maxLength={60}
                  disabled={busy}
                  value={confirmation}
                  onChange={(e) => setConfirmation(e.target.value)}
                />
              </Field>
              <div className="action-row">
                <Button type="button" className="secondary" disabled={busy} onClick={close}>
                  Cancel
                </Button>
                <Button
                  type="submit"
                  className="primary destructive"
                  disabled={busy || confirmation !== deleting.name}
                >
                  {busy ? "Deleting…" : "Delete app"}
                </Button>
              </div>
            </form>
          ) : revoking ? (
            <>
              <p>
                <strong>{revoking.name}</strong> will lose {modeLabel} API access immediately. Existing payment
                history will be kept.
              </p>
              <div className="action-row">
                <button className="secondary" data-autofocus disabled={busy} onClick={close}>
                  Cancel
                </button>
                <button
                  className="primary destructive"
                  disabled={busy}
                  onClick={() =>
                    action(async () => {
                      await api("admin/apps/" + revoking.id + "/key", "DELETE");
                      setRevoking(null);
                      await load();
                      setToast("API key revoked");
                    })
                  }
                >
                  Revoke key
                </button>
              </div>
            </>
          ) : (
            <form onSubmit={submit}>
              <p>Enter a name for your application. Its new API key will appear once.</p>
              <Field>
                <Label>Application name</Label>
                <Input
                  data-autofocus
                  required
                  maxLength={60}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Application name"
                />
              </Field>
              <div className="action-row">
                <Button type="button" className="secondary" disabled={busy} onClick={close}>
                  Cancel
                </Button>
                <Button type="submit" className="primary" disabled={busy || !name.trim()}>
                  {busy ? "Creating…" : "Create application"}
                </Button>
              </div>
            </form>
          )}
        </Modal>
      )}
    </div>
  );
}
