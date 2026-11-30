import { useEffect, useState } from "react";
import type { ReactNode } from "react";

type SavedHost = { ip: string; port: number };
type HostConfig = { host: SavedHost | null; connected: boolean };
type DiscoveryResponse = { hosts: SavedHost[]; error?: string };

export default function LanHostConnectionGate({ children }: { children: ReactNode }) {
  const [discoveredHosts, setDiscoveredHosts] = useState<SavedHost[]>([]);
  const [connected, setConnected] = useState(false);
  const [searching, setSearching] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    let checking = false;
    let wasConnected = false;

    async function checkHost() {
      if (checking) return;
      checking = true;
      setSearching(true);
      setError("");
      try {
        let config: HostConfig | null = null;
        try {
          const response = await fetch("/desktop/config", { cache: "no-store" });
          if (!response.ok) throw new Error("Could not check the saved LAN Host.");
          config = await response.json() as HostConfig;
        } catch (cause) {
          if (active) setError(cause instanceof Error ? cause.message : "Could not check the saved LAN Host.");
        }

        if (config?.connected) {
          setConnected(true);
          wasConnected = true;
          setStatus("");
          return;
        }

        if (wasConnected) {
          setConnected(false);
          wasConnected = false;
          setStatus("The classroom connection was interrupted. Searching again…");
        }

        const response = await fetch("/desktop/discover", { cache: "no-store" });
        const result = await response.json() as DiscoveryResponse;
        if (!response.ok) throw new Error(result.error || "Automatic Host discovery failed.");
        if (!active) return;

        setDiscoveredHosts(result.hosts);
        if (result.hosts.length === 1) {
          setStatus("Found your teacher's Type Tiles Host. Connecting…");
          await saveHost(result.hosts[0]);
        } else if (result.hosts.length > 1) {
          setStatus("More than one classroom Host was found. Select your teacher's Host.");
        } else {
          setStatus("Waiting for your teacher's Type Tiles Host on this local network…");
        }
      } catch (cause) {
        if (active) {
          setDiscoveredHosts([]);
          setStatus("Classroom network discovery could not finish. It will retry automatically.");
          setError(cause instanceof Error ? cause.message : "Automatic Host discovery failed.");
        }
      } finally {
        checking = false;
        if (active) {
          setSearching(false);
        }
      }
    }

    void checkHost();
    const interval = window.setInterval(() => { void checkHost(); }, 12_000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, []);

  async function saveHost(candidate: SavedHost) {
    setError("");
    setSubmitting(true);
    try {
      const response = await fetch("/desktop/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-TypeTiles-Request": "1" },
        body: JSON.stringify(candidate),
      });
      const data = await response.json() as HostConfig & { error?: string };
      if (!response.ok) throw new Error(data.error || "Could not connect to that LAN Host.");
      window.location.reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not connect to that LAN Host.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      {children}
      {!connected && (
        <div className="fixed inset-x-0 top-0 z-[100] bg-slate-950/95 px-4 py-2 text-center text-sm text-cyan-100 shadow-lg" role="status" aria-live="polite">
          {searching ? "Connecting to your classroom network…" : status}
          {discoveredHosts.length > 1 && (
            <div className="mx-auto mt-2 flex max-w-xl flex-wrap justify-center gap-2" aria-label="Available classroom Hosts">
              {discoveredHosts.map((candidate, index) => (
                <button
                  key={`${candidate.ip}:${candidate.port}`}
                  type="button"
                  disabled={submitting}
                  onClick={() => void saveHost(candidate)}
                  className="rounded-lg border border-cyan-700 px-3 py-1 text-xs text-white hover:bg-cyan-950 disabled:opacity-60"
                >
                  {submitting ? "Connecting…" : `Classroom Host ${index + 1}`}
                </button>
              ))}
            </div>
          )}
          {error && <p role="alert" className="mx-auto mt-1 max-w-xl text-xs text-red-300">{error}</p>}
        </div>
      )}
    </>
  );
}
