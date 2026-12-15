// Conversations Claude d'un PC a l'autre (via la synchro Google Drive).
//
// Claude range chaque conversation dans <config>/projects/<dossier encode>/,
// ou le dossier encode depend du CHEMIN du projet (J:\Dev\Site -> J--Dev-Site).
// D'un PC a l'autre le chemin change : on range donc les conversations par
// PROJET (depot Git d'origine, sinon nom du dossier) dans un cache local
// synchronise, puis on les remet au bon endroit au lancement de Claude.
//
//   collect()      config Claude -> cache   (avant chaque synchro)
//   materialize()  cache -> config Claude    (avant de lancer Claude)
//
// Cache : <userData>/sync/claude/<cle projet>/<id>.jsonl et memory~<fichier>.
// Sur le Drive : cc__<cle projet>__<fichier> (compresse par gdrive.js).
const fs = require("node:fs");
const path = require("node:path");
const { app } = require("electron");
const claudeAccounts = require("./claudeAccounts");

const REMOTE_PREFIX = "cc__";
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MTIME_TOLERANCE = 2000;

let cwdProvider = () => [];
let openConversationsProvider = () => [];

// main.js fournit les dossiers de projets connus du lanceur (historique,
// onglets) : on ne synchronise que ceux-la, pas tout l'historique de Claude.
function setCwdProvider(provider) {
  cwdProvider = typeof provider === "function" ? provider : () => [];
}

// main.js fournit les conversations ouvertes dans un onglet de CE PC : on ne
// reecrit jamais leur fichier pendant que Claude y ecrit.
function setOpenConversationsProvider(provider) {
  openConversationsProvider = typeof provider === "function" ? provider : () => [];
}

function openConversationFiles() {
  const out = new Set();
  try {
    for (const id of openConversationsProvider()) {
      if (id) {
        out.add(`${String(id).toLowerCase()}.jsonl`);
      }
    }
  } catch {}
  return out;
}

// --- Fusion sans perte (deux PC qui travaillent en meme temps) --------------
// Une conversation (.jsonl) n'est jamais ecrasee : on garde toutes les lignes
// des deux cotes (les messages portent un uuid, les autres lignes sont
// comparees telles quelles). Si la meme conversation a avance sur les deux PC,
// Claude la voit comme deux branches : rien n'est perdu. Meme principe pour
// l'index de la memoire (MEMORY.md), ligne par ligne.

function isMergeable(name) {
  const file = String(name || "");
  return file.endsWith(".jsonl") || /(^|~|__)MEMORY\.md$/.test(file);
}

// Lignes completes seulement : une derniere ligne sans retour a la ligne est
// en cours d'ecriture par Claude, on l'ignore (elle viendra a la synchro suivante).
function completeLines(text) {
  const lines = String(text || "").split("\n");
  lines.pop();
  return lines.map((line) => line.replace(/\r$/, "")).filter((line) => line.trim());
}

function jsonlKey(line) {
  try {
    const obj = JSON.parse(line);
    return obj && obj.uuid ? `u:${obj.uuid}` : `l:${line}`;
  } catch {
    return null; // ligne illisible : jamais recopiee
  }
}

// target garde son ordre ; on ajoute a la fin ce que incoming a en plus.
// Renvoie le texte fusionne, ou null si target contient deja tout.
function mergeText(name, targetText, incomingText) {
  const jsonl = String(name || "").endsWith(".jsonl");
  const target = String(targetText || "");
  const keyOf = jsonl ? jsonlKey : (line) => `l:${line.trim()}`;
  const known = new Set();
  for (const line of target.split("\n")) {
    const key = line.trim() ? keyOf(line.replace(/\r$/, "")) : null;
    if (key) {
      known.add(key);
    }
  }
  const extra = [];
  const incoming = jsonl ? completeLines(incomingText) : String(incomingText || "").split(/\r?\n/).filter((l) => l.trim());
  for (const line of incoming) {
    const key = keyOf(line);
    if (key && !known.has(key)) {
      known.add(key);
      extra.push(line);
    }
  }
  if (!extra.length) {
    return null;
  }
  const sep = target && !target.endsWith("\n") ? "\n" : "";
  return `${target}${sep}${extra.join("\n")}\n`;
}

// Fusionne src dans dest (fichier mergeable). Renvoie true si dest a change.
function mergeInto(src, dest, name) {
  try {
    const srcStat = fs.statSync(src);
    if (!srcStat.isFile() || srcStat.size > MAX_FILE_BYTES) {
      return false;
    }
    let destText = "";
    try {
      destText = fs.readFileSync(dest, "utf8");
    } catch {}
    const merged = mergeText(name, destText, fs.readFileSync(src, "utf8"));
    if (merged === null) {
      return false;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, merged, "utf8");
    return true;
  } catch {
    return false;
  }
}

// Copie (ou fusion pour les conversations et l'index memoire) src -> dest.
function transfer(src, dest, name) {
  return isMergeable(name) ? mergeInto(src, dest, name) : copyIfNewer(src, dest);
}

function cacheRoot() {
  return path.join(app.getPath("userData"), "sync", "claude");
}

function encodeCwd(cwd) {
  return String(cwd || "").replace(/[^A-Za-z0-9]/g, "-");
}

function slug(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 90);
}

// URL du depot « origin » (lue directement dans .git/config, sans lancer git).
function gitOriginUrl(cwd) {
  try {
    const config = fs.readFileSync(path.join(cwd, ".git", "config"), "utf8");
    const section = config.split(/^\[/m).find((part) => /^remote\s+"origin"\]/.test(part));
    const match = section && /^\s*url\s*=\s*(.+)$/m.exec(section);
    return match ? match[1].trim() : "";
  } catch {
    return "";
  }
}

// Identite d'un projet, la meme sur tous les PC : le depot Git d'origine
// (github.com/moi/site), sinon le nom du dossier.
function projectKey(cwd) {
  const url = gitOriginUrl(cwd);
  if (url) {
    const normalized = url
      .replace(/^[a-z+]+:\/\//i, "")
      .replace(/^[^@/]+@/, "")
      .replace(/:(?!\d)/, "/")
      .replace(/\.git$/i, "");
    const key = slug(normalized);
    if (key) {
      return `r-${key}`;
    }
  }
  const name = slug(path.basename(path.resolve(String(cwd || ""))));
  return name ? `d-${name}` : "";
}

function isRemoteName(name) {
  return String(name || "").startsWith(REMOTE_PREFIX);
}

function validKey(key) {
  return /^[rd]-[a-z0-9-]+$/.test(key);
}

function validFile(file) {
  return /^[\w.~-]+$/.test(file) && !file.includes("..");
}

// cc__<cle>__<fichier> -> chemin dans le cache (null si nom invalide).
function remoteToLocalPath(remoteName) {
  if (!isRemoteName(remoteName)) {
    return null;
  }
  const rest = remoteName.slice(REMOTE_PREFIX.length);
  const sep = rest.indexOf("__");
  if (sep < 0) {
    return null;
  }
  const key = rest.slice(0, sep);
  const file = rest.slice(sep + 2);
  if (!validKey(key) || !validFile(file)) {
    return null;
  }
  return path.join(cacheRoot(), key, file);
}

// Fichiers du cache : nom Drive -> { localPath, mtime }.
function listCacheFiles() {
  const out = new Map();
  let keys = [];
  try {
    keys = fs.readdirSync(cacheRoot());
  } catch {
    return out;
  }
  for (const key of keys) {
    if (!validKey(key)) {
      continue;
    }
    let files = [];
    try {
      files = fs.readdirSync(path.join(cacheRoot(), key));
    } catch {
      continue;
    }
    for (const file of files) {
      const localPath = path.join(cacheRoot(), key, file);
      try {
        const stat = fs.statSync(localPath);
        if (stat.isFile() && validFile(file)) {
          out.set(`${REMOTE_PREFIX}${key}__${file}`, { localPath, mtime: stat.mtimeMs });
        }
      } catch {}
    }
  }
  return out;
}

// Copie src -> dest si dest manque ou est plus ancien, en gardant la date de
// src (sinon la copie paraitrait « plus recente » et repartirait dans l'autre sens).
function copyIfNewer(src, dest) {
  try {
    const srcStat = fs.statSync(src);
    if (!srcStat.isFile() || srcStat.size > MAX_FILE_BYTES) {
      return false;
    }
    let destMtime = 0;
    try {
      destMtime = fs.statSync(dest).mtimeMs;
    } catch {}
    if (destMtime && srcStat.mtimeMs <= destMtime + MTIME_TOLERANCE) {
      return false;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    fs.utimesSync(dest, srcStat.atime, srcStat.mtime);
    return true;
  } catch {
    return false;
  }
}

// Fichiers d'un dossier de projet Claude : conversations + memoire du projet.
// Renvoie [{ src, cacheName }].
function projectFiles(projectDir) {
  const out = [];
  try {
    for (const file of fs.readdirSync(projectDir)) {
      if (file.endsWith(".jsonl") && validFile(file)) {
        out.push({ src: path.join(projectDir, file), cacheName: file });
      }
    }
  } catch {}
  try {
    const memoryDir = path.join(projectDir, "memory");
    for (const file of fs.readdirSync(memoryDir)) {
      if (validFile(file)) {
        out.push({ src: path.join(memoryDir, file), cacheName: `memory~${file}` });
      }
    }
  } catch {}
  return out;
}

function cacheNameToProjectPath(projectDir, cacheName) {
  return cacheName.startsWith("memory~")
    ? path.join(projectDir, "memory", cacheName.slice("memory~".length))
    : path.join(projectDir, cacheName);
}

// Config Claude -> cache, pour les projets connus du lanceur. Renvoie le
// nombre de fichiers copies.
function collect() {
  let copied = 0;
  const seen = new Set();
  for (const cwd of cwdProvider()) {
    const resolved = path.resolve(String(cwd || ""));
    if (!cwd || seen.has(resolved.toLowerCase())) {
      continue;
    }
    seen.add(resolved.toLowerCase());
    try {
      if (!fs.statSync(resolved).isDirectory()) {
        continue;
      }
    } catch {
      continue;
    }
    const key = projectKey(resolved);
    if (!validKey(key)) {
      continue;
    }
    for (const account of claudeAccounts.allConfigDirs()) {
      const projectDir = path.join(account.configDir, "projects", encodeCwd(resolved));
      for (const { src, cacheName } of projectFiles(projectDir)) {
        if (transfer(src, path.join(cacheRoot(), key, cacheName), cacheName)) {
          copied += 1;
        }
      }
    }
  }
  return copied;
}

// Cache -> config Claude du compte qui va etre lance, avant le lancement :
// les conversations faites sur un autre PC deviennent reprenables ici
// (--continue, --resume <id>). Renvoie le nombre de fichiers poses.
function materialize({ cwd, configDir, conversationId = "" }) {
  const resolved = path.resolve(String(cwd || ""));
  if (!cwd || !configDir) {
    return 0;
  }
  const projectDir = path.join(configDir, "projects", encodeCwd(resolved));
  const key = projectKey(resolved);
  let placed = 0;
  const open = openConversationFiles();
  if (validKey(key)) {
    let files = [];
    try {
      files = fs.readdirSync(path.join(cacheRoot(), key));
    } catch {}
    for (const file of files) {
      if (validFile(file) && !open.has(file.toLowerCase()) && transfer(path.join(cacheRoot(), key, file), cacheNameToProjectPath(projectDir, file), file)) {
        placed += 1;
      }
    }
  }
  // Conversation precise demandee mais rangee sous un autre projet (dossier
  // choisi a la main sur ce PC) : on la cherche dans tout le cache.
  const id = String(conversationId || "");
  if (/^[0-9a-f-]{36}$/i.test(id) && !fs.existsSync(path.join(projectDir, `${id}.jsonl`))) {
    try {
      for (const other of fs.readdirSync(cacheRoot())) {
        const candidate = path.join(cacheRoot(), other, `${id}.jsonl`);
        if (validKey(other) && fs.existsSync(candidate)) {
          if (transfer(candidate, path.join(projectDir, `${id}.jsonl`), `${id}.jsonl`)) {
            placed += 1;
          }
          break;
        }
      }
    } catch {}
  }
  return placed;
}

// Cache -> config Claude, juste apres une synchro : pour chaque projet connu
// et chaque compte Claude qui a deja ce projet, on y pose ce qui vient de
// l'autre PC (sauf les conversations ouvertes ici en ce moment). Le cache et
// la config restent alignes, la fenetre de conflit se reduit a l'intervalle
// entre deux synchros.
function distribute() {
  let placed = 0;
  const seen = new Set();
  for (const cwd of cwdProvider()) {
    const resolved = path.resolve(String(cwd || ""));
    if (!cwd || seen.has(resolved.toLowerCase())) {
      continue;
    }
    seen.add(resolved.toLowerCase());
    for (const account of claudeAccounts.allConfigDirs()) {
      const projectDir = path.join(account.configDir, "projects", encodeCwd(resolved));
      if (fs.existsSync(projectDir)) {
        placed += materialize({ cwd: resolved, configDir: account.configDir });
      }
    }
  }
  return placed;
}

module.exports = {
  setCwdProvider,
  setOpenConversationsProvider,
  isMergeable,
  mergeText,
  distribute,
  projectKey,
  isRemoteName,
  remoteToLocalPath,
  listCacheFiles,
  collect,
  materialize
};
