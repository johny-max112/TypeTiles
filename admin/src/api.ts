import axios, { AxiosInstance } from "axios";

// Vite proxies /api to VITE_API_URL during local development (cookies stay same-origin).
const API_URL = import.meta.env.DEV || import.meta.env.VITE_APP_MODE === "lan-host"
  ? "/api"
  : import.meta.env.VITE_API_URL || "http://localhost:3001/api";

class APIClient {
  private client: AxiosInstance;

  constructor() {
    this.client = axios.create({
      baseURL: API_URL,
      withCredentials: true,
      headers: {
        "Content-Type": "application/json",
        "X-TypeTiles-Request": "1",
        "X-TypeTiles-App-Mode": import.meta.env.VITE_APP_MODE === "lan-host" ? "lan-host" : "online",
      },
    });
    this.client.interceptors.response.use(response => response, error => {
      if (error.response?.status === 401) window.dispatchEvent(new Event("typetiles:session-ended"));
      return Promise.reject(error);
    });
  }

  async logout() {
    return this.client.post("/auth/logout");
  }

  // Auth
  async register(username: string, email: string, password: string, displayName: string) {
    return this.client.post("/auth/register", { username, email, password, displayName });
  }

  async login(username: string, password: string) {
    return this.client.post("/auth/login", { username, password });
  }

  async getCurrentUser() {
    return this.client.get("/auth/me");
  }

  async getLanBootstrapStatus() {
    return this.client.get("/auth/bootstrap-status");
  }

  async getDesktopHostConfig() {
    return axios.get("/desktop/config", { withCredentials: true });
  }

  async discoverDesktopHosts() {
    return axios.get<{ hosts: { ip: string; port: number }[]; error?: string }>("/desktop/discover", {
      withCredentials: true,
    });
  }

  async connectToDesktopHost(ip: string, port: number) {
    return axios.post("/desktop/connect", { ip, port }, {
      withCredentials: true,
      headers: { "X-TypeTiles-Request": "1" },
    });
  }

  async bootstrapLanAdministrator(username: string, password: string, confirmPassword: string) {
    return this.client.post("/auth/bootstrap-admin", { username, password, confirmPassword });
  }

  // Leaderboard
  async getLeaderboard(limit: number = 50, offset: number = 0) {
    return this.client.get("/leaderboard", { params: { limit, offset } });
  }

  async getLeaderboardByTier(tier: string, limit: number = 50) {
    return this.client.get(`/leaderboard/tier/${tier}`, { params: { limit } });
  }

  async getUserStats(userId: number) {
    return this.client.get(`/users/${userId}/stats`);
  }

  // Admin
  async getAdminStats() {
    return this.client.get("/admin/dashboard/stats");
  }

  async getAllUsers(limit: number = 50, offset: number = 0, search?: string) {
    return this.client.get("/admin/users", { params: { limit, offset, search } });
  }

  async banUser(userId: number, reason?: string) {
    return this.client.post(`/admin/users/${userId}/ban`, { reason });
  }

  async deleteUser(userId: number) {
    return this.client.delete(`/admin/users/${userId}`);
  }

  async unbanUser(userId: number) {
    return this.client.post(`/admin/users/${userId}/unban`);
  }

  async updateUserTier(userId: number, tier: string) {
    return this.client.put(`/admin/users/${userId}/tier`, { tier });
  }

  async updateUserRole(userId: number, role: "student" | "teacher") {
    return this.client.put(`/admin/users/${userId}/role`, { role });
  }

  async resetUserStats(userId: number) {
    return this.client.post(`/admin/users/${userId}/reset-stats`);
  }

  async getAdminLogs(limit: number = 50, offset: number = 0) {
    return this.client.get("/admin/logs", { params: { limit, offset } });
  }

  // Matches
  async createMatch(mode: string, difficulty: string, roundTime: number, wordSet: string) {
    return this.client.post("/matches", { mode, difficulty, roundTime, wordSet });
  }

  async getMatchDetails(matchId: number) {
    return this.client.get(`/matches/${matchId}`);
  }

  async getMatchHistory() {
    return this.client.get("/users/history");
  }

  async submitScore(matchId: number, score: number, wpm: number, accuracy: number) {
    return this.client.post(`/matches/${matchId}/submit`, { score, wpm, accuracy });
  }
}

export const apiClient = new APIClient();
