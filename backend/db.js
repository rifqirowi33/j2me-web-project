import { Database } from "bun:sqlite";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const dbPath = path.join(__dirname, "java_repp.sqlite");
const gamesJsonPath = path.join(__dirname, "games.json");

export const db = new Database(dbPath);

// Aktifkan foreign key di SQLite
db.exec("PRAGMA foreign_keys = ON;");

// Skema SQL standar (mudah dimigrasi ke MySQL/PHP)
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    bio TEXT DEFAULT '',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS games (
    id TEXT PRIMARY KEY,
    owner_id INTEGER,
    name TEXT NOT NULL,
    r2_key TEXT NOT NULL,
    size INTEGER DEFAULT 0,
    year INTEGER DEFAULT 2025,
    screen TEXT DEFAULT '',
    mod_info TEXT DEFAULT '',
    vendor TEXT DEFAULT '',
    version TEXT DEFAULT '1.0',
    changelog TEXT DEFAULT '',
    downloads INTEGER DEFAULT 0,
    description TEXT DEFAULT '',
    cover TEXT DEFAULT '',
    screenshot_folder TEXT DEFAULT '',
    folder_slug TEXT DEFAULT '',
    icon TEXT DEFAULT 'default.png',
    comments_open INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE SET NULL
  );

  CREATE TABLE IF NOT EXISTS forum_posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    game_id TEXT,
    post_type TEXT DEFAULT 'release',
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    image_key TEXT,
    comments_open INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE SET NULL
  );

  CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    target_type TEXT NOT NULL CHECK(target_type IN ('game', 'forum')),
    target_id TEXT NOT NULL,
    body TEXT NOT NULL,
    image_key TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
`);

// Migrasi kolom tambahan jika tabel sudah ada sebelumnya
try {
  db.exec(`ALTER TABLE games ADD COLUMN comments_open INTEGER NOT NULL DEFAULT 1`);
} catch (_e) {}

try {
  db.exec(`ALTER TABLE forum_posts ADD COLUMN comments_open INTEGER NOT NULL DEFAULT 1`);
} catch (_e) {}

try {
  db.exec(`ALTER TABLE forum_posts ADD COLUMN image_key TEXT`);
} catch (_e) {}

try {
  db.exec(`ALTER TABLE comments ADD COLUMN image_key TEXT`);
} catch (_e) {}

// Seed awal dari games.json jika tabel games masih kosong
const countRow = db.query("SELECT COUNT(*) AS total FROM games").get();
if (countRow.total === 0 && fs.existsSync(gamesJsonPath)) {
  const initialGames = JSON.parse(fs.readFileSync(gamesJsonPath, "utf-8"));
  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO games (
      id, owner_id, name, r2_key, size, year, screen, mod_info, vendor,
      version, changelog, downloads, description, cover, screenshot_folder,
      folder_slug, icon, updated_at
    ) VALUES (
      ?, NULL, ?, ?, ?, ?, ?, ?, ?,
      '1.0', '', ?, ?, ?, ?,
      ?, ?, ?
    )
  `);

  const now = new Date().toISOString();
  for (const g of initialGames) {
    insertStmt.run(
      g.id,
      g.name,
      g.key || "",
      g.size || 0,
      g.year || 2025,
      g.screen || "",
      g.mod || "",
      g.vendor || "",
      g.downloads || 0,
      g.description || "",
      g.cover || "",
      g.screenshotFolder || "",
      g.folderSlug || "",
      g.icon || "default.png",
      now
    );
  }
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

export function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(":")) return false;
  const [salt, originalHex] = storedHash.split(":");
  const derived = crypto.scryptSync(password, salt, 64);
  const original = Buffer.from(originalHex, "hex");
  if (derived.length !== original.length) return false;
  return crypto.timingSafeEqual(derived, original);
}

export function getComments(targetType, targetId, limit = 100) {
  return db
    .prepare(
      `SELECT c.*, u.username, u.display_name
       FROM comments c
       JOIN users u ON u.id = c.user_id
       WHERE c.target_type = ? AND c.target_id = ?
       ORDER BY c.id ASC
       LIMIT ?`
    )
    .all(targetType, String(targetId), limit);
}

export function createComment({ userId, targetType, targetId, body, imageKey = null }) {
  const now = new Date().toISOString();
  const info = db
    .prepare(
      `INSERT INTO comments (user_id, target_type, target_id, body, image_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(userId, targetType, String(targetId), body, imageKey, now);
  return db.prepare(`SELECT * FROM comments WHERE id = ?`).get(info.lastInsertRowid);
}

export function setCommentsOpen(targetType, targetId, isOpen) {
  const val = isOpen ? 1 : 0;
  if (targetType === "game") {
    db.prepare(`UPDATE games SET comments_open = ? WHERE id = ?`).run(val, String(targetId));
    return db.prepare(`SELECT * FROM games WHERE id = ?`).get(String(targetId));
  }
  if (targetType === "forum") {
    const postId = parseInt(targetId, 10);
    db.prepare(`UPDATE forum_posts SET comments_open = ? WHERE id = ?`).run(val, postId);
    return db.prepare(`SELECT * FROM forum_posts WHERE id = ?`).get(postId);
  }
  return null;
}

export function getForumPostById(postId) {
  return db
    .prepare(
      `SELECT p.*, u.username, u.display_name, g.name AS game_name
       FROM forum_posts p
       LEFT JOIN users u ON u.id = p.user_id
       LEFT JOIN games g ON g.id = p.game_id
       WHERE p.id = ?`
    )
    .get(parseInt(postId, 10));
}

export function deleteForumPost(postId) {
  const id = parseInt(postId, 10);
  db.prepare(`DELETE FROM comments WHERE target_type = 'forum' AND target_id = ?`).run(String(id));
  return db.prepare(`DELETE FROM forum_posts WHERE id = ?`).run(id);
}

export function deleteGameById(gameId) {
  const id = String(gameId);
  db.prepare(`DELETE FROM comments WHERE target_type = 'game' AND target_id = ?`).run(id);
  return db.prepare(`DELETE FROM games WHERE id = ?`).run(id);
}

export function getAllGames() {
  return db.query(`
    SELECT g.*, u.username AS uploader_username, u.display_name AS uploader_name
    FROM games g
    LEFT JOIN users u ON g.owner_id = u.id
    ORDER BY g.updated_at DESC, g.name ASC
  `).all();
}

export function getGameById(id) {
  return db.query(`
    SELECT g.*, u.username AS uploader_username, u.display_name AS uploader_name
    FROM games g
    LEFT JOIN users u ON g.owner_id = u.id
    WHERE g.id = ?
  `).get(id);
}

export function incrementGameDownload(id) {
  db.query("UPDATE games SET downloads = COALESCE(downloads, 0) + 1 WHERE id = ?").run(id);
  return getGameById(id);
}

export function getForumPosts(limit = 30) {
  return db.query(`
    SELECT p.*, u.username, u.display_name, g.name AS game_name, g.screen, g.size
    FROM forum_posts p
    JOIN users u ON p.user_id = u.id
    LEFT JOIN games g ON p.game_id = g.id
    ORDER BY p.id DESC
    LIMIT ?
  `).all(limit);
}

export function createForumPost({
  userId,
  gameId = null,
  postType = "release",
  title,
  body,
  imageKey = null,
}) {
  const now = new Date().toISOString();
  const info = db
    .prepare(
      `INSERT INTO forum_posts (user_id, game_id, post_type, title, body, image_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(userId, gameId, postType, title, body, imageKey, now);
  return db.prepare(`SELECT * FROM forum_posts WHERE id = ?`).get(info.lastInsertRowid);
}

export function getUserByUsername(username) {
  return db.query("SELECT * FROM users WHERE username = ?").get(username);
}

export function getUserById(id) {
  return db.query("SELECT id, username, display_name, bio, created_at FROM users WHERE id = ?").get(id);
}

export function createUser({ username, displayName, password, bio = "" }) {
  const cleanUser = username.trim().toLowerCase();
  const cleanName = (displayName || username).trim();
  const passwordHash = hashPassword(password);
  const now = new Date().toISOString();
  const res = db.query(`
    INSERT INTO users (username, display_name, password_hash, bio, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(cleanUser, cleanName, passwordHash, bio.trim(), now);
  return getUserById(res.lastInsertRowid);
}

export function getGamesByUserId(userId) {
  return db.query("SELECT * FROM games WHERE owner_id = ? ORDER BY updated_at DESC").all(userId);
}

export function getPostsByUserId(userId) {
  return db.query(`
    SELECT p.*, g.name AS game_name
    FROM forum_posts p
    LEFT JOIN games g ON p.game_id = g.id
    WHERE p.user_id = ?
    ORDER BY p.id DESC
  `).all(userId);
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
  const now = new Date().toISOString();
  db.query(`
    INSERT INTO games (
      id, owner_id, name, r2_key, size, year, screen, mod_info, vendor,
      version, changelog, downloads, description, cover, screenshot_folder,
      folder_slug, icon, updated_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, 0, ?, ?, ?,
      ?, ?, ?
    )
  `).run(
    id,
    ownerId,
    name,
    r2Key,
    size,
    year,
    screen,
    modInfo,
    vendor,
    version,
    changelog,
    description,
    cover,
    screenshotFolder,
    folderSlug,
    icon,
    now
  );
  return getGameById(id);
}

export function updateGame(id, fields) {
  const current = getGameById(id);
  if (!current) return null;

  const next = {
    name: fields.name ?? current.name,
    r2_key: fields.r2_key ?? current.r2_key,
    size: fields.size ?? current.size,
    year: fields.year ?? current.year,
    screen: fields.screen ?? current.screen,
    mod_info: fields.mod_info ?? current.mod_info,
    vendor: fields.vendor ?? current.vendor,
    version: fields.version ?? current.version,
    changelog: fields.changelog ?? current.changelog,
    description: fields.description ?? current.description,
    cover: fields.cover ?? current.cover,
    screenshot_folder: fields.screenshot_folder ?? current.screenshot_folder,
    folder_slug: fields.folder_slug ?? current.folder_slug,
    icon: fields.icon ?? current.icon,
    updated_at: new Date().toISOString(),
  };

  db.query(`
    UPDATE games SET
      name = ?,
      r2_key = ?,
      size = ?,
      year = ?,
      screen = ?,
      mod_info = ?,
      vendor = ?,
      version = ?,
      changelog = ?,
      description = ?,
      cover = ?,
      screenshot_folder = ?,
      folder_slug = ?,
      icon = ?,
      updated_at = ?
    WHERE id = ?
  `).run(
    next.name,
    next.r2_key,
    next.size,
    next.year,
    next.screen,
    next.mod_info,
    next.vendor,
    next.version,
    next.changelog,
    next.description,
    next.cover,
    next.screenshot_folder,
    next.folder_slug,
    next.icon,
    next.updated_at,
    id
  );

  return getGameById(id);
}