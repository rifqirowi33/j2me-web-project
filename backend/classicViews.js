export function escapeHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function formatSizeKb(bytes) {
  if (!bytes) return "N/A";
  const kb = bytes / 1024;
  return kb >= 1024 ? `${(kb / 1024).toFixed(2)} MB` : `${kb.toFixed(1)} KB`;
}

export function classicLayout({ title, user, bodyHtml, footerExtra = "" }) {
  const userNav = user
    ? `Akun: <a href="/profile?user=${encodeURIComponent(user.username)}"><b>${escapeHtml(user.display_name)}</b></a> | <a href="/logout">Logout</a>`
    : `<a href="/login"><b>Login</b></a> | <a href="/register"><b>Register</b></a>`;

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(title)} - JAVA.REPP.MY.ID</title>
  <style>
    body {
      background-color: #000000;
      color: #ffffff;
      font-family: Tahoma, Arial, Helvetica, sans-serif;
      font-size: 13px;
      line-height: 1.35;
      margin: 0;
      padding: 0;
    }
    a { color: #ffffff; text-decoration: underline; }
    .fb-bw-top {
      background-color: #000000;
      color: #ffffff;
      padding: 6px 8px;
      font-weight: bold;
      font-size: 14px;
      border-bottom: 1px solid #ffffff;
    }
    .fb-bw-nav {
      background-color: #000000;
      color: #ffffff;
      padding: 5px 8px;
      font-size: 12px;
      border-bottom: 1px dashed #999999;
    }
    .fb-bw-acct {
      background-color: #000000;
      color: #ffffff;
      padding: 5px 8px;
      font-size: 12px;
      border-bottom: 1px solid #ffffff;
    }
    .fb-bw-notice {
      background-color: #000000;
      color: #ffffff;
      padding: 6px 8px;
      font-size: 12px;
      border-bottom: 1px dashed #999999;
    }
    .fb-bw-item {
      background-color: #000000;
      color: #ffffff;
      padding: 7px 8px;
      border-bottom: 1px dotted #666666;
    }
    .fb-bw-btn {
      display: inline-block;
      background-color: #ffffff;
      color: #000000;
      padding: 3px 8px;
      font-size: 12px;
      font-weight: bold;
      text-decoration: none;
      border: 1px solid #ffffff;
    }
    .fb-bw-meta {
      color: #cccccc;
      font-size: 11px;
    }
    .fb-bw-foot {
      background-color: #000000;
      color: #cccccc;
      padding: 8px;
      font-size: 11px;
      border-top: 1px solid #ffffff;
    }
    input, textarea, select {
      background-color: #000000;
      color: #ffffff;
      border: 1px solid #ffffff;
      font-family: Tahoma, Arial, Helvetica, sans-serif;
      font-size: 12px;
    }
  </style>
</head>
<body bgcolor="#000000" text="#ffffff" link="#ffffff" vlink="#cccccc">
  <div class="fb-bw-top">java.repp.my.id</div>
  <div class="fb-bw-nav">
    <a href="/">Beranda</a> &bull;
    <a href="/forum">Forum</a> &bull;
    <a href="/upload">Upload .JAR</a> &bull;
    <a href="/profile">Profil</a>
  </div>
  <div class="fb-bw-acct">${userNav}</div>
  ${bodyHtml}
  <div class="fb-bw-foot">
    ${footerExtra ? `${footerExtra}<br>` : ""}
    <span>Mode Classic HP Jadul / Opera Mini</span> &bull;
    <a href="?mode=modern">Versi Modern</a>
  </div>
</body>
</html>`;
}

export function renderClassicHomeFb(games, user) {
  const listHtml = games.length
    ? games.map((g) => `
        <div class="fb-bw-item">
          <img src="/icon/${escapeHtml(g.icon || "default.png")}" width="18" height="18" alt="">
          <a href="/game?id=${encodeURIComponent(g.id)}"><b>${escapeHtml(g.name)}</b></a><br>
          <span class="fb-bw-meta">
            ${escapeHtml(g.screen || "-")} &bull; ${formatSizeKb(g.size)} &bull; v${escapeHtml(g.version || "1.0")} &bull; ${g.downloads || 0}x unduh
            ${g.uploader_username ? ` &bull; oleh <a href="/profile?user=${encodeURIComponent(g.uploader_username)}">${escapeHtml(g.uploader_name || g.uploader_username)}</a>` : ""}
          </span>
        </div>
      `).join("")
    : `<div class="fb-bw-item">Belum ada game terdaftar.</div>`;

  const bodyHtml = `
    <div class="fb-bw-notice">
      <b>Katalog Game Java (.jar)</b> &mdash; Klik judul untuk lihat detail &amp; unduh.
    </div>
    ${listHtml}
  `;

  return classicLayout({ title: "Beranda", user, bodyHtml });
}

export function renderClassicGameDetailFb(game, screenshotList, user) {
  const sizeKb = formatSizeKb(game.size);
  const canEdit = user && game.owner_id === user.id;

  const shotsHtml = screenshotList.length
    ? screenshotList.map((src) => `<p><img src="${escapeHtml(src)}" width="120" alt="ss"></p>`).join("")
    : `<div class="fb-bw-meta"><i>Tidak ada screenshot.</i></div>`;

  const bodyHtml = `
    <div class="fb-bw-item">
      <div style="font-size:14px;font-weight:bold;margin-bottom:6px;">${escapeHtml(game.name)}</div>
      <p><img src="${escapeHtml(game.cover)}" width="120" alt="cover"></p>
      <p>
        <b>Versi:</b> v${escapeHtml(game.version || "1.0")}<br>
        <b>Layar:</b> ${escapeHtml(game.screen || "-")}<br>
        <b>Tahun:</b> ${escapeHtml(String(game.year || "-"))}<br>
        <b>Mod/Translasi:</b> ${escapeHtml(game.mod_info || "-")}<br>
        <b>Vendor:</b> ${escapeHtml(game.vendor || "-")}<br>
        <b>Diunduh:</b> ${game.downloads || 0}x
        ${game.uploader_username ? `<br><b>Kreator:</b> <a href="/profile?user=${encodeURIComponent(game.uploader_username)}">${escapeHtml(game.uploader_name || game.uploader_username)}</a>` : ""}
      </p>
      <p>${escapeHtml(game.description || "")}</p>
      ${game.changelog ? `<div style="border:1px dashed #ffffff;padding:6px;margin-bottom:8px;"><b>Catatan Update:</b><br>${escapeHtml(game.changelog)}</div>` : ""}
      <p>
        <a class="fb-bw-btn" href="/download/${encodeURIComponent(game.id)}">Unduh .JAR (${sizeKb})</a>
        ${canEdit ? ` &nbsp; <a href="/edit-game?id=${encodeURIComponent(game.id)}">[Edit / Update]</a>` : ""}
      </p>
    </div>
    <div class="fb-bw-item">
      <b>Screenshot</b>
      ${shotsHtml}
    </div>
  `;

  return classicLayout({
    title: game.name,
    user,
    bodyHtml,
    footerExtra: `<a href="/">&#8592; Kembali ke Katalog</a>`,
  });
}

export function renderClassicForumFb(posts, games, user) {
  const gameOptions = games.map((g) => `<option value="${escapeHtml(g.id)}">${escapeHtml(g.name)}</option>`).join("");

  const formHtml = user
    ? `
      <div class="fb-bw-notice">
        <form method="POST" action="/forum/post">
          <div><b>Buat Postingan / Info Update</b></div>
          <div style="margin-top:4px;">
            <select name="post_type">
              <option value="release">Rilis / Translasi</option>
              <option value="update">Update Versi</option>
              <option value="diskusi">Diskusi J2ME</option>
            </select>
            <select name="game_id">
              <option value="">-- Terkait Game (Opsional) --</option>
              ${gameOptions}
            </select>
          </div>
          <div style="margin-top:4px;">
            <input type="text" name="title" placeholder="Judul postingan..." style="width:95%;" required>
          </div>
          <div style="margin-top:4px;">
            <textarea name="body" rows="3" placeholder="Tulis info mod, changelog, atau diskusi..." style="width:95%;" required></textarea>
          </div>
          <div style="margin-top:6px;">
            <button type="submit" class="fb-bw-btn">Kirim</button>
          </div>
        </form>
      </div>
    `
    : `
      <div class="fb-bw-notice">
        Silakan <a href="/login"><b>Login</b></a> atau <a href="/register"><b>Register</b></a> untuk memposting rilis game, update, atau diskusi.
      </div>
    `;

  const feedHtml = posts.length
    ? posts.map((p) => `
        <div class="fb-bw-item">
          <div>
            <a href="/profile?user=${encodeURIComponent(p.username)}"><b>${escapeHtml(p.display_name)}</b></a>
            <span class="fb-bw-meta">[${escapeHtml(p.post_type)}]</span>
            ${p.game_id ? ` &rarr; <a href="/game?id=${encodeURIComponent(p.game_id)}">${escapeHtml(p.game_name || p.game_id)}</a>` : ""}
          </div>
          <div style="margin-top:3px;"><b>${escapeHtml(p.title)}</b></div>
          <div style="margin-top:2px;">${escapeHtml(p.body)}</div>
          <div class="fb-bw-meta" style="margin-top:4px;">${escapeHtml(p.created_at.slice(0, 16).replace("T", " "))}</div>
        </div>
      `).join("")
    : `<div class="fb-bw-item">Belum ada postingan di forum.</div>`;

  return classicLayout({
    title: "Forum Komunitas",
    user,
    bodyHtml: formHtml + feedHtml,
  });
}

export function renderClassicProfileFb(profileUser, userGames, userPosts, currentUser) {
  const isOwn = currentUser && currentUser.id === profileUser.id;

  const gamesHtml = userGames.length
    ? userGames.map((g) => `
        <div style="padding:4px 0;border-bottom:1px dotted #666666;">
          <a href="/game?id=${encodeURIComponent(g.id)}"><b>${escapeHtml(g.name)}</b></a>
          <span class="fb-bw-meta">(v${escapeHtml(g.version || "1.0")} &bull; ${formatSizeKb(g.size)})</span>
          ${isOwn ? ` &bull; <a href="/edit-game?id=${encodeURIComponent(g.id)}">Edit</a>` : ""}
        </div>
      `).join("")
    : `<div class="fb-bw-meta">Belum mengunggah game.</div>`;

  const postsHtml = userPosts.length
    ? userPosts.map((p) => `
        <div style="padding:4px 0;border-bottom:1px dotted #666666;">
          <b>${escapeHtml(p.title)}</b> <span class="fb-bw-meta">[${escapeHtml(p.post_type)}]</span>
          <div>${escapeHtml(p.body)}</div>
        </div>
      `).join("")
    : `<div class="fb-bw-meta">Belum ada postingan.</div>`;

  const bodyHtml = `
    <div class="fb-bw-item">
      <div style="font-size:15px;font-weight:bold;">${escapeHtml(profileUser.display_name)}</div>
      <div class="fb-bw-meta">@${escapeHtml(profileUser.username)} &bull; Bergabung ${escapeHtml(profileUser.created_at.slice(0, 10))}</div>
      <p>${escapeHtml(profileUser.bio || "Kreator / Pelestari Game J2ME.")}</p>
      ${isOwn ? `<p><a class="fb-bw-btn" href="/upload">+ Upload Game .JAR</a></p>` : ""}
    </div>
    <div class="fb-bw-item">
      <b>Game yang Diunggah (${userGames.length})</b>
      <div style="margin-top:4px;">${gamesHtml}</div>
    </div>
    <div class="fb-bw-item">
      <b>Aktivitas Forum (${userPosts.length})</b>
      <div style="margin-top:4px;">${postsHtml}</div>
    </div>
  `;

  return classicLayout({
    title: `Profil ${profileUser.display_name}`,
    user: currentUser,
    bodyHtml,
  });
}

export function renderClassicUploadForm(user, errorMsg = "") {
  const errHtml = errorMsg
    ? `<div class="fb-bw-notice"><b>Error:</b> ${escapeHtml(errorMsg)}</div>`
    : "";

  const bodyHtml = `
    ${errHtml}
    <div class="fb-bw-item">
      <b>Upload Game J2ME (.jar) Baru</b>
      <form method="POST" action="/upload" enctype="multipart/form-data" style="margin-top:6px;">
        <div>ID Game (huruf/angka/strip, misal: <i>monster-hunter-v2</i>):<br>
          <input type="text" name="id" style="width:95%;" required>
        </div>
        <div style="margin-top:6px;">Nama Game:<br>
          <input type="text" name="name" style="width:95%;" required>
        </div>
        <div style="margin-top:6px;">File Game (.jar) [Wajib]:<br>
          <input type="file" name="jar_file" accept=".jar,application/java-archive" required>
        </div>
        <div style="margin-top:6px;">Versi (contoh: 1.0):<br>
          <input type="text" name="version" value="1.0" style="width:95%;">
        </div>
        <div style="margin-top:6px;">Resolusi Layar (contoh: 240×320):<br>
          <input type="text" name="screen" value="240×320" style="width:95%;">
        </div>
        <div style="margin-top:6px;">Tahun Rilis/Mod:<br>
          <input type="number" name="year" value="2026" style="width:95%;">
        </div>
        <div style="margin-top:6px;">Info Mod / Translasi:<br>
          <input type="text" name="mod_info" placeholder="Bahasa Indonesia 100%" style="width:95%;">
        </div>
        <div style="margin-top:6px;">Vendor:<br>
          <input type="text" name="vendor" style="width:95%;">
        </div>
        <div style="margin-top:6px;">File Cover (opsional, png/jpg/gif):<br>
          <input type="file" name="cover_file" accept="image/*">
        </div>
        <div style="margin-top:6px;">File Icon (opsional, png/jpg/gif):<br>
          <input type="file" name="icon_file" accept="image/*">
        </div>
        <div style="margin-top:6px;">Deskripsi:<br>
          <textarea name="description" rows="3" style="width:95%;" required></textarea>
        </div>
        <div style="margin-top:8px;">
          <button type="submit" class="fb-bw-btn">Upload &amp; Publikasikan</button>
        </div>
      </form>
    </div>
  `;

  return classicLayout({ title: "Upload Game .JAR", user, bodyHtml });
}

export function renderClassicEditForm(game, user, errorMsg = "") {
  const errHtml = errorMsg
    ? `<div class="fb-bw-notice"><b>Error:</b> ${escapeHtml(errorMsg)}</div>`
    : "";

  const bodyHtml = `
    ${errHtml}
    <div class="fb-bw-item">
      <b>Edit / Update Game: ${escapeHtml(game.name)}</b>
      <form method="POST" action="/edit-game?id=${encodeURIComponent(game.id)}" enctype="multipart/form-data" style="margin-top:6px;">
        <div>Nama Game:<br>
          <input type="text" name="name" value="${escapeHtml(game.name)}" style="width:95%;" required>
        </div>
        <div style="margin-top:6px;">Versi Baru:<br>
          <input type="text" name="version" value="${escapeHtml(game.version || "1.0")}" style="width:95%;">
        </div>
        <div style="margin-top:6px;">Resolusi Layar:<br>
          <input type="text" name="screen" value="${escapeHtml(game.screen || "")}" style="width:95%;">
        </div>
        <div style="margin-top:6px;">Info Mod / Translasi:<br>
          <input type="text" name="mod_info" value="${escapeHtml(game.mod_info || "")}" style="width:95%;">
        </div>
        <div style="margin-top:6px;">Vendor:<br>
          <input type="text" name="vendor" value="${escapeHtml(game.vendor || "")}" style="width:95%;">
        </div>
        <div style="margin-top:6px;">Ganti File .JAR (opsional jika update binary):<br>
          <input type="file" name="jar_file" accept=".jar,application/java-archive">
          <div class="fb-bw-meta">File saat ini: ${escapeHtml(game.r2_key || "-")} (${formatSizeKb(game.size)})</div>
        </div>
        <div style="margin-top:6px;">Deskripsi:<br>
          <textarea name="description" rows="3" style="width:95%;" required>${escapeHtml(game.description || "")}</textarea>
        </div>
        <div style="margin-top:6px;">Catatan Update / Changelog (akan diposting ke Forum):<br>
          <textarea name="changelog" rows="2" placeholder="Contoh: Perbaikan teks dialog bab 2 & optimasi layar 240x320" style="width:95%;"></textarea>
        </div>
        <div style="margin-top:8px;">
          <button type="submit" class="fb-bw-btn">Simpan Perubahan</button>
        </div>
      </form>
    </div>
  `;

  return classicLayout({
    title: `Edit ${game.name}`,
    user,
    bodyHtml,
    footerExtra: `<a href="/game?id=${encodeURIComponent(game.id)}">&#8592; Kembali ke Detail Game</a>`,
  });
}