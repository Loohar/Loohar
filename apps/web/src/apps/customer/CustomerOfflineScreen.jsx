// Shown only in the customer native app when the API is unreachable. A full reload is safe here:
// the customer app holds no unsynced register data (unlike the POS, which must never reload).
export default function CustomerOfflineScreen() {
  return (
    <div className="min-h-screen bg-[#f7f8fb] px-4 py-10 text-slate-700">
      <main className="mx-auto max-w-md panel grid gap-4 text-center" role="alert">
        <h1 className="panel-title">You appear to be offline</h1>
        <p className="text-sm text-slate-500">Loohar needs a connection to show restaurants, menus and your orders. Check your connection and try again.</p>
        <button className="button-primary justify-center" type="button" onClick={() => window.location.reload()}>Try again</button>
      </main>
    </div>
  );
}
