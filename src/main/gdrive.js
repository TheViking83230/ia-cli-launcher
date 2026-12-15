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
  // Un autre compte Google pourra etre connecte : l'etat de synchro ne vaut plus.
  try {
    fs.unlinkSync(syncStatePath());
  } catch {}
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
      fields: "nextPageToken,files(id,name,modifiedTime,size,md5Checksum)",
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
    const res = await fetch(`${target}?uploadType=multipart&fields=id,modifiedTime,md5Checksum`, {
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

  const start = await fetch(`${target}?uploadType=resumable&fields=id,modifiedTime,md5Checksum`, {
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

async function driveDelete(fileId) {
  const token = await getAccessToken();
  const res = await fetch(`${DRIVE_FILES}/${fileId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!res.ok && res.status !== 404) {
    throw new Error("Suppression Drive impossible.");
  }
}

// --- Synchronisation bidirectionnelle --------------------------------------
// Les deux PC peuvent travailler EN MEME TEMPS. On ne se fie donc pas a
// l'horloge des PC : pour chaque fichier, on retient l'etat de la derniere
// synchro (empreinte md5 cote Drive, date de modification cote local) et on
// sait ainsi qui a change depuis :
//   - un seul cote a change -> on recopie dans l'autre sens ;
//   - les deux ont change   -> fusion sans perte pour les conversations
//     Claude, l'index de la memoire et l'historique ; sinon le plus recent
//     gagne (reglages, transcriptions : rarement modifies des deux cotes).
// sessions.json (onglets ouverts sur CE PC) n'est pas synchronise.

const LAUNCHER_FILES = ["profiles.json", "history.json"];
const MAX_HISTORY = 500;

// Fichiers compresses sur le Drive (conversations : texte JSON tres repetitif).
function isCompressed(remoteName) {
  return claudeSync.isRemoteName(remoteName);
}

function isMergeableName(remoteName) {
  return remoteName === "history.json" || (claudeSync.isRemoteName(remoteName) && claudeSync.isMergeable(remoteName));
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

// Etat de la derniere synchro, par fichier : { md5, mtime }. Propre a ce PC.
function syncStatePath() {
  return path.join(app.getPath("userData"), "gdrive-state.json");
}

function loadSyncState() {
  try {
    const data = JSON.parse(fs.readFileSync(syncStatePath(), "utf8"));
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

function saveSyncState(state) {
  try {
    fs.writeFileSync(syncStatePath(), JSON.stringify(state), "utf8");
  } catch {}
}

function localMtime(localPath) {
  try {
    return fs.statSync(localPath).mtimeMs;
  } catch {
    return 0;
  }
}

function md5(buffer) {
  return crypto.createHash("md5").update(buffer).digest("hex");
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

function decodeRemote(buffer, remoteName) {
  return isCompressed(remoteName) ? zlib.gunzipSync(buffer) : buffer;
}

function writeLocal(localPath, buffer, remoteName) {
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  fs.writeFileSync(localPath, decodeRemote(buffer, remoteName));
}

function readForUpload(localPath, remoteName) {
  const data = fs.readFileSync(localPath);
  return isCompressed(remoteName) ? zlib.gzipSync(data) : data;
}

// Fusionne un contenu distant (deja decompresse) dans le fichier local.
// Renvoie { localChanged, remoteMissing } : remoteMissing = le Drive n'a pas
// tout ce que ce PC a (il faut renvoyer). Les deux PC peuvent avoir les memes
// lignes dans un ordre different : ce n'est pas une difference (sinon ils se
// renverraient le fichier sans fin).
function mergeIntoLocal(localPath, remoteName, remoteData) {
  let localText = "";
  try {
    localText = fs.readFileSync(localPath, "utf8");
  } catch {}
  const remoteText = remoteData.toString("utf8");
  let merged;
  let remoteMissing;
  if (remoteName === "history.json") {
    const localEntries = readJsonArray(localText);
    const remoteEntries = readJsonArray(remoteText);
    const result = JSON.stringify(mergeHistory(localEntries, remoteEntries), null, 2);
    merged = result !== JSON.stringify(localEntries, null, 2) ? result : null;
    remoteMissing = result !== JSON.stringify(mergeHistory([], remoteEntries), null, 2);
  } else {
    merged = claudeSync.mergeText(remoteName, localText, remoteText);
    remoteMissing = claudeSync.mergeText(remoteName, remoteText, localText) !== null;
  }
  if (merged !== null) {
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    fs.writeFileSync(localPath, merged, "utf8");
  }
  return { localChanged: merged !== null, remoteMissing };
}

// Plusieurs fichiers du meme nom sur le Drive : arrive quand les deux PC creent
// le meme fichier au meme moment. On garde le plus recent ; les autres sont
// fusionnes en local (si fusionnables) puis supprimes du Drive.
async function collapseDuplicates(dataDir, remoteFiles) {
  const groups = new Map();
  for (const f of remoteFiles) {
    if (!groups.has(f.name)) {
      groups.set(f.name, []);
    }
    groups.get(f.name).push(f);
  }
  const keep = new Map();
  for (const [name, files] of groups) {
    files.sort((a, b) => (Date.parse(b.modifiedTime) || 0) - (Date.parse(a.modifiedTime) || 0));
    keep.set(name, files[0]);
    const localPath = files.length > 1 ? remoteToLocalPath(dataDir, name) : null;
    if (!localPath) {
      continue;
    }
    for (const extra of files.slice(1)) {
      try {
        if (isMergeableName(name)) {
          mergeIntoLocal(localPath, name, decodeRemote(await driveDownload(extra.id), name));
        }
        await driveDelete(extra.id);
      } catch (err) {
        console.warn(`[gdrive] doublon ${name} : ${err?.message || err}`);
      }
    }
  }
  return keep;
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
  let pulledClaude = false;
  try {
    // Conversations Claude des projets du lanceur -> cache de synchro.
    claudeSync.collect();

    const remoteByName = await collapseDuplicates(dataDir, await driveListAppData());
    const localByName = listLocalFiles(dataDir);
    const state = loadSyncState();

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
      const known = state[name];

      try {
        // Contenu identique des deux cotes (ex. premiere synchro apres mise a
        // jour) : on note juste l'etat.
        if (remote && local && !known && remote.md5Checksum &&
            remote.md5Checksum === md5(readForUpload(local.localPath, name))) {
          state[name] = { md5: remote.md5Checksum, mtime: local.mtime };
          continue;
        }

        const remoteChanged = Boolean(remote) && (!known || known.md5 !== remote.md5Checksum);
        const localChanged = Boolean(local) && (!known || Math.abs(known.mtime - local.mtime) > 1);
        let remoteMd5 = remote?.md5Checksum || "";
        let pulledThis = false;

        if (remote && !local) {
          // Nouveau fichier venu de l'autre PC.
          writeLocal(localPath, await driveDownload(remote.id), name);
          pulledThis = true;
        } else if (local && !remote) {
          // Nouveau fichier de ce PC.
          const result = await driveUpload({ name, buffer: readForUpload(local.localPath, name) });
          remoteMd5 = result?.md5Checksum || "";
          pushed += 1;
        } else if (remoteChanged && isMergeableName(name)) {
          // Le Drive a bouge (l'autre PC a avance, et peut-etre celui-ci aussi) :
          // fusion sans perte, jamais d'ecrasement, puis envoi du resultat.
          const merge = mergeIntoLocal(localPath, name, decodeRemote(await driveDownload(remote.id), name));
          pulledThis = merge.localChanged;
          if (merge.remoteMissing) {
            const result = await driveUpload({ fileId: remote.id, buffer: readForUpload(localPath, name) });
            remoteMd5 = result?.md5Checksum || "";
            pushed += 1;
          }
        } else if (remoteChanged && (!localChanged || (Date.parse(remote.modifiedTime) || 0) > local.mtime)) {
          // Seul le Drive a change (ou conflit sur un fichier non fusionnable
          // et le Drive est plus recent) -> on tire.
          writeLocal(localPath, await driveDownload(remote.id), name);
          pulledThis = true;
        } else if (localChanged) {
          // Seul ce PC a change (ou conflit et ce PC est plus recent) -> on pousse.
          const result = await driveUpload({ fileId: remote.id, buffer: readForUpload(local.localPath, name) });
          remoteMd5 = result?.md5Checksum || "";
          pushed += 1;
        }

        if (pulledThis) {
          pulled += 1;
          if (name === "history.json") {
            pulledHistory = true;
          }
          if (claudeSync.isRemoteName(name)) {
            pulledClaude = true;
          }
        }
        state[name] = { md5: remoteMd5, mtime: localMtime(localPath) };
      } catch (err) {
        // Un fichier en echec n'arrete pas la synchro des autres.
        console.warn(`[gdrive] ${name} : ${err?.message || err}`);
      }
    }

    saveSyncState(state);
    // Ce qui vient de l'autre PC est pose tout de suite dans les dossiers
    // Claude de ce PC (sauf les conversations ouvertes en ce moment).
    if (pulledClaude) {
      try {
        claudeSync.distribute();
      } catch {}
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
