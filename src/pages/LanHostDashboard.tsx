import { useCallback, useEffect, useState } from "react";

type HostStatus = {
  addresses: string[];
  port: number;
  backendRunning: boolean;
};

type BootstrapStatus = { complete: boolean };

export default function LanHostDashboard() {
  const [host, setHost] = useState<HostStatus | null>(null);
  const [bootstrapComplete, setBootstrapComplete] = useState<boolean | null>(null);
  const [error, setError] = useState("");
  const [openingAdmin, setOpeningAdmin] = useState(false);

  const refresh = useCallback(async () => {
    const [statusResponse, healthResponse, bootstrapResponse] = await Promise.all([
      fetch("/desktop/status", { cache: "no-store" }),
      fetch("/health", { cache: "no-store" }),
      fetch("/api/auth/bootstrap-status", {
        cache: "no-store",
        headers: {
          "X-TypeTiles-Request": "1",
          "X-TypeTiles-App-Mode": "lan-host",
        },
      }),
    ]);
    if (!statusResponse.ok || !healthResponse.ok || !bootstrapResponse.ok) {
      throw new Error("The LAN Host could not verify its backend or bootstrap status.");
    }
    const [status, health, bootstrap] = await Promise.all([
      statusResponse.json() as Promise<HostStatus>,
      healthResponse.json() as Promise<{ status: string }>,
      bootstrapResponse.json() as Promise<BootstrapStatus>,
    ]);
    setHost({ ...status, backendRunning: status.backendRunning && health.status === "ok" });
    setBootstrapComplete(bootstrap.complete);
    setError("");
  }, []);

  useEffect(() => {
    let active = true;
    const poll = () => { void refresh().catch((cause: unknown) => {
      if (active) setError(cause instanceof Error ? cause.message : "LAN Host status is unavailable.");
    }); };
    poll();
    const interval = window.setInterval(poll, 5_000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [refresh]);

  async function openAdmin() {
    setOpeningAdmin(true);
    setError("");
    try {
      if (!window.typeTilesDesktop?.openHostAdmin) {
        throw new Error("The local Administrator window is available only in the LAN Host desktop application.");
      }
      await window.typeTilesDesktop.openHostAdmin();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not open the local Administrator window.");
    } finally {
      setOpeningAdmin(false);
    }
  }

  const isHealthy = host?.backendRunning === true;
  return (
    <main className="min-h-screen bg-slate-950 px-6 py-12 text-white">
      <section className="mx-auto max-w-3xl rounded-2xl border border-slate-700 bg-slate-900 p-8 shadow-xl">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="mb-2 text-sm font-semibold uppercase tracking-widest text-cyan-300">Type Tiles LAN Host</p>
            <h1 className="text-3xl font-bold">Host status</h1>
          </div>
          <span className={`rounded-full px-3 py-1 text-sm ${isHealthy ? "bg-emerald-900 text-emerald-200" : "bg-red-950 text-red-200"}`}>
            {isHealthy ? "Backend online" : "Backend unavailable"}
          </span>
        </div>

        <div className="my-8 rounded-xl border border-slate-700 bg-slate-800 p-5">
          <h2 className="mb-3 text-lg font-semibold">LAN connection address</h2>
          {host?.addresses.length ? (
            <ul className="space-y-2 font-mono text-lg text-cyan-100">
              {host.addresses.map((address) => <li key={address}>http://{address}:{host.port}</li>)}
            </ul>
          ) : (
            <p className="text-amber-200">No private IPv4 address was found. Connect the Host to the trusted LAN.</p>
          )}
          <p className="mt-4 text-sm text-slate-300">
            Port {host?.port ?? 4173} · HTTP and WebSocket · Discovery on UDP 4175 · Private network only
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="font-semibold">LAN Administrator</h2>
            <p className="text-sm text-slate-300">
              {bootstrapComplete === null ? "Checking setup…" : bootstrapComplete ? "Administrator setup is complete." : "One-time local setup is required."}
            </p>
          </div>
          <button
            disabled={openingAdmin || !isHealthy}
            onClick={() => void openAdmin()}
            className="rounded-lg bg-cyan-600 px-5 py-3 font-semibold hover:bg-cyan-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {openingAdmin ? "Opening…" : bootstrapComplete ? "Open Admin" : "Set Up Administrator"}
          </button>
        </div>

        {error && <p role="alert" className="mt-6 rounded-lg bg-red-950 p-3 text-red-200">{error}</p>}
        <p className="mt-8 border-t border-slate-700 pt-5 text-sm text-amber-200">
          LAN API and gameplay traffic are unencrypted. Use only a trusted private network and do not forward this port to the internet.
        </p>
      </section>
    </main>
  );
}
