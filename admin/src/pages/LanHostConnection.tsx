import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import axios from "axios";
import { apiClient } from "../api";

type Host = { ip: string; port: number };
type SavedHost = Host | null;

export default function LanHostConnection({
  savedHost,
  initialError,
}: {
  savedHost: SavedHost;
  initialError: string;
}) {
  const [ip, setIp] = useState(savedHost?.ip ?? "");
  const [port, setPort] = useState(String(savedHost?.port ?? 4173));
  const [discoveredHosts, setDiscoveredHosts] = useState<Host[]>([]);
  const [error, setError] = useState(initialError);
  const [status, setStatus] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [searching, setSearching] = useState(true);
  const [advanced, setAdvanced] = useState(false);
  const searchRef = useRef<() => void>(() => undefined);

  async function connectToHost(host: Host) {
    setError("");
    setSubmitting(true);
    setStatus(`Connecting to ${host.ip}:${host.port}…`);
    try {
      const response = await apiClient.connectToDesktopHost(host.ip, host.port);
      if (!response.data.connected) throw new Error("Could not verify the selected LAN Host.");
      window.location.reload();
    } catch (cause) {
      const message = axios.isAxiosError<{ error?: string }>(cause)
        ? cause.response?.data?.error || cause.message
        : cause instanceof Error ? cause.message : "Could not connect to that LAN Host.";
      setError(message);
      setStatus("The selected Host could not be reached. Check that it is running on the same local network.");
    } finally {
      setSubmitting(false);
    }
  }

  useEffect(() => {
    let active = true;
    let inFlight = false;

    async function discover() {
      if (inFlight) return;
      inFlight = true;
      setSearching(true);
      setError("");
      setStatus("Searching the local network for Type Tiles Hosts…");
      try {
        const response = await apiClient.discoverDesktopHosts();
        if (!active) return;
        const hosts = response.data.hosts;
        setDiscoveredHosts(hosts);
        if (hosts.length === 1) {
          setStatus(`Found ${hosts[0].ip}:${hosts[0].port}. Connecting…`);
          await connectToHost(hosts[0]);
        } else if (hosts.length > 1) {
          setStatus("More than one Type Tiles Host was found. Select the intended Host.");
        } else {
          setStatus("No Host found. Make sure the LAN Host is running on the same local network.");
        }
      } catch (cause) {
        if (!active) return;
        const message = axios.isAxiosError<{ error?: string }>(cause)
          ? cause.response?.data?.error || cause.message
          : cause instanceof Error ? cause.message : "Automatic Host discovery failed.";
        setError(message);
        setStatus("Host discovery could not finish. Check the local network and try again.");
      } finally {
        inFlight = false;
        if (active) setSearching(false);
      }
    }

    searchRef.current = () => { void discover(); };
    void discover();
    const interval = window.setInterval(() => { void discover(); }, 12_000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, []);

  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await connectToHost({ ip: ip.trim(), port: Number(port) });
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-gray-950 px-5 py-10 text-white">
      <section className="w-full max-w-lg rounded-2xl border border-gray-700 bg-gray-900 p-8 shadow-xl">
        <p className="mb-2 text-sm font-semibold uppercase tracking-widest text-blue-300">LAN Admin Client</p>
        <h1 className="mb-3 text-3xl font-bold">Find a LAN Host</h1>
        <p className="mb-6 text-gray-300">
          The Administrator Client does not run a backend or own an account database. Keep the LAN Host running on the same local network.
        </p>
        <p role="status" aria-live="polite" className="mb-4 text-sm text-blue-100">
          {searching ? "Searching the local network for Type Tiles Hosts…" : status}
        </p>
        {discoveredHosts.length > 1 && (
          <div className="mb-5 space-y-2" aria-label="Available Type Tiles Hosts">
            {discoveredHosts.map((host) => (
              <button
                key={`${host.ip}:${host.port}`}
                type="button"
                disabled={submitting}
                onClick={() => void connectToHost(host)}
                className="w-full rounded-lg border border-gray-600 bg-gray-800 px-4 py-3 text-left text-white hover:border-blue-400 disabled:opacity-60"
              >
                Type Tiles LAN Host · {host.ip}:{host.port}
              </button>
            ))}
          </div>
        )}
        {error && <p role="alert" className="mb-4 rounded-lg bg-red-950 p-3 text-red-200">{error}</p>}
        <div className="flex flex-wrap gap-3">
          <button
            type="button"
            disabled={searching || submitting}
            onClick={() => searchRef.current()}
            className="rounded-lg border border-blue-500 px-4 py-2 font-semibold text-blue-100 hover:bg-blue-950 disabled:opacity-60"
          >
            {searching ? "Searching…" : "Search again"}
          </button>
          <button
            type="button"
            onClick={() => setAdvanced(!advanced)}
            className="rounded-lg border border-gray-600 px-4 py-2 font-semibold text-gray-100 hover:bg-gray-800"
          >
            {advanced ? "Hide advanced connection" : "Advanced connection"}
          </button>
        </div>
        {advanced && (
          <form className="mt-5 space-y-4 border-t border-gray-700 pt-5" onSubmit={connect}>
            <label className="block text-sm font-medium">
              Host private IPv4 address
              <input
                required
                autoComplete="off"
                inputMode="decimal"
                value={ip}
                onChange={(event) => setIp(event.target.value)}
                placeholder="192.168.1.25"
                className="mt-1 w-full rounded-lg border border-gray-600 bg-gray-800 px-3 py-2 text-white"
              />
            </label>
            <label className="block text-sm font-medium">
              Host port
              <input
                required
                type="number"
                min="1024"
                max="65535"
                value={port}
                onChange={(event) => setPort(event.target.value)}
                placeholder="4173"
                className="mt-1 w-full rounded-lg border border-gray-600 bg-gray-800 px-3 py-2 text-white"
              />
            </label>
            <button
              disabled={submitting}
              className="w-full rounded-lg bg-blue-600 px-4 py-3 font-semibold hover:bg-blue-500 disabled:opacity-60"
            >
              {submitting ? "Validating Host…" : "Connect manually"}
            </button>
          </form>
        )}
        <p className="mt-6 border-t border-gray-700 pt-4 text-xs text-gray-400">
          Automatic discovery uses the local network only. LAN traffic uses unencrypted HTTP; connect only to a trusted private network.
        </p>
      </section>
    </main>
  );
}
