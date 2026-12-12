// backend/legacy.js

const LEGACY_UA_PATTERNS = [
  "nokia",
  "symbian",
  "series40",
  "s40",
  "s60",
  "j2me",
  "midp",
  "cldc",
  "opera mini",
  "ucweb",
  "uc browser",
  "samsungbrowser/1",
  "mot-",
  "motorola",
  "sonyericsson",
  "siemens",
  "alcatel",
  "lg-",
  "blackberry",
  "netfront",
  "polaris",
  "obigo",
  "teleca"
];

/**
 * Mengecek apakah request berasal dari perangkat jadul / Opera Mini / browser lawas.
 * Mengembalikan true jika perangkat jadul, false jika browser modern.
 */
export function isLegacyClient(req) {
  // Izinkan paksa mode lewat query string untuk pengujian atau perpindahan manual
  const forcedMode = (req.query?.mode || "").toString().toLowerCase();
  if (forcedMode === "classic" || forcedMode === "legacy") return true;
  if (forcedMode === "modern") return false;

  const ua = (req.headers["user-agent"] || "").toLowerCase();
  const operaPhoneUa = (req.headers["x-operamini-phone-ua"] || "").toLowerCase();
  const wapProfile = (req.headers["x-wap-profile"] || "").toLowerCase();

  const combined = `${ua} ${operaPhoneUa}`;

  // Jika ada header khas Opera Mini / WAP profile, hampir pasti klien jadul / mobile lawas
  if (ua.includes("opera mini") || operaPhoneUa.length > 0 || wapProfile.length > 0) {
    return true;
  }

  return LEGACY_UA_PATTERNS.some((pattern) => combined.includes(pattern));
}