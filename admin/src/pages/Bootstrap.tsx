import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Shield } from "lucide-react";
import { apiClient } from "../api";

export default function BootstrapPage({ onComplete }: { onComplete: () => void }) {
  const navigate = useNavigate();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    setError("");
    setSubmitting(true);
    try {
      await apiClient.bootstrapLanAdministrator(username, password, confirmPassword);
      onComplete();
      navigate("/login", { replace: true });
    } catch (requestError: any) {
      setError(requestError.response?.data?.error || "LAN Administrator setup failed.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="flex min-h-screen items-center justify-center bg-gray-900 px-4 text-white">
      <section className="w-full max-w-md rounded-xl border border-gray-700 bg-gray-800 p-8 shadow-xl">
        <div className="mb-6 flex items-center gap-3">
          <Shield className="h-8 w-8 text-blue-400" aria-hidden="true" />
          <div>
            <h1 className="text-2xl font-bold">Set up LAN Administrator</h1>
            <p className="mt-1 text-sm text-gray-400">One-time setup on this host computer only.</p>
          </div>
        </div>
        <form className="space-y-4" onSubmit={submit}>
          <label className="block text-sm text-gray-300">
            Username
            <input required minLength={3} maxLength={24} pattern="[A-Za-z0-9_]{3,24}" autoComplete="username"
              value={username} onChange={(event) => setUsername(event.target.value)}
              placeholder="Administrator username"
              className="mt-1 w-full rounded border border-gray-600 bg-gray-900 px-3 py-2 text-white" />
          </label>
          <label className="block text-sm text-gray-300">
            Password (at least 12 characters)
            <input required minLength={12} maxLength={72} type="password" autoComplete="new-password"
              value={password} onChange={(event) => setPassword(event.target.value)}
              placeholder="At least 12 characters"
              className="mt-1 w-full rounded border border-gray-600 bg-gray-900 px-3 py-2 text-white" />
          </label>
          <label className="block text-sm text-gray-300">
            Confirm password
            <input required minLength={12} maxLength={72} type="password" autoComplete="new-password"
              value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)}
              placeholder="Re-enter password"
              className="mt-1 w-full rounded border border-gray-600 bg-gray-900 px-3 py-2 text-white" />
          </label>
          {error ? <p role="alert" className="text-sm text-red-300">{error}</p> : null}
          <button type="submit" disabled={submitting}
            className="w-full rounded bg-blue-600 px-4 py-2 font-semibold hover:bg-blue-500 disabled:opacity-50">
            {submitting ? "Creating Administrator..." : "Create LAN Administrator"}
          </button>
        </form>
      </section>
    </main>
  );
}
