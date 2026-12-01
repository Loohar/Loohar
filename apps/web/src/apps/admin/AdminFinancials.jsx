// Platform administrator: restaurants' own sales. Every figure comes from the server; there is no
// sample or fallback data, so a failed request shows an error and no numbers.
import { useEffect, useRef, useState } from "react";
import { api } from "../../lib/api.js";

const GROUPS = [["hour", "Hourly"], ["day", "Daily"], ["week", "Weekly"], ["month", "Monthly"], ["year", "Yearly"]];
const METHODS = { POS_CASH: "Cash at register", MANUAL: "Recorded manually", POS_CARD_PRESENT: "Card at reader", POS_CARD: "Card at register", ONLINE_CARD: "Online card" };

const money = (cents) => (Number(cents || 0) / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
const when = (value, timeZone) => (value ? new Date(value).toLocaleString("en-US", { timeZone, dateStyle: "medium", timeStyle: "short" }) : "—");
const label = (value) => String(value || "").toLowerCase().replace(/_/g, " ");

function isoDay(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function presetRange(preset) {
  const today = new Date();
  const back = (days) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - days);
  if (preset === "yesterday") return { from: isoDay(back(1)), to: isoDay(back(1)) };
  if (preset === "week") return { from: isoDay(back(6)), to: isoDay(today) };
  if (preset === "month") return { from: isoDay(new Date(today.getFullYear(), today.getMonth(), 1)), to: isoDay(today) };
  if (preset === "year") return { from: `${today.getFullYear()}-01-01`, to: isoDay(today) };
  return { from: isoDay(today), to: isoDay(today) };
}

const queryString = (values) => {
  const params = new window.URLSearchParams(Object.entries(values).filter(([, value]) => value !== "" && value !== null && value !== undefined));
  const text = params.toString();
  return text ? `?${text}` : "";
};

// Keeps only the answer to the newest request, so a slow earlier one cannot overwrite the screen.
function useServerData(path, token, reload) {
  const [state, setState] = useState({ data: null, error: "", loading: Boolean(path) });
  const latest = useRef(0);
  useEffect(() => {
    const request = ++latest.current;
    if (!path || !token) {
      setState({ data: null, error: "", loading: false });
      return;
    }
    setState({ data: null, error: "", loading: true });
    api(path, { token })
      .then((data) => { if (request === latest.current) setState({ data, error: "", loading: false }); })
      .catch((error) => { if (request === latest.current) setState({ data: null, error: error.message, loading: false }); });
  }, [path, token, reload]);
  return state;
}

function Table({ columns, rows, rowKey, empty }) {
  if (!rows.length) return <p className="text-sm text-slate-500">{empty}</p>;
  return (
    <div className="overflow-x-auto">
      <table className="table">
        <thead><tr>{columns.map((column) => <th key={column.title} className={column.number ? "pr-4 text-right" : "pr-4"}>{column.title}</th>)}</tr></thead>
        <tbody>
          {rows.map((row) => (
            <tr key={rowKey(row)}>{columns.map((column) => <td key={column.title} className={column.number ? "whitespace-nowrap pr-4 text-right tabular-nums" : "pr-4"}>{column.render(row)}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Panel({ title, note, children }) {
  return (
    <section className="panel space-y-3">
      <div>
        <h3 className="panel-title">{title}</h3>
        {note ? <p className="mt-1 text-sm text-slate-500">{note}</p> : null}
      </div>
      {children}
    </section>
  );
}

function Figures({ items }) {
  return (
    <dl className="grid grid-cols-2 gap-3 md:grid-cols-4">
      {items.map(([name, value, hint]) => (
        <div key={name} className="rounded-md border border-line bg-white p-3">
          <dt className="text-xs font-bold uppercase tracking-wide text-slate-500">{name}</dt>
          <dd className="mt-1 text-xl font-bold tabular-nums text-ink">{value}</dd>
          {hint ? <dd className="mt-1 text-xs text-slate-500">{hint}</dd> : null}
        </div>
      ))}
    </dl>
  );
}

const TestBadge = () => <span className="ml-2 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-800">Test restaurant</span>;

const moneyColumn = (title, pick) => ({ title, number: true, render: (row) => money(pick(row)) });

function Overview({ data, onOpen }) {
  const summary = (totals) => [
    ["Collected", money(totals.collectedCents), `${totals.saleCount} sales`],
    ["Refunded", money(totals.refundedCents), `${totals.refundCount} refunds`],
    ["Net tax", money(totals.netTaxCents)],
    ["Net sales", money(totals.netSalesCents), "Excludes tax and tips"]
  ];
  return (
    <>
      <Panel title="Commercial restaurants"><Figures items={summary(data.commercial)} /></Panel>
      <Panel title="Test and demo restaurants" note="Kept apart so test sales never add to commercial figures."><Figures items={summary(data.test)} /></Panel>
      <Panel title="By restaurant" note="Each restaurant is measured in its own time zone.">
        <Table
          rows={data.restaurants}
          rowKey={(row) => row.id}
          empty="No restaurants yet."
          columns={[
            { title: "Restaurant", render: (row) => <><button type="button" className="font-semibold text-ink underline" onClick={() => onOpen(row.id)}>{row.name}</button>{row.testRestaurant ? <TestBadge /> : null}</> },
            { title: "Sales", number: true, render: (row) => row.totals.saleCount },
            moneyColumn("Collected", (row) => row.totals.collectedCents),
            moneyColumn("Cash", (row) => row.totals.cashSalesCents),
            moneyColumn("Card", (row) => row.totals.cardSalesCents),
            moneyColumn("Net tax", (row) => row.totals.netTaxCents),
            moneyColumn("Tips", (row) => row.totals.tipsCents),
            moneyColumn("Refunded", (row) => row.totals.refundedCents)
          ]}
        />
      </Panel>
    </>
  );
}

function RestaurantReport({ report }) {
  const t = report.totals;
  const zone = report.range.timezone;
  const shiftColumns = [
    { title: "Employee", render: (row) => row.employee },
    { title: "Opened", render: (row) => when(row.openedAt, zone) },
    { title: "Closed", render: (row) => (row.closedAt ? when(row.closedAt, zone) : label(row.status)) },
    moneyColumn("Opening", (row) => row.openingCashCents),
    { title: "Expected", number: true, render: (row) => (row.expectedCashCents === null ? "—" : money(row.expectedCashCents)) },
    { title: "Counted", number: true, render: (row) => (row.countedCashCents === null ? "—" : money(row.countedCashCents)) },
    { title: "Over / short", number: true, render: (row) => (row.differenceCents === null ? "—" : money(row.differenceCents)) }
  ];
  return (
    <>
      {report.integrity.length ? (
        <div className="error-box" role="alert">
          <p className="font-bold">Records that do not agree</p>
          <ul className="mt-1 list-disc pl-5">
            {report.integrity.map((finding) => <li key={finding.code}>{finding.message} {finding.count} affected: {finding.orderNumbers.join(", ")}</li>)}
          </ul>
        </div>
      ) : <p className="text-sm text-slate-500">No disagreements found between payment, tax, order and cash ledger records for this range.</p>}
      {report.currencies.length > 1 ? <div className="error-box">This range mixes currencies ({report.currencies.join(", ")}). Totals add them together and should not be used.</div> : null}

      <Panel title="Sales" note={`Dates are in ${zone}. A sale counts on the day it was paid; a refund on the day it was made.`}>
        <Figures items={[
          ["Gross sales", money(t.grossSalesCents), "Before discounts, tax and tips"],
          ["Discounts", money(t.discountCents)],
          ["Net sales", money(t.netSalesCents), "Less discounts and refunded sales"],
          ["Total collected", money(t.collectedCents), `${t.saleCount} sales`],
          ["Tax collected", money(t.taxCollectedCents), `${money(t.taxRefundedCents)} refunded · ${money(t.netTaxCents)} net`],
          ["Tips", money(t.tipsCents), `${money(t.restaurantTipsCents)} restaurant · ${money(t.driverTipsCents)} driver`],
          ["Refunds", money(t.refundedCents), `${t.refundCount} made · ${report.pendingRefunds.count} pending`],
          ["Net collected", money(t.netCollectedCents)],
          ["Cash sales", money(t.cashSalesCents), `${money(t.cashRefundsCents)} refunded in cash`],
          ["Card sales", money(t.cardSalesCents), `${t.cardSaleCount} sales`],
          ["Cancelled orders", money(report.voidedOrders.totalCents), `${report.voidedOrders.count} orders`],
          ["Unpaid orders now", money(report.checks.openNow.totalCents), `${report.checks.openNow.count} open · ${report.checks.closedInRange} paid in range`]
        ]} />
        {t.feeCents || t.otherSalesCents ? <p className="text-sm text-slate-500">Delivery and service fees: {money(t.feeCents)}. Other payment methods: {money(t.otherSalesCents)}.</p> : null}
        <p className="text-sm text-slate-500">Not included: {report.notIncluded.join(", ")}. Corrections other than refunds are not recorded by Loohar yet.</p>
      </Panel>

      <Panel title="Over time">
        <Table rows={report.series} rowKey={(row) => row.period} empty="No sales or refunds in this range." columns={[
          { title: "Period", render: (row) => row.period },
          { title: "Sales", number: true, render: (row) => row.saleCount },
          moneyColumn("Gross", (row) => row.grossSalesCents),
          moneyColumn("Discounts", (row) => row.discountCents),
          moneyColumn("Net sales", (row) => row.netSalesCents),
          moneyColumn("Net tax", (row) => row.netTaxCents),
          moneyColumn("Tips", (row) => row.tipsCents),
          moneyColumn("Collected", (row) => row.collectedCents),
          moneyColumn("Refunded", (row) => row.refundedCents)
        ]} />
      </Panel>

      <Panel title="Tax by rate" note="Taken from the tax record saved with each sale, so an old sale keeps its old rate.">
        <Table rows={report.tax.byRate} rowKey={(row) => `${row.provider}-${row.rateBps}`} empty="No taxed sales in this range." columns={[
          { title: "Source", render: (row) => (row.testing ? "Temporary testing rate (not verified tax)" : label(row.provider)) },
          { title: "Rate", number: true, render: (row) => (row.rateBps === null ? "—" : `${(row.rateBps / 100).toFixed(2)}%`) },
          { title: "Sales", number: true, render: (row) => row.saleCount },
          moneyColumn("Taxable", (row) => row.taxableCents),
          moneyColumn("Tax", (row) => row.taxCents)
        ]} />
      </Panel>

      <Panel title="By employee">
        <Table rows={report.employees} rowKey={(row) => row.userId || "none"} empty="No sales in this range." columns={[
          { title: "Employee", render: (row) => row.name },
          { title: "Sales", number: true, render: (row) => row.saleCount },
          moneyColumn("Collected", (row) => row.collectedCents),
          moneyColumn("Tax", (row) => row.taxCents),
          moneyColumn("Tips", (row) => row.tipsCents),
          { title: "Refunds made", number: true, render: (row) => `${row.refundsProcessedCount} · ${money(row.refundsProcessedCents)}` }
        ]} />
      </Panel>

      <Panel title="Cash by day">
        <Table rows={report.dailyCash} rowKey={(row) => row.day} empty="No cash activity in this range." columns={[
          { title: "Day", render: (row) => row.day },
          { title: "Cash sales", number: true, render: (row) => row.cashSaleCount },
          moneyColumn("Taken", (row) => row.cashSalesCents),
          moneyColumn("Refunded", (row) => row.cashRefundsCents),
          moneyColumn("Net cash", (row) => row.netCashCents)
        ]} />
      </Panel>

      <Panel title="Cash drawers and shifts" note={`Drawer balances are what Loohar expects right now, not a physical count. Counted shifts in range: ${report.cash.closedShiftCount}, combined over / short ${money(report.cash.countedDifferenceCents)}.`}>
        <Table rows={report.cash.drawers} rowKey={(row) => row.id} empty="No cash drawers." columns={[
          { title: "Drawer", render: (row) => row.name },
          { title: "State", render: (row) => label(row.status) },
          moneyColumn("Expected balance", (row) => row.currentBalanceCents)
        ]} />
        <h4 className="font-bold text-ink">Open shifts</h4>
        <Table rows={report.cash.openShifts} rowKey={(row) => row.id} empty="No open shifts." columns={shiftColumns} />
        <h4 className="font-bold text-ink">Closed in range</h4>
        <Table rows={report.cash.closedShifts} rowKey={(row) => row.id} empty="No shifts closed in this range." columns={shiftColumns} />
      </Panel>
    </>
  );
}

function Transactions({ restaurantId, locationId, range, token }) {
  const [text, setText] = useState("");
  const [search, setSearch] = useState({ query: "", allDates: false, page: 1 });
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");
  const filters = { locationId, query: search.query, ...(search.allDates ? {} : range) };
  const base = `/api/admin/financials/restaurants/${encodeURIComponent(restaurantId)}/transactions`;
  const { data, error, loading } = useServerData(`${base}${queryString({ ...filters, page: search.page })}`, token);

  useEffect(() => { setSearch((current) => ({ ...current, page: 1 })); }, [restaurantId, locationId, range.from, range.to]);

  async function download() {
    setExporting(true);
    setExportError("");
    try {
      const result = await api(`${base}/export${queryString(filters)}`, { token });
      const url = window.URL.createObjectURL(new window.Blob([result.csv], { type: "text/csv;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = result.filename;
      link.click();
      window.URL.revokeObjectURL(url);
    } catch (failure) {
      setExportError(failure.message);
    } finally {
      setExporting(false);
    }
  }

  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  return (
    <Panel title="Transactions" note="Search by order number, customer name, exact amount or payment ID. Tick “All dates” to find an older sale. Exports are recorded in the audit log.">
      <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); setSearch((current) => ({ ...current, query: text.trim(), page: 1 })); }}>
        <input className="input max-w-xs" aria-label="Search transactions" placeholder="Order, name, 21.59 or ID" value={text} maxLength={100} onChange={(event) => setText(event.target.value)} />
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={search.allDates} onChange={(event) => setSearch((current) => ({ ...current, allDates: event.target.checked, page: 1 }))} />All dates</label>
        <button className="button-primary" type="submit">Search</button>
        <button className="button-muted" type="button" disabled={exporting || !data?.total} onClick={download}>{exporting ? "Preparing…" : "Export CSV"}</button>
      </form>
      {error || exportError ? <div className="error-box">{error || exportError}</div> : null}
      {loading ? <p className="text-sm text-slate-500">Loading transactions…</p> : null}
      {data ? (
        <>
          <Table rows={data.transactions} rowKey={(row) => row.id} empty="No matching transactions." columns={[
            { title: "Paid", render: (row) => when(row.paidAt || row.createdAt, data.timezone) },
            { title: "Order", render: (row) => row.orderNumber },
            { title: "Method", render: (row) => METHODS[row.method] || label(row.method) },
            { title: "Status", render: (row) => label(row.status) },
            { title: "Employee", render: (row) => row.employee || "—" },
            moneyColumn("Tax", (row) => row.taxCents),
            moneyColumn("Tip", (row) => row.tipCents),
            moneyColumn("Total", (row) => row.totalCents),
            { title: "Refunds", render: (row) => (row.refunds.length ? row.refunds.map((refund) => <span className="block" key={refund.id}>{money(refund.amountCents)} {label(refund.status)} · {when(refund.createdAt, data.timezone)}{refund.reason ? ` · ${refund.reason}` : ""}</span>) : "—") }
          ]} />
          <div className="flex items-center gap-3 text-sm">
            <button className="button-muted" type="button" disabled={search.page <= 1} onClick={() => setSearch((current) => ({ ...current, page: current.page - 1 }))}>Previous</button>
            <span>Page {data.page} of {pages} · {data.total} transactions</span>
            <button className="button-muted" type="button" disabled={search.page >= pages} onClick={() => setSearch((current) => ({ ...current, page: current.page + 1 }))}>Next</button>
          </div>
        </>
      ) : null}
    </Panel>
  );
}

export default function AdminFinancials({ apiOnline, token }) {
  const [preset, setPreset] = useState("today");
  const [range, setRange] = useState(() => presetRange("today"));
  const [restaurantId, setRestaurantId] = useState("");
  const [locationId, setLocationId] = useState("");
  const [group, setGroup] = useState("day");
  const [reload, setReload] = useState(0);
  const activeToken = apiOnline ? token : "";
  const ready = Boolean(range.from && range.to);
  const overview = useServerData(ready ? `/api/admin/financials/overview${queryString(range)}` : "", activeToken, reload);
  const report = useServerData(ready && restaurantId ? `/api/admin/financials/restaurants/${encodeURIComponent(restaurantId)}/report${queryString({ ...range, locationId, group })}` : "", activeToken, reload);

  // The selector keeps its list while a new date range is loading.
  const [restaurants, setRestaurants] = useState([]);
  useEffect(() => { if (overview.data) setRestaurants(overview.data.restaurants); }, [overview.data]);

  const openRestaurant = (id) => { setRestaurantId(id); setLocationId(""); };
  const choosePreset = (value) => { setPreset(value); if (value !== "custom") setRange(presetRange(value)); };
  const current = restaurantId ? report : overview;

  return (
    <div className="space-y-5">
      <div>
        <p className="text-xs font-bold uppercase tracking-wide text-mint">Restaurant sales</p>
        <h2 className="mt-1 text-2xl font-bold text-ink">Financial reports</h2>
        <p className="mt-1 text-sm text-slate-500">This is the restaurants’ own money. Loohar subscription and hardware revenue are separate and are not shown here.</p>
      </div>
      <div className="panel flex flex-wrap items-end gap-3">
        <label className="text-sm font-semibold">Restaurant
          <select className="input mt-1" value={restaurantId} onChange={(event) => openRestaurant(event.target.value)}>
            <option value="">All restaurants</option>
            {restaurants.map((row) => <option key={row.id} value={row.id}>{row.name}{row.testRestaurant ? " (test)" : ""}</option>)}
          </select>
        </label>
        {restaurantId && report.data?.locations?.length > 1 ? (
          <label className="text-sm font-semibold">Location
            <select className="input mt-1" value={locationId} onChange={(event) => setLocationId(event.target.value)}>
              <option value="">All locations</option>
              {report.data.locations.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
            </select>
          </label>
        ) : null}
        <label className="text-sm font-semibold">Period
          <select className="input mt-1" value={preset} onChange={(event) => choosePreset(event.target.value)}>
            <option value="today">Today</option>
            <option value="yesterday">Yesterday</option>
            <option value="week">Last 7 days</option>
            <option value="month">This month</option>
            <option value="year">This year</option>
            <option value="custom">Custom dates</option>
          </select>
        </label>
        {preset === "custom" ? (
          <>
            <label className="text-sm font-semibold">From<input className="input mt-1" type="date" value={range.from} onChange={(event) => setRange((value) => ({ ...value, from: event.target.value }))} /></label>
            <label className="text-sm font-semibold">To<input className="input mt-1" type="date" value={range.to} onChange={(event) => setRange((value) => ({ ...value, to: event.target.value }))} /></label>
          </>
        ) : null}
        {restaurantId ? (
          <label className="text-sm font-semibold">Group by
            <select className="input mt-1" value={group} onChange={(event) => setGroup(event.target.value)}>
              {GROUPS.map(([value, name]) => <option key={value} value={value}>{name}</option>)}
            </select>
          </label>
        ) : null}
        <button className="button-muted" type="button" onClick={() => setReload((value) => value + 1)}>Refresh</button>
      </div>
      {!apiOnline ? <div className="error-box">A live server connection is needed. No figures are shown without it.</div> : null}
      {current.error ? <div className="error-box">{current.error}</div> : null}
      {current.loading ? <p className="text-sm text-slate-500">Loading figures…</p> : null}
      {!restaurantId && overview.data ? <Overview data={overview.data} onOpen={openRestaurant} /> : null}
      {restaurantId && report.data ? <RestaurantReport report={report.data} /> : null}
      {restaurantId && ready ? <Transactions restaurantId={restaurantId} locationId={locationId} range={range} token={activeToken} /> : null}
    </div>
  );
}
