// Synchronisation native Google Drive (sans installer Google Drive Desktop).
// L'app garde ses donnees en local (userData) et cette couche les pousse/tire
// vers le dossier prive "appDataFolder" du Drive de l'utilisateur via l'API REST.
//
// - Authentification : OAuth 2.0 PKCE, flux "application de bureau" (loopback).
//   Aucun secret client a cacher. Un seul clic "Autoriser" par PC.
// - Portee : scope `drive.appdata` uniquement -> l'app ne voit qu'un dossier
//   cache qui lui est propre, jamais le reste du Drive. (+ openid/email pour
//   afficher le compte connecte.)
// - Le refresh token est chiffre via safeStorage (DPAPI sous Windows) et garde
//   en local, jamais synchronise.
//
// Aucune dependance externe : on utilise fetch natif (Node 20 / Electron 33).
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const zlib = require("node:zlib");
const { app, safeStorage, shell } = require("electron");
const claudeSync = require("./claudeSync");

const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";
const DRIVE_FILES = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const SCOPES = ["https://www.googleapis.com/auth/drive.appdata", "openid", "email"];

// Prefixe des transcriptions (un fichier par session, dans history/).
const TRANSCRIPT_PREFIX = "htx__";

// --- Reglages locaux (machine-local, jamais synchronise) -------------------

function settingsPath() {
  return path.join(app.getPath("userData"), "gdrive.json");
}

function loadSettings() {
  try {
    return JSON.parse(fs.readFileSync(settingsPath(), "utf8")) || {};
  } catch {
    return {};
  }
}

function saveSettings(patch) {
  const current = loadSettings();
  const next = { ...current, ...patch };
  try {
    fs.writeFileSync(settingsPath(), JSON.stringify(next, null, 2), "utf8");
  } catch {}
  return next;
}

function encryptSecret(value) {
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return "enc:" + safeStorage.encryptString(String(value)).toString("base64");
    }
  } catch {}
  // Repli (chiffrement OS indisponible) : on stocke en clair, mieux que perdre.
  return "raw:" + String(value);
}

function decryptSecret(stored) {
  const text = String(stored || "");
  if (text.startsWith("enc:")) {
    try {
      return safeStorage.decryptString(Buffer.from(text.slice(4), "base64"));
    } catch {
      return "";
    }
  }
  if (text.startsWith("raw:")) {
    return text.slice(4);
  }
  return "";
}

// --- Etat ------------------------------------------------------------------

// Identifiant OAuth de l'application, livre avec elle (build/google-oauth.json,
// copie dans les ressources du paquet) : l'utilisateur n'a rien a configurer.
// Pour un client « Application de bureau », Google considere le secret comme
// non confidentiel (il est forcement present dans l'application).
let bundledClient;
function getBundledClient() {
  if (bundledClient !== undefined) {
    return bundledClient;
  }
  bundledClient = null;
  const candidates = [
    path.join(process.resourcesPath || "", "google-oauth.json"),
    path.join(app.getAppPath(), "build", "google-oauth.json")
  ];
  for (const file of candidates) {
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      const client = data.installed || data;
      if (client.client_id) {
        bundledClient = { id: String(client.client_id), secret: String(client.client_secret || "") };
        break;
      }
    } catch {}
  }
  return bundledClient;
}

// Identifiant saisi a la main (anciennes versions) prioritaire s'il existe deja,
// pour ne pas casser une connexion faite avec : le refresh token y est lie.
function getClientId() {
  return String(loadSettings().clientId || "").trim() || getBundledClient()?.id || "";
}

function getClientSecret() {
  if (String(loadSettings().clientId || "").trim()) {
    return decryptSecret(loadSettings().clientSecret);
  }
  return getBundledClient()?.secret || "";
}

function getRefreshToken() {
  return decryptSecret(loadSettings().refreshToken);
}

function isConfigured() {
  return getClientId().length > 0;
}

function isConnected() {
  return isConfigured() && getRefreshToken().length > 0;
}

function getStatus() {
  const s = loadSettings();
  return {
    configured: isConfigured(),
    connected: isConnected(),
    // Identifiant livre avec l'application : connexion en un clic.
    builtIn: Boolean(getBundledClient()),
    clientId: String(s.clientId || ""),
    clientSecret: s.clientId ? getClientSecret() : "",
    email: String(s.email || ""),
    lastSync: Number(s.lastSync || 0)
  };
}

function setCredentials(clientId, clientSecret) {
  const id = String(clientId || "").trim();
  const secret = String(clientSecret || "").trim();
  saveSettings({ clientId: id, clientSecret: secret ? encryptSecret(secret) : "" });
  return getStatus();
}

// --- OAuth PKCE ------------------------------------------------------------

function base64url(buffer) {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeIdTokenEmail(idToken) {
  try {
    const payload = String(idToken || "").split(".")[1];
    if (!payload) {
      return "";
    }
    const json = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
    return String(json.email || "");
  } catch {
    return "";
  }
}

// Lance le flux d'autorisation : ouvre le navigateur, ecoute le retour loopback,
// echange le code contre les tokens et persiste le refresh token chiffre.
function connect() {
  return new Promise((resolve) => {
    const clientId = getClientId();
    if (!clientId) {
      resolve({ ok: false, error: "Identifiant client Google manquant." });
      return;
    }

    const verifier = base64url(crypto.randomBytes(32));
    const challenge = base64url(crypto.createHash("sha256").update(verifier).digest());
    const expectedState = base64url(crypto.randomBytes(16));
    let settled = false;

    const server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url, "http://127.0.0.1");
        if (url.pathname !== "/") {
          res.writeHead(404).end();
          return;
        }
        const code = url.searchParams.get("code");
        const state = url.searchParams.get("state");
        const error = url.searchParams.get("error");

        const reply = (message) => {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>IA CLI Launcher</title>
<style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}div{text-align:center}</style>
</head><body><div><h2>${message}</h2><p>Vous pouvez fermer cet onglet et revenir à l'application.</p></div></body></html>`);
        };

        if (error) {
          reply("Autorisation refusée ❌");
          finish({ ok: false, error: `Google a renvoyé : ${error}` });
          return;
        }
        if (!code || state !== expectedState) {
          reply("Réponse invalide ❌");
          finish({ ok: false, error: "Réponse d'autorisation invalide." });
          return;
        }

        const redirectUri = `http://127.0.0.1:${server.address().port}`;
        const tokenRes = await fetch(TOKEN_ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: clientId,
            client_secret: getClientSecret(),
            code,
            code_verifier: verifier,
            grant_type: "authorization_code",
            redirect_uri: redirectUri
          })
        });
        const data = await tokenRes.json();
        if (!tokenRes.ok || !data.refresh_token) {
          reply("Échec de la connexion ❌");
          finish({
            ok: false,
            error: data.error_description || data.error || "Aucun refresh token reçu (réessayez avec un compte non déjà autorisé)."
          });
          return;
        }
        const email = decodeIdTokenEmail(data.id_token);
        saveSettings({ refreshToken: encryptSecret(data.refresh_token), email });
        cachedAccessToken = { token: data.access_token, expiresAt: Date.now() + (Number(data.expires_in || 3600) - 60) * 1000 };
        reply("Connexion réussie ✅");
        finish({ ok: true, email });
      } catch (err) {
        finish({ ok: false, error: String(err?.message || err) });
      }
    });

    function finish(result) {
      if (settled) {
        return;
      }
      settled = true;
      try {
        server.close();
      } catch {}
      resolve(result);
    }

    server.on("error", (err) => finish({ ok: false, error: String(err?.message || err) }));
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      const authUrl = `${AUTH_ENDPOINT}?${new URLSearchParams({
        client_id: clientId,
        redirect_uri: `http://127.0.0.1:${port}`,
        response_type: "code",
        scope: SCOPES.join(" "),
        code_challenge: challenge,
        code_challenge_method: "S256",
        access_type: "offline",
        prompt: "consent",
        state: expectedState
      })}`;
      shell.openExternal(authUrl);
    });

    // Securite : abandonne au bout de 5 minutes si l'utilisateur ne valide pas.
    setTimeout(() => finish({ ok: false, error: "Délai d'autorisation dépassé." }), 5 * 60 * 1000);
  });
}

async function disconnect() {
  const token = getRefreshToken();
  if (token) {
    try {
      await fetch(REVOKE_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token })
      });
    } catch {}
  }
  cachedAccessToken = null;
  saveSettings({ refreshToken: "", email: "" });
  return { ok: true };
}

// --- Acces aux tokens ------------------------------------------------------

let cachedAccessToken = null;

async function getAccessToken() {
  if (cachedAccessToken && cachedAccessToken.expiresAt > Date.now()) {
    return cachedAccessToken.token;
  }
  const clientId = getClientId();
  const refreshToken = getRefreshToken();
  if (!clientId || !refreshToken) {
    throw new Error("Google Drive non connecté.");
  }
  const res = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: getClientSecret(),
      refresh_token: refreshToken,
      grant_type: "refresh_token"
    })
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    // Refresh token revoque/expire : on force une reconnexion.
    if (data.error === "invalid_grant") {
      saveSettings({ refreshToken: "", email: "" });
    }
    throw new Error(data.error_description || data.error || "Échec du rafraîchissement du token.");
  }
  cachedAccessToken = { token: data.access_token, expiresAt: Date.now() + (Number(data.expires_in || 3600) - 60) * 1000 };
  return cachedAccessToken.token;
}

// --- API Drive (appDataFolder) ---------------------------------------------

// Liste complete (pagination : il peut y avoir des milliers de fichiers).
async function driveListAppData() {
  const files = [];
  let pageToken = "";
  do {
    const token = await getAccessToken();
    const params = new URLSearchParams({
      spaces: "appDataFolder",
      fields: "nextPageToken,files(id,name,modifiedTime,size)",
      pageSize: "1000"
    });
    if (pageToken) {
      params.set("pageToken", pageToken);
    }
    const res = await fetch(`${DRIVE_FILES}?${params}`, { headers: { Authorization: `Bearer ${token}` } });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data?.error?.message || "Listing Drive impossible.");
    }
    files.push(...(Array.isArray(data.files) ? data.files : []));
    pageToken = data.nextPageToken || "";
  } while (pageToken);
  return files;
}

async function driveDownload(fileId) {
  const token = await getAccessToken();
  const res = await fetch(`${DRIVE_FILES}/${fileId}?alt=media`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!res.ok) {
    throw new Error("Téléchargement Drive impossible.");
  }
  return Buffer.from(await res.arrayBuffer());
}

// Envoi d'un fichier (creation si fileId vide, sinon remplacement du contenu).
// Petit fichier : une requete « multipart ». Gros fichier (> 4 Mo) : envoi
// « resumable » (la limite du multipart est de 5 Mo).
const MULTIPART_MAX = 4 * 1024 * 1024;

async function driveUpload({ fileId = "", name, buffer }) {
  const token = await getAccessToken();
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer), "utf8");
  const target = fileId ? `${DRIVE_UPLOAD}/${fileId}` : DRIVE_UPLOAD;
  const method = fileId ? "PATCH" : "POST";
  const metadata = fileId ? {} : { name, parents: ["appDataFolder"] };

  if (data.length <= MULTIPART_MAX) {
    const boundary = "ialauncher" + crypto.randomBytes(8).toString("hex");
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
        `--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`, "utf8"),
      data,
      Buffer.from(`\r\n--${boundary}--`, "utf8")
    ]);
    const res = await fetch(`${target}?uploadType=multipart&fields=id,modifiedTime`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": `multipart/related; boundary=${boundary}` },
      body
    });
    const json = await res.json();
    if (!res.ok) {
      throw new Error(json?.error?.message || "Envoi Drive impossible.");
    }
    return json;
  }

  const start = await fetch(`${target}?uploadType=resumable&fields=id,modifiedTime`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Type": "application/octet-stream",
      "X-Upload-Content-Length": String(data.length)
    },
    body: JSON.stringify(metadata)
  });
  const session = start.headers.get("location");
  if (!start.ok || !session) {
    throw new Error("Envoi Drive impossible (session).");
  }
  const res = await fetch(session, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream", "Content-Length": String(data.length) },
    body: data
  });
  const json = await res.json();
  if (!res.ok) {
    throw new Error(json?.error?.message || "Envoi Drive impossible.");
  }
  return json;
}

// --- Synchronisation bidirectionnelle --------------------------------------
// Par fichier, le plus recent gagne (tolerance 2 s), sauf l'historique qui est
// fusionne entree par entree (deux PC ne s'effacent plus mutuellement).
// sessions.json (onglets ouverts sur CE PC) n'est plus synchronise.

const LAUNCHER_FILES = ["profiles.json", "history.json"];
const MAX_HISTORY = 500;

// Fichiers compresses sur le Drive (conversations : texte JSON tres repetitif).
function isCompressed(remoteName) {
  return claudeSync.isRemoteName(remoteName);
}

// Convertit un nom Drive en chemin local (et sert aussi a valider un nom connu).
function remoteToLocalPath(dataDir, remoteName) {
  if (LAUNCHER_FILES.includes(remoteName)) {
    return path.join(dataDir, remoteName);
  }
  if (remoteName.startsWith(TRANSCRIPT_PREFIX)) {
    const file = remoteName.slice(TRANSCRIPT_PREFIX.length);
    return /^[\w.-]+$/.test(file) ? path.join(dataDir, "history", file) : null;
  }
  return claudeSync.remoteToLocalPath(remoteName);
}

// Liste les fichiers locaux synchronisables avec leur mtime (ms).
function listLocalFiles(dataDir) {
  const out = new Map(); // remoteName -> { localPath, mtime }
  for (const name of LAUNCHER_FILES) {
    const p = path.join(dataDir, name);
    try {
      out.set(name, { localPath: p, mtime: fs.statSync(p).mtimeMs });
    } catch {}
  }
  const historyDir = path.join(dataDir, "history");
  try {
    for (const file of fs.readdirSync(historyDir)) {
      const p = path.join(historyDir, file);
      try {
        const stat = fs.statSync(p);
        if (stat.isFile()) {
          out.set(TRANSCRIPT_PREFIX + file, { localPath: p, mtime: stat.mtimeMs });
        }
      } catch {}
    }
  } catch {}
  for (const [name, info] of claudeSync.listCacheFiles()) {
    out.set(name, info);
  }
  return out;
}

// Aligne le mtime local sur celui du Drive pour eviter le ping-pong push/pull.
function touchLocal(localPath, isoTime) {
  try {
    const t = new Date(isoTime);
    fs.utimesSync(localPath, t, t);
  } catch {}
}

function readJsonArray(buffer) {
  try {
    const data = JSON.parse(Buffer.isBuffer(buffer) ? buffer.toString("utf8") : String(buffer));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

// Fusion de deux historiques : union par id ; pour un meme id, l'entree la plus
// avancee (terminee, ou la plus recente) l'emporte.
function mergeHistory(localEntries, remoteEntries) {
  const byId = new Map();
  const score = (entry) => Date.parse(entry?.endedAt || "") || Date.parse(entry?.startedAt || "") || 0;
  for (const entry of [...remoteEntries, ...localEntries]) {
    if (!entry?.id) {
      continue;
    }
    const current = byId.get(entry.id);
    if (!current || score(entry) >= score(current)) {
      byId.set(entry.id, { ...current, ...entry });
    }
  }
  return [...byId.values()]
    .sort((a, b) => (Date.parse(b.startedAt || "") || 0) - (Date.parse(a.startedAt || "") || 0))
    .slice(0, MAX_HISTORY);
}

function writeLocal(localPath, buffer, remoteName) {
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  fs.writeFileSync(localPath, isCompressed(remoteName) ? zlib.gunzipSync(buffer) : buffer);
}

function readForUpload(localPath, remoteName) {
  const data = fs.readFileSync(localPath);
  return isCompressed(remoteName) ? zlib.gzipSync(data) : data;
}

let syncing = false;

// Synchronise une fois dans les deux sens. `dataDir` = dossier de donnees local.
async function syncOnce(dataDir) {
  if (!isConnected()) {
    return { ok: false, error: "Google Drive non connecté." };
  }
  if (syncing) {
    return { ok: false, error: "Synchronisation déjà en cours." };
  }
  syncing = true;
  let pulled = 0;
  let pushed = 0;
  let pulledHistory = false;
  try {
    // Conversations Claude des projets du lanceur -> cache de synchro.
    claudeSync.collect();

    const remoteFiles = await driveListAppData();
    const remoteByName = new Map();
    for (const f of remoteFiles) {
      remoteByName.set(f.name, { id: f.id, mtime: Date.parse(f.modifiedTime) || 0 });
    }
    const localByName = listLocalFiles(dataDir);

    const allNames = new Set([...remoteByName.keys(), ...localByName.keys()]);
    for (const name of allNames) {
      const localPath = remoteToLocalPath(dataDir, name);
      // On ignore tout nom qu'on ne sait pas remapper vers un fichier local
      // (dont l'ancien sessions.json : les onglets ouverts sont propres au PC).
      if (!localPath) {
        continue;
      }
      const remote = remoteByName.get(name);
      const local = localByName.get(name);

      try {
        if (name === "history.json" && remote && local && Math.abs(remote.mtime - local.mtime) > 2000) {
          // Historique : fusion au lieu d'ecraser.
          const remoteEntries = readJsonArray(await driveDownload(remote.id));
          const localEntries = readJsonArray(fs.readFileSync(localPath));
          const merged = JSON.stringify(mergeHistory(localEntries, remoteEntries), null, 2);
          if (merged !== JSON.stringify(localEntries, null, 2)) {
            fs.writeFileSync(localPath, merged, "utf8");
            pulled += 1;
            pulledHistory = true;
          }
          const updated = merged !== JSON.stringify(remoteEntries, null, 2)
            ? await driveUpload({ fileId: remote.id, buffer: Buffer.from(merged, "utf8") })
            : null;
          if (updated) {
            pushed += 1;
          }
          touchLocal(localPath, updated?.modifiedTime || new Date(remote.mtime).toISOString());
        } else if (remote && (!local || remote.mtime > local.mtime + 2000)) {
          // Absent en local, ou plus recent sur le Drive -> on tire.
          writeLocal(localPath, await driveDownload(remote.id), name);
          touchLocal(localPath, new Date(remote.mtime).toISOString());
          pulled += 1;
          if (name === "history.json") {
            pulledHistory = true;
          }
        } else if (local && (!remote || local.mtime > remote.mtime + 2000)) {
          // Absent du Drive, ou plus recent en local -> on pousse.
          const result = await driveUpload({ fileId: remote?.id || "", name, buffer: readForUpload(local.localPath, name) });
          if (result?.modifiedTime) {
            touchLocal(local.localPath, result.modifiedTime);
          }
          pushed += 1;
        }
      } catch (err) {
        // Un fichier en echec n'arrete pas la synchro des autres.
        console.warn(`[gdrive] ${name} : ${err?.message || err}`);
      }
    }

    saveSettings({ lastSync: Date.now() });
    return { ok: true, pulled, pushed, pulledHistory, lastSync: Date.now() };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  } finally {
    syncing = false;
  }
}

module.exports = {
  getStatus,
  setCredentials,
  connect,
  disconnect,
  isConnected,
  syncOnce
};
