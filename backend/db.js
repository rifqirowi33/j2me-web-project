import crypto from "crypto";
import fs from "fs";
import path from "path";
import dotenv from "dotenv";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, "config.env") });

const COURIER_URL = process.env.COURIER_URL || "http://127.0.0.1:4100";
const COURIER_KEY = process.env.COURIER_KEY || "ganti_kunci_kurir_lokal";
const gamesJsonPath = path.join(__dirname, "games.json");

function courierSync(endpoint, method = "GET", body = null) {
  const cmd = [
    "bun",
    "-e",
    `
      const res = await fetch(${JSON.stringify(COURIER_URL + endpoint)}, {
        method: ${JSON.stringify(method)},
        headers: {
          "x-courier-key": ${JSON.stringify(COURIER_KEY)},
          ${body !== null ? `"Content-Type": "application/json",` : ""}
        },
        ${body !== null ? `body: JSON.stringify(${JSON.stringify(body)}),` : ""}
      });
      const txt = await res.text();
      console.log(txt);
    `,
  ];

  const proc = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  const out = Buffer.from(proc.stdout).toString("utf-8").trim();
  if (!out) return null;
  try {
    return JSON.parse(out);
  } catch {
    return null;
  }
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

export function verifyPassword(password, storedHash) {
  if (!password || !storedHash) return false;
  if (storedHash.includes(":")) {
    const [salt, originalHex] = storedHash.split(":");
    const derived = crypto.scryptSync(password, salt, 64);
    const original = Buffer.from(originalHex, "hex");
    if (derived.length !== original.length) return false;
    return crypto.timingSafeEqual(derived, original);
  }
  return false;
}

export function isAdminUser(user) {
  return Boolean(user && String(user.role || "user").toLowerCase() === "admin");
}

export function getComments(targetType, targetId, limit = 100, { includeHidden = false } = {}) {
  const res = courierSync(
    `/crud/java/comments?targetType=${encodeURIComponent(targetType)}&targetId=${encodeURIComponent(String(targetId))}&includeHidden=${includeHidden ? "1" : "0"}&limit=${Number(limit)}`,
    "GET"
  );
  return Array.isArray(res?.data) ? res.data : [];
}

export function createComment({ userId, targetType, targetId, body, imageKey = null }) {
  const res = courierSync("/crud/java/comments", "POST", {
    user_id: userId,
    target_type: targetType,
    target_id: String(targetId),
    body,
    image_key: imageKey,
  });
  return res?.data || null;
}

export function setCommentHidden(commentId, isHidden) {
  const res = courierSync("/crud/java/comments", "PUT", {
    id: Number(commentId),
    is_hidden: isHidden ? 1 : 0,
  });
  return Boolean(res?.ok);
}

export function deleteCommentById(commentId) {
  const res = courierSync(`/crud/java/comments?id=${encodeURIComponent(String(commentId))}`, "DELETE");
  return Boolean(res?.ok);
}

export function setCommentsOpen(targetType, targetId, isOpen) {
  const val = isOpen ? 1 : 0;
  if (targetType === "game") {
    const res = courierSync("/crud/java/games", "PUT", {
      id: String(targetId),
      comments_open: val,
    });
    return res?.data || null;
  }
  if (targetType === "forum") {
    const res = courierSync("/crud/java/posts", "PUT", {
      id: parseInt(targetId, 10),
      comments_open: val,
    });
    return res?.ok ? getForumPostById(targetId, { includeHidden: true }) : null;
  }
  return null;
}

export function getForumPostById(postId, { includeHidden = false } = {}) {
  const posts = getForumPosts(200, { includeHidden });
  return posts.find((p) => Number(p.id) === parseInt(postId, 10)) || null;
}

export function setForumPostHidden(postId, isHidden) {
  const res = courierSync("/crud/java/posts", "PUT", {
    id: parseInt(postId, 10),
    is_hidden: isHidden ? 1 : 0,
  });
  return Boolean(res?.ok);
}

export function deleteForumPost(postId) {
  const res = courierSync(`/crud/java/posts?id=${encodeURIComponent(String(postId))}`, "DELETE");
  return res;
}

export function setGameHidden(gameId, isHidden) {
  const res = courierSync("/crud/java/games", "PUT", {
    id: String(gameId),
    is_hidden: isHidden ? 1 : 0,
  });
  return res?.data || null;
}

export function deleteGameById(gameId) {
  const res = courierSync(`/crud/java/games?id=${encodeURIComponent(String(gameId))}`, "DELETE");
  return res;
}

export function getAllGames({ includeHidden = false } = {}) {
  const res = courierSync(
    `/crud/java/games?includeHidden=${includeHidden ? "1" : "0"}`,
    "GET"
  );
  if (Array.isArray(res?.data) && res.data.length > 0) {
    return res.data;
  }
  if (!includeHidden && fs.existsSync(gamesJsonPath)) {
    try {
      return JSON.parse(fs.readFileSync(gamesJsonPath, "utf-8"));
    } catch {
      return [];
    }
  }
  return Array.isArray(res?.data) ? res.data : [];
}

export function getGameById(id, { includeHidden = true } = {}) {
  const list = getAllGames({ includeHidden });
  return list.find((g) => g.id === id) || null;
}

export function incrementGameDownload(id) {
  const current = getGameById(id, { includeHidden: true });
  if (!current) return null;
  const nextDownloads = Number(current.downloads || 0) + 1;
  const res = courierSync("/crud/java/games", "PUT", {
    id,
    downloads: nextDownloads,
  });
  return res?.data || { ...current, downloads: nextDownloads };
}

export function getForumPosts(limit = 30, { includeHidden = false } = {}) {
  const res = courierSync(
    `/crud/java/posts?limit=${Number(limit)}&includeHidden=${includeHidden ? "1" : "0"}`,
    "GET"
  );
  return Array.isArray(res?.data) ? res.data : [];
}

export function createForumPost({
  userId,
  gameId = null,
  postType = "release",
  title,
  body,
  imageKey = null,
}) {
  const res = courierSync("/crud/java/posts", "POST", {
    user_id: userId,
    game_id: gameId,
    post_type: postType,
    title,
    body,
    image_key: imageKey,
  });
  return res?.data || null;
}

function getAllUsersFromCourier() {
  const res = courierSync("/crud/users", "GET");
  return Array.isArray(res?.data) ? res.data : [];
}

export function getAllUsers() {
  const users = getAllUsersFromCourier();
  if (!users.length) return [];

  const games = getAllGames({ includeHidden: true });
  const posts = getForumPosts(500, { includeHidden: true });
  const summaryRes = courierSync("/crud/java/summary", "GET");
  const allComments = Array.isArray(summaryRes?.comments) ? summaryRes.comments : null;

  return users.map((u) => {
    const uid = Number(u.id);
    const gamesCount =
      u.games_count ?? games.filter((g) => Number(g.owner_id) === uid).length;
    const postsCount =
      u.posts_count ?? posts.filter((p) => Number(p.user_id) === uid).length;
    const commentsCount =
      u.comments_count ??
      (allComments ? allComments.filter((c) => Number(c.user_id) === uid).length : 0);

    return {
      ...u,
      games_count: gamesCount,
      posts_count: postsCount,
      comments_count: commentsCount,
    };
  });
}

export function getCommentsByUserId(userId, { includeHidden = false } = {}) {
  const uid = Number(userId);
  if (!uid) return [];

  const detailRes = courierSync(`/crud/java/user-detail/${uid}`, "GET");
  if (detailRes?.ok && Array.isArray(detailRes.comments)) {
    return detailRes.comments.filter(
      (c) => includeHidden || Number(c.is_hidden ?? 0) === 0
    );
  }

  const games = getAllGames({ includeHidden: true });
  const posts = getForumPosts(500, { includeHidden: true });
  const gameTitleMap = new Map(games.map((g) => [String(g.id), g.name || g.id]));
  const postTitleMap = new Map(posts.map((p) => [String(p.id), p.title || `Post #${p.id}`]));

  const collected = [];
  for (const g of games) {
    const list = getComments("game", g.id, 200, { includeHidden });
    for (const c of list) {
      if (Number(c.user_id) === uid) {
        collected.push({
          ...c,
          target_type: "game",
          target_id: String(g.id),
          target_title: c.target_title || gameTitleMap.get(String(g.id)) || String(g.id),
        });
      }
    }
  }

  for (const p of posts) {
    const list = getComments("forum", String(p.id), 200, { includeHidden });
    for (const c of list) {
      if (Number(c.user_id) === uid) {
        collected.push({
          ...c,
          target_type: "forum",
          target_id: String(p.id),
          target_title: c.target_title || postTitleMap.get(String(p.id)) || `Post #${p.id}`,
        });
      }
    }
  }

  return collected;
}

export function getUserByUsername(username) {
  const clean = String(username || "").trim().toLowerCase();
  if (!clean) return null;

  const list = getAllUsersFromCourier();
  const found = list.find((u) => String(u.username || "").toLowerCase() === clean);
  return found || null;
}

export function verifyUserCredentials(username, password) {
  const res = courierSync("/crud/auth/login", "POST", { username, password });
  if (res?.ok && res.user) {
    return res.user;
  }
  return null;
}

export function getUserById(id) {
  const numId = Number(id);
  if (!numId) return null;
  const list = getAllUsersFromCourier();
  return list.find((u) => Number(u.id) === numId) || null;
}

export function createUser({ username, displayName, password, bio = "" }) {
  const res = courierSync("/crud/users", "POST", {
    username,
    display_name: displayName,
    password,
    bio,
  });
  return res?.data || null;
}

export function getGamesByUserId(userId, { includeHidden = false } = {}) {
  const list = getAllGames({ includeHidden: true });
  return list.filter(
    (g) =>
      Number(g.owner_id) === Number(userId) &&
      (includeHidden || Number(g.is_hidden ?? 0) === 0)
  );
}

export function getPostsByUserId(userId, { includeHidden = false } = {}) {
  const list = getForumPosts(200, { includeHidden: true });
  return list.filter(
    (p) =>
      Number(p.user_id) === Number(userId) &&
      (includeHidden || Number(p.is_hidden ?? 0) === 0)
  );
}

export function createGame({
  id,
  ownerId = null,
  name,
  r2Key,
  size = 0,
  year = 2026,
  screen = "240×320",
  modInfo = "",
  vendor = "",
  version = "1.0",
  changelog = "",
  description = "",
  cover = "/image/default.png",
  screenshotFolder = "",
  folderSlug = "",
  icon = "default.png",
}) {
  const res = courierSync("/crud/java/games", "POST", {
    id,
    owner_id: ownerId,
    name,
    r2_key: r2Key,
    size,
    year,
    screen,
    mod_info: modInfo,
    vendor,
    version,
    changelog,
    description,
    cover,
    screenshot_folder: screenshotFolder,
    folder_slug: folderSlug,
    icon,
  });
  return res?.data || null;
}

export function updateGame(id, fields) {
  const current = getGameById(id, { includeHidden: true });
  if (!current) return null;
  const res = courierSync("/crud/java/games", "PUT", {
    id,
    ...fields,
  });
  return res?.data || getGameById(id, { includeHidden: true });
}

export function isAdminUser(user) {
  return Boolean(user && String(user.role || "user").toLowerCase() === "admin");
}

export function isModeratorUser(user) {
  return Boolean(user && String(user.role || "user").toLowerCase() === "moderator");
}

export function isStaffUser(user) {
  return isAdminUser(user) || isModeratorUser(user);
}

export function updateUserRole(userId, role) {
  const cleanRole = ["user", "moderator", "admin"].includes(String(role || "").toLowerCase())
    ? String(role).toLowerCase()
    : "user";
  const res = courierSync("/crud/users", "PUT", {
    id: Number(userId),
    role: cleanRole,
  });
  return res?.data || null;
}