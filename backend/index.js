import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import express from "express";
import dotenv from "dotenv";
import mime from "mime-types";
import multer from "multer";
import useragent from "express-useragent";
import requestIp from "request-ip";
import {
  ListObjectsV2Command,
  GetObjectCommand,
  PutObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { createS3Client } from "./r2client.js";
import { isLegacyClient } from "./legacy.js";
import * as dbModule from "./db.js";
import {
  escapeHtml,
  classicLayout,
  renderClassicHomeFb,
  renderClassicGameDetailFb,
  renderClassicForumFb,
  renderClassicProfileFb,
  renderClassicUploadForm,
  renderClassicEditForm,
} from "./classicViews.js";

const {
  getAllGames,
  getGameById,
  createGame,
  updateGame,
  setGameHidden,
  deleteGameById,
  incrementGameDownload,
  getForumPosts,
  getForumPostById,
  createForumPost,
  setForumPostHidden,
  deleteForumPost,
  getComments,
  createComment,
  setCommentHidden,
  deleteCommentById,
  setCommentsOpen,
  getUserByUsername,
  getUserById,
  verifyUserCredentials,
  createUser,
  isAdminUser,
  getGamesByUserId,
  getPostsByUserId,
  getAllUsers,
  getCommentsByUserId,
} = dbModule;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, "config.env") });

const s3 = createS3Client(process.env);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const SESSION_SECRET = process.env.SESSION_SECRET || "j2me-repp-secret-key";
const COURIER_URL = process.env.COURIER_URL || "";
const COURIER_KEY = process.env.COURIER_KEY || "";

const ROLE_RULES_FILE = path.join(__dirname, "role_rules.json");
const COMMENT_MOD_META_FILE = path.join(__dirname, "comment_mod_meta.json");
const PRESENCE_STATE_FILE = path.join(__dirname, "presence_state.json");
const ONLINE_TIMEOUT_MS = 2 * 60 * 1000;

const DEFAULT_ROLE_RULES = {
  admin: {
    canDeletePost: true,
    canDeleteGame: true,
    canHideGame: true,
    canHidePost: true,
    canHideComment: true,
    canDeleteComment: true,
    canModerateModeratorComment: true,
  },
  moderator: {
    canDeletePost: false,
    canDeleteGame: false,
    canHideGame: false,
    canHidePost: false,
    canHideComment: true,
    canDeleteComment: true,
    protectAdminComment: true,
  },
};

function readPresenceState() {
  try {
    if (fs.existsSync(PRESENCE_STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(PRESENCE_STATE_FILE, "utf-8"));
      return parsed && typeof parsed === "object" ? parsed : {};
    }
  } catch (_err) {}
  return {};
}

function writePresenceState(state) {
  try {
    fs.writeFileSync(PRESENCE_STATE_FILE, JSON.stringify(state, null, 2), "utf-8");
  } catch (_err) {}
}

function touchUserPresence(user) {
  if (!user || !user.id) return;
  const key = String(user.id);
  const now = Date.now();
  const state = readPresenceState();
  const prev = state[key] || {};
  const wasOnline =
    typeof prev.lastSeenAt === "number" && now - prev.lastSeenAt <= ONLINE_TIMEOUT_MS;

  state[key] = {
    firstOnlineAt:
      wasOnline && typeof prev.firstOnlineAt === "number" ? prev.firstOnlineAt : now,
    lastSeenAt: now,
  };
  writePresenceState(state);
}

function markUserOffline(userId) {
  if (!userId) return;
  const key = String(userId);
  const state = readPresenceState();
  if (!state[key]) return;
  state[key] = {
    ...state[key],
    lastSeenAt: 0,
  };
  writePresenceState(state);
}

function readRoleRules() {
  try {
    if (fs.existsSync(ROLE_RULES_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(ROLE_RULES_FILE, "utf-8"));
      return {
        admin: { ...DEFAULT_ROLE_RULES.admin, ...(parsed.admin || {}) },
        moderator: { ...DEFAULT_ROLE_RULES.moderator, ...(parsed.moderator || {}) },
      };
    }
  } catch (_err) {}
  return {
    admin: { ...DEFAULT_ROLE_RULES.admin },
    moderator: { ...DEFAULT_ROLE_RULES.moderator },
  };
}

function writeRoleRules(nextRules) {
  const merged = {
    admin: { ...DEFAULT_ROLE_RULES.admin, ...(nextRules?.admin || {}) },
    moderator: { ...DEFAULT_ROLE_RULES.moderator, ...(nextRules?.moderator || {}) },
  };
  fs.writeFileSync(ROLE_RULES_FILE, JSON.stringify(merged, null, 2), "utf-8");
  return merged;
}

function readCommentModMeta() {
  try {
    if (fs.existsSync(COMMENT_MOD_META_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(COMMENT_MOD_META_FILE, "utf-8"));
      return parsed && typeof parsed === "object" ? parsed : {};
    }
  } catch (_err) {}
  return {};
}

function setCommentHiddenByMeta(commentId, hiddenByRole) {
  const meta = readCommentModMeta();
  meta[String(commentId)] = hiddenByRole;
  fs.writeFileSync(COMMENT_MOD_META_FILE, JSON.stringify(meta, null, 2), "utf-8");
}

function clearCommentHiddenByMeta(commentId) {
  const meta = readCommentModMeta();
  delete meta[String(commentId)];
  fs.writeFileSync(COMMENT_MOD_META_FILE, JSON.stringify(meta, null, 2), "utf-8");
}

function getNormalizedRole(userOrRole) {
  const raw =
    typeof userOrRole === "string"
      ? userOrRole
      : userOrRole?.role || "user";
  const r = String(raw).toLowerCase().trim();
  if (r === "admin" || r === "moderator") return r;
  return "user";
}

function isModeratorUser(user) {
  return getNormalizedRole(user) === "moderator";
}

function canModerateCommentAction(actorUser, targetComment, action = "hide") {
  if (!actorUser || !targetComment) return false;
  const actorRole = getNormalizedRole(actorUser);
  const targetRole = getNormalizedRole(targetComment.role || targetComment.user_role || "user");
  const rules = readRoleRules();

  if (actorRole === "admin") {
    if (action === "hide") return rules.admin.canHideComment !== false;
    if (action === "delete") return rules.admin.canDeleteComment !== false;
    return false;
  }

  if (actorRole === "moderator") {
    if (targetRole === "admin" && rules.moderator.protectAdminComment !== false) {
      return false;
    }
    if (action === "hide") return rules.moderator.canHideComment !== false;
    if (action === "delete") return rules.moderator.canDeleteComment !== false;
    return false;
  }

  return false;
}

function findCommentByIdAny(commentId) {
  const cid = Number(commentId);
  if (!cid) return null;

  const games = getAllGames({ includeHidden: true });
  for (const g of games) {
    const found = getComments("game", g.id, 300, { includeHidden: true }).find(
      (c) => Number(c.id) === cid
    );
    if (found) return found;
  }

  const posts = getForumPosts(500, { includeHidden: true });
  for (const p of posts) {
    const found = getComments("forum", String(p.id), 300, { includeHidden: true }).find(
      (c) => Number(c.id) === cid
    );
    if (found) return found;
  }

  return null;
}

const app = express();
const PORT = process.env.PORT || 3535;
const logFile = path.join(process.cwd(), "redirect.log");
const FRONTEND_PATH = path.join(__dirname, "..", "frontend");

const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

function writeRedirectLog(entry) {
  const line = `[${new Date().toISOString()}] ${entry}\n`;
  fs.appendFile(logFile, line, (err) => {
    if (err) console.error("Gagal menulis log redirect:", err);
  });
}

function parseCookies(req) {
  const header = req.headers.cookie || "";
  if (!header) return {};
  return Object.fromEntries(
    header
      .split(";")
      .map((part) => {
        const idx = part.indexOf("=");
        if (idx === -1) return [part.trim(), ""];
        return [
          part.slice(0, idx).trim(),
          decodeURIComponent(part.slice(idx + 1).trim()),
        ];
      })
      .filter(([k]) => Boolean(k))
  );
}

function signSession(userId) {
  const payload = String(userId);
  const sig = crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(payload)
    .digest("hex");
  return `${payload}.${sig}`;
}

function verifySession(token) {
  if (!token || !token.includes(".")) return null;
  const [payload, sig] = token.split(".");
  const expected = crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(payload)
    .digest("hex");
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    return null;
  }
  const userId = parseInt(payload, 10);
  return Number.isNaN(userId) ? null : userId;
}

function isHttpsRequest(req) {
  const proto = (req.headers["x-forwarded-proto"] || req.protocol || "").toString().toLowerCase();
  return proto === "https";
}

function setSessionCookie(req, res, token, maxAge = 2592000) {
  const parts = [
    `j2me_sid=${encodeURIComponent(token)}`,
    "HttpOnly",
    "Path=/",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
  ];
  if (isHttpsRequest(req)) {
    parts.push("Secure");
  }
  res.setHeader("Set-Cookie", parts.join("; "));
}

function sanitizeColor(rawColor) {
  const clean = String(rawColor || "").trim();
  if (!clean) return "";
  if (/^#[0-9a-fA-F]{3,8}$|^[a-zA-Z]{2,20}$/.test(clean)) {
    return clean;
  }
  return "";
}

function renderStyledName(nameText, role = "user", nameColor = "") {
  const safeName = escapeHtml(nameText || "User");
  const validColor = sanitizeColor(nameColor);
  const styleAttr = validColor ? ` style="color:${escapeHtml(validColor)};"` : "";
  const r = getNormalizedRole(role);
  const badge =
    r === "admin"
      ? ` <span class="badge-admin">[ADMIN]</span>`
      : r === "moderator"
        ? ` <span class="badge-admin">[MODERATOR]</span>`
        : "";
  return `<strong${styleAttr}>${safeName}</strong>${badge}`;
}

function normalizeGame(g) {
  if (!g) return null;
  const owner = g.owner_id ? getUserById(g.owner_id) : null;
  return {
    ...g,
    key: g.r2_key || g.key || "",
    mod: g.mod_info || g.mod || "",
    screenshotFolder: g.screenshot_folder || g.screenshotFolder || "",
    folderSlug: g.folder_slug || g.folderSlug || "",
    comments_open: Number(g.comments_open ?? 1),
    is_hidden: Number(g.is_hidden ?? 0),
    owner_username: g.owner_username || g.uploader_username || owner?.username || "",
    owner_display_name:
      g.owner_display_name || g.uploader_name || owner?.display_name || owner?.username || "",
    owner_role: g.owner_role || g.uploader_role || owner?.role || "user",
    owner_name_color: g.owner_name_color || g.uploader_name_color || owner?.name_color || "",
  };
}

function formatSizeModern(bytes) {
  if (!bytes) return "N/A";
  const kb = bytes / 1024;
  return kb >= 1024 ? `${(kb / 1024).toFixed(2)} MB` : `${kb.toFixed(1)} KB`;
}

function sanitizeSlug(raw = "") {
  return String(raw)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

function formatCommentTextHtml(rawText = "") {
  const escaped = escapeHtml(String(rawText));
  const urlRegex = /(https?:\/\/[^\s<]+)/gi;
  return escaped.replace(urlRegex, (url) => {
    const safeHref = escapeHtml(url);
    return `<a href="${safeHref}" target="_blank" rel="noopener noreferrer">${safeHref}</a>`;
  });
}

async function fetchFromCourier(courierPath) {
  if (!COURIER_URL || !COURIER_KEY) return null;
  try {
    const res = await fetch(`${COURIER_URL}${courierPath}`, {
      headers: { "x-courier-key": COURIER_KEY },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (_err) {
    return null;
  }
}

async function listAllMembersWithPresence() {
  let rawUsers = [];
  if (typeof getAllUsers === "function") {
    rawUsers = getAllUsers() || [];
  } else {
    const courierRes = await fetchFromCourier("/crud/users");
    if (courierRes?.ok && Array.isArray(courierRes.data)) {
      rawUsers = courierRes.data;
    }
  }

  const now = Date.now();
  const presenceMap = readPresenceState();

  const mapped = rawUsers.map((u) => {
    const p = presenceMap[String(u.id)] || {};
    const lastSeenAt = typeof p.lastSeenAt === "number" ? p.lastSeenAt : 0;
    const isOnline = lastSeenAt > 0 && now - lastSeenAt <= ONLINE_TIMEOUT_MS;
    const firstOnlineAt =
      isOnline && typeof p.firstOnlineAt === "number" ? p.firstOnlineAt : Number.MAX_SAFE_INTEGER;

    return {
      id: u.id,
      username: u.username,
      display_name: u.display_name || u.username,
      role: u.role || "user",
      name_color: u.name_color || "",
      created_at: u.created_at,
      games_count: u.games_count ?? 0,
      posts_count: u.posts_count ?? 0,
      comments_count: u.comments_count ?? 0,
      is_online: isOnline,
      first_online_at: firstOnlineAt,
      last_seen_at: lastSeenAt,
    };
  });

  // Online di atas (yang paling awal online paling atas), Offline dipindah ke bawah
  mapped.sort((a, b) => {
    if (a.is_online !== b.is_online) {
      return a.is_online ? -1 : 1;
    }
    if (a.is_online && b.is_online) {
      if (a.first_online_at !== b.first_online_at) {
        return a.first_online_at - b.first_online_at;
      }
      return Number(a.id) - Number(b.id);
    }
    return Number(a.id) - Number(b.id);
  });

  return mapped;
}

async function uploadBufferToR2(key, buffer, contentType) {
  await s3.send(
    new PutObjectCommand({
      Bucket: process.env.R2_BUCKET_NAME,
      Key: key,
      Body: buffer,
      ContentType: contentType || "application/octet-stream",
    })
  );
}

async function r2ObjectExists(key) {
  try {
    await s3.send(
      new HeadObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        Key: key,
      })
    );
    return true;
  } catch (err) {
    const code = err?.name || err?.$metadata?.httpStatusCode;
    if (code === "NotFound" || code === 404 || err?.$metadata?.httpStatusCode === 404) {
      return false;
    }
    throw err;
  }
}

async function resolveUniqueR2Key(folderPrefix, originalFilename, defaultExt = ".png") {
  const cleanFolder = String(folderPrefix).replace(/^\/+|\/+$/g, "");
  const rawBase = path.basename(String(originalFilename || `file${defaultExt}`));
  const sanitized = rawBase.replace(/[^a-zA-Z0-9._-]+/g, "_") || `file${defaultExt}`;
  const parsed = path.parse(sanitized);
  const stem = parsed.name || "file";
  const ext = parsed.ext || defaultExt;

  let candidateName = `${stem}${ext}`;
  let candidateKey = `${cleanFolder}/${candidateName}`;
  let counter = 2;

  while (await r2ObjectExists(candidateKey)) {
    candidateName = `${stem}${counter}${ext}`;
    candidateKey = `${cleanFolder}/${candidateName}`;
    counter += 1;
  }

  return { filename: candidateName, key: candidateKey };
}

async function isJarMissingInR2(r2Key) {
  if (!r2Key) return true;
  const exists = await r2ObjectExists(r2Key);
  return !exists;
}

async function deleteOptionalR2Key(key) {
  if (!key) return;
  try {
    await s3.send(
      new DeleteObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        Key: key,
      })
    );
  } catch (_err) {
    // Abaikan jika objek sudah tidak ada
  }
}

function renderCommentsSection({
  targetType,
  targetId,
  commentsOpen,
  comments,
  currentUser,
  canToggle,
  redirectTo,
}) {
  const isOpen = Number(commentsOpen ?? 1) === 1;
  const isAdmin = isAdminUser(currentUser);
  const isMod = isModeratorUser(currentUser);
  const modMeta = readCommentModMeta();

  const toggleBtnHtml = canToggle
    ? `
      <form method="POST" action="/comment/toggle" style="display:inline;">
        <input type="hidden" name="target_type" value="${escapeHtml(targetType)}" />
        <input type="hidden" name="target_id" value="${escapeHtml(String(targetId))}" />
        <input type="hidden" name="redirect_to" value="${escapeHtml(redirectTo)}" />
        <button type="submit" class="btn-outline">${isOpen ? "Tutup Komentar" : "Buka Komentar"}</button>
      </form>
    `
    : "";

  let listHtml = "";
  if (!currentUser) {
    listHtml = comments.length
      ? comments
          .map(
            () => `
          <div class="comment-item comment-masked">
            <div class="comment-head">
              <strong>*******</strong>
              <span class="comment-time">*******</span>
            </div>
            <div class="comment-body">*******</div>
          </div>
        `
          )
          .join("")
      : `<div class="comment-empty">*******</div>`;
  } else {
    listHtml = comments.length
      ? comments
          .map((c) => {
            const isHiddenComment = Number(c.is_hidden ?? 0) === 1;
            const hiddenByRole =
              modMeta[String(c.id)] ||
              (c.hidden_by_role === "moderator" ? "moderator" : "admin");
            const hiddenLabel =
              hiddenByRole === "moderator"
                ? "disembunyikan oleh moderator"
                : "disembunyikan oleh admin";

            const imgHtml = !isHiddenComment && c.image_key
              ? `<div class="comment-photo"><img src="/comment-image/${encodeURIComponent(c.image_key)}" alt="Foto komentar" /></div>`
              : "";

            const nameStyled = renderStyledName(
              c.display_name || c.username || "User",
              c.role,
              c.name_color
            );

            const canHideThis = canModerateCommentAction(currentUser, c, "hide");
            const canDeleteThis = canModerateCommentAction(currentUser, c, "delete");

            let modActions = "";
            if (isAdmin || isMod) {
              const btns = [];
              if (canHideThis) {
                btns.push(`
                  <form method="POST" action="/moderate/toggle-hide" style="display:inline;">
                    <input type="hidden" name="entity" value="comment" />
                    <input type="hidden" name="id" value="${escapeHtml(String(c.id))}" />
                    <input type="hidden" name="redirect_to" value="${escapeHtml(redirectTo)}" />
                    <button type="submit" class="btn-outline">${isHiddenComment ? "Tampilkan" : "Sembunyikan"}</button>
                  </form>
                `);
              }
              if (canDeleteThis) {
                btns.push(`
                  <form method="POST" action="/moderate/delete-comment" style="display:inline;">
                    <input type="hidden" name="id" value="${escapeHtml(String(c.id))}" />
                    <input type="hidden" name="redirect_to" value="${escapeHtml(redirectTo)}" />
                    <button type="submit" class="btn-outline">Hapus</button>
                  </form>
                `);
              }
              if (btns.length) {
                modActions = `<div class="mod-bar">${btns.join("")}</div>`;
              }
            }

            const bodyHtml = isHiddenComment
              ? `<strong>******</strong> <span class="comment-time">(${escapeHtml(hiddenLabel)})</span>`
              : formatCommentTextHtml(c.body);

            return `
              <div class="comment-item ${isHiddenComment ? "item-hidden-mark" : ""}">
                <div class="comment-head">
                  <a href="/profile?user=${encodeURIComponent(c.username || "")}">${nameStyled}</a>
                  <span class="comment-time">${isHiddenComment ? `[${escapeHtml(hiddenLabel)}] ` : ""}${escapeHtml((c.created_at || "").slice(0, 16).replace("T", " "))}</span>
                </div>
                <div class="comment-body">${bodyHtml}</div>
                ${imgHtml}
                ${modActions}
              </div>
            `;
          })
          .join("")
      : `<div class="comment-empty">Belum ada komentar.</div>`;
  }

  let formHtml = "";
  if (!currentUser) {
    formHtml = `<div class="comment-closed-note">Komentar disembunyikan. Silakan <a href="/login">Login</a> untuk melihat dan mengirim komentar.</div>`;
  } else if (!isOpen) {
    formHtml = `<div class="comment-closed-note">Komentar ditutup untuk menghindari spam.</div>`;
  } else {
    formHtml = `
      <form method="POST" action="/comment" enctype="multipart/form-data" class="comment-form">
        <input type="hidden" name="target_type" value="${escapeHtml(targetType)}" />
        <input type="hidden" name="target_id" value="${escapeHtml(String(targetId))}" />
        <input type="hidden" name="redirect_to" value="${escapeHtml(redirectTo)}" />
        <textarea name="body" rows="2" required placeholder="Tulis komentar teks, emoji 😄🔥, atau link https://..."></textarea>
        <div class="comment-attach">
          <label>Foto Komentar (Opsional): <input type="file" name="comment_image" accept="image/*" /></label>
        </div>
        <div style="margin-top:8px;">
          <button type="submit" class="btn-solid">Kirim Komentar</button>
        </div>
      </form>
    `;
  }

  return `
    <div class="comments-box">
      <div class="comments-top">
        <span><strong>Komentar (${currentUser ? comments.length : "*******"})</strong> &bull; Status: <b>${isOpen ? "Terbuka" : "Ditutup"}</b></span>
        ${toggleBtnHtml}
      </div>
      <div class="comments-list">${listHtml}</div>
      ${formHtml}
    </div>
  `;
}

function renderClassicCatalog2013(games, currentUser, query = "") {
  const q = (query || "").trim().toLowerCase();
  const filtered = q
    ? games.filter(
        (g) =>
          (g.name || "").toLowerCase().includes(q) ||
          (g.mod || "").toLowerCase().includes(q) ||
          (g.screen || "").toLowerCase().includes(q) ||
          (g.description || "").toLowerCase().includes(q)
      )
    : games;

  const accountBar = currentUser
    ? `<span><b>${escapeHtml(currentUser.display_name || currentUser.username)}</b></span> | <a href="/profile?user=${encodeURIComponent(currentUser.username)}">Profil</a> | <a href="/upload">Upload</a> | <a href="/logout">Keluar</a>`
    : `<a href="/login"><b>Masuk</b></a> | <a href="/register">Daftar</a>`;

  const itemsHtml = filtered.length
    ? filtered
        .map((g) => {
          const kb = g.size ? `${(g.size / 1024).toFixed(1)} KB` : "N/A";
          return `
            <div class="fb13-row">
              <table class="fb13-tbl" cellpadding="0" cellspacing="0">
                <tr>
                  <td class="fb13-thumb-col" valign="top">
                    <a href="/game?id=${encodeURIComponent(g.id)}">
                      <img src="/icon/${escapeHtml(g.icon || "default.png")}" alt="" class="fb13-icon" />
                    </a>
                  </td>
                  <td valign="top">
                    <div class="fb13-title">
                      <a href="/game?id=${encodeURIComponent(g.id)}">${escapeHtml(g.name)}</a>
                      ${g.year ? `<span class="fb13-muted">(${escapeHtml(String(g.year))})</span>` : ""}
                    </div>
                    <div class="fb13-meta">
                      ${g.screen ? `${escapeHtml(g.screen)} &bull; ` : ""}${escapeHtml(kb)} &bull; ${g.downloads || 0} unduhan
                      ${g.mod ? `<br/>Mod: ${escapeHtml(g.mod)}` : ""}
                    </div>
                    <div class="fb13-links">
                      <a href="/game?id=${encodeURIComponent(g.id)}">Detail</a> &middot;
                      <a href="/download/${encodeURIComponent(g.id)}">Unduh .JAR</a>
                    </div>
                  </td>
                </tr>
              </table>
            </div>
          `;
        })
        .join("")
    : `<div class="fb13-row fb13-muted">Tidak ada game yang cocok${q ? ` untuk "${escapeHtml(query)}"` : ""}.</div>`;

  return `<!DOCTYPE html PUBLIC "-//WAPFORUM//DTD XHTML Mobile 1.0//EN" "http://www.wapforum.org/DTD/xhtml-mobile10.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" lang="id">
<head>
  <meta http-equiv="Content-Type" content="text/html; charset=utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0" />
  <title>Katalog Game J2ME — JAVA.REPP.MY.ID</title>
  <style type="text/css">
- { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: #ffffff;
      color: #111111;
      font-family: "Helvetica Neue", Helvetica, Arial, sans-serif;
      font-size: 13px;
      line-height: 1.35;
    }
    a { color: #111111; text-decoration: none; }
    a:hover, a:active { text-decoration: underline; }
    .fb13-hd { background: #111111; color: #ffffff; padding: 7px 8px; border-bottom: 1px solid #000000; }
    .fb13-brand { font-size: 15px; font-weight: bold; color: #ffffff; letter-spacing: 0.2px; }
    .fb13-brand a { color: #ffffff; }
    .fb13-subnav { background: #eeeeee; border-bottom: 1px solid #cccccc; padding: 6px 8px; font-size: 12px; color: #222222; }
    .fb13-subnav a { font-weight: bold; color: #111111; }
    .fb13-tabs { background: #f7f7f7; border-bottom: 1px solid #d0d0d0; padding: 5px 8px; font-size: 12px; }
    .fb13-tabs a { display: inline-block; padding: 2px 6px; margin-right: 4px; color: #222222; }
    .fb13-tabs a.active { background: #111111; color: #ffffff; font-weight: bold; }
    .fb13-search { background: #e9e9e9; border-bottom: 1px solid #cccccc; padding: 6px 8px; }
    .fb13-search input[type="text"] { width: 72%; padding: 4px 6px; border: 1px solid #666666; background: #ffffff; color: #111111; font-size: 12px; }
    .fb13-search button { padding: 4px 8px; border: 1px solid #111111; background: #111111; color: #ffffff; font-size: 12px; font-weight: bold; }
    .fb13-sec-hd { background: #e2e2e2; border-top: 1px solid #bbbbbb; border-bottom: 1px solid #bbbbbb; padding: 5px 8px; font-size: 12px; font-weight: bold; color: #111111; }
    .fb13-row { border-bottom: 1px solid #e0e0e0; padding: 7px 8px; background: #ffffff; }
    .fb13-tbl { width: 100%; border-collapse: collapse; }
    .fb13-thumb-col { width: 40px; padding-right: 8px; }
    .fb13-icon { width: 32px; height: 32px; border: 1px solid #999999; display: block; }
    .fb13-title { font-size: 13px; font-weight: bold; }
    .fb13-meta { font-size: 11px; color: #555555; margin-top: 2px; }
    .fb13-links { font-size: 11px; margin-top: 4px; }
    .fb13-links a { font-weight: bold; }
    .fb13-muted { color: #666666; font-size: 12px; }
    .fb13-ft { background: #f2f2f2; border-top: 1px solid #cccccc; padding: 8px; font-size: 11px; color: #444444; }
    .fb13-ft a { color: #111111; font-weight: bold; }
  </style>
</head>
<body>
  <div class="fb13-hd">
    <div class="fb13-brand"><a href="/?mode=classic">java.repp.my.id</a></div>
  </div>
  <div class="fb13-subnav">${accountBar}</div>
  <div class="fb13-tabs">
    <a href="/?mode=classic" class="active">Katalog</a>
    <a href="/games?mode=classic">Daftar</a>
    <a href="/forum?mode=classic">Forum</a>
    <a href="/members?mode=classic">Pengguna</a>
    <a href="/upload?mode=classic">Upload</a>
    <a href="/">Mode Modern</a>
  </div>
  <form class="fb13-search" method="GET" action="/">
    <input type="hidden" name="mode" value="classic" />
    <input type="text" name="q" value="${escapeHtml(query)}" placeholder="Cari game .jar..." />
    <button type="submit">Cari</button>
  </form>
  <div class="fb13-sec-hd">
    ${q ? `Hasil Pencarian (${filtered.length})` : `Katalog Game Java (${filtered.length})`}
  </div>
  ${itemsHtml}
  <div class="fb13-ft">
    <div><b>JAVA.REPP.MY.ID</b> &bull; Katalog Game J2ME (.jar)</div>
    <div style="margin-top:4px;">
      <a href="/?mode=classic">Beranda Classic</a> &middot;
      <a href="/forum?mode=classic">Forum</a> &middot;
      <a href="/">Tampilan Modern</a>
    </div>
  </div>
</body>
</html>`;
}

function renderModernAuthPage({ title, heading, subtext, formHtml, footerLinkHtml }) {
  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)} — JAVA.REPP.MY.ID</title>
  <link rel="stylesheet" href="/style.css" />
  <style>
    .auth-card { max-width: 420px; margin: 24px auto; background: #000000; border: 1px solid #ffffff; padding: 20px; }
    .auth-card h2 { font-size: 18px; margin-bottom: 6px; }
    .auth-card p.hint { font-size: 12px; color: #cccccc; margin-bottom: 14px; }
    .field { margin-bottom: 12px; }
    .field label { display: block; font-size: 12px; margin-bottom: 4px; color: #ffffff; }
    .field input, .field textarea { width: 100%; padding: 8px; border: 1px solid #ffffff; background: #000000; color: #ffffff; font-family: inherit; font-size: 12px; }
    .auth-foot { margin-top: 12px; font-size: 12px; color: #cccccc; }
    .auth-foot a { color: #ffffff; text-decoration: underline; }
  </style>
</head>
<body class="modern-page">
  <div class="modern-shell">
    <header class="modern-header">
      <div class="brand-row">
        <div>
          <h1><a href="/">JAVA.REPP.MY.ID</a></h1>
          <p class="subtitle">Portal Akun Kreator &amp; Komunitas J2ME</p>
        </div>
        <nav class="auth-bar">
          <a href="/" class="btn-outline">Katalog</a>
          <a href="/forum" class="btn-outline">Forum</a>
        </nav>
      </div>
    </header>
    <div class="auth-card">
      <h2>${escapeHtml(heading)}</h2>
      <p class="hint">${escapeHtml(subtext)}</p>
      ${formHtml}
      <div class="auth-foot">${footerLinkHtml}</div>
    </div>
  </div>
</body>
</html>`;
}

function renderConfirmDeletePage({ title, heading, detailHtml, confirmAction, cancelHref, req, currentUser }) {
  const bodyContent = `
    <div class="fb-bw-item">
      <b>${escapeHtml(heading)}</b>
      <div style="margin-top:6px;">${detailHtml}</div>
      <div style="margin-top:10px;">
        <form method="POST" action="${escapeHtml(confirmAction)}" style="display:inline;">
          <button type="submit" class="${isLegacyClient(req) ? "fb-bw-btn" : "btn-solid"}">Ya, Hapus</button>
        </form>
        <a href="${escapeHtml(cancelHref)}" class="${isLegacyClient(req) ? "fb-bw-btn" : "btn-outline"}" style="margin-left:6px;">Tidak, Batal</a>
      </div>
    </div>
  `;

  if (isLegacyClient(req)) {
    return classicLayout({
      title,
      user: currentUser,
      bodyHtml: bodyContent,
    });
  }

  return renderModernAuthPage({
    title,
    heading,
    subtext: "Konfirmasi tindakan penghapusan data.",
    formHtml: `
      <div>${detailHtml}</div>
      <div style="margin-top:14px;display:flex;gap:8px;flex-wrap:wrap;">
        <form method="POST" action="${escapeHtml(confirmAction)}" style="display:inline;">
          <button type="submit" class="btn-solid">Ya, Hapus</button>
        </form>
        <a href="${escapeHtml(cancelHref)}" class="btn-outline">Tidak, Batal</a>
      </div>
    `,
    footerLinkHtml: `<a href="${escapeHtml(cancelHref)}">Kembali</a>`,
  });
}

function renderModernUploadPage(user, errorMsg = "") {
  const errBox = errorMsg
    ? `<div class="modern-alert">${escapeHtml(errorMsg)}</div>`
    : "";

  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Upload Game .JAR — JAVA.REPP.MY.ID</title>
  <link rel="stylesheet" href="/style.css" />
  <style>
    .studio-card { background: #000000; border: 1px solid #ffffff; padding: 20px; margin-top: 12px; }
    .studio-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 14px; }
    .field { margin-bottom: 12px; }
    .field label { display: block; font-size: 12px; margin-bottom: 5px; font-weight: bold; }
    .field input, .field textarea, .field select { width: 100%; padding: 8px; border: 1px solid #ffffff; background: #000000; color: #ffffff; font-family: inherit; font-size: 12px; }
    .checkbox-row { display: flex; align-items: center; gap: 8px; margin: 10px 0 14px; font-size: 12px; }
    .checkbox-row input[type="checkbox"] { width: auto; }
    .modern-alert { border: 1px solid #ffffff; padding: 10px 12px; margin-bottom: 14px; font-size: 12px; }
    .form-actions { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 14px; }
  </style>
</head>
<body class="modern-page">
  <div class="modern-shell">
    <header class="modern-header">
      <div class="brand-row">
        <div>
          <span class="brand-tag">CREATOR STUDIO</span>
          <h1>Upload Game J2ME (.jar)</h1>
          <p class="subtitle">Publikasikan rilis mod atau translasi baru ke katalog dan forum</p>
        </div>
        <nav class="auth-bar">
          <a href="/" class="btn-outline">Katalog</a>
          <a href="/forum" class="btn-outline">Forum</a>
          <a href="/profile?user=${encodeURIComponent(user.username)}" class="btn-solid">Profil</a>
        </nav>
      </div>
    </header>
    <main class="modern-main">
      <div class="studio-card">
        ${errBox}
        <form method="POST" action="/upload" enctype="multipart/form-data">
          <div class="studio-grid">
            <div class="field">
              <label>ID Game (slug unik, misal: monster-hunter-id)</label>
              <input type="text" name="id" required />
            </div>
            <div class="field">
              <label>Nama Game</label>
              <input type="text" name="name" required />
            </div>
            <div class="field">
              <label>Versi</label>
              <input type="text" name="version" value="1.0" />
            </div>
            <div class="field">
              <label>Resolusi Layar</label>
              <input type="text" name="screen" value="240×320" />
            </div>
            <div class="field">
              <label>Tahun Rilis / Mod</label>
              <input type="number" name="year" value="2026" />
            </div>
            <div class="field">
              <label>Info Mod / Translasi</label>
              <input type="text" name="mod_info" placeholder="Translasi Bahasa Indonesia" />
            </div>
            <div class="field">
              <label>Vendor</label>
              <input type="text" name="vendor" />
            </div>
            <div class="field">
              <label>File Game (.jar) [Wajib]</label>
              <input type="file" name="jar_file" accept=".jar,application/java-archive" required />
            </div>
            <div class="field">
              <label>File Cover (Opsional)</label>
              <input type="file" name="cover_file" accept="image/*" />
            </div>
            <div class="field">
              <label>File Icon (Opsional)</label>
              <input type="file" name="icon_file" accept="image/*" />
            </div>
          </div>
          <div class="field">
            <label>Deskripsi Game</label>
            <textarea name="description" rows="4" required></textarea>
          </div>
          <label class="checkbox-row">
            <input type="checkbox" name="skip_forum" value="1" />
            <span>Jangan posting otomatis ke forum komunitas setelah upload</span>
          </label>
          <div class="form-actions">
            <button type="submit" class="btn-solid">Upload &amp; Publikasikan</button>
            <a href="/" class="btn-outline">Batal</a>
          </div>
        </form>
      </div>
    </main>
    <footer class="modern-footer">
      <p>&copy; 2025 <a href="https://java.repp.my.id">JAVA.REPP.MY.ID</a> &bull; <a href="/upload?mode=classic">Buka Versi Classic</a></p>
    </footer>
  </div>
</body>
</html>`;
}

function renderModernEditPage(game, user, errorMsg = "") {
  const errBox = errorMsg
    ? `<div class="modern-alert">${escapeHtml(errorMsg)}</div>`
    : "";

  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Edit ${escapeHtml(game.name)} — JAVA.REPP.MY.ID</title>
  <link rel="stylesheet" href="/style.css" />
  <style>
    .studio-card { background: #000000; border: 1px solid #ffffff; padding: 20px; margin-top: 12px; }
    .studio-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 14px; }
    .field { margin-bottom: 12px; }
    .field label { display: block; font-size: 12px; margin-bottom: 5px; font-weight: bold; }
    .field input, .field textarea { width: 100%; padding: 8px; border: 1px solid #ffffff; background: #000000; color: #ffffff; font-family: inherit; font-size: 12px; }
    .modern-alert { border: 1px solid #ffffff; padding: 10px 12px; margin-bottom: 14px; font-size: 12px; }
    .file-note { font-size: 11px; color: #cccccc; margin-top: 4px; }
    .form-actions { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 14px; }
  </style>
</head>
<body class="modern-page">
  <div class="modern-shell">
    <header class="modern-header">
      <div class="brand-row">
        <div>
          <span class="brand-tag">CREATOR STUDIO</span>
          <h1>Edit &amp; Update Game</h1>
          <p class="subtitle">${escapeHtml(game.name)} (ID: ${escapeHtml(game.id)})</p>
        </div>
        <nav class="auth-bar">
          <a href="/game?id=${encodeURIComponent(game.id)}" class="btn-outline">Detail Game</a>
          <a href="/profile?user=${encodeURIComponent(user.username)}" class="btn-solid">Profil</a>
        </nav>
      </div>
    </header>
    <main class="modern-main">
      <div class="studio-card">
        ${errBox}
        <form method="POST" action="/edit-game?id=${encodeURIComponent(game.id)}" enctype="multipart/form-data">
          <div class="studio-grid">
            <div class="field">
              <label>Nama Game</label>
              <input type="text" name="name" value="${escapeHtml(game.name)}" required />
            </div>
            <div class="field">
              <label>Versi Baru</label>
              <input type="text" name="version" value="${escapeHtml(game.version || "1.0")}" />
            </div>
            <div class="field">
              <label>Resolusi Layar</label>
              <input type="text" name="screen" value="${escapeHtml(game.screen || "")}" />
            </div>
            <div class="field">
              <label>Info Mod / Translasi</label>
              <input type="text" name="mod_info" value="${escapeHtml(game.mod_info || "")}" />
            </div>
            <div class="field">
              <label>Vendor</label>
              <input type="text" name="vendor" value="${escapeHtml(game.vendor || "")}" />
            </div>
            <div class="field">
              <label>Ganti File .JAR (Opsional)</label>
              <input type="file" name="jar_file" accept=".jar,application/java-archive" />
              <div class="file-note">Aktif: ${escapeHtml(game.r2_key || "-")}</div>
            </div>
          </div>
          <div class="field">
            <label>Deskripsi Game</label>
            <textarea name="description" rows="4" required>${escapeHtml(game.description || "")}</textarea>
          </div>
          <div class="field">
            <label>Catatan Update / Changelog (Otomatis diposting ke Forum)</label>
            <textarea name="changelog" rows="2" placeholder="Ringkasan perubahan versi atau perbaikan..."></textarea>
          </div>
          <div class="form-actions">
            <button type="submit" class="btn-solid">Simpan Perubahan</button>
            <a href="/game?id=${encodeURIComponent(game.id)}" class="btn-outline">Kembali</a>
          </div>
        </form>
      </div>
    </main>
    <footer class="modern-footer">
      <p>&copy; 2025 <a href="https://java.repp.my.id">JAVA.REPP.MY.ID</a></p>
    </footer>
  </div>
</body>
</html>`;
}

function renderModernGameDetailPage(game, screenshots, currentUser) {
  const isAdmin = isAdminUser(currentUser);
  const isStaff = isAdmin || isModeratorUser(currentUser);
  const gameComments = getComments("game", game.id, 100, { includeHidden: isStaff });
  const isOwner = currentUser && game.owner_id === currentUser.id;
  const isHiddenGame = Number(game.is_hidden ?? 0) === 1;
  const publisherStyled = renderStyledName(
    game.owner_display_name || game.owner_username || "Kreator",
    game.owner_role,
    game.owner_name_color
  );
  const publisherLink = game.owner_username
    ? `<a href="/profile?user=${encodeURIComponent(game.owner_username)}" class="publisher-link">${publisherStyled} (@${escapeHtml(game.owner_username)})</a>`
    : publisherStyled;

  const screensHtml = screenshots.length
    ? screenshots
        .map(
          (src) =>
            `<img src="${escapeHtml(src)}" alt="Screenshot ${escapeHtml(game.name)}" class="game-screen-img" />`
        )
        .join("")
    : `<span class="muted-note">Belum ada screenshot.</span>`;

  const commentsBlock = renderCommentsSection({
    targetType: "game",
    targetId: game.id,
    commentsOpen: game.comments_open,
    comments: gameComments,
    currentUser,
    canToggle: Boolean(isOwner || isAdmin),
    redirectTo: `/game?id=${encodeURIComponent(game.id)}`,
  });

  const adminGameControls = isAdmin
    ? `
      <form method="POST" action="/moderate/toggle-hide" style="display:inline;">
        <input type="hidden" name="entity" value="game" />
        <input type="hidden" name="id" value="${escapeHtml(game.id)}" />
        <input type="hidden" name="redirect_to" value="/game?id=${encodeURIComponent(game.id)}" />
        <button type="submit" class="btn-outline">${isHiddenGame ? "Tampilkan Game" : "Sembunyikan Game"}</button>
      </form>
      <form method="POST" action="/moderate/delete-game" style="display:inline;" onsubmit="return confirm('Hapus game ini secara permanen?');">
        <input type="hidden" name="id" value="${escapeHtml(game.id)}" />
        <button type="submit" class="btn-outline">Hapus Game (Admin)</button>
      </form>
    `
    : "";

  const navAccountHtml = currentUser
    ? `<a href="/upload" class="btn-solid">+ Upload .JAR</a>
       <a href="/profile?user=${encodeURIComponent(currentUser.username)}" class="btn-outline">Profil</a>
       <a href="/logout" class="btn-outline">Logout</a>`
    : `<a href="/login" class="btn-outline">Login</a>
       <a href="/register" class="btn-solid">Register</a>`;

  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(game.name)} — JAVA.REPP.MY.ID</title>
  <link rel="stylesheet" href="/style.css" />
  <style>
    .detail-card { border: 1px solid #ffffff; padding: 18px; background: #000000; margin-bottom: 16px; }
    .detail-top { display: flex; flex-wrap: wrap; gap: 16px; align-items: flex-start; }
    .detail-cover { width: 140px; max-width: 100%; border: 1px solid #ffffff; display: block; }
    .detail-meta { font-size: 12px; color: #cccccc; margin-top: 6px; line-height: 1.5; }
    .publisher-box { margin-top: 10px; padding: 8px 10px; border: 1px solid #888888; font-size: 12px; }
    .publisher-link { color: #ffffff; text-decoration: underline; }
    .detail-desc { margin-top: 14px; font-size: 13px; line-height: 1.55; white-space: pre-line; }
    .detail-screens { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
    .game-screen-img { max-width: 180px; border: 1px solid #666666; }
    .detail-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
    .muted-note { font-size: 12px; color: #bbbbbb; }
    .badge-admin { display: inline-block; border: 1px solid currentColor; padding: 0 5px; font-size: 10px; border-radius: 3px; vertical-align: middle; }
    .item-hidden-mark { opacity: 0.72; border-style: dashed !important; }
    .mod-bar { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    .comments-box { margin-top: 14px; padding-top: 12px; border-top: 1px dashed #666666; }
    .comments-top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; font-size: 12px; margin-bottom: 8px; }
    .comments-list { display: flex; flex-direction: column; gap: 6px; margin-bottom: 8px; }
    .comment-item { border: 1px solid #444444; padding: 8px 10px; font-size: 12px; }
    .comment-head { display: flex; justify-content: space-between; gap: 8px; margin-bottom: 4px; }
    .comment-time { font-size: 10px; color: #aaaaaa; }
    .comment-body { word-break: break-word; white-space: pre-line; }
    .comment-body a { color: #ffffff; text-decoration: underline; }
    .comment-photo { margin-top: 6px; }
    .comment-photo img { max-width: 220px; border: 1px solid #666666; display: block; }
    .comment-attach { margin-top: 8px; font-size: 11px; color: #cccccc; }
    .comment-form textarea { width: 100%; padding: 8px; border: 1px solid #ffffff; background: #000000; color: #ffffff; font-family: inherit; font-size: 12px; }
    .comment-closed-note, .comment-empty { font-size: 11px; color: #bbbbbb; }
    .comment-closed-note a { color: #ffffff; text-decoration: underline; }
  </style>
</head>
<body class="modern-page">
  <div class="modern-shell">
    <header class="modern-header">
      <div class="brand-row">
        <div>
          <span class="brand-tag">GAME DETAIL</span>
          <h1><a href="/">JAVA.REPP.MY.ID</a></h1>
          <p class="subtitle">Arsip &amp; Unduhan Game Java J2ME</p>
        </div>
        <nav class="auth-bar">${navAccountHtml}</nav>
      </div>
      <nav class="modern-nav">
        <a href="/">Katalog</a>
        <a href="/games">Daftar Lengkap</a>
        <a href="/forum">Forum</a>
        <a href="/members">Pengguna</a>
        <a href="/upload">Upload .JAR</a>
        <a href="/profile">Profil</a>
      </nav>
    </header>
    <main class="modern-main">
      <article class="detail-card ${isHiddenGame ? "item-hidden-mark" : ""}">
        <div class="detail-top">
          <img src="${escapeHtml(game.cover || "/image/default.png")}" alt="${escapeHtml(game.name)}" class="detail-cover" />
          <div style="flex:1;min-width:220px;">
            <h2>${escapeHtml(game.name)} ${isHiddenGame ? `<span class="badge-admin">[TERSEMBUNYI]</span>` : ""}</h2>
            <div class="detail-meta">
              Versi: <strong>${escapeHtml(game.version || "1.0")}</strong> &bull;
              Layar: <strong>${escapeHtml(game.screen || "-")}</strong> &bull;
              Ukuran: <strong>${escapeHtml(formatSizeModern(game.size))}</strong> &bull;
              Unduhan: <strong>${game.downloads || 0}</strong>
              ${game.mod ? `<br/>Mod / Translasi: <strong>${escapeHtml(game.mod)}</strong>` : ""}
              ${game.vendor ? `<br/>Vendor: <strong>${escapeHtml(game.vendor)}</strong>` : ""}
            </div>
            <div class="publisher-box">
              Diupload oleh: ${publisherLink} &mdash; klik nama publisher untuk melihat game lain yang diuploadnya.
            </div>
            <div class="detail-actions">
              <a href="/download/${encodeURIComponent(game.id)}" class="btn-solid">Unduh .JAR</a>
              <a href="/games" class="btn-outline">Daftar Game</a>
              ${isOwner ? `<a href="/edit-game?id=${encodeURIComponent(game.id)}" class="btn-outline">Edit / Update</a>` : ""}
              ${adminGameControls}
            </div>
          </div>
        </div>
        <div class="detail-desc">${escapeHtml(game.description || "")}</div>
        <div class="detail-screens">${screensHtml}</div>
        ${commentsBlock}
      </article>
    </main>
    <footer class="modern-footer">
      <p>&copy; 2025 <a href="https://java.repp.my.id">JAVA.REPP.MY.ID</a></p>
    </footer>
  </div>
</body>
</html>`;
}

function renderModernProfilePage(profileUser, userGames, userPosts, currentUser) {
  const isAdmin = isAdminUser(currentUser);
  const isStaff = isAdmin || isModeratorUser(currentUser);
  const isOwn = currentUser && currentUser.id === profileUser.id;
  const profileUrl = `/profile?user=${encodeURIComponent(profileUser.username)}`;
  const profileNameStyled = renderStyledName(
    profileUser.display_name,
    profileUser.role,
    profileUser.name_color
  );

  const gamesHtml = userGames.length
    ? userGames
        .map((g) => {
          const gameComments = getComments("game", g.id, 30, { includeHidden: isStaff });
          const isHiddenGame = Number(g.is_hidden ?? 0) === 1;
          const deleteBtnHtml =
            (isOwn && g.jarMissing) || isAdmin
              ? `<a href="/confirm-delete-game?id=${encodeURIComponent(g.id)}" class="btn-outline">Hapus</a>`
              : "";

          const hideBtnHtml = isAdmin
            ? `
              <form method="POST" action="/moderate/toggle-hide" style="display:inline;">
                <input type="hidden" name="entity" value="game" />
                <input type="hidden" name="id" value="${escapeHtml(g.id)}" />
                <input type="hidden" name="redirect_to" value="${escapeHtml(profileUrl)}" />
                <button type="submit" class="btn-outline">${isHiddenGame ? "Tampilkan" : "Sembunyikan"}</button>
              </form>
            `
            : "";

          const r2StatusHtml = isOwn
            ? g.jarMissing
              ? `<div class="item-meta">File .jar di R2 sudah dihapus &bull; Tombol Hapus aktif</div>`
              : `<div class="item-meta">File .jar masih ada di R2 (hapus file di R2 untuk mengaktifkan tombol Hapus)</div>`
            : "";

          const commentsBlock = renderCommentsSection({
            targetType: "game",
            targetId: g.id,
            commentsOpen: g.comments_open,
            comments: gameComments,
            currentUser,
            canToggle: Boolean(isOwn || isAdmin),
            redirectTo: profileUrl,
          });

          return `
            <div class="profile-item-card ${isHiddenGame ? "item-hidden-mark" : ""}">
              <div class="item-top">
                <img src="/icon/${escapeHtml(g.icon || "default.png")}" width="24" height="24" alt="" style="vertical-align:middle;margin-right:8px;" />
                <a href="/game?id=${encodeURIComponent(g.id)}"><strong>${escapeHtml(g.name)}</strong></a>
                ${isHiddenGame ? `<span class="badge-admin">[TERSEMBUNYI]</span>` : ""}
              </div>
              <div class="item-meta">
                v${escapeHtml(g.version || "1.0")} &bull; ${escapeHtml(g.screen || "-")} &bull; ${formatSizeModern(g.size)} &bull; ${g.downloads || 0}x unduh
              </div>
              ${r2StatusHtml}
              <div class="item-actions">
                <a href="/game?id=${encodeURIComponent(g.id)}" class="btn-outline">Detail</a>
                <a href="/download/${encodeURIComponent(g.id)}" class="btn-solid">Unduh .JAR</a>
                ${isOwn ? `<a href="/edit-game?id=${encodeURIComponent(g.id)}" class="btn-outline">Edit / Update</a>` : ""}
                ${hideBtnHtml}
                ${deleteBtnHtml}
              </div>
              ${commentsBlock}
            </div>
          `;
        })
        .join("")
    : `<div class="empty-box">Belum ada game .jar yang diunggah oleh kreator ini.</div>`;

  const postsHtml = userPosts.length
    ? userPosts
        .map((p) => {
          const postComments = getComments("forum", String(p.id), 30, { includeHidden: isStaff });
          const isAuthor = currentUser && currentUser.id === p.user_id;
          const isHiddenPost = Number(p.is_hidden ?? 0) === 1;
          const deletePostBtn =
            isAuthor || isAdmin
              ? `<a href="/confirm-delete-post?id=${encodeURIComponent(String(p.id))}" class="btn-outline">Hapus Post</a>`
              : "";
          const hidePostBtn = isAdmin
            ? `
              <form method="POST" action="/moderate/toggle-hide" style="display:inline;">
                <input type="hidden" name="entity" value="post" />
                <input type="hidden" name="id" value="${escapeHtml(String(p.id))}" />
                <input type="hidden" name="redirect_to" value="${escapeHtml(profileUrl)}" />
                <button type="submit" class="btn-outline">${isHiddenPost ? "Tampilkan Post" : "Sembunyikan Post"}</button>
              </form>
            `
            : "";
          const postImgHtml = p.image_key
            ? `<div class="post-photo"><img src="/forum-image/${encodeURIComponent(p.image_key)}" alt="Foto postingan" /></div>`
            : "";

          const commentsBlock = renderCommentsSection({
            targetType: "forum",
            targetId: String(p.id),
            commentsOpen: p.comments_open,
            comments: postComments,
            currentUser,
            canToggle: Boolean(isAuthor || isAdmin),
            redirectTo: profileUrl,
          });

          return `
            <div class="profile-post-item ${isHiddenPost ? "item-hidden-mark" : ""}">
              <div class="post-head">
                <span class="badge-bw">${escapeHtml(p.post_type)}</span>
                <strong>${escapeHtml(p.title)}</strong>
                ${isHiddenPost ? `<span class="badge-admin">[TERSEMBUNYI]</span>` : ""}
                ${p.game_id ? ` &rarr; <a href="/game?id=${encodeURIComponent(p.game_id)}">${escapeHtml(p.game_name || p.game_id)}</a>` : ""}
              </div>
              <p class="post-body">${escapeHtml(p.body)}</p>
              ${postImgHtml}
              <div class="item-meta">${escapeHtml(p.created_at.slice(0, 16).replace("T", " "))}</div>
              <div class="item-actions">${hidePostBtn}${deletePostBtn}</div>
              ${commentsBlock}
            </div>
          `;
        })
        .join("")
    : `<div class="empty-box">Belum ada aktivitas postingan di forum.</div>`;

  const navAccountHtml = currentUser
    ? `<a href="/upload" class="btn-solid">+ Upload .JAR</a>
       <a href="/logout" class="btn-outline">Logout</a>`
    : `<a href="/login" class="btn-outline">Login</a>
       <a href="/register" class="btn-solid">Register</a>`;

  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Profil ${escapeHtml(profileUser.display_name)} — JAVA.REPP.MY.ID</title>
  <link rel="stylesheet" href="/style.css" />
  <style>
    .profile-banner { background: #000000; border: 1px solid #ffffff; padding: 20px; margin-bottom: 18px; display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 16px; }
    .profile-banner h2 { font-size: 20px; margin-bottom: 4px; }
    .profile-handle { font-size: 12px; color: #cccccc; margin-bottom: 10px; }
    .profile-bio { font-size: 13px; line-height: 1.5; max-width: 620px; }
    .profile-stats { display: flex; gap: 12px; }
    .stat-box { border: 1px solid #ffffff; padding: 10px 14px; text-align: center; min-width: 84px; }
    .stat-box strong { display: block; font-size: 18px; }
    .stat-box span { font-size: 11px; color: #cccccc; }
    .profile-columns { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 16px; }
    .panel-box { border: 1px solid #ffffff; padding: 16px; background: #000000; }
    .panel-box h3 { font-size: 15px; padding-bottom: 8px; margin-bottom: 12px; border-bottom: 1px solid #ffffff; }
    .profile-item-card { border: 1px solid #888888; padding: 12px; margin-bottom: 10px; }
    .profile-item-card:hover { border-color: #ffffff; }
    .item-top a { color: #ffffff; font-size: 14px; }
    .item-meta { font-size: 11px; color: #cccccc; margin-top: 5px; }
    .item-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
    .profile-post-item { border-bottom: 1px dotted #888888; padding: 10px 0; }
    .profile-post-item:last-child { border-bottom: none; }
    .badge-bw { display: inline-block; border: 1px solid #ffffff; padding: 1px 6px; font-size: 10px; text-transform: uppercase; margin-right: 6px; }
    .badge-admin { display: inline-block; border: 1px solid currentColor; padding: 0 5px; font-size: 10px; border-radius: 3px; vertical-align: middle; margin-left: 4px; }
    .item-hidden-mark { opacity: 0.72; border-style: dashed !important; }
    .mod-bar { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
    .post-body { font-size: 12px; margin-top: 5px; color: #eeeeee; line-height: 1.45; }
    .post-photo { margin-top: 8px; }
    .post-photo img { max-width: 240px; border: 1px solid #666666; display: block; }
    .empty-box { font-size: 12px; color: #cccccc; padding: 10px 0; }
    .comments-box { margin-top: 12px; padding-top: 10px; border-top: 1px dashed #666666; }
    .comments-top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; font-size: 12px; margin-bottom: 8px; }
    .comments-list { display: flex; flex-direction: column; gap: 6px; margin-bottom: 8px; }
    .comment-item { border: 1px solid #444444; padding: 7px 9px; font-size: 12px; }
    .comment-head { display: flex; justify-content: space-between; gap: 8px; margin-bottom: 3px; }
    .comment-time { font-size: 10px; color: #aaaaaa; }
    .comment-body { word-break: break-word; white-space: pre-line; }
    .comment-body a { color: #ffffff; text-decoration: underline; }
    .comment-photo { margin-top: 6px; }
    .comment-photo img { max-width: 200px; border: 1px solid #666666; display: block; }
    .comment-attach { margin-top: 6px; font-size: 11px; color: #cccccc; }
    .comment-form textarea { width: 100%; padding: 7px; border: 1px solid #ffffff; background: #000000; color: #ffffff; font-family: inherit; font-size: 12px; }
    .comment-closed-note, .comment-empty { font-size: 11px; color: #bbbbbb; }
    .comment-closed-note a { color: #ffffff; text-decoration: underline; }
  </style>
</head>
<body class="modern-page">
  <div class="modern-shell">
    <header class="modern-header">
      <div class="brand-row">
        <div>
          <span class="brand-tag">CREATOR PROFILE</span>
          <h1><a href="/">JAVA.REPP.MY.ID</a></h1>
          <p class="subtitle">Arsip Kreator &amp; Pelestari Game Java J2ME</p>
        </div>
        <nav class="auth-bar">${navAccountHtml}</nav>
      </div>
      <nav class="modern-nav">
        <a href="/">Katalog</a>
        <a href="/games">Daftar Lengkap</a>
        <a href="/forum">Forum</a>
        <a href="/members">Pengguna</a>
        <a href="/upload">Upload .JAR</a>
        <a href="/profile" class="active">Profil</a>
        <a href="/profile?user=${encodeURIComponent(profileUser.username)}&amp;mode=classic" class="mode-switch">Mode Classic</a>
      </nav>
    </header>
    <main class="modern-main">
      <section class="profile-banner">
        <div>
          <h2>${profileNameStyled}</h2>
          <div class="profile-handle">@${escapeHtml(profileUser.username)} &bull; Bergabung ${escapeHtml(profileUser.created_at.slice(0, 10))}</div>
          <p class="profile-bio">${escapeHtml(profileUser.bio || "Kreator / Pelestari Game J2ME.")}</p>
        </div>
        <div class="profile-stats">
          <div class="stat-box"><strong>${userGames.length}</strong><span>Game .JAR</span></div>
          <div class="stat-box"><strong>${userPosts.length}</strong><span>Post Forum</span></div>
        </div>
      </section>
      <div class="profile-columns">
        <section class="panel-box">
          <h3>Game yang Diunggah (${userGames.length})</h3>
          ${gamesHtml}
        </section>
        <section class="panel-box">
          <h3>Aktivitas Forum (${userPosts.length})</h3>
          ${postsHtml}
        </section>
      </div>
    </main>
    <footer class="modern-footer">
      <p>&copy; 2025 <a href="https://java.repp.my.id">JAVA.REPP.MY.ID</a> &bull; Pelestarian Game Java J2ME</p>
    </footer>
  </div>
</body>
</html>`;
}

function renderModernForumPage(posts, games, currentUser) {
  const isAdmin = isAdminUser(currentUser);
  const isStaff = isAdmin || isModeratorUser(currentUser);
  const gameOptions = games
    .map(
      (g) =>
        `<option value="${escapeHtml(g.id)}">${escapeHtml(g.name)} (${escapeHtml(g.id)})</option>`
    )
    .join("");

  const composeHtml = currentUser
    ? `
      <section class="panel-box forum-compose">
        <h3>Buat Postingan / Pengumuman Baru</h3>
        <form method="POST" action="/forum/post" enctype="multipart/form-data">
          <div class="forum-form-grid">
            <div class="field">
              <label>Tipe Post</label>
              <select name="post_type">
                <option value="release">Rilis Baru</option>
                <option value="update">Update / Patch</option>
                <option value="request">Request / Diskusi</option>
              </select>
            </div>
            <div class="field">
              <label>Tautkan Game (Opsional)</label>
              <select name="game_id">
                <option value="">-- Umum / Tanpa Game --</option>
                ${gameOptions}
              </select>
            </div>
          </div>
          <div class="field">
            <label>Judul Postingan</label>
            <input type="text" name="title" required placeholder="Contoh: Cara lewati boss stage 3 atau bagikan momen gameplay" />
          </div>
          <div class="field">
            <label>Isi Postingan</label>
            <textarea name="body" rows="3" required placeholder="Tulis detail rilis, catatan mod, pertanyaan level, atau link..."></textarea>
          </div>
          <div class="field">
            <label>Upload Foto Momen / Screenshot / Pertanyaan Level (Opsional)</label>
            <input type="file" name="post_image" accept="image/*" />
          </div>
          <div class="form-actions">
            <button type="submit" class="btn-solid">Kirim Postingan</button>
          </div>
        </form>
      </section>
    `
    : `
      <section class="panel-box forum-guest-box">
        <p><strong>Harus login untuk mengirim post dan melihat/mengirim komentar.</strong></p>
        <p class="subtitle" style="margin-top:4px;">Masuk ke akun untuk memposting pertanyaan level, momen gameplay, atau berkomentar.</p>
        <div class="form-actions" style="margin-top:10px;">
          <a href="/login" class="btn-solid">Login</a>
          <a href="/register" class="btn-outline">Register Akun</a>
        </div>
      </section>
    `;

  const postsHtml = posts.length
    ? posts
        .map((p) => {
          const postComments = getComments("forum", String(p.id), 50, { includeHidden: isStaff });
          const isAuthor = currentUser && currentUser.id === p.user_id;
          const isHiddenPost = Number(p.is_hidden ?? 0) === 1;
          const authorStyled = renderStyledName(
            p.display_name || p.username || "Kreator",
            p.role,
            p.name_color
          );
          const deletePostBtn =
            isAuthor || isAdmin
              ? `<a href="/confirm-delete-post?id=${encodeURIComponent(String(p.id))}" class="btn-outline">Hapus Post</a>`
              : "";
          const hidePostBtn = isAdmin
            ? `
              <form method="POST" action="/moderate/toggle-hide" style="display:inline;">
                <input type="hidden" name="entity" value="post" />
                <input type="hidden" name="id" value="${escapeHtml(String(p.id))}" />
                <input type="hidden" name="redirect_to" value="/forum" />
                <button type="submit" class="btn-outline">${isHiddenPost ? "Tampilkan Post" : "Sembunyikan Post"}</button>
              </form>
            `
            : "";
          const postImgHtml = p.image_key
            ? `<div class="post-photo"><img src="/forum-image/${encodeURIComponent(p.image_key)}" alt="Foto postingan" /></div>`
            : "";

          const commentsBlock = renderCommentsSection({
            targetType: "forum",
            targetId: String(p.id),
            commentsOpen: p.comments_open,
            comments: postComments,
            currentUser,
            canToggle: Boolean(isAuthor || isAdmin),
            redirectTo: "/forum",
          });

          return `
            <article class="forum-thread-card ${isHiddenPost ? "item-hidden-mark" : ""}">
              <div class="thread-top">
                <div>
                  <span class="badge-bw">${escapeHtml(p.post_type || "post")}</span>
                  <strong class="thread-title">${escapeHtml(p.title)}</strong>
                  ${isHiddenPost ? `<span class="badge-admin">[TERSEMBUNYI]</span>` : ""}
                </div>
                <span class="thread-time">${escapeHtml((p.created_at || "").slice(0, 16).replace("T", " "))}</span>
              </div>
              <div class="thread-meta">
                Oleh <a href="/profile?user=${encodeURIComponent(p.username || "")}">${authorStyled}</a> (@${escapeHtml(p.username || "-")})
                ${
                  p.game_id
                    ? ` &bull; Game: <a href="/game?id=${encodeURIComponent(p.game_id)}"><strong>${escapeHtml(p.game_name || p.game_id)}</strong></a>`
                    : ""
                }
              </div>
              <p class="thread-body">${escapeHtml(p.body)}</p>
              ${postImgHtml}
              <div class="thread-actions">
                ${
                  p.game_id
                    ? `<a href="/game?id=${encodeURIComponent(p.game_id)}" class="btn-outline">Lihat Game</a>
                       <a href="/download/${encodeURIComponent(p.game_id)}" class="btn-solid">Unduh .JAR</a>`
                    : ""
                }
                ${hidePostBtn}
                ${deletePostBtn}
              </div>
              ${commentsBlock}
            </article>
          `;
        })
        .join("")
    : `<div class="panel-box"><p class="empty-box">Belum ada postingan di forum komunitas.</p></div>`;

  const navAccountHtml = currentUser
    ? `<a href="/upload" class="btn-solid">+ Upload .JAR</a>
       <a href="/profile?user=${encodeURIComponent(currentUser.username)}" class="btn-outline">Profil</a>
       <a href="/logout" class="btn-outline">Logout</a>`
    : `<a href="/login" class="btn-outline">Login</a>
       <a href="/register" class="btn-solid">Register</a>`;

  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Forum Komunitas — JAVA.REPP.MY.ID</title>
  <link rel="stylesheet" href="/style.css" />
  <style>
    .panel-box { border: 1px solid #ffffff; padding: 18px; background: #000000; margin-bottom: 16px; }
    .panel-box h3 { font-size: 15px; padding-bottom: 8px; margin-bottom: 12px; border-bottom: 1px solid #ffffff; }
    .forum-form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
    .field { margin-bottom: 12px; }
    .field label { display: block; font-size: 12px; margin-bottom: 5px; font-weight: bold; }
    .field input, .field textarea, .field select { width: 100%; padding: 8px; border: 1px solid #ffffff; background: #000000; color: #ffffff; font-family: inherit; font-size: 12px; }
    .form-actions { display: flex; gap: 10px; flex-wrap: wrap; }
    .forum-list { display: flex; flex-direction: column; gap: 12px; }
    .forum-thread-card { border: 1px solid #ffffff; padding: 16px; background: #000000; }
    .thread-top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 6px; }
    .thread-title { font-size: 15px; }
    .thread-time { font-size: 11px; color: #cccccc; }
    .thread-meta { font-size: 12px; color: #cccccc; margin-bottom: 10px; }
    .thread-meta a { color: #ffffff; text-decoration: underline; }
    .thread-body { font-size: 13px; line-height: 1.5; color: #ffffff; white-space: pre-line; }
    .post-photo { margin-top: 10px; }
    .post-photo img { max-width: 280px; border: 1px solid #666666; display: block; }
    .thread-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
    .badge-bw { display: inline-block; border: 1px solid #ffffff; padding: 1px 6px; font-size: 10px; text-transform: uppercase; margin-right: 6px; }
    .badge-admin { display: inline-block; border: 1px solid currentColor; padding: 0 5px; font-size: 10px; border-radius: 3px; vertical-align: middle; margin-left: 4px; }
    .item-hidden-mark { opacity: 0.72; border-style: dashed !important; }
    .mod-bar { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
    .empty-box { font-size: 12px; color: #cccccc; }
    .comments-box { margin-top: 14px; padding-top: 10px; border-top: 1px dashed #666666; }
    .comments-top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; font-size: 12px; margin-bottom: 8px; }
    .comments-list { display: flex; flex-direction: column; gap: 6px; margin-bottom: 8px; }
    .comment-item { border: 1px solid #444444; padding: 7px 9px; font-size: 12px; }
    .comment-head { display: flex; justify-content: space-between; gap: 8px; margin-bottom: 3px; }
    .comment-time { font-size: 10px; color: #aaaaaa; }
    .comment-body { word-break: break-word; white-space: pre-line; }
    .comment-body a { color: #ffffff; text-decoration: underline; }
    .comment-photo { margin-top: 6px; }
    .comment-photo img { max-width: 200px; border: 1px solid #666666; display: block; }
    .comment-attach { margin-top: 6px; font-size: 11px; color: #cccccc; }
    .comment-form textarea { width: 100%; padding: 7px; border: 1px solid #ffffff; background: #000000; color: #ffffff; font-family: inherit; font-size: 12px; }
    .comment-closed-note, .comment-empty { font-size: 11px; color: #bbbbbb; }
    .comment-closed-note a { color: #ffffff; text-decoration: underline; }
  </style>
</head>
<body class="modern-page">
  <div class="modern-shell">
    <header class="modern-header">
      <div class="brand-row">
        <div>
          <span class="brand-tag">COMMUNITY FORUM</span>
          <h1><a href="/">JAVA.REPP.MY.ID</a></h1>
          <p class="subtitle">Diskusi Rilis, Patch Translasi, &amp; Request Game J2ME</p>
        </div>
        <nav class="auth-bar">${navAccountHtml}</nav>
      </div>
      <nav class="modern-nav">
        <a href="/">Katalog</a>
        <a href="/games">Daftar Lengkap</a>
        <a href="/forum" class="active">Forum</a>
        <a href="/members">Pengguna</a>
        <a href="/upload">Upload .JAR</a>
        <a href="/profile">Profil</a>
        <a href="/forum?mode=classic" class="mode-switch">Mode Classic</a>
      </nav>
    </header>
    <main class="modern-main">
      ${composeHtml}
      <section class="forum-list">
        ${postsHtml}
      </section>
    </main>
    <footer class="modern-footer">
      <p>&copy; 2025 <a href="https://java.repp.my.id">JAVA.REPP.MY.ID</a> &bull; Komunitas Game Java J2ME</p>
    </footer>
  </div>
</body>
</html>`;
}

app.use(useragent.express());
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// Sesi pengguna dari cookie & pembaruan status online saat membuka halaman
app.use((req, _res, next) => {
  const cookies = parseCookies(req);
  const userId = verifySession(cookies.j2me_sid);
  req.currentUser = userId ? getUserById(userId) : null;
  if (req.currentUser) {
    touchUserPresence(req.currentUser);
  }
  next();
});

// Middleware HTTP -> HTTPS (perangkat jadul di java.repp.my.id dibiarkan lewat jika masih HTTP)
app.use((req, res, next) => {
  const host = req.headers.host || "";
  const proto = req.headers["x-forwarded-proto"] || req.protocol;
  const ua = (req.headers["user-agent"] || "").toLowerCase();
  const ip = requestIp.getClientIp(req) || req.ip;
  const legacy = isLegacyClient(req);

  if (host === "repp.my.id" && proto === "http") {
    writeRedirectLog(`Redirect: ${ip} → ${host}${req.originalUrl} | UA: ${ua}`);
    return res.redirect(301, `https://${host}${req.originalUrl}`);
  }

  if (host === "java.repp.my.id" && proto === "http" && !legacy) {
    writeRedirectLog(`Redirect: ${ip} → ${host}${req.originalUrl} | UA: ${ua}`);
    return res.redirect(301, `https://${host}${req.originalUrl}`);
  }

  next();
});

// Endpoint aturan role (sinkronisasi dari Super Admin)
app.get("/api/role-rules", (_req, res) => {
  res.json({ ok: true, rules: readRoleRules() });
});

app.post("/api/role-rules", (req, res) => {
  const pwd = req.headers["x-admin-password"] || req.body?.adminPassword || "";
  if (ADMIN_PASSWORD && pwd !== ADMIN_PASSWORD) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }
  const updated = writeRoleRules(req.body?.rules || req.body || {});
  return res.json({ ok: true, rules: updated });
});

// Endpoint status user aktif untuk frontend modern
app.get("/api/me", (req, res) => {
  if (!req.currentUser) {
    return res.json({ loggedIn: false, user: null });
  }
  return res.json({
    loggedIn: true,
    user: {
      id: req.currentUser.id,
      username: req.currentUser.username,
      display_name: req.currentUser.display_name,
      role: req.currentUser.role || "user",
      name_color: req.currentUser.name_color || "",
    },
  });
});

// Endpoint penanda keluar halaman (beacon)
app.post("/api/presence-offline", (req, res) => {
  if (req.currentUser) {
    markUserOffline(req.currentUser.id);
  }
  res.status(204).end();
});

// ROUTE: Halaman Daftar Pengguna (diperbarui saat refresh; Online di atas sesuai urutan awal online, Offline di bawah)
app.get("/members", async (req, res) => {
  const users = await listAllMembersWithPresence();
  const onlineCount = users.filter((u) => u.is_online).length;

  if (isLegacyClient(req)) {
    const rowsHtml = users.length
      ? users
          .map((u) => {
            const statusHtml = u.is_online
              ? `<span style="color:#1b8a3e;font-weight:bold;">Online</span>`
              : `<span style="color:#c62828;font-weight:bold;">Offline</span>`;
            return `
              <div class="fb-bw-item">
                <b><a href="/profile?user=${encodeURIComponent(u.username)}">${escapeHtml(u.display_name || u.username)}</a></b>
                (@${escapeHtml(u.username)}) &bull; ${statusHtml}<br/>
                <span class="fb-bw-meta">Bergabung: ${escapeHtml((u.created_at || "").slice(0, 10))} &bull; Game: ${u.games_count ?? 0} &bull; Post: ${u.posts_count ?? 0} &bull; Komentar: ${u.comments_count ?? 0}</span>
              </div>
            `;
          })
          .join("")
      : `<div class="fb-bw-item">Belum ada akun terdaftar.</div>`;

    return res.send(
      classicLayout({
        title: "Daftar Pengguna",
        user: req.currentUser,
        bodyHtml: `
          <div class="fb-bw-item">
            <b>Daftar Pengguna (${onlineCount} Online / ${users.length} Total)</b> &middot;
            <a href="/members?mode=classic">Refresh</a>
          </div>
          ${rowsHtml}
        `,
      })
    );
  }

  const navAccountHtml = req.currentUser
    ? `<a href="/upload" class="btn-solid">+ Upload .JAR</a>
       <a href="/profile?user=${encodeURIComponent(req.currentUser.username)}" class="btn-outline">Profil</a>
       <a href="/logout" class="btn-outline">Logout</a>`
    : `<a href="/login" class="btn-outline">Login</a>
       <a href="/register" class="btn-solid">Register</a>`;

  const rowsHtml = users.length
    ? users
        .map((u) => {
          const roleLabel =
            u.role === "admin"
              ? " [ADMIN]"
              : u.role === "moderator"
                ? " [MODERATOR]"
                : "";
          const statusBadge = u.is_online
            ? `<span class="status-online">Online</span>`
            : `<span class="status-offline">Offline</span>`;

          return `
            <div class="member-row">
              <div>
                <a href="/profile?user=${encodeURIComponent(u.username)}" class="member-link">${escapeHtml(u.display_name || u.username)}</a>
                <span class="member-meta">@${escapeHtml(u.username)}${escapeHtml(roleLabel)}</span>
                &bull; ${statusBadge}
                <div class="member-meta">Terdaftar: ${escapeHtml((u.created_at || "").slice(0, 16).replace("T", " "))} &bull; Game: ${u.games_count ?? 0} &bull; Post: ${u.posts_count ?? 0} &bull; Komentar: ${u.comments_count ?? 0}</div>
              </div>
              <div>
                <a href="/profile?user=${encodeURIComponent(u.username)}" class="btn-outline">Profil</a>
              </div>
            </div>
          `;
        })
        .join("")
    : `<div class="member-meta">Belum ada akun terdaftar.</div>`;

  return res.send(`<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Daftar Pengguna — JAVA.REPP.MY.ID</title>
  <link rel="stylesheet" href="/style.css" />
  <style>
    .members-box { border: 1px solid #ffffff; padding: 16px; background: #000000; margin-bottom: 16px; }
    .member-row { border-bottom: 1px solid #444444; padding: 10px 0; display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
    .member-row:last-child { border-bottom: none; }
    .member-link { font-size: 14px; font-weight: bold; color: #ffffff; text-decoration: underline; }
    .member-meta { font-size: 11px; color: #bbbbbb; margin-top: 3px; }
    .status-online { color: #2ecc71; font-weight: bold; font-size: 12px; }
    .status-offline { color: #ff4d4d; font-weight: bold; font-size: 12px; }
  </style>
</head>
<body class="modern-page">
  <div class="modern-shell">
    <header class="modern-header">
      <div class="brand-row">
        <div>
          <span class="brand-tag">MEMBERS DIRECTORY</span>
          <h1><a href="/">JAVA.REPP.MY.ID</a></h1>
          <p class="subtitle">Daftar Pengguna (${onlineCount} Online &bull; Offline otomatis setelah 2 menit tutup halaman)</p>
        </div>
        <nav class="auth-bar">${navAccountHtml}</nav>
      </div>
      <nav class="modern-nav">
        <a href="/">Katalog</a>
        <a href="/games">Daftar Lengkap</a>
        <a href="/forum">Forum</a>
        <a href="/members" class="active">Pengguna</a>
        <a href="/upload">Upload .JAR</a>
        <a href="/profile">Profil</a>
      </nav>
    </header>
    <main class="modern-main">
      <section class="members-box">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:12px;border-bottom:1px solid #ffffff;padding-bottom:8px;flex-wrap:wrap;">
          <h2 style="font-size:15px;">Daftar Pengguna (${users.length} akun)</h2>
          <a href="/members" class="btn-outline">Refresh Halaman</a>
        </div>
        <div>${rowsHtml}</div>
      </section>
    </main>
    <footer class="modern-footer">
      <p>&copy; 2025 <a href="https://java.repp.my.id">JAVA.REPP.MY.ID</a></p>
    </footer>
  </div>
</body>
</html>`);
});

app.get("/api/members", async (_req, res) => {
  const users = await listAllMembersWithPresence();
  res.json({ ok: true, users });
});

app.get("/api/member-detail/:id", async (req, res) => {
  const uid = Number(req.params.id);
  const user = getUserById(uid);
  if (!user) return res.status(404).json({ ok: false, error: "Akun tidak ditemukan" });

  const isAdmin = isAdminUser(req.currentUser);
  const games = getGamesByUserId(uid, { includeHidden: isAdmin }).map(normalizeGame);
  const posts = getPostsByUserId(uid, { includeHidden: isAdmin });

  let comments = [];
  if (typeof getCommentsByUserId === "function") {
    comments = getCommentsByUserId(uid, { includeHidden: isAdmin });
  } else {
    const courierDetail = await fetchFromCourier(`/crud/java/user-detail/${uid}`);
    if (courierDetail?.ok && Array.isArray(courierDetail.comments)) {
      comments = courierDetail.comments;
    }
  }

  res.json({
    ok: true,
    user: {
      id: user.id,
      username: user.username,
      display_name: user.display_name || user.username,
      role: user.role || "user",
      name_color: user.name_color || "",
      bio: user.bio || "",
      created_at: user.created_at,
    },
    summary: {
      gamesCount: games.length,
      postsCount: posts.length,
      commentsCount: comments.length,
    },
    games,
    posts,
    comments,
  });
});

// Layani file statis frontend modern
app.use(express.static(FRONTEND_PATH));

// ROUTE: Halaman Depan (URL sama untuk modern & jadul)
app.get("/", (req, res) => {
  if (isLegacyClient(req)) {
    const games = getAllGames({ includeHidden: isAdminUser(req.currentUser) }).map(normalizeGame);
    return res.send(renderClassicCatalog2013(games, req.currentUser, req.query.q || ""));
  }
  res.sendFile(path.join(FRONTEND_PATH, "index.html"));
});

// ROUTE: Daftar Game (URL sama untuk modern & jadul)
app.get("/games", (req, res) => {
  const isAdmin = isAdminUser(req.currentUser);
  const games = getAllGames({ includeHidden: isAdmin }).map(normalizeGame);

  if (isLegacyClient(req)) {
    return res.send(renderClassicHomeFb(games, req.currentUser));
  }

  const list = games
    .map((g) => {
      const hiddenTag = Number(g.is_hidden ?? 0) === 1 ? ` <span class="badge-admin">[TERSEMBUNYI]</span>` : "";
      return `
    <li>
      <img src="/icon/${escapeHtml(g.icon)}" alt="" class="game-icon">
      <a href="/game?id=${encodeURIComponent(g.id)}">${escapeHtml(g.name)}</a> (${escapeHtml(String(g.year || ""))})${hiddenTag}
    </li>
  `;
    })
    .join("");

  const accountActionHtml = req.currentUser
    ? `<a href="/profile?user=${encodeURIComponent(req.currentUser.username)}" class="btn-solid">Profil</a>`
    : `<a href="/login" class="btn-solid">Login</a>`;

  res.send(`
    <!DOCTYPE html>
    <html lang="id">
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>Daftar Game Java</title>
      <link rel="stylesheet" href="/style.css" />
      <style>
        .badge-admin { display: inline-block; border: 1px solid currentColor; padding: 0 5px; font-size: 10px; border-radius: 3px; vertical-align: middle; margin-left: 4px; }
      </style>
    </head>
    <body class="modern-page">
      <div class="modern-shell">
        <header class="modern-header">
          <div class="brand-row">
            <div>
              <h1>Daftar Game Java</h1>
              <p class="subtitle">Temukan dan unduh game Java favoritmu!</p>
            </div>
            <nav class="auth-bar">
              <a href="/" class="btn-outline">Beranda</a>
              <a href="/forum" class="btn-outline">Forum</a>
              <a href="/members" class="btn-outline">Pengguna</a>
              ${accountActionHtml}
            </nav>
          </div>
        </header>
        <main class="modern-main">
          <ul id="game-list" class="modern-grid">
            ${list}
          </ul>
        </main>
        <footer class="modern-footer">
          <p>© 2025 <a href="https://java.repp.my.id">JAVA.REPP.MY.ID</a></p>
        </footer>
      </div>
    </body>
    </html>
  `);
});

// ROUTE: Detail Game (URL sama untuk modern & jadul)
app.get("/game", async (req, res) => {
  const id = req.query.id;
  const isAdmin = isAdminUser(req.currentUser);
  const game = normalizeGame(getGameById(id, { includeHidden: isAdmin }));
  if (!game) {
    if (!isLegacyClient(req)) {
      return res.sendFile(path.join(FRONTEND_PATH, "game.html"));
    }
    return res.status(404).send(
      classicLayout({
        title: "Game Tidak Ditemukan",
        user: req.currentUser,
        bodyHtml: `<div class="fb-bw-item">Game tidak ditemukan. <a href="/">Kembali</a></div>`,
      })
    );
  }

  let screenshotList = [];
  if (game.folderSlug) {
    try {
      const prefix = `screenshots/${game.folderSlug}/`;
      const result = await s3.send(
        new ListObjectsV2Command({
          Bucket: process.env.R2_BUCKET_NAME,
          Prefix: prefix,
        })
      );
      screenshotList = (result.Contents || [])
        .map((o) => o.Key)
        .filter((k) => /\.(png|jpe?g|gif)$/i.test(k))
        .map((k) => `/screenshot/${k}`);
    } catch (e) {
      console.error("Gagal ambil screenshot:", e.message);
    }
  }

  if (isLegacyClient(req)) {
    return res.send(renderClassicGameDetailFb(game, screenshotList, req.currentUser));
  }

  return res.send(renderModernGameDetailPage(game, screenshotList, req.currentUser));
});

// ROUTE: Kompatibilitas URL lama
app.get("/games-classic", (req, res) => {
  return res.send(
    renderClassicHomeFb(
      getAllGames({ includeHidden: isAdminUser(req.currentUser) }).map(normalizeGame),
      req.currentUser
    )
  );
});

app.get("/game-classic", async (req, res) => {
  const id = req.query.id;
  const isAdmin = isAdminUser(req.currentUser);
  const game = normalizeGame(getGameById(id, { includeHidden: isAdmin }));
  if (!game) {
    return res.status(404).send(
      classicLayout({
        title: "Game Tidak Ditemukan",
        user: req.currentUser,
        bodyHtml: `<div class="fb-bw-item">Game tidak ditemukan. <a href="/">Kembali</a></div>`,
      })
    );
  }

  let screenshotList = [];
  if (game.folderSlug) {
    try {
      const prefix = `screenshots/${game.folderSlug}/`;
      const result = await s3.send(
        new ListObjectsV2Command({
          Bucket: process.env.R2_BUCKET_NAME,
          Prefix: prefix,
        })
      );
      screenshotList = (result.Contents || [])
        .map((o) => o.Key)
        .filter((k) => /\.(png|jpe?g|gif)$/i.test(k))
        .map((k) => `/screenshot/${k}`);
    } catch (e) {
      console.error("Gagal ambil screenshot:", e.message);
    }
  }

  return res.send(renderClassicGameDetailFb(game, screenshotList, req.currentUser));
});

// ROUTE: Autentikasi (Login / Register / Logout)
app.get("/login", (req, res) => {
  const formBody = `
    <form method="POST" action="/login">
      <div class="field">
        <label>Username</label>
        <input type="text" name="username" required />
      </div>
      <div class="field">
        <label>Password</label>
        <input type="password" name="password" required />
      </div>
      <button type="submit" class="${isLegacyClient(req) ? "fb-bw-btn" : "btn-solid"}">Login</button>
    </form>
  `;

  if (isLegacyClient(req)) {
    return res.send(
      classicLayout({
        title: "Login",
        user: req.currentUser,
        bodyHtml: `
          <div class="fb-bw-item">
            <b>Login Akun Kreator</b>
            <div style="margin-top:6px;">${formBody}</div>
            <p class="fb-bw-meta">Belum punya akun? <a href="/register">Register di sini</a></p>
          </div>
        `,
      })
    );
  }

  return res.send(
    renderModernAuthPage({
      title: "Login",
      heading: "Login Akun Kreator",
      subtext: "Masuk untuk mengunggah game .jar, memperbarui rilis, dan berdiskusi di forum.",
      formHtml: formBody,
      footerLinkHtml: `Belum punya akun? <a href="/register">Register akun baru</a>`,
    })
  );
});

app.post("/login", (req, res) => {
  const { username, password } = req.body || {};
  const found = verifyUserCredentials((username || "").trim().toLowerCase(), password || "");
  if (!found) {
    if (isLegacyClient(req)) {
      return res.status(401).send(
        classicLayout({
          title: "Gagal Login",
          user: null,
          bodyHtml: `<div class="fb-bw-item">Username atau password salah. <a href="/login">Coba lagi</a></div>`,
        })
      );
    }
    return res.status(401).send(
      renderModernAuthPage({
        title: "Gagal Login",
        heading: "Login Gagal",
        subtext: "Username atau password yang dimasukkan tidak sesuai.",
        formHtml: `<a href="/login" class="btn-solid">Kembali ke Login</a>`,
        footerLinkHtml: `<a href="/">Kembali ke Beranda</a>`,
      })
    );
  }
  touchUserPresence(found);
  setSessionCookie(req, res, signSession(found.id));
  res.redirect("/profile");
});

app.get("/register", (req, res) => {
  const formBody = `
    <form method="POST" action="/register">
      <div class="field">
        <label>Username (huruf kecil/angka, 3-24 karakter)</label>
        <input type="text" name="username" required />
      </div>
      <div class="field">
        <label>Nama Tampilan</label>
        <input type="text" name="display_name" required />
      </div>
      <div class="field">
        <label>Password (minimal 4 karakter)</label>
        <input type="password" name="password" required />
      </div>
      <div class="field">
        <label>Bio Singkat</label>
        <textarea name="bio" rows="2"></textarea>
      </div>
      <button type="submit" class="${isLegacyClient(req) ? "fb-bw-btn" : "btn-solid"}">Register</button>
    </form>
  `;

  if (isLegacyClient(req)) {
    return res.send(
      classicLayout({
        title: "Register",
        user: req.currentUser,
        bodyHtml: `
          <div class="fb-bw-item">
            <b>Register Akun Kreator J2ME</b>
            <div style="margin-top:6px;">${formBody}</div>
            <p class="fb-bw-meta">Sudah punya akun? <a href="/login">Login di sini</a></p>
          </div>
        `,
      })
    );
  }

  return res.send(
    renderModernAuthPage({
      title: "Register",
      heading: "Register Akun Kreator",
      subtext: "Buat profil kreator untuk melestarikan game J2ME mod & translasi Indonesia.",
      formHtml: formBody,
      footerLinkHtml: `Sudah punya akun? <a href="/login">Login di sini</a>`,
    })
  );
});

app.post("/register", (req, res) => {
  const { username, display_name, password, bio } = req.body || {};
  const cleanUser = (username || "").trim().toLowerCase();
  if (
    !/^[a-z0-9_]{3,24}$/.test(cleanUser) ||
    !(password || "").length ||
    (password || "").length < 4
  ) {
    const msg = "Username 3-24 karakter (a-z, 0-9, _) dan password minimal 4 karakter.";
    if (isLegacyClient(req)) {
      return res.status(400).send(
        classicLayout({
          title: "Data Tidak Valid",
          user: null,
          bodyHtml: `<div class="fb-bw-item">${escapeHtml(msg)} <a href="/register">Kembali</a></div>`,
        })
      );
    }
    return res.status(400).send(
      renderModernAuthPage({
        title: "Data Tidak Valid",
        heading: "Registrasi Gagal",
        subtext: msg,
        formHtml: `<a href="/register" class="btn-solid">Kembali ke Register</a>`,
        footerLinkHtml: `<a href="/">Kembali ke Beranda</a>`,
      })
    );
  }
  if (getUserByUsername(cleanUser)) {
    const msg = "Username sudah digunakan.";
    if (isLegacyClient(req)) {
      return res.status(409).send(
        classicLayout({
          title: "Username Terpakai",
          user: null,
          bodyHtml: `<div class="fb-bw-item">${escapeHtml(msg)} <a href="/register">Pilih lain</a></div>`,
        })
      );
    }
    return res.status(409).send(
      renderModernAuthPage({
        title: "Username Terpakai",
        heading: "Registrasi Gagal",
        subtext: msg,
        formHtml: `<a href="/register" class="btn-solid">Pilih Username Lain</a>`,
        footerLinkHtml: `<a href="/">Kembali ke Beranda</a>`,
      })
    );
  }
  const created = createUser({
    username: cleanUser,
    displayName: display_name,
    password,
    bio,
  });
  if (!created) {
    return res.status(500).send("Gagal membuat akun baru.");
  }
  touchUserPresence(created);
  setSessionCookie(req, res, signSession(created.id));
  res.redirect("/profile");
});

app.get("/logout", (req, res) => {
  if (req.currentUser) {
    markUserOffline(req.currentUser.id);
  }
  setSessionCookie(req, res, "", 0);
  res.redirect("/");
});

// ROUTE: Upload Game .JAR Baru
app.get("/upload", (req, res) => {
  if (!req.currentUser) return res.redirect("/login");
  if (isLegacyClient(req)) {
    return res.send(renderClassicUploadForm(req.currentUser));
  }
  return res.send(renderModernUploadPage(req.currentUser));
});

app.post(
  "/upload",
  uploadMiddleware.fields([
    { name: "jar_file", maxCount: 1 },
    { name: "cover_file", maxCount: 1 },
    { name: "icon_file", maxCount: 1 },
  ]),
  async (req, res) => {
    if (!req.currentUser) return res.redirect("/login");

    const renderUploadError = (msg, statusCode = 400) => {
      if (isLegacyClient(req)) {
        return res.status(statusCode).send(renderClassicUploadForm(req.currentUser, msg));
      }
      return res.status(statusCode).send(renderModernUploadPage(req.currentUser, msg));
    };

    try {
      const slug = sanitizeSlug(req.body.id || req.body.name);
      const name = (req.body.name || "").trim();
      const jarFile = req.files?.jar_file?.[0];

      if (!slug || !name || !jarFile) {
        return renderUploadError("ID game, nama game, dan file .jar wajib diisi.", 400);
      }

      if (getGameById(slug, { includeHidden: true })) {
        return renderUploadError(
          `ID game "${slug}" sudah terdaftar. Gunakan ID lain atau edit game yang sudah ada.`,
          409
        );
      }

      const rawJarName = jarFile.originalname || `${slug}.jar`;
      const jarWithExt = rawJarName.toLowerCase().endsWith(".jar")
        ? rawJarName
        : `${rawJarName}.jar`;
      const jarTarget = await resolveUniqueR2Key("games", jarWithExt, ".jar");
      const r2Key = jarTarget.key;

      await uploadBufferToR2(r2Key, jarFile.buffer, "application/java-archive");

      let coverUrl = "/image/default.png";
      const coverFile = req.files?.cover_file?.[0];
      if (coverFile) {
        const coverTarget = await resolveUniqueR2Key(
          "covers",
          coverFile.originalname || "cover.png",
          ".png"
        );
        await uploadBufferToR2(
          coverTarget.key,
          coverFile.buffer,
          coverFile.mimetype || mime.lookup(coverTarget.filename) || "image/png"
        );
        coverUrl = `/image/${coverTarget.filename}`;
      }

      let iconName = "default.png";
      const iconFile = req.files?.icon_file?.[0];
      if (iconFile) {
        const iconTarget = await resolveUniqueR2Key(
          "icons",
          iconFile.originalname || "icon.png",
          ".png"
        );
        iconName = iconTarget.filename;
        await uploadBufferToR2(
          iconTarget.key,
          iconFile.buffer,
          iconFile.mimetype || mime.lookup(iconTarget.filename) || "image/png"
        );
      }

      const version = (req.body.version || "1.0").trim();
      const description = (req.body.description || "").trim();
      const skipForum =
        req.body.skip_forum === "1" ||
        req.body.skip_forum === "true" ||
        req.body.post_to_forum === "0" ||
        req.body.post_to_forum === "false";

      createGame({
        id: slug,
        ownerId: req.currentUser.id,
        name,
        r2Key,
        size: jarFile.size || jarFile.buffer.length,
        year: parseInt(req.body.year, 10) || 2026,
        screen: (req.body.screen || "240×320").trim(),
        modInfo: (req.body.mod_info || "").trim(),
        vendor: (req.body.vendor || "").trim(),
        version,
        changelog: `Rilis awal versi ${version}`,
        description,
        cover: coverUrl,
        screenshotFolder: `screenshots/${slug}`,
        folderSlug: slug,
        icon: iconName,
      });

      if (!skipForum) {
        createForumPost({
          userId: req.currentUser.id,
          gameId: slug,
          postType: "release",
          title: `Rilis: ${name} (v${version})`,
          body: description || `Game ${name} telah diunggah ke katalog.`,
        });
      }

      return res.redirect(`/game?id=${encodeURIComponent(slug)}`);
    } catch (err) {
      console.error("Upload game error:", err);
      return renderUploadError(`Gagal mengunggah game: ${err.message}`, 500);
    }
  }
);

// ROUTE: Edit / Update Game oleh Pemilik
app.get("/edit-game", (req, res) => {
  if (!req.currentUser) return res.redirect("/login");
  const game = getGameById(req.query.id, { includeHidden: true });
  if (!game) {
    return res.status(404).send(
      classicLayout({
        title: "Game Tidak Ditemukan",
        user: req.currentUser,
        bodyHtml: `<div class="fb-bw-item">Game tidak ditemukan. <a href="/">Kembali</a></div>`,
      })
    );
  }
  if (game.owner_id !== req.currentUser.id && !isAdminUser(req.currentUser)) {
    return res.status(403).send(
      classicLayout({
        title: "Akses Ditolak",
        user: req.currentUser,
        bodyHtml: `<div class="fb-bw-item">Hanya kreator pengunggah atau admin yang dapat mengedit game ini. <a href="/game?id=${encodeURIComponent(game.id)}">Kembali</a></div>`,
      })
    );
  }
  if (isLegacyClient(req)) {
    return res.send(renderClassicEditForm(game, req.currentUser));
  }
  return res.send(renderModernEditPage(game, req.currentUser));
});

app.post(
  "/edit-game",
  uploadMiddleware.fields([{ name: "jar_file", maxCount: 1 }]),
  async (req, res) => {
    if (!req.currentUser) return res.redirect("/login");
    const game = getGameById(req.query.id || req.body.id, { includeHidden: true });
    if (!game) {
      return res.status(404).send(
        classicLayout({
          title: "Game Tidak Ditemukan",
          user: req.currentUser,
          bodyHtml: `<div class="fb-bw-item">Game tidak ditemukan. <a href="/">Kembali</a></div>`,
        })
      );
    }
    if (game.owner_id !== req.currentUser.id && !isAdminUser(req.currentUser)) {
      return res.status(403).send(
        classicLayout({
          title: "Akses Ditolak",
          user: req.currentUser,
          bodyHtml: `<div class="fb-bw-item">Hanya kreator pengunggah atau admin yang dapat mengedit game ini.</div>`,
        })
      );
    }

    const renderEditError = (msg, statusCode = 500) => {
      if (isLegacyClient(req)) {
        return res.status(statusCode).send(renderClassicEditForm(game, req.currentUser, msg));
      }
      return res.status(statusCode).send(renderModernEditPage(game, req.currentUser, msg));
    };

    try {
      let nextR2Key = game.r2_key;
      let nextSize = game.size;
      const jarFile = req.files?.jar_file?.[0];

      if (jarFile) {
        const rawJarName = jarFile.originalname || `${game.id}.jar`;
        const jarWithExt = rawJarName.toLowerCase().endsWith(".jar")
          ? rawJarName
          : `${rawJarName}.jar`;
        const jarTarget = await resolveUniqueR2Key("games", jarWithExt, ".jar");
        nextR2Key = jarTarget.key;
        nextSize = jarFile.size || jarFile.buffer.length;
        await uploadBufferToR2(nextR2Key, jarFile.buffer, "application/java-archive");
      }

      const nextVersion = (req.body.version || game.version || "1.0").trim();
      const nextChangelog = (req.body.changelog || "").trim();
      const nextName = (req.body.name || game.name).trim();
      const nextDesc = (req.body.description ?? game.description).trim();

      updateGame(game.id, {
        name: nextName,
        r2_key: nextR2Key,
        size: nextSize,
        screen: (req.body.screen ?? game.screen).trim(),
        mod_info: (req.body.mod_info ?? game.mod_info).trim(),
        vendor: (req.body.vendor ?? game.vendor).trim(),
        version: nextVersion,
        changelog: nextChangelog || game.changelog,
        description: nextDesc,
      });

      if (nextChangelog || jarFile) {
        createForumPost({
          userId: req.currentUser.id,
          gameId: game.id,
          postType: "update",
          title: `Update: ${nextName} -> v${nextVersion}`,
          body: nextChangelog || `Pembaruan file .jar ke versi ${nextVersion}.`,
        });
      }

      return res.redirect(`/game?id=${encodeURIComponent(game.id)}`);
    } catch (err) {
      console.error("Edit game error:", err);
      return renderEditError(`Gagal memperbarui game: ${err.message}`, 500);
    }
  }
);

// ROUTE: Konfirmasi & Hapus Game yang Diunggah (pemilik jika .jar di R2 sudah dihapus, atau admin sesuai aturan)
app.get("/confirm-delete-game", async (req, res) => {
  if (!req.currentUser) return res.redirect("/login");
  const game = getGameById(req.query.id, { includeHidden: true });
  if (!game) return res.redirect("/profile");
  const rules = readRoleRules();
  const isAdmin = isAdminUser(req.currentUser) && rules.admin.canDeleteGame !== false;
  if (game.owner_id !== req.currentUser.id && !isAdmin) {
    return res.status(403).send("Hanya kreator pengunggah atau admin yang dapat menghapus game ini.");
  }

  try {
    const jarGone = await isJarMissingInR2(game.r2_key);
    if (!jarGone && !isAdmin) {
      return res
        .status(400)
        .send("File .jar masih ada di Cloudflare R2. Hapus file .jar tersebut di R2 terlebih dahulu.");
    }

    const detailMsg = isAdmin
      ? `<p>Sebagai <strong>admin</strong>, menghapus game ini akan menghapus data game, komentarnya, serta file terkait di R2 jika masih ada.</p>`
      : `<p>File .jar di R2 sudah dihapus. Postingan game dan komentarnya akan dihapus permanen.</p>`;

    return res.send(
      renderConfirmDeletePage({
        title: "Konfirmasi Hapus Game",
        heading: `Hapus game "${game.name}"?`,
        detailHtml: detailMsg,
        confirmAction: `/delete-game?id=${encodeURIComponent(game.id)}`,
        cancelHref: `/profile?user=${encodeURIComponent(req.currentUser.username)}`,
        req,
        currentUser: req.currentUser,
      })
    );
  } catch (err) {
    console.error("Confirm delete game error:", err);
    return res.status(500).send(`Gagal memeriksa status R2: ${escapeHtml(err.message)}`);
  }
});

app.post("/delete-game", async (req, res) => {
  if (!req.currentUser) return res.redirect("/login");
  const game = getGameById(req.body?.id || req.query?.id, { includeHidden: true });
  if (!game) return res.redirect("/profile");
  const rules = readRoleRules();
  const isAdmin = isAdminUser(req.currentUser) && rules.admin.canDeleteGame !== false;

  if (game.owner_id !== req.currentUser.id && !isAdmin) {
    return res.status(403).send("Hanya kreator pengunggah atau admin yang dapat menghapus game ini.");
  }

  try {
    const jarGone = await isJarMissingInR2(game.r2_key);
    if (!jarGone && !isAdmin) {
      return res
        .status(400)
        .send(
          `File .jar (${escapeHtml(game.r2_key)}) masih ada di Cloudflare R2. Hapus file .jar tersebut di R2 terlebih dahulu.`
        );
    }

    if (isAdmin && game.r2_key) {
      await deleteOptionalR2Key(game.r2_key);
    }
    if (game.cover && game.cover.startsWith("/image/")) {
      const coverFile = game.cover.replace("/image/", "");
      if (coverFile !== "default.png") {
        await deleteOptionalR2Key(`covers/${coverFile}`);
      }
    }
    if (game.icon && game.icon !== "default.png") {
      await deleteOptionalR2Key(`icons/${game.icon}`);
    }

    deleteGameById(game.id);
    return res.redirect(`/profile?user=${encodeURIComponent(req.currentUser.username)}`);
  } catch (err) {
    console.error("Delete game error:", err);
    return res.status(500).send(`Gagal menghapus game: ${escapeHtml(err.message)}`);
  }
});

// ROUTE: Moderasi role admin & moderator
app.post("/moderate/toggle-hide", async (req, res) => {
  if (!req.currentUser) {
    return res.status(403).send("Akses ditolak.");
  }

  const isAdmin = isAdminUser(req.currentUser);
  const isMod = isModeratorUser(req.currentUser);
  if (!isAdmin && !isMod) {
    return res.status(403).send("Akses khusus role admin atau moderator.");
  }

  const { entity, id, redirect_to } = req.body || {};
  const dest =
    redirect_to && String(redirect_to).startsWith("/")
      ? String(redirect_to)
      : "/forum";

  if (entity === "game" && id) {
    if (!isAdmin) return res.status(403).send("Moderator tidak dapat menyembunyikan game.");
    const g = getGameById(String(id), { includeHidden: true });
    if (g) {
      const nextHidden = Number(g.is_hidden ?? 0) === 1 ? 0 : 1;
      setGameHidden(g.id, nextHidden);
    }
  } else if (entity === "post" && id) {
    if (!isAdmin) return res.status(403).send("Moderator tidak dapat menyembunyikan postingan.");
    const p = getForumPostById(id, { includeHidden: true });
    if (p) {
      const nextHidden = Number(p.is_hidden ?? 0) === 1 ? 0 : 1;
      setForumPostHidden(p.id, nextHidden);
    }
  } else if (entity === "comment" && id) {
    const cid = Number(id);
    const targetCmt = findCommentByIdAny(cid);
    if (!targetCmt) return res.redirect(dest);

    if (!canModerateCommentAction(req.currentUser, targetCmt, "hide")) {
      return res
        .status(403)
        .send("Moderator tidak dapat menyembunyikan komentar milik role admin.");
    }

    const currentlyHidden = Number(targetCmt.is_hidden ?? 0) === 1;
    const nextHidden = isAdmin ? !currentlyHidden : true;
    setCommentHidden(cid, nextHidden);

    if (nextHidden) {
      setCommentHiddenByMeta(cid, getNormalizedRole(req.currentUser));
    } else {
      clearCommentHiddenByMeta(cid);
    }
  }

  return res.redirect(dest);
});

app.post("/moderate/delete-game", async (req, res) => {
  const rules = readRoleRules();
  if (!req.currentUser || !isAdminUser(req.currentUser) || rules.admin.canDeleteGame === false) {
    return res.status(403).send("Akses khusus role admin.");
  }

  const game = getGameById(req.body?.id || req.query?.id, { includeHidden: true });
  if (game) {
    if (game.r2_key) await deleteOptionalR2Key(game.r2_key);
    if (game.cover && game.cover.startsWith("/image/")) {
      const coverFile = game.cover.replace("/image/", "");
      if (coverFile !== "default.png") await deleteOptionalR2Key(`covers/${coverFile}`);
    }
    if (game.icon && game.icon !== "default.png") {
      await deleteOptionalR2Key(`icons/${game.icon}`);
    }
    deleteGameById(game.id);
  }

  return res.redirect("/games");
});

app.post("/moderate/delete-comment", async (req, res) => {
  if (!req.currentUser) {
    return res.status(403).send("Akses ditolak.");
  }

  const isAdmin = isAdminUser(req.currentUser);
  const isMod = isModeratorUser(req.currentUser);
  if (!isAdmin && !isMod) {
    return res.status(403).send("Akses khusus role admin atau moderator.");
  }

  const { id, redirect_to } = req.body || {};
  const dest =
    redirect_to && String(redirect_to).startsWith("/")
      ? String(redirect_to)
      : "/forum";

  if (id) {
    const cid = Number(id);
    const targetCmt = findCommentByIdAny(cid);
    if (targetCmt && !canModerateCommentAction(req.currentUser, targetCmt, "delete")) {
      return res
        .status(403)
        .send("Moderator tidak dapat menghapus komentar milik role admin.");
    }
    clearCommentHiddenByMeta(cid);
    deleteCommentById(cid);
  }
  return res.redirect(dest);
});

// ROUTE: Komentar Teks + Emoji + Link + Foto & Buka/Tutup Komentar
app.post(
  "/comment",
  uploadMiddleware.fields([{ name: "comment_image", maxCount: 1 }]),
  async (req, res) => {
    if (!req.currentUser) return res.redirect("/login");
    const { target_type, target_id, body, redirect_to } = req.body || {};
    const cleanBody = (body || "").trim();
    const fallbackRedirect =
      target_type === "game"
        ? `/game?id=${encodeURIComponent(target_id || "")}`
        : "/forum";
    const dest =
      redirect_to && String(redirect_to).startsWith("/")
        ? String(redirect_to)
        : fallbackRedirect;

    if (!cleanBody || !["game", "forum"].includes(target_type) || !target_id) {
      return res.redirect(dest);
    }

    if (target_type === "game") {
      const game = getGameById(target_id, { includeHidden: true });
      if (!game || Number(game.comments_open ?? 1) === 0) {
        return res.redirect(dest);
      }
    } else {
      const post = getForumPostById(target_id, { includeHidden: true });
      if (!post || Number(post.comments_open ?? 1) === 0) {
        return res.redirect(dest);
      }
    }

    let imageKey = null;
    const imgFile = req.files?.comment_image?.[0];
    if (imgFile) {
      const imgTarget = await resolveUniqueR2Key(
        `comments/${target_type}`,
        imgFile.originalname || "comment.png",
        ".png"
      );
      imageKey = imgTarget.key;
      await uploadBufferToR2(
        imageKey,
        imgFile.buffer,
        imgFile.mimetype || mime.lookup(imgTarget.filename) || "image/png"
      );
    }

    createComment({
      userId: req.currentUser.id,
      targetType: target_type,
      targetId: String(target_id),
      body: cleanBody,
      imageKey,
    });

    return res.redirect(dest);
  }
);

app.post("/comment/toggle", (req, res) => {
  if (!req.currentUser) return res.redirect("/login");
  const isAdmin = isAdminUser(req.currentUser);
  const { target_type, target_id, redirect_to } = req.body || {};
  const dest =
    redirect_to && String(redirect_to).startsWith("/")
      ? String(redirect_to)
      : target_type === "game"
        ? `/game?id=${encodeURIComponent(target_id || "")}`
        : "/forum";

  if (target_type === "game") {
    const game = getGameById(target_id, { includeHidden: true });
    if (game && (game.owner_id === req.currentUser.id || isAdmin)) {
      const nextOpen = Number(game.comments_open ?? 1) === 1 ? 0 : 1;
      setCommentsOpen("game", game.id, nextOpen);
    }
  } else if (target_type === "forum") {
    const post = getForumPostById(target_id, { includeHidden: true });
    if (post && (post.user_id === req.currentUser.id || isAdmin)) {
      const nextOpen = Number(post.comments_open ?? 1) === 1 ? 0 : 1;
      setCommentsOpen("forum", post.id, nextOpen);
    }
  }

  return res.redirect(dest);
});

// ROUTE: Forum Komunitas (Modern & Classic)
app.get("/forum", (req, res) => {
  const isAdmin = isAdminUser(req.currentUser);
  const posts = getForumPosts(30, { includeHidden: isAdmin });
  const games = getAllGames({ includeHidden: isAdmin }).map(normalizeGame);
  if (isLegacyClient(req)) {
    return res.send(renderClassicForumFb(posts, games, req.currentUser));
  }
  return res.send(renderModernForumPage(posts, games, req.currentUser));
});

app.post(
  "/forum/post",
  uploadMiddleware.fields([{ name: "post_image", maxCount: 1 }]),
  async (req, res) => {
    if (!req.currentUser) return res.redirect("/login");
    const { title, body, game_id, post_type } = req.body || {};
    if (!title || !body) return res.redirect("/forum");

    let imageKey = null;
    const imgFile = req.files?.post_image?.[0];
    if (imgFile) {
      const imgTarget = await resolveUniqueR2Key(
        "forum",
        imgFile.originalname || "forum.png",
        ".png"
      );
      imageKey = imgTarget.key;
      await uploadBufferToR2(
        imageKey,
        imgFile.buffer,
        imgFile.mimetype || mime.lookup(imgTarget.filename) || "image/png"
      );
    }

    createForumPost({
      userId: req.currentUser.id,
      gameId: game_id || null,
      postType: post_type || "release",
      title: title.trim(),
      body: body.trim(),
      imageKey,
    });
    res.redirect("/forum");
  }
);

app.get("/confirm-delete-post", (req, res) => {
  if (!req.currentUser) return res.redirect("/login");
  const post = getForumPostById(req.query.id, { includeHidden: true });
  if (!post) return res.redirect("/forum");
  const rules = readRoleRules();
  const canAdminDelete = isAdminUser(req.currentUser) && rules.admin.canDeletePost !== false;
  if (post.user_id !== req.currentUser.id && !canAdminDelete) {
    return res.status(403).send("Hanya pembuat postingan atau admin yang dapat menghapus postingan ini.");
  }

  return res.send(
    renderConfirmDeletePage({
      title: "Konfirmasi Hapus Postingan",
      heading: `Hapus postingan "${post.title}"?`,
      detailHtml: `<p>Postingan forum beserta komentarnya akan dihapus permanen.</p>`,
      confirmAction: `/forum/delete?id=${encodeURIComponent(String(post.id))}`,
      cancelHref: "/forum",
      req,
      currentUser: req.currentUser,
    })
  );
});

app.post("/forum/delete", async (req, res) => {
  if (!req.currentUser) return res.redirect("/login");
  const post = getForumPostById(req.body?.id || req.query?.id, { includeHidden: true });
  const rules = readRoleRules();
  const canAdminDelete = isAdminUser(req.currentUser) && rules.admin.canDeletePost !== false;
  if (post && (post.user_id === req.currentUser.id || canAdminDelete)) {
    if (post.image_key) {
      await deleteOptionalR2Key(post.image_key);
    }
    deleteForumPost(post.id);
  }
  res.redirect("/forum");
});

// ROUTE: Gambar Postingan Forum & Komentar (harus login untuk komentar)
app.get(/^\/forum-image\/(.+)$/, async (req, res) => {
  const key = req.params[0];
  if (!key || !key.startsWith("forum/")) {
    return res.status(404).send("Image not found");
  }
  try {
    const { Body } = await s3.send(
      new GetObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        Key: key,
      })
    );
    res.setHeader("Content-Type", mime.lookup(key) || "image/png");
    Body.pipe(res);
  } catch (_err) {
    res.status(404).send("Image not found");
  }
});

app.get(/^\/comment-image\/(.+)$/, async (req, res) => {
  if (!req.currentUser) {
    return res.status(403).send("Login required");
  }
  const key = req.params[0];
  if (!key || !key.startsWith("comments/")) {
    return res.status(404).send("Image not found");
  }
  try {
    const { Body } = await s3.send(
      new GetObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        Key: key,
      })
    );
    res.setHeader("Content-Type", mime.lookup(key) || "image/png");
    Body.pipe(res);
  } catch (_err) {
    res.status(404).send("Image not found");
  }
});

// ROUTE: Profil Kreator (Modern & Classic)
app.get("/profile", async (req, res) => {
  const targetUsername = (
    req.query.user ||
    req.currentUser?.username ||
    ""
  )
    .trim()
    .toLowerCase();

  if (!targetUsername) {
    return res.redirect("/login");
  }

  const profileUser = getUserByUsername(targetUsername);
  if (!profileUser) {
    if (isLegacyClient(req)) {
      return res.status(404).send(
        classicLayout({
          title: "Profil Tidak Ditemukan",
          user: req.currentUser,
          bodyHtml: `<div class="fb-bw-item">Pengguna tidak ditemukan. <a href="/">Beranda</a></div>`,
        })
      );
    }
    return res.status(404).send(
      renderModernAuthPage({
        title: "Profil Tidak Ditemukan",
        heading: "Profil Tidak Ditemukan",
        subtext: `Pengguna "@${targetUsername}" tidak terdaftar.`,
        formHtml: `<a href="/" class="btn-solid">Kembali ke Beranda</a>`,
        footerLinkHtml: `<a href="/forum">Lihat Forum Komunitas</a>`,
      })
    );
  }

  const isAdmin = isAdminUser(req.currentUser);
  const rawGames = getGamesByUserId(profileUser.id, { includeHidden: isAdmin }).map(normalizeGame);
  const isOwn = req.currentUser && req.currentUser.id === profileUser.id;
  const userGames = await Promise.all(
    rawGames.map(async (g) => ({
      ...g,
      jarMissing: isOwn ? await isJarMissingInR2(g.key) : false,
    }))
  );
  const userPosts = getPostsByUserId(profileUser.id, { includeHidden: isAdmin });

  if (isLegacyClient(req)) {
    return res.send(
      renderClassicProfileFb(profileUser, userGames, userPosts, req.currentUser)
    );
  }

  return res.send(
    renderModernProfilePage(profileUser, userGames, userPosts, req.currentUser)
  );
});

// ROUTE: API Daftar Game (JSON)
app.get("/gamelist", (req, res) => {
  res.json(getAllGames({ includeHidden: isAdminUser(req.currentUser) }).map(normalizeGame));
});

// ROUTE: Daftar Game Teks (untuk MIDlet J2ME)
app.get("/gamelist.txt", (_req, res) => {
  const games = getAllGames({ includeHidden: false }).map(normalizeGame);

  const lines = games.map((game) => {
    const name = game.name;
    const url = "http://java.repp.my.id/download/" + game.id;
    const size = game.size;
    const screen = game.screen;
    const desc = (game.description || "")
      .replace(/\n/g, " ")
      .replace(/\|/g, "-");
    const cover = "http://java.repp.my.id" + game.cover;
    const icon = "http://java.repp.my.id/icon/" + game.icon;

    return `${name}|${url}|${size}|${screen}|${desc}|${cover}|${icon}`;
  });

  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.send(lines.join("\n") + "\n");
});

// ROUTE: Download file .jar
app.get("/download/:id", async (req, res) => {
  const game = normalizeGame(getGameById(req.params.id, { includeHidden: true }));
  if (!game || !game.key) {
    return res.status(404).json({ error: "Game not found" });
  }

  try {
    const updated = normalizeGame(incrementGameDownload(game.id));
    const cmd = new GetObjectCommand({
      Bucket: process.env.R2_BUCKET_NAME,
      Key: game.key,
    });
    const data = await s3.send(cmd);

    const originalFilename = path.basename(game.key);
    const contentLength = data.ContentLength || (updated && updated.size) || game.size;

    res.setHeader("Content-Type", "application/java-archive");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${originalFilename}"`
    );
    res.setHeader("Cache-Control", "no-cache");
    if (contentLength) {
      res.setHeader("Content-Length", contentLength);
    }

    data.Body.pipe(res);
  } catch (err) {
    console.error("Download error:", err);
    res.status(500).json({ error: "Gagal mengunduh file" });
  }
});

// ROUTE: Ambil Gambar Cover
app.get("/image/:filename", async (req, res) => {
  const { filename } = req.params;
  const key = `covers/${filename}`;

  try {
    const command = new GetObjectCommand({
      Bucket: process.env.R2_BUCKET_NAME,
      Key: key,
    });

    const data = await s3.send(command);
    res.setHeader(
      "Content-Type",
      mime.lookup(filename) || "application/octet-stream"
    );
    data.Body.pipe(res);
  } catch (err) {
    console.error("❌ Image error:", err);
    res.status(404).send("Image not found");
  }
});

// ROUTE: Get Screenshot
app.get(/^\/screenshot\/(.+)$/, async (req, res) => {
  const key = req.params[0];
  const filename = path.basename(key);

  try {
    const { Body } = await s3.send(
      new GetObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        Key: key,
      })
    );

    res.setHeader("Content-Type", mime.lookup(filename) || "image/png");
    Body.pipe(res);
  } catch (err) {
    console.error("Screenshot fetch error:", err);
    res.status(404).send("Screenshot not found");
  }
});

// ROUTE: List Screenshot API
app.get("/screenshots-list/:folder", async (req, res) => {
  const folder = req.params.folder;
  const prefix = `screenshots/${folder}/`;

  try {
    const command = new ListObjectsV2Command({
      Bucket: process.env.R2_BUCKET_NAME,
      Prefix: prefix,
    });

    const result = await s3.send(command);
    const screenshots = (result.Contents || [])
      .map((obj) => obj.Key)
      .filter((key) => /\.(png|jpg|jpeg|gif)$/i.test(key));

    res.json(screenshots);
  } catch (err) {
    console.error("❌ Error saat mengambil daftar screenshot:", err);
    res.status(500).json({ error: "Gagal mengambil daftar screenshot" });
  }
});

// ROUTE: Download counter increment
app.post("/api/increment-download/:id", (req, res) => {
  const game = incrementGameDownload(req.params.id);
  if (game) {
    res.json({ success: true, downloads: game.downloads });
  } else {
    res.status(404).json({ error: "Game not found" });
  }
});

// ROUTE: Get Icon
app.get("/icon/:filename", async (req, res) => {
  const { filename } = req.params;
  const key = `icons/${filename}`;

  try {
    const command = new GetObjectCommand({
      Bucket: process.env.R2_BUCKET_NAME,
      Key: key,
    });

    const data = await s3.send(command);
    res.setHeader(
      "Content-Type",
      mime.lookup(filename) || "image/png"
    );
    data.Body.pipe(res);
  } catch (err) {
    console.error("❌ Icon error:", err);
    res.status(404).send("Icon not found");
  }
});

// --------------------------------------------------------------------------------------------------
// API ENDPOINTS DASHBOARD ADMIN
// --------------------------------------------------------------------------------------------------

app.get("/api/admin-status", (req, res) => {
  const password = req.query.password;
  if (!password) {
    return res
      .status(400)
      .json({ status: "no-password", message: "Password tidak diberikan" });
  }
  if (password !== ADMIN_PASSWORD) {
    return res
      .status(401)
      .json({ status: "wrong-password", message: "Password salah" });
  }
  res.json({ status: "ok", message: "Terhubung sebagai admin" });
});

app.get("/api/dashboard", (req, res) => {
  const password = req.query.password;
  if (!password) return res.status(400).json({ error: "Password wajib diisi" });
  if (password !== ADMIN_PASSWORD)
    return res.status(401).json({ error: "Password salah" });
  res.json({ success: true, message: "Password benar, akses diberikan" });
});

app.get("/api/check-password", (req, res) => {
  const pwd = req.query.password;
  if (pwd === ADMIN_PASSWORD) {
    res.json({ success: true });
  } else {
    res.status(401).json({ error: "Password salah" });
  }
});

app.post("/api/request-reset", (req, res) => {
  console.log(
    `[RESET PWD] Permintaan reset diterima untuk email: ${req.body.email || "tanpa email"}`
  );
  res.json({
    success: true,
    message:
      "Instruksi reset password telah dikirimkan. Karena ini adalah sistem file sederhana, Anda harus meresetnya secara manual di config.env.",
  });
});

// --------------------------------------------------------------------------------------------------

app.use((_req, res) => {
  res.status(404).send(`
    <!DOCTYPE html>
    <html lang="id">
    <head>
      <meta charset="UTF-8" />
      <title>404 - Tidak Ditemukan</title>
      <style>
        body {
          background-color: black;
          color: white;
          font-family: monospace;
          display: flex;
          flex-direction: column;
          justify-content: center;
          align-items: center;
          height: 100vh;
          margin: 0;
        }
        h1 {
          font-size: 2em;
          margin-bottom: 0.5em;
          color: #fff;
        }
        .flicker {
          font-size: 8rem;
          color: #666;
          animation: flickerAnim 2s infinite;
          text-shadow: 0 0 5px #f00, 0 0 10px #f00;
        }
        @keyframes flickerAnim {
          0%, 19%, 21%, 23%, 25%, 54%, 56%, 100% {
            color: #f00;
            opacity: 1;
            text-shadow: 0 0 5px #f00, 0 0 10px #f00;
          }
          20%, 22%, 24%, 55% {
            color: #333;
            opacity: 0.4;
            text-shadow: none;
          }
        }
      </style>
    </head>
    <body>
      <h1>Tidak ada apapun</h1>
      <div class="flicker">404</div>
    </body>
    </html>
  `);
});

app.listen(PORT, () =>
  console.log(`✅ Server berjalan di http://localhost:${PORT}`)
);