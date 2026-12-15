// Couche d'abstraction OS : isole toutes les differences Windows / Linux.
// Le reste de l'application appelle ces fonctions sans connaitre la plateforme.
const childProcess = require("node:child_process");

const isWindows = process.platform === "win32";

// Shell interactif de l'utilisateur sous Linux (repli sur bash).
function getUserShell() {
  return process.env.SHELL || "/bin/bash";
}

// Quoting d'un argument pour le shell cible.
function quoteArg(value) {
  const text = String(value);
  if (isWindows) {
    // PowerShell : single quotes, on double les apostrophes internes.
    if (/^[a-zA-Z0-9_./:=\\-]+$/.test(text)) {
      return text;
    }
    return `'${text.replace(/'/g, "''")}'`;
  }
  // POSIX (bash/zsh) : single quotes, on echappe les apostrophes via '\''.
  if (/^[a-zA-Z0-9_./:=@%+-]+$/.test(text)) {
    return text;
  }
  return `'${text.replace(/'/g, "'\\''")}'`;
}

// Construit la ligne de commande "executable + args" pour le shell cible.
function buildCommandLine(command, args) {
  const executable = String(command || "").trim();
  const shellArgs = args.filter((part) => String(part).trim().length > 0).map(quoteArg);
  if (isWindows) {
    // PowerShell : l'operateur d'appel "&" permet de lancer un chemin/exe.
    return ["&", quoteArg(executable), ...shellArgs].join(" ");
  }
  // POSIX : pas de prefixe, l'executable est lance directement.
  return [quoteArg(executable), ...shellArgs].join(" ");
}

// Renvoie le shell et ses arguments pour executer commandLine puis rester ouvert.
function getShell(commandLine) {
  if (isWindows) {
    return {
      command: "powershell.exe",
      args: ["-NoLogo", "-NoExit", "-ExecutionPolicy", "Bypass", "-Command", commandLine]
    };
  }
  const userShell = getUserShell();
  // On lance la commande puis on remplace le process par un shell interactif
  // (equivalent du -NoExit de PowerShell : le terminal reste utilisable).
  return {
    command: userShell,
    args: ["-c", `${commandLine}; exec ${quoteArg(userShell)} -i`]
  };
}

// Libelle affiche dans l'UI (pied de page).
function getShellLabel() {
  if (isWindows) {
    return "PowerShell";
  }
  const userShell = getUserShell();
  return userShell.split("/").pop() || "shell";
}

// Verifie qu'une commande est disponible dans le PATH.
function checkCommand(command) {
  const executable = String(command || "").trim();
  if (!executable) {
    return Promise.resolve({ ok: false, output: "" });
  }

  return new Promise((resolve) => {
    if (isWindows) {
      childProcess.execFile("where.exe", [executable], { windowsHide: true }, (error, stdout) => {
        resolve({ ok: !error, output: stdout.trim() });
      });
      return;
    }
    // POSIX : "command -v" est le moyen portable de localiser un executable.
    childProcess.execFile("/bin/sh", ["-c", `command -v -- ${quoteArg(executable)}`], (error, stdout) => {
      resolve({ ok: !error, output: String(stdout || "").trim() });
    });
  });
}

// --- Node.js absent sous Windows ---------------------------------------------
// Beaucoup de CLI IA s'installent avec npm, fourni par Node.js. Sur un PC sans
// Node.js, l'installation echouait ("npm n'est pas reconnu"). Ce script
// PowerShell installe Node.js LTS (winget, sinon l'installateur MSI officiel),
// puis recharge le PATH de la session pour que npm soit utilisable tout de suite.
const WINDOWS_NODE_BOOTSTRAP = `
function Update-SessionPath {
  $env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')
}
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
  Write-Host '==> Node.js (npm) est absent : installation de Node.js LTS...' -ForegroundColor Cyan
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    winget install --id OpenJS.NodeJS.LTS --exact --silent --accept-package-agreements --accept-source-agreements
    Update-SessionPath
  }
  if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    try {
      Write-Host '==> Telechargement de Node.js LTS depuis nodejs.org...' -ForegroundColor Cyan
      [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
      $ProgressPreference = 'SilentlyContinue'
      $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
      $version = (Invoke-RestMethod -UseBasicParsing 'https://nodejs.org/dist/index.json' | Where-Object { $_.lts } | Select-Object -First 1).version
      $msi = Join-Path $env:TEMP "node-$version-$arch.msi"
      Invoke-WebRequest -UseBasicParsing "https://nodejs.org/dist/$version/node-$version-$arch.msi" -OutFile $msi
      Write-Host "==> Installation de Node.js $version..." -ForegroundColor Cyan
      Start-Process msiexec.exe -ArgumentList @('/i', ('"' + $msi + '"'), '/qn', '/norestart') -Wait -Verb RunAs
      Remove-Item -LiteralPath $msi -ErrorAction SilentlyContinue
    } catch {
      Write-Host ('Echec du telechargement de Node.js : ' + $_.Exception.Message) -ForegroundColor Red
    }
    Update-SessionPath
  }
  if (Get-Command npm -ErrorAction SilentlyContinue) {
    Write-Host ('==> Node.js ' + (node --version) + ' installe.') -ForegroundColor Green
  } else {
    Write-Host '==> Impossible d installer Node.js automatiquement. Installe-le depuis https://nodejs.org puis relance l installation.' -ForegroundColor Red
  }
}
`;

// Prefixe une commande d'installation qui utilise npm/npx avec l'amorcage de
// Node.js (Windows uniquement : sous Linux, la commande par defaut le fait deja).
// Le script passe en base64 pour eviter tout probleme de guillemets.
function withNodeBootstrap(commandLine) {
  const line = String(commandLine || "");
  if (!isWindows || !/(^|[;&|(]\s*)(npm|npx)(\.cmd)?\b/i.test(line)) {
    return line;
  }
  const encoded = Buffer.from(WINDOWS_NODE_BOOTSTRAP, "utf8").toString("base64");
  return `Invoke-Expression ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))); ` +
    `if (Get-Command npm -ErrorAction SilentlyContinue) { ${line} }`;
}

// Recharge le PATH du lanceur depuis le registre (Windows) : une CLI ou Node.js
// installe pendant que l'application tourne devient visible sans redemarrage
// (detection "installee", nouveaux onglets). Limite a une lecture toutes les 5 s.
let lastPathRefresh = 0;
function readRegistryPath(key) {
  return new Promise((resolve) => {
    childProcess.execFile("reg.exe", ["query", key, "/v", "Path"], { windowsHide: true }, (error, stdout) => {
      const match = !error && /\bPath\s+REG_(?:EXPAND_)?SZ\s+(.*)/i.exec(String(stdout || ""));
      resolve(match ? match[1].trim() : "");
    });
  });
}
async function refreshPath() {
  if (!isWindows || Date.now() - lastPathRefresh < 5000) {
    return;
  }
  lastPathRefresh = Date.now();
  const [machine, user] = await Promise.all([
    readRegistryPath("HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"),
    readRegistryPath("HKCU\\Environment")
  ]);
  if (!machine && !user) {
    return;
  }
  const expand = (text) => text.replace(/%([^%]+)%/g, (all, name) => process.env[name] ?? all);
  const key = Object.keys(process.env).find((name) => name.toLowerCase() === "path") || "Path";
  const seen = new Set();
  const parts = [];
  // Ordre : PATH actuel du process (ajouts eventuels du lanceur), puis registre.
  for (const entry of [...String(process.env[key] || "").split(";"), ...expand(`${machine};${user}`).split(";")]) {
    const clean = entry.trim();
    const id = clean.replace(/[\\/]+$/, "").toLowerCase();
    if (clean && !seen.has(id)) {
      seen.add(id);
      parts.push(clean);
    }
  }
  process.env[key] = parts.join(";");
}

// Indique si le process tourne avec des privileges eleves.
function isElevated() {
  if (isWindows) {
    try {
      childProcess.execFileSync("fltmc.exe", [], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  }
  return typeof process.getuid === "function" && process.getuid() === 0;
}

module.exports = {
  isWindows,
  quoteArg,
  buildCommandLine,
  getShell,
  getShellLabel,
  checkCommand,
  withNodeBootstrap,
  refreshPath,
  isElevated
};
