import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A stand-in RetroAchievements for the integration tests: just enough of the
 * web API and of Connect for the daemon to load a made-up game with a subset.
 *
 * Vault Quest (900): four core achievements, the first earned. Its subset
 * "No Weapons" (901): two. Shapes follow what the daemon's Zod schemas read,
 * taken from real answers. Every request is logged, so a test can say not only
 * what the daemon published but what it asked for.
 */

export const GAME_ID = 900;
export const SUBSET_ID = 901;
export const HASH = "0123456789abcdef0123456789abcdef";

type Row = { id: number; title: string; points: number; type: string | null; order: number };

const CORE: Row[] = [
  { id: 9001, title: "First Steps", points: 5, type: "progression", order: 1 },
  { id: 9002, title: "Cellar Cleared", points: 10, type: null, order: 2 },
  { id: 9003, title: "Sealed Door", points: 10, type: "missable", order: 3 },
  { id: 9004, title: "The End", points: 25, type: "win_condition", order: 4 },
];
const SUBSET: Row[] = [
  { id: 9101, title: "Bare Hands", points: 10, type: null, order: 0 },
  { id: 9102, title: "Empty Handed", points: 25, type: null, order: 0 },
];

/** "YYYY-MM-DD HH:MM:SS", the web API's own date shape. */
function raDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

export type FakeRa = {
  url: string;
  /** Every request, as "/API/API_GetUserSummary.php" or "dorequest:patch", with its game id if any. */
  requests: { path: string; game: string | null }[];
  count(path: string, game?: string): number;
  /** Answer `path` with this HTTP status from now on; null to answer normally again. */
  fail(path: string, status: number | null): void;
  close(): Promise<void>;
};

export async function startFakeRa(): Promise<FakeRa> {
  const earned = new Set([9001]);
  const requests: FakeRa["requests"] = [];
  const failures = new Map<string, number>();

  function achievements(rows: Row[]) {
    return Object.fromEntries(
      rows.map((r) => [
        String(r.id),
        {
          ID: r.id, Title: r.title, Description: `${r.title}.`, Points: r.points, TrueRatio: r.points,
          Type: r.type, BadgeName: "00000", NumAwarded: 50, NumAwardedHardcore: 20, DisplayOrder: r.order,
          DateEarned: earned.has(r.id) ? "2026-10-01 20:00:00" : null,
          DateEarnedHardcore: earned.has(r.id) ? "2026-10-01 20:00:00" : null,
        },
      ]),
    );
  }

  function counters(rows: Row[]) {
    const mine = rows.filter((r) => earned.has(r.id));
    const score = mine.reduce((sum, r) => sum + r.points, 0);
    return {
      NumPossibleAchievements: rows.length,
      PossibleScore: rows.reduce((sum, r) => sum + r.points, 0),
      NumAchieved: mine.length, ScoreAchieved: score,
      NumAchievedHardcore: mine.length, ScoreAchievedHardcore: score,
    };
  }

  function patch(rows: Row[]) {
    // Never true against zeroed memory, so nothing fires on its own.
    return rows.map((r) => ({ ID: r.id, Title: r.title, Description: `${r.title}.`, MemAddr: "0xH0010=255", Points: r.points, Flags: 3, Type: r.type }));
  }

  function web(path: string, query: URLSearchParams): unknown {
    switch (path) {
      case "/API/API_GetUserSummary.php":
        return {
          User: "player", TotalPoints: 100, TotalTruePoints: 120, Rank: 5000, TotalRanked: 100000,
          UserPic: "/UserPic/player.png", RichPresenceMsg: "In the cellar", RichPresenceMsgDate: raDate(Date.now()),
          LastGameID: GAME_ID,
          LastGame: { ID: GAME_ID, Title: "Vault Quest", ConsoleID: 3, ConsoleName: "SNES/Super Famicom", ImageIcon: "/Images/000001.png", ImageBoxArt: "/Images/000002.png" },
          Awarded: { [String(GAME_ID)]: counters(CORE) },
          RecentAchievements: [],
        };
      case "/API/API_GetUserProgress.php":
        return Object.fromEntries(
          (query.get("i") ?? "").split(",").map((id) => [id, counters(Number(id) === SUBSET_ID ? SUBSET : CORE)]),
        );
      case "/API/API_GetGameInfoAndUserProgress.php": {
        const game = Number(query.get("g"));
        const rows = game === SUBSET_ID ? SUBSET : CORE;
        return {
          ID: game, Title: game === SUBSET_ID ? "Vault Quest [Subset - No Weapons]" : "Vault Quest",
          ConsoleName: "SNES/Super Famicom", ImageBoxArt: "/Images/000002.png", ImageIcon: "/Images/000001.png",
          NumAchievements: rows.length, NumAwardedToUser: rows.filter((r) => earned.has(r.id)).length,
          NumAwardedToUserHardcore: rows.filter((r) => earned.has(r.id)).length, NumDistinctPlayers: 100,
          Achievements: achievements(rows),
        };
      }
      case "/API/API_GetUserCompletionProgress.php":
        return { Count: 0, Total: 0, Results: [] };
      case "/API/API_GetConsoleIDs.php":
        return [];
      case "/API/API_GetGameLeaderboards.php":
      case "/API/API_GetUserGameLeaderboards.php":
        return { Count: 0, Total: 0, Results: [] };
      case "/API/API_GetUserGameRankAndScore.php":
        return [];
      case "/API/API_GetAchievementDistribution.php":
        return {};
      default:
        return undefined;
    }
  }

  function connect(form: URLSearchParams): unknown {
    switch (form.get("r")) {
      case "patch":
        return { Success: true, PatchData: { ID: GAME_ID, Title: "Vault Quest", RichPresencePatch: null, Achievements: patch(CORE), Leaderboards: [] } };
      case "achievementsets":
        return {
          Success: true, GameId: GAME_ID, Title: "Vault Quest",
          Sets: [
            { Title: null, Type: "core", AchievementSetId: 5000, GameId: GAME_ID, Achievements: patch(CORE), Leaderboards: [] },
            { Title: "No Weapons", Type: "bonus", AchievementSetId: 5001, GameId: SUBSET_ID, Achievements: patch(SUBSET), Leaderboards: [] },
          ],
        };
      case "codenotes2":
        return { Success: true, CodeNotes: [] };
      default:
        return undefined;
    }
  }

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const failing = failures.get(url.pathname);
      if (failing !== undefined) {
        requests.push({ path: url.pathname, game: url.searchParams.get("g") ?? url.searchParams.get("i") });
        res.writeHead(failing).end();
        return;
      }
      let answer: unknown;
      if (url.pathname === "/dorequest.php") {
        const form = new URLSearchParams(body);
        requests.push({ path: `dorequest:${form.get("r")}`, game: form.get("g") ?? form.get("m") });
        answer = connect(form);
      } else {
        requests.push({ path: url.pathname, game: url.searchParams.get("g") ?? url.searchParams.get("i") });
        answer = web(url.pathname, url.searchParams);
      }
      if (answer === undefined) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    count: (path, game) => requests.filter((r) => r.path === path && (game === undefined || r.game === game)).length,
    fail: (path, status) => {
      if (status === null) failures.delete(path);
      else failures.set(path, status);
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
