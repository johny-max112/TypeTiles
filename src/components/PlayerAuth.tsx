import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { Dices, Eye, EyeOff, LoaderCircle } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { usePlayerAuth } from "../lib/PlayerAuthContext";
import { HudBackground } from "./HudBackground";
import { ApiError, type RegistrationRole } from "../lib/playerApi";
import { isLanHostMode, isOfflineSoloMode } from "../lib/endpoints";

export default function PlayerAuth() {
  const location = useLocation();
  const navigate = useNavigate();
  const { login, register } = usePlayerAuth();
  const isRegister = location.pathname === "/register";
  const isLocalMode = isOfflineSoloMode || isLanHostMode;
  const destination = (location.state as { from?: string } | null)?.from ?? "/app";
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [registrationRole, setRegistrationRole] = useState<RegistrationRole>("student");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [slowLogin, setSlowLogin] = useState(false);
  const [verificationRequired, setVerificationRequired] = useState(false);

  useEffect(() => {
    setSlowLogin(false);
    if (!submitting || isRegister) return;
    const timer = window.setTimeout(() => setSlowLogin(true), 3000);
    return () => window.clearTimeout(timer);
  }, [submitting, isRegister]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    setError("");
    setVerificationRequired(false);
    setSubmitting(true);

    try {
      if (isRegister) {
        const response = await register(isLocalMode
          ? { username, password, displayName }
          : { username, email, password, displayName, role: registrationRole });
        setPassword("");
        navigate(response.verificationRequired ? "/verify-email" : "/login", {
          replace: true,
          state: response.verificationRequired ? undefined : { localAccountCreated: true },
        });
      } else {
        await login(username, password);
        navigate(destination, { replace: true });
      }
    } catch (requestError) {
      const pending = !isRegister && requestError instanceof ApiError && requestError.status === 403 && requestError.code === "EMAIL_VERIFICATION_REQUIRED";
      setVerificationRequired(pending);
      setError(pending ? "Please verify your email before logging in." : requestError instanceof Error ? requestError.message : "Unable to authenticate");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-y-auto bg-[linear-gradient(180deg,#08122e_0%,#2d164e_100%)] px-4 py-8 text-white sm:px-8">
      <HudBackground />
      <div className="pointer-events-none absolute inset-0 opacity-45 [background-image:linear-gradient(rgba(0,64,95,.5)_1px,transparent_1px),linear-gradient(90deg,rgba(0,64,95,.5)_1px,transparent_1px)] [background-size:76px_76px]" />
      <div className="relative z-10 w-full max-w-lg rounded-lg bg-black/40 p-8 shadow-lg backdrop-blur-sm">
        <div className="mb-7 flex flex-col items-center text-center">
          <Dices className="h-11 w-11 rotate-[-13deg] text-[#6a9eff]" />
          <div className="mt-1 bg-gradient-to-r from-[#6a9eff] to-[#1183bb] bg-clip-text font-['Orbitron'] text-3xl font-extrabold text-transparent sm:text-4xl">TypeTiles</div>
          <h1 className="mt-6 text-2xl font-bold uppercase tracking-[0.16em]">{isRegister ? "Create Account" : "Login"}</h1>
          <p className="mt-2 text-center text-sm text-white/70">
            {isRegister
              ? isOfflineSoloMode ? "Create a local student account. No email or internet connection is required." : isLanHostMode ? "Create a Student account on this LAN Host. An Administrator can promote it to Teacher." : "Choose your account type and verify your email to get started."
              : isOfflineSoloMode ? "Sign in to continue to offline solo play." : isLanHostMode ? "Sign in to your LAN Host account." : "Sign in to continue to your matches."}
          </p>
        </div>

        {!isRegister && (location.state as { emailVerified?: boolean } | null)?.emailVerified === true ? <p role="status" className="text-sm text-emerald-300">Email verified. Log in to continue.</p> : null}
        {!isRegister && (location.state as { localAccountCreated?: boolean } | null)?.localAccountCreated === true ? <p role="status" className="text-sm text-emerald-300">Local account created. Log in to continue.</p> : null}

        <form className="mt-6 space-y-4" onSubmit={submit}>
          {isRegister && !isLocalMode ? (
            <fieldset disabled={submitting}>
              <legend className="mb-2 text-sm text-white/80">Account type</legend>
              <div className="grid gap-3 sm:grid-cols-2">
                {(["student", "teacher"] as const).map((role) => (
                  <label key={role} className={`flex cursor-pointer items-start gap-3 rounded-[10px] border p-3 ${registrationRole === role ? "border-[#6a9eff] bg-[#454ec3]/20" : "border-white/20 bg-white/5"}`}>
                    <input type="radio" name="registration-role" value={role} checked={registrationRole === role} onChange={() => setRegistrationRole(role)} className="mt-1 accent-[#6a9eff]" />
                    <span>
                      <span className="block text-sm font-semibold">{role === "student" ? "Student" : "Teacher"}</span>
                      <span className="mt-1 block text-xs leading-relaxed text-white/70">
                        {role === "student" ? "Practice typing and join multiplayer classrooms." : "Host classrooms and review your students' session results."}
                      </span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          ) : null}
          {isRegister ? (
            <label className="block text-sm text-white/80">
              Display name
              <input required maxLength={64} value={displayName} onChange={(event) => setDisplayName(event.target.value)} className="mt-2 h-12 w-full rounded-[10px] border border-white/10 bg-[#f4f3f8] px-3 text-slate-900 outline-none focus:border-[#6a9eff] focus:ring-2 focus:ring-[#6a9eff]/30" autoComplete="name" />
            </label>
          ) : null}

          <label className="block text-sm text-white/80">
            Username
            <input required minLength={isLocalMode ? 3 : undefined} maxLength={isLocalMode ? 24 : undefined} pattern={isLocalMode ? "[A-Za-z0-9_]{3,24}" : undefined} title={isLocalMode ? "Use 3-24 letters, numbers, or underscores." : undefined} value={username} onChange={(event) => setUsername(event.target.value)} className="mt-2 h-12 w-full rounded-[10px] border border-white/10 bg-[#f4f3f8] px-3 text-slate-900 outline-none focus:border-[#6a9eff] focus:ring-2 focus:ring-[#6a9eff]/30" autoComplete="username" />
          </label>

          {isRegister && !isLocalMode ? (
            <>
              <label className="block text-sm text-white/80">
                Email
                <input required type="email" value={email} onChange={(event) => setEmail(event.target.value)} className="mt-2 h-12 w-full rounded-[10px] border border-white/10 bg-[#f4f3f8] px-3 text-slate-900 outline-none focus:border-[#6a9eff] focus:ring-2 focus:ring-[#6a9eff]/30" autoComplete="email" />
              </label>
            </>
          ) : null}

          <div className="text-sm text-white/80">
            <label htmlFor="player-password">Password</label>
            <div className="relative mt-2">
              <input id="player-password" required minLength={6} type={!isRegister && showPassword ? "text" : "password"} value={password} onChange={(event) => setPassword(event.target.value)} className={`h-12 w-full rounded-[10px] border border-white/10 bg-[#f4f3f8] px-3 text-slate-900 outline-none focus:border-[#6a9eff] focus:ring-2 focus:ring-[#6a9eff]/30 ${!isRegister ? "pr-12" : ""}`} autoComplete={isRegister ? "new-password" : "current-password"} />
              {!isRegister && (
                <button type="button" onClick={() => setShowPassword((visible) => !visible)} aria-label={showPassword ? "Hide password" : "Show password"} aria-pressed={showPassword} aria-controls="player-password" className="absolute inset-y-0 right-0 flex w-12 items-center justify-center rounded-r-[10px] text-slate-600 hover:text-slate-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#6a9eff]">
                  {showPassword ? <EyeOff className="h-5 w-5" aria-hidden="true" /> : <Eye className="h-5 w-5" aria-hidden="true" />}
                </button>
              )}
            </div>
          </div>

          {!isRegister && !isLocalMode ? <div className="text-right"><Link to="/forgot-password" className="text-sm text-[#8db0ff] hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4">Forgot Password?</Link></div> : null}

          {error ? <p className="text-sm text-red-300" role="alert">{error}</p> : null}
          {!isRegister && verificationRequired ? <Link to="/verify-email" className="inline-block text-sm text-[#8db0ff] hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4">Verify your email</Link> : null}

          <button type="submit" disabled={submitting} aria-busy={submitting} className="flex w-full items-center justify-center gap-2 rounded-[10px] bg-[#454ec3] px-6 py-3 font-semibold text-white transition hover:brightness-110 disabled:cursor-wait disabled:opacity-60">
            {submitting && !isRegister ? <LoaderCircle className="h-5 w-5 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            {submitting ? isRegister ? "Working..." : "Signing in..." : isRegister ? "Create account" : "Log in"}
          </button>
          {!isRegister ? <p role="status" aria-live="polite" className="text-center text-sm text-white/70">{submitting && slowLogin ? "Connecting to the server. This may take a moment." : ""}</p> : null}
        </form>

        <div className="mt-5 flex items-center justify-between gap-3 text-sm text-white/70">
          <Link className="text-white/60 transition hover:text-white" to="/welcome">Back to Welcome</Link>
          <span>
          {isRegister ? "Already have an account? " : "Need an account? "}
          <Link className="text-[#8db0ff] hover:text-white" to={isRegister ? "/login" : "/register"} state={{ from: destination }}>
            {isRegister ? "Log in" : "Create Account"}
          </Link>
          </span>
        </div>
      </div>
    </div>
  );
}
