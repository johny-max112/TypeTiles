import { useState, useEffect } from "react";
import { BrowserRouter, Routes, Route, Navigate, useNavigate } from "react-router-dom";
import { LogOut, BarChart3, Users, Shield, Activity } from "lucide-react";
import { apiClient } from "./api";
import DashboardPage from "./pages/Dashboard";
import UsersPage from "./pages/Users";
import LeaderboardPage from "./pages/Leaderboard";
import LogsPage from "./pages/Logs";
import LoginPage from "./pages/Login";
import BootstrapPage from "./pages/Bootstrap";
import LanHostConnection from "./pages/LanHostConnection";
import { AdminTutorialButton, AdminTutorialProvider } from "./components/AdminTutorial";

interface AuthUser {
  id: number;
  username: string;
  role: string;
}

const isLanHostMode = import.meta.env.VITE_APP_MODE === "lan-host";
const isLanAdminClient = import.meta.env.VITE_DESKTOP_ROLE === "lan-admin-client";
const isLanHostAdmin = import.meta.env.VITE_DESKTOP_ROLE === "lan-host-admin";

function AdminLayout({
  children,
  onLogout,
  onChangeHost,
}: {
  children: React.ReactNode;
  onLogout: () => void;
  onChangeHost: () => void;
}) {
  const navigate = useNavigate();

  const handleLogout = async () => {
    try { await apiClient.logout(); } catch (error: any) {
      if (error.response?.status !== 401) { window.alert("Logout failed. Please retry."); return; }
    }
    onLogout();
    navigate("/login");
  };

  return (
    <div className="min-h-screen bg-gray-900">
      <nav className="bg-gray-800 border-b border-gray-700">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-4 flex justify-between items-center">
          <div className="flex items-center gap-8">
            <div data-tour="admin-brand" className="flex items-center gap-2">
              <Shield className="w-8 h-8 text-blue-400" />
              <span className="text-xl font-bold text-white">TypeTiles Admin</span>
            </div>
            <div className="flex flex-wrap gap-4">
              <NavLink to="/dashboard" icon={<BarChart3 />} label="Dashboard" dataTour="admin-dashboard-nav" />
              <NavLink to="/users" icon={<Users />} label="Users" dataTour="admin-users-nav" />
              <NavLink to="/leaderboard" icon={<Activity />} label="Leaderboard" dataTour="admin-leaderboard-nav" />
              <NavLink to="/logs" icon={<Shield />} label="Logs" dataTour="admin-logs-nav" />
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <AdminTutorialButton />
            {isLanAdminClient && (
              <button onClick={onChangeHost} className="text-sm text-gray-300 underline hover:text-white">
                Change Host
              </button>
            )}
            <button
              onClick={handleLogout}
              className="flex items-center gap-2 px-4 py-2 text-gray-300 hover:text-white transition"
            >
              <LogOut className="w-5 h-5" />
              Logout
            </button>
          </div>
        </div>
      </nav>
      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">{children}</main>
    </div>
  );
}

function NavLink({ to, icon, label, dataTour }: { to: string; icon: React.ReactNode; label: string; dataTour: string }) {
  return (
    <a
      href={to}
      data-tour={dataTour}
      className="flex items-center gap-2 text-gray-300 hover:text-blue-400 transition font-medium"
    >
      {icon}
      {label}
    </a>
  );
}

function App() {
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [bootstrapRequired, setBootstrapRequired] = useState(false);
  const [hostConnectionRequired, setHostConnectionRequired] = useState(false);
  const [savedHost, setSavedHost] = useState<{ ip: string; port: number } | null>(null);
  const [hostConnectionError, setHostConnectionError] = useState("");

  useEffect(() => {
    const ended = () => setIsAuthenticated(false);
    window.addEventListener("typetiles:session-ended", ended);
    const restore = async () => {
      if (isLanAdminClient) {
        const config = await apiClient.getDesktopHostConfig();
        setSavedHost(config.data.host);
        if (!config.data.connected) {
          setHostConnectionRequired(true);
          return;
        }
      }
      if (isLanHostAdmin) {
        const status = await apiClient.getLanBootstrapStatus();
        if (!status.data.complete) {
          setBootstrapRequired(true);
          return;
        }
      }
      const current = await apiClient.getCurrentUser();
      setIsAuthenticated(current.data.user.role === "admin");
    };
    restore().catch((cause: unknown) => {
      setIsAuthenticated(false);
      if (isLanAdminClient) {
        setHostConnectionRequired(true);
        setHostConnectionError(cause instanceof Error ? cause.message : "Could not connect to the selected LAN Host.");
      }
    }).finally(() => setIsLoading(false));
    return () => window.removeEventListener("typetiles:session-ended", ended);
  }, []);

  useEffect(() => {
    if (!isLanAdminClient) return;
    let active = true;
    const checkConnection = async () => {
      try {
        const response = await apiClient.getDesktopHostConfig();
        if (!active) return;
        setSavedHost(response.data.host);
        if (!response.data.connected) {
          setIsAuthenticated(false);
          setHostConnectionError("The selected Host is unavailable. Searching for Type Tiles Hosts on this network.");
          setHostConnectionRequired(true);
        }
      } catch (cause) {
        if (!active) return;
        setIsAuthenticated(false);
        setHostConnectionError(cause instanceof Error ? cause.message : "The selected LAN Host is unavailable.");
        setHostConnectionRequired(true);
      }
    };
    const interval = window.setInterval(() => { void checkConnection(); }, 10_000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, []);

  const handleLogin = (userData: AuthUser) => {
    if (userData.role === "admin") setIsAuthenticated(true);
    else alert("You don't have admin access");
  };

  const handleLogout = () => {
    setIsAuthenticated(false);
  };

  const handleChangeHost = () => {
    setIsAuthenticated(false);
    setHostConnectionError("");
    setHostConnectionRequired(true);
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-screen bg-gray-900">
        <div className="text-white">Loading...</div>
      </div>
    );
  }
  if (isLanAdminClient && hostConnectionRequired) {
    return <LanHostConnection savedHost={savedHost} initialError={hostConnectionError} />;
  }

  return (
    <BrowserRouter>
      <AdminTutorialProvider>
      <Routes>
        <Route
          path="/setup"
          element={isLanHostMode && isLanHostAdmin && bootstrapRequired
            ? <BootstrapPage onComplete={() => setBootstrapRequired(false)} />
            : <Navigate to={isAuthenticated ? "/dashboard" : "/login"} replace />}
        />
        <Route
          path="/login"
          element={
            bootstrapRequired ? <Navigate to="/setup" replace /> : isAuthenticated ? (
              <Navigate to="/dashboard" replace />
            ) : (
              <LoginPage onLogin={handleLogin} />
            )
          }
        />
        <Route
          path="/dashboard"
          element={
            isAuthenticated ? (
              <AdminLayout onLogout={handleLogout} onChangeHost={handleChangeHost}>
                <DashboardPage />
              </AdminLayout>
            ) : (
              <Navigate to="/login" replace />
            )
          }
        />
        <Route
          path="/users"
          element={
            isAuthenticated ? (
              <AdminLayout onLogout={handleLogout} onChangeHost={handleChangeHost}>
                <UsersPage />
              </AdminLayout>
            ) : (
              <Navigate to="/login" replace />
            )
          }
        />
        <Route
          path="/leaderboard"
          element={
            isAuthenticated ? (
              <AdminLayout onLogout={handleLogout} onChangeHost={handleChangeHost}>
                <LeaderboardPage />
              </AdminLayout>
            ) : (
              <Navigate to="/login" replace />
            )
          }
        />
        <Route
          path="/logs"
          element={
            isAuthenticated ? (
              <AdminLayout onLogout={handleLogout} onChangeHost={handleChangeHost}>
                <LogsPage />
              </AdminLayout>
            ) : (
              <Navigate to="/login" replace />
            )
          }
        />
        <Route path="/" element={<Navigate to="/dashboard" replace />} />
      </Routes>
      </AdminTutorialProvider>
    </BrowserRouter>
  );
}

export default App;
