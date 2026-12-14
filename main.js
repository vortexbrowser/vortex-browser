const { app, BrowserWindow, ipcMain, session, shell, screen, webContents, safeStorage, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const https = require('https');
const net = require('net');
const crypto = require('crypto');
const ftp = require('basic-ftp');
let autoUpdater = null;
try {
  autoUpdater = require('electron-updater').autoUpdater;
} catch (e) {
  console.warn('electron-updater não disponível no momento:', e.message);
}

// Evitar conflitos de permissão e otimizar velocidade de rede e renderização
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
// Flags de aceleração de carregamento de páginas Web / SPA (Dio.me, etc)
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');
app.commandLine.appendSwitch('enable-quic');
app.commandLine.appendSwitch('enable-tcp-fast-open');
app.commandLine.appendSwitch('enable-features', 'CanvasOopRasterization');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion,BlockInsecurePrivateNetworkRequests,InsecureDownloadWarnings');
// Compatibilidade com portais legados HTTP misto (DATASUS, Governamentais) mantendo validação SSL para a web pública
app.commandLine.appendSwitch('allow-running-insecure-content');

const vortexDataDir = path.join(app.getPath('appData'), 'VortexBrowserData');
try {
  if (!fs.existsSync(vortexDataDir)) {
    fs.mkdirSync(vortexDataDir, { recursive: true });
  }
  app.setPath('userData', vortexDataDir);
} catch (e) {
  console.error('Erro ao definir userData:', e);
}

// ── Configurações de Cookies e Armazenamento do Usuário ──
const cookieSettingsFile = path.join(vortexDataDir, 'cookie-settings.json');
let cookieSettings = {
  policy: 'block_third_party', // 'allow_all' | 'block_third_party' | 'block_all'
  autoAcceptBanners: true,
  clearOnExit: false
};

try {
  if (fs.existsSync(cookieSettingsFile)) {
    const raw = fs.readFileSync(cookieSettingsFile, 'utf8');
    cookieSettings = { ...cookieSettings, ...JSON.parse(raw) };
  }
} catch (e) {
  console.warn('Aviso ao carregar cookie-settings.json:', e.message);
}

function saveCookieSettings(data) {
  try {
    cookieSettings = { ...cookieSettings, ...data };
    fs.writeFileSync(cookieSettingsFile, JSON.stringify(cookieSettings, null, 2), 'utf8');
    return true;
  } catch (e) {
    console.error('Erro ao salvar cookie-settings.json:', e);
    return false;
  }
}

// ── Configurações de Download do Usuário ──
const downloadSettingsFile = path.join(vortexDataDir, 'download-settings.json');
let downloadSettings = {
  askDownload: true
};

try {
  if (fs.existsSync(downloadSettingsFile)) {
    const rawDl = fs.readFileSync(downloadSettingsFile, 'utf8');
    downloadSettings = { ...downloadSettings, ...JSON.parse(rawDl) };
  }
} catch (e) {
  console.warn('Aviso ao carregar download-settings.json:', e.message);
}

function saveDownloadSettings(data) {
  try {
    downloadSettings = { ...downloadSettings, ...data };
    fs.writeFileSync(downloadSettingsFile, JSON.stringify(downloadSettings, null, 2), 'utf8');
    return true;
  } catch (e) {
    console.error('Erro ao salvar download-settings.json:', e);
    return false;
  }
}

// ── Permissões de Sites Persistentes (Estilo Google Chrome) ──
const sitePermissionsFile = path.join(vortexDataDir, 'vortex-site-permissions.json');
let sitePermissions = {};

try {
  if (fs.existsSync(sitePermissionsFile)) {
    const raw = fs.readFileSync(sitePermissionsFile, 'utf8');
    sitePermissions = JSON.parse(raw);
  }
} catch (e) {
  console.warn('Aviso ao carregar vortex-site-permissions.json:', e.message);
  sitePermissions = {};
}

function saveSitePermission(origin, permission, allowed) {
  try {
    if (!origin) return;
    if (!sitePermissions[origin]) {
      sitePermissions[origin] = {};
    }
    sitePermissions[origin][permission] = !!allowed;
    fs.writeFileSync(sitePermissionsFile, JSON.stringify(sitePermissions, null, 2), 'utf8');
  } catch (e) {
    console.error('Erro ao salvar vortex-site-permissions.json:', e);
  }
}

function getSitePermission(origin, permission) {
  try {
    if (!origin || !sitePermissions[origin]) return undefined;
    return sitePermissions[origin][permission];
  } catch (e) {
    return undefined;
  }
}

// ── Gerenciamento de Múltiplas Janelas / Instâncias (Estilo Google Chrome) ──
// Ao clicar no atalho no desktop com o Vortex já aberto, abre uma NOVA JANELA independente.
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  // Instância secundária: encerra imediatamente e delega a abertura para a instância principal
  app.quit();
} else {
  app.on('second-instance', (event, commandLine, workingDirectory) => {
    // Alguém clicou no atalho novamente no desktop ou barra de tarefas:
    // Cria e exibe uma nova janela do Vortex (igual ao Google Chrome)
    const newWin = createWindow();
    if (newWin) {
      if (newWin.isMinimized()) newWin.restore();
      newWin.focus();

      // Caso tenha sido passado uma URL via linha de comando
      const urlArg = commandLine.find(arg => arg && (arg.startsWith('http://') || arg.startsWith('https://')));
      if (urlArg) {
        newWin.webContents.once('did-finish-load', () => {
          newWin.webContents.send('open-in-new-tab', urlArg);
        });
      }
    }
  });
}

// ── Segurança: Limpar perfil importado automaticamente do Chrome ───────────
// Versões anteriores do Vortex podiam importar dados do Chrome sem permissão.
// Ao iniciar, verificamos se o perfil salvo veio de importação automática e limpamos.
const PROFILE_FILE_TEMP = path.join(vortexDataDir, 'vortex-profile.json');
try {
  if (fs.existsSync(PROFILE_FILE_TEMP)) {
    const savedProfile = JSON.parse(fs.readFileSync(PROFILE_FILE_TEMP, 'utf8'));
    // Se o perfil não tem a flag 'manuallyConnected', foi importado automaticamente — limpar
    if (savedProfile && savedProfile.email && !savedProfile.manuallyConnected) {
      const cleanProfile = { email: '', name: '', photoUrl: '', syncEnabled: false, lastSync: null };
      fs.writeFileSync(PROFILE_FILE_TEMP, JSON.stringify(cleanProfile, null, 2), 'utf8');
      console.log('[Vortex] Perfil auto-importado do Chrome removido. Usuário deve conectar manualmente.');
    }
  }
} catch(e) {}


// ── Cofre Seguro de Senhas e Perfil de Sincronização ───────────────────
const PASSWORDS_FILE = path.join(vortexDataDir, 'vortex-passwords.enc');
const PROFILE_FILE = path.join(vortexDataDir, 'vortex-profile.json');
const VAULT_SALT_FILE = path.join(vortexDataDir, 'vortex-vault.salt');
const LEGACY_CRYPTO_KEY = crypto.scryptSync('VORTEX_BROWSER_VAULT_KEY_2026', 'vortex-salt', 32);

function getMachineVaultKey() {
  try {
    let saltHex = '';
    if (fs.existsSync(VAULT_SALT_FILE)) {
      saltHex = fs.readFileSync(VAULT_SALT_FILE, 'utf8').trim();
    }
    if (!saltHex || saltHex.length < 32) {
      saltHex = crypto.randomBytes(32).toString('hex');
      fs.writeFileSync(VAULT_SALT_FILE, saltHex, 'utf8');
    }
    const os = require('os');
    const machineId = `${os.hostname()}_${os.userInfo().username}_VORTEX_VAULT_2026`;
    return crypto.scryptSync(machineId, saltHex, 32);
  } catch (e) {
    return LEGACY_CRYPTO_KEY;
  }
}
const CRYPTO_KEY = getMachineVaultKey();

function encryptData(text) {
  try {
    // 1. Usar safeStorage nativo do Windows (DPAPI) sempre que disponível
    if (safeStorage && safeStorage.isEncryptionAvailable()) {
      const encryptedBuffer = safeStorage.encryptString(text);
      return 'safe:' + encryptedBuffer.toString('hex');
    }
  } catch (e) {
    console.warn('safeStorage indisponível, usando AES-256 fallback:', e.message);
  }

  // 2. Fallback seguro com AES-256-CBC e Salt único por máquina
  try {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-cbc', CRYPTO_KEY, iv);
    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    return 'aes2:' + iv.toString('hex') + ':' + encrypted;
  } catch (e) {
    return text;
  }
}

function decryptData(text) {
  if (!text) return text;

  // Formato seguro com safeStorage
  if (text.startsWith('safe:')) {
    try {
      if (safeStorage && safeStorage.isEncryptionAvailable()) {
        const hex = text.slice(5);
        const buf = Buffer.from(hex, 'hex');
        return safeStorage.decryptString(buf);
      }
    } catch (e) {
      console.error('Erro ao descriptografar com safeStorage:', e.message);
    }
  }

  // Formato AES2 (chave com salt único por máquina)
  if (text.startsWith('aes2:')) {
    try {
      const parts = text.slice(5).split(':');
      if (parts.length === 2) {
        const iv = Buffer.from(parts[0], 'hex');
        const decipher = crypto.createDecipheriv('aes-256-cbc', CRYPTO_KEY, iv);
        let decrypted = decipher.update(parts[1], 'hex', 'utf8');
        decrypted += decipher.final('utf8');
        return decrypted;
      }
    } catch (e) {}
  }

  // Formato com prefixo 'aes:' ou legado 'iv:ciphertext'
  let rawText = text;
  if (rawText.startsWith('aes:')) {
    rawText = rawText.slice(4);
  }

  try {
    const parts = rawText.split(':');
    if (parts.length !== 2) return rawText;
    const iv = Buffer.from(parts[0], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-cbc', LEGACY_CRYPTO_KEY, iv);
    let decrypted = decipher.update(parts[1], 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
  } catch (e) {
    return text;
  }
}

function loadPasswords() {
  try {
    if (fs.existsSync(PASSWORDS_FILE)) {
      const raw = fs.readFileSync(PASSWORDS_FILE, 'utf8');
      const decrypted = decryptData(raw);
      const parsed = JSON.parse(decrypted);

      // Se foi lido do formato legado AES e o safeStorage estiver ativo, migrar automaticamente
      if (!raw.startsWith('safe:') && safeStorage && safeStorage.isEncryptionAvailable()) {
        savePasswords(parsed);
      }

      return Array.isArray(parsed) ? parsed : [];
    }
  } catch (e) {
    console.error('Erro ao ler cofre de senhas:', e);
  }
  return [];
}

function savePasswords(list) {
  try {
    const json = JSON.stringify(list, null, 2);
    const enc = encryptData(json);
    fs.writeFileSync(PASSWORDS_FILE, enc, 'utf8');
    return true;
  } catch (e) {
    console.error('Erro ao salvar cofre de senhas:', e);
    return false;
  }
}

function loadUserProfile() {
  try {
    if (fs.existsSync(PROFILE_FILE)) {
      return JSON.parse(fs.readFileSync(PROFILE_FILE, 'utf8'));
    }
  } catch (e) {
    console.error('Erro ao ler perfil:', e);
  }
  // Perfil padrão vazio — o usuário deve configurar manualmente
  return { email: '', name: '', photoUrl: '', syncEnabled: false, lastSync: null };
}

function saveUserProfile(profile) {
  try {
    fs.writeFileSync(PROFILE_FILE, JSON.stringify(profile, null, 2), 'utf8');
    return true;
  } catch (e) {
    console.error('Erro ao salvar perfil:', e);
    return false;
  }
}


let mainWindow = null;

function broadcastToWindows(channel, data) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, data);
    }
  }
}

function safeGetWindowFromWebContents(wc) {
  if (!wc) return getActiveWindow();
  try {
    if (typeof BrowserWindow.fromWebContents === 'function') {
      const win = BrowserWindow.fromWebContents(wc);
      if (win && !win.isDestroyed()) return win;
    }
  } catch (e) {}
  return getActiveWindow();
}

function getActiveWindow() {
  return BrowserWindow.getFocusedWindow() || mainWindow || BrowserWindow.getAllWindows()[0] || null;
}

// Recupera o foco nativo de teclado no Windows após fechamento de diálogos modais ou alternância de webviews
function recoverWindowKeyboardFocus(win = null) {
  const target = (win && !win.isDestroyed()) ? win : getActiveWindow();
  if (!target || target.isDestroyed()) return;
  try {
    if (process.platform === 'win32') {
      target.blur();
      setTimeout(() => {
        try {
          if (!target.isDestroyed()) {
            target.focus();
            if (target.webContents && !target.webContents.isDestroyed()) {
              target.webContents.focus();
            }
          }
        } catch (e) {}
      }, 25);
    } else {
      target.focus();
      if (target.webContents && !target.webContents.isDestroyed()) {
        target.webContents.focus();
      }
    }
  } catch (e) {}
}

function isTrustedGovOrLocalHost(rawUrl) {
  try {
    const h = new URL(rawUrl).hostname.toLowerCase();
    if (
      h === 'localhost' ||
      h === '127.0.0.1' ||
      h === '::1' ||
      h.endsWith('.gov.br') ||
      h.endsWith('.jus.br') ||
      h.endsWith('.leg.br') ||
      h.endsWith('.mil.br') ||
      h.endsWith('.local') ||
      h.endsWith('.intranet')
    ) {
      return true;
    }
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(h)) {
      return true;
    }
  } catch (e) {}
  return false;
}

// Lista ampliada e eficiente de bloqueio de anúncios e telemetria (AdBlocker / Privacy Shield)
const TRACKER_BLOCK_LIST = [
  // Google Ads, Analytics & Telemetry
  '*://*.doubleclick.net/*',
  '*://*.google-analytics.com/*',
  '*://*.googletagmanager.com/*',
  '*://*.googleadservices.com/*',
  '*://*.googlesyndication.com/*',
  '*://pagead2.googlesyndication.com/*',
  '*://adservice.google.com/*',
  '*://*.googleoptimize.com/*',
  // Redes Sociais & Tracking Pixels
  '*://*.facebook.com/tr/*',
  '*://connect.facebook.net/*',
  '*://*.ads-twitter.com/*',
  '*://static.ads-twitter.com/*',
  '*://*.analytics.twitter.com/*',
  '*://*.tiktok.com/api/v1/pixel/*',
  '*://analytics.tiktok.com/*',
  '*://*.ads.linkedin.com/*',
  '*://snap.licdn.com/*',
  // Principais redes de Adtech, Afiliados e Popups
  '*://*.scorecardresearch.com/*',
  '*://*.adnxs.com/*',
  '*://*.criteo.com/*',
  '*://*.criteo.net/*',
  '*://*.hotjar.com/*',
  '*://*.hotjar.io/*',
  '*://*.outbrain.com/*',
  '*://*.taboola.com/*',
  '*://*.quantserve.com/*',
  '*://*.rubiconproject.com/*',
  '*://*.pubmatic.com/*',
  '*://*.openx.net/*',
  '*://*.casalemedia.com/*',
  '*://*.smartadserver.com/*',
  '*://*.advertising.com/*',
  '*://*.popads.net/*',
  '*://*.popcash.net/*',
  '*://*.propellerads.com/*',
  '*://*.exoclick.com/*',
  '*://*.trafficjunky.com/*',
  '*://*.zergnet.com/*',
  '*://*.adroll.com/*',
  '*://*.adcolony.com/*',
  '*://*.unityads.unity3d.com/*',
  '*://*.inmobi.com/*',
  '*://*.vungle.com/*',
  '*://*.ironsrc.com/*',
  '*://*.revcontent.com/*',
  '*://*.mgid.com/*',
  '*://*.adsterra.com/*',
  '*://*.yandex.ru/ads/*',
  '*://*.an.yandex.ru/*',
  '*://mc.yandex.ru/*',
  // Anti-Crypto Mining malicioso embutido em sites
  '*://*.coinhive.com/*',
  '*://*.coin-hive.com/*',
  '*://*.crypto-loot.com/*',
  '*://*.cryptoloot.pro/*',
  // Telemetria adicional, Fingerprinting & Adware Networks
  '*://*.clarity.ms/*',
  '*://*.fullstory.com/*',
  '*://*.mouseflow.com/*',
  '*://*.luckyorange.com/*',
  '*://*.smartlook.com/*',
  '*://*.inspectlet.com/*',
  '*://*.amplitude.com/*',
  '*://*.mixpanel.com/*',
  '*://*.segment.io/*',
  '*://*.segment.com/*',
  '*://*.NewRelic.com/*',
  '*://*.nr-data.net/*',
  '*://*.bugsnag.com/*',
  '*://*.omtrdc.net/*',
  '*://*.demdex.net/*',
  '*://*.2o7.net/*',
  '*://*.bluekai.com/*',
  '*://*.krxd.net/*',
  '*://*.exelator.com/*',
  '*://*.tapad.com/*',
  '*://*.bidswitch.net/*',
  '*://*.lijit.com/*',
  '*://*.sharethrough.com/*',
  '*://*.teads.tv/*',
  '*://*.moatads.com/*',
  '*://*.adsafeprotected.com/*',
  '*://*.doubleverify.com/*',
  '*://*.clickadu.com/*',
  '*://*.hilltopads.net/*'
];

let adBlockStats = { blockedCount: 0, enabled: true };

// Detector de arquivos que devem ser baixados diretamente
function isDownloadableUrl(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const cleanUrl = url.split('?')[0].split('#')[0].toLowerCase();

    // NUNCA interceptar páginas web comuns (.asp, .aspx, .php, .jsp, .html, .htm, .shtml) como arquivo baixável
    const webPageExts = ['.asp', '.aspx', '.jsp', '.php', '.html', '.htm', '.shtml'];
    if (webPageExts.some(ext => cleanUrl.endsWith(ext))) {
      return false;
    }

    const lower = url.toLowerCase();
    // Identifica especificamente servlets de download binário (ex: DATASUS / CNES DownloadServlet)
    if (lower.includes('downloadservlet') || lower.includes('/downloadservlet')) {
      return true;
    }

    // Extensões de arquivos executáveis, compactados e bases de dados que devem ser baixados diretamente
    const downloadExtensions = [
      '.exe', '.msi', '.zip', '.rar', '.7z', '.tar', '.gz',
      '.dts', '.dbf', '.dbc', '.cnv', '.iso', '.bin', '.apk',
      '.dmg', '.rpm', '.deb'
    ];

    // Se o caminho do arquivo terminar com uma extensão de download
    if (downloadExtensions.some(ext => cleanUrl.endsWith(ext))) {
      return true;
    }

    // Se houver parâmetros de query, verifica se termina explicitamente com uma extensão compactada (ex: file=data.zip)
    const query = url.split('?')[1]?.toLowerCase() || '';
    if (query) {
      if (downloadExtensions.some(ext => query.endsWith(ext) || query.includes(ext + '&') || query.includes('=' + ext.replace('.', '')))) {
        return true;
      }
    }

    return false;
  } catch (e) {
    return false;
  }
}

// Gerenciador nativo de Download FTP (Datasus: SIASUS, SIHD, CIHA, etc.)
async function downloadFtpUrl(ftpUrl, originWin = null) {
  let client;
  let fileName = 'download';
  let localPath = '';
  const targetWin = originWin || getActiveWindow();
  try {
    const parsed = new URL(ftpUrl);
    const host = parsed.hostname;
    const port = parsed.port ? parseInt(parsed.port, 10) : 21;
    const user = parsed.username || 'anonymous';
    const password = parsed.password || 'anonymous@vortex.local';
    const remotePath = decodeURIComponent(parsed.pathname);
    fileName = path.basename(remotePath) || 'download';

    const downloadsDir = app.getPath('downloads');
    const defaultPath = path.join(downloadsDir, fileName);

    const saveRes = await dialog.showSaveDialog(targetWin || undefined, {
      title: 'Salvar Arquivo FTP Como',
      defaultPath: defaultPath,
      properties: ['showOverwriteConfirmation']
    });
    recoverWindowKeyboardFocus(targetWin);

    if (saveRes.canceled || !saveRes.filePath) {
      return;
    }
    localPath = saveRes.filePath;

    client = new ftp.Client();
    client.ftp.verbose = false;
    client.ftp.timeout = 45000;

    await client.access({
      host,
      port,
      user,
      password,
      secure: false
    });

    let totalBytes = 0;
    try {
      totalBytes = await client.size(remotePath);
    } catch (e) {
      totalBytes = 0;
    }

    if (targetWin && !targetWin.isDestroyed()) {
      targetWin.webContents.send('download-started', {
        fileName,
        totalBytes
      });
    }

    client.trackProgress(info => {
      if (targetWin && !targetWin.isDestroyed()) {
        targetWin.webContents.send('download-progress', {
          fileName,
          receivedBytes: info.bytes,
          totalBytes: totalBytes || info.bytes
        });
      }
    });

    await client.downloadTo(localPath, remotePath);

    if (targetWin && !targetWin.isDestroyed()) {
      targetWin.webContents.send('download-completed', {
        fileName,
        state: 'completed',
        savePath: localPath
      });
    }
  } catch (err) {
    console.error('Erro no download FTP do Vortex:', err);
    if (targetWin && !targetWin.isDestroyed()) {
      targetWin.webContents.send('download-completed', {
        fileName,
        state: 'interrupted',
        savePath: ''
      });
    }
  } finally {
    if (client) {
      try { client.close(); } catch (e) {}
    }
  }
}

// Inicia download HTTP/HTTPS preservando WebContents, sessão, cookies e Referer (essencial para DATASUS/CNES)
let lastDownloadUrl = '';
let lastDownloadTime = 0;
let downloadSeqCounter = 0;
const lastPageUrlByHost = new Map();
const recentDownloadHeaders = new Map();

function rememberPageUrlForHost(url) {
  try {
    if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) return;
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    lastPageUrlByHost.set(host, url);
    if (lastPageUrlByHost.size > 120) {
      const firstKey = lastPageUrlByHost.keys().next().value;
      lastPageUrlByHost.delete(firstKey);
    }
  } catch (e) {}
}

function getBestRefererForUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (lastPageUrlByHost.has(host)) return lastPageUrlByHost.get(host);
    // Fallback para subdomínios governamentais compartilhados (ex: cnes2.datasus.gov.br -> transferencia.datasus.gov.br)
    if (host.endsWith('.datasus.gov.br') || host === 'datasus.gov.br') {
      for (const [h, pageUrl] of lastPageUrlByHost.entries()) {
        if (h.endsWith('.datasus.gov.br') || h === 'datasus.gov.br') return pageUrl;
      }
    }
  } catch (e) {}
  return '';
}

function sanitizeDownloadFilename(name) {
  if (!name || typeof name !== 'string') return '';
  let cleaned = name.trim();
  try {
    if (cleaned.includes('%')) cleaned = decodeURIComponent(cleaned);
  } catch (e) {}
  cleaned = path.basename(cleaned.replace(/\\/g, '/'));
  cleaned = cleaned.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').replace(/^\.+/, '').trim();
  return cleaned;
}

function parseFilenameFromContentDisposition(headerVal) {
  if (!headerVal || typeof headerVal !== 'string') return '';
  // RFC 5987: filename*=UTF-8''TXTPROC_354000_202610.ZIP
  const starMatch = headerVal.match(/filename\*\s*=\s*(?:UTF-8''|utf-8''|[^']*'[^']*')([^;\r\n]+)/i);
  if (starMatch && starMatch[1]) {
    const name = sanitizeDownloadFilename(starMatch[1].replace(/^["']|["']$/g, ''));
    if (name) return name;
  }
  // Standard / legacy servlet: filename="TXTPROC_354000_202610.ZIP" ou filename=TXTPROC_354000_202610.ZIP
  const plainMatch = headerVal.match(/filename\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\r\n]+))/i);
  if (plainMatch) {
    const raw = plainMatch[1] || plainMatch[2] || plainMatch[3] || '';
    const name = sanitizeDownloadFilename(raw);
    if (name) return name;
  }
  return '';
}

function extractFilenameFromUrl(url) {
  if (!url || typeof url !== 'string') return '';
  const knownExtRegex = /([a-zA-Z0-9._-]+\.(?:zip|txt|csv|rar|7z|pdf|exe|msi|dbf|dbc|xls|xlsx|doc|docx|xml|json|gz|tar|cnv|dts|rtf|odt|ods|png|jpg|jpeg|bin|iso|apk))/i;
  try {
    const u = new URL(url);
    // 1. Verificar parâmetros da query string (ex: DownloadServlet?VNome=TXTPROC_354000_202610.ZIP)
    for (const [, val] of u.searchParams.entries()) {
      const m = String(val || '').match(knownExtRegex);
      if (m && m[1]) {
        const candidate = sanitizeDownloadFilename(m[1]);
        if (candidate) return candidate;
      }
    }
    // 2. Verificar a query string inteira decodificada (ex: formatos legados sem '=')
    let decodedSearch = u.search || '';
    try { decodedSearch = decodeURIComponent(decodedSearch); } catch (e) {}
    const mSearch = decodedSearch.match(knownExtRegex);
    if (mSearch && mSearch[1]) {
      const candidate = sanitizeDownloadFilename(mSearch[1]);
      if (candidate) return candidate;
    }
    // 3. Verificar o pathname caso tenha um nome de arquivo real
    const base = sanitizeDownloadFilename(path.basename(u.pathname || ''));
    if (base && knownExtRegex.test(base)) return base;
  } catch (e) {
    const mFallback = url.match(knownExtRegex);
    if (mFallback && mFallback[1]) return sanitizeDownloadFilename(mFallback[1]);
  }
  return '';
}

function inferExtensionFromMime(mimeType) {
  const m = (mimeType || '').split(';')[0].trim().toLowerCase();
  const map = {
    'application/zip': '.zip',
    'application/x-zip-compressed': '.zip',
    'application/x-zip': '.zip',
    'multipart/x-zip': '.zip',
    'application/pdf': '.pdf',
    'text/plain': '.txt',
    'text/csv': '.csv',
    'application/vnd.ms-excel': '.xls',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
    'application/msword': '.doc',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
    'application/x-rar-compressed': '.rar',
    'application/vnd.rar': '.rar',
    'application/x-7z-compressed': '.7z',
    'application/gzip': '.gz',
    'application/x-gzip': '.gz',
    'application/xml': '.xml',
    'text/xml': '.xml',
    'application/json': '.json'
  };
  return map[m] || '';
}

function resolveDownloadFilename(item) {
  const rawName = sanitizeDownloadFilename(item.getFilename ? item.getFilename() : '');
  const itemUrl = item.getURL ? item.getURL() : '';
  const chain = item.getURLChain ? item.getURLChain() : [];
  const allUrls = [itemUrl, ...chain].filter(Boolean);

  // Checa se o nome atual do Chromium é genérico de servlet ou sem extensão (ex: "DownloadServlet")
  const lowerRaw = rawName.toLowerCase();
  const rawExt = path.extname(rawName);
  const genericNames = new Set([
    'downloadservlet', 'download', 'servlet', 'getfile', 'file',
    'arquivo', 'downloadarquivo', 'export', 'index', 'unknown', 'download.do', 'download.jsp'
  ]);
  const isGenericOrNoExt = !rawName || !rawExt || genericNames.has(lowerRaw) || genericNames.has(lowerRaw.replace(rawExt.toLowerCase(), ''));

  // 1. Tenta extrair de Content-Disposition capturado em onHeadersReceived (para servlets legados)
  for (const u of allUrls) {
    const cached = recentDownloadHeaders.get(u);
    if (cached && cached.contentDisposition) {
      const cdName = parseFilenameFromContentDisposition(cached.contentDisposition);
      if (cdName && path.extname(cdName) && !genericNames.has(cdName.toLowerCase())) {
        return cdName;
      }
    }
  }

  // 2. Se o nome for genérico (ex: DownloadServlet) ou sem extensão, busca o nome real na URL (ex: TXTPROC_354000_202610.ZIP)
  if (isGenericOrNoExt) {
    for (const u of allUrls) {
      const urlFile = extractFilenameFromUrl(u);
      if (urlFile) return urlFile;
    }
  }

  // 3. Se já temos um nome válido com extensão, usar ele
  if (rawName && rawExt) return rawName;

  // 4. Inferir extensão pelo MIME type quando o servidor não informou
  const mime = (item.getMimeType ? item.getMimeType() : '') ||
    (allUrls.map(u => recentDownloadHeaders.get(u)?.contentType).find(Boolean) || '');
  const inferredExt = inferExtensionFromMime(mime);
  const baseName = rawName || 'download';
  return inferredExt ? `${baseName}${inferredExt}` : baseName;
}

function getUniqueFilePath(dir, fileName) {
  const ext = path.extname(fileName);
  const base = ext ? fileName.slice(0, -ext.length) : fileName;
  let candidate = path.join(dir, fileName);
  let counter = 1;
  while (fs.existsSync(candidate) && counter < 500) {
    candidate = path.join(dir, `${base} (${counter})${ext}`);
    counter++;
  }
  return candidate;
}

function attachDownloadHandler(targetSession, isIncognito = false) {
  if (!targetSession || targetSession.__vortexDownloadAttached) return;
  targetSession.__vortexDownloadAttached = true;

  let pendingDialogCount = 0;
  let lastPromptedDownloadUrl = '';
  let lastPromptedDownloadTime = 0;

  targetSession.on('will-download', (event, item, wc) => {
    const itemUrl = item.getURL ? item.getURL() : '';
    const itemChain = item.getURLChain ? item.getURLChain() : [];
    const originUrl = itemChain.length > 0 ? itemChain[0] : itemUrl;
    const now = Date.now();

    // Evita abrir caixas de salvar duplicadas para a mesma URL disparada em cascata
    if (originUrl && originUrl === lastPromptedDownloadUrl && (now - lastPromptedDownloadTime) < 1500) {
      console.log('[Vortex Download] Ignorando download duplicado concorrente:', originUrl);
      item.cancel();
      return;
    }
    if (pendingDialogCount > 0 && originUrl === lastPromptedDownloadUrl) {
      console.log('[Vortex Download] Diálogo já aberto para esta URL:', originUrl);
      item.cancel();
      return;
    }

    lastPromptedDownloadUrl = originUrl;
    lastPromptedDownloadTime = now;

    const resolvedFileName = resolveDownloadFilename(item);
    const downloadsDir = app.getPath('downloads');
    const defaultPath = path.join(downloadsDir, resolvedFileName);
    const targetWin = safeGetWindowFromWebContents(wc);
    const downloadId = `dl_${Date.now()}_${++downloadSeqCounter}`;
    const askBeforeSave = downloadSettings.askDownload !== false;

    let startedEmitted = false;
    let waitingForDialog = false;
    let lastProgressSent = 0;

    const sendToWin = (channel, payload) => {
      try {
        const win = (targetWin && !targetWin.isDestroyed()) ? targetWin : getActiveWindow();
        if (win && !win.isDestroyed()) {
          win.webContents.send(channel, payload);
        }
      } catch (e) {}
    };

    const getCurrentFileName = () => {
      try {
        const sp = item.getSavePath ? item.getSavePath() : '';
        if (sp) return path.basename(sp);
      } catch (e) {}
      return resolvedFileName;
    };

    const emitStartedIfNeeded = () => {
      if (startedEmitted) return;
      startedEmitted = true;
      sendToWin('download-started', {
        id: downloadId,
        fileName: getCurrentFileName(),
        totalBytes: item.getTotalBytes ? item.getTotalBytes() : 0,
        receivedBytes: item.getReceivedBytes ? item.getReceivedBytes() : 0
      });
    };

    // Fluxo nativo assíncrono do Chromium: NUNCA usar dialog.showSaveDialogSync() aqui,
    // pois travar a thread principal durante o download congela a rede e trava o arquivo em 0%.
    if (askBeforeSave) {
      waitingForDialog = true;
      pendingDialogCount++;
      try {
        if (typeof item.setSaveDialogOptions === 'function') {
          item.setSaveDialogOptions({
            title: isIncognito ? 'Salvar Arquivo Como (Guia Anônima)' : 'Salvar Arquivo Como',
            defaultPath: defaultPath,
            properties: ['showOverwriteConfirmation']
          });
        }
      } catch (err) {
        console.warn('[Vortex Download] Aviso em setSaveDialogOptions:', err.message);
      }
    } else {
      const autoPath = getUniqueFilePath(downloadsDir, resolvedFileName);
      item.setSavePath(autoPath);
      emitStartedIfNeeded();
    }

    item.on('updated', (ev, state) => {
      const currentSavePath = item.getSavePath ? item.getSavePath() : '';

      if (waitingForDialog && currentSavePath) {
        waitingForDialog = false;
        pendingDialogCount = Math.max(0, pendingDialogCount - 1);
        recoverWindowKeyboardFocus(targetWin);
      }

      if (currentSavePath) {
        emitStartedIfNeeded();
      }

      if (state === 'progressing' && startedEmitted) {
        const nowTick = Date.now();
        if (nowTick - lastProgressSent >= 120) {
          lastProgressSent = nowTick;
          sendToWin('download-progress', {
            id: downloadId,
            fileName: getCurrentFileName(),
            receivedBytes: item.getReceivedBytes ? item.getReceivedBytes() : 0,
            totalBytes: item.getTotalBytes ? item.getTotalBytes() : 0
          });
        }
      }
    });

    item.once('done', (ev, state) => {
      if (waitingForDialog) {
        waitingForDialog = false;
        pendingDialogCount = Math.max(0, pendingDialogCount - 1);
        recoverWindowKeyboardFocus(targetWin);
      }

      const finalSavePath = item.getSavePath ? item.getSavePath() : '';
      const received = item.getReceivedBytes ? item.getReceivedBytes() : 0;
      const total = item.getTotalBytes ? item.getTotalBytes() : received;

      // Se o usuário clicou em Cancelar no diálogo Salvar Como antes do download começar, encerra silenciosamente
      if (state === 'cancelled' && !startedEmitted && !finalSavePath) {
        return;
      }

      // Se o download terminou muito rápido enquanto o diálogo Salvar Como estava aberto
      if (!startedEmitted) {
        emitStartedIfNeeded();
      }

      sendToWin('download-completed', {
        id: downloadId,
        fileName: getCurrentFileName(),
        state, // 'completed', 'cancelled', 'interrupted'
        savePath: finalSavePath,
        receivedBytes: received,
        totalBytes: total || received
      });
    });
  });
}

function downloadHttpUrl(url, sourceWebContents = null, explicitReferer = '') {
  if (!url || typeof url !== 'string') return;
  const now = Date.now();
  // Evita disparos duplicados para a mesma URL em menos de 1.5 segundos
  if (url === lastDownloadUrl && (now - lastDownloadTime) < 1500) {
    return;
  }
  lastDownloadUrl = url;
  lastDownloadTime = now;

  try {
    // 1. Preferir sempre o WebContents de origem para manter sessão, cookies e Referer exatos
    if (sourceWebContents && !sourceWebContents.isDestroyed()) {
      const pageUrl = explicitReferer || (typeof sourceWebContents.getURL === 'function' ? sourceWebContents.getURL() : '');
      if (pageUrl) rememberPageUrlForHost(pageUrl);
      if (typeof sourceWebContents.downloadURL === 'function') {
        sourceWebContents.downloadURL(url);
        return;
      }
    }

    // 2. Fallback pela sessão padrão enviando Referer quando disponível (ex: DATASUS DownloadServlet)
    const referer = explicitReferer || getBestRefererForUrl(url);
    if (referer) {
      session.defaultSession.downloadURL(url, { headers: { Referer: referer } });
    } else {
      session.defaultSession.downloadURL(url);
    }
  } catch (e) {
    console.error('Erro ao baixar URL HTTP:', e);
    try {
      session.defaultSession.downloadURL(url);
    } catch (e2) {}
  }
}

let sessionInitialized = false;
function initDefaultSession() {
  if (sessionInitialized) return;
  sessionInitialized = true;

  const defaultSession = session.defaultSession;
  
  // Gerenciamento Inteligente de Permissões (Estilo Google Chrome)
  const pendingPermissionRequests = new Map();
  let permReqIdCounter = 0;

  defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    if (permission === 'openExternal') {
      callback(false);
      return;
    }

    // Identificar a URL de origem da requisição
    let origin = '';
    try {
      origin = details && details.requestingUrl ? new URL(details.requestingUrl).origin : (webContents.getURL() ? new URL(webContents.getURL()).origin : '');
    } catch(e) {
      origin = webContents.getURL() || '';
    }

    // Se for página interna ou esquema especial, libera diretamente
    if (origin.startsWith('vortex://') || origin.startsWith('about:') || origin.startsWith('chrome:')) {
      callback(true);
      return;
    }

    // Permissões comuns que o usuário deve autorizar igual ao Chrome
    const promptPermissions = ['geolocation', 'notifications', 'media', 'midi', 'pointerLock', 'clipboard-read', 'clipboard-sanitized-write'];

    if (!promptPermissions.includes(permission)) {
      callback(true);
      return;
    }

    // 1. Verifica se já existe uma decisão persistida para este domínio e permissão
    const savedDecision = getSitePermission(origin, permission);
    if (typeof savedDecision === 'boolean') {
      // Já foi autorizado ou bloqueado anteriormente: aplica sem incomodar o usuário
      callback(savedDecision);
      return;
    }

    permReqIdCounter++;
    const reqId = permReqIdCounter;
    pendingPermissionRequests.set(reqId, { callback, origin, permission });

    // Envia solicitação de permissão para a janela do Vortex
    broadcastToWindows('permission-requested', {
      requestId: reqId,
      permission,
      origin,
      url: details?.requestingUrl || webContents.getURL() || ''
    });

    // Timeout de segurança: se o usuário não responder em 30 segundos, não trava a requisição
    setTimeout(() => {
      if (pendingPermissionRequests.has(reqId)) {
        const item = pendingPermissionRequests.get(reqId);
        pendingPermissionRequests.delete(reqId);
        try { item.callback(false); } catch(e) {}
      }
    }, 30000);
  });

  defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    if (permission === 'openExternal') {
      return false;
    }
    // Verifica se há regra persistida para esta permissão
    const saved = getSitePermission(requestingOrigin, permission);
    if (typeof saved === 'boolean') {
      return saved;
    }
    return true;
  });

  ipcMain.on('permission-response', (event, { requestId, allow, origin, permission }) => {
    if (pendingPermissionRequests.has(requestId)) {
      const item = pendingPermissionRequests.get(requestId);
      pendingPermissionRequests.delete(requestId);
      const effOrigin = origin || item.origin;
      const effPermission = permission || item.permission;
      
      // Persiste a decisão do usuário para que NUNCA MAIS peça novamente para este site
      if (effOrigin && effPermission) {
        saveSitePermission(effOrigin, effPermission, !!allow);
      }
      
      try {
        item.callback(!!allow);
      } catch (e) {}
    } else if (origin && permission) {
      saveSitePermission(origin, permission, !!allow);
    }
  });

  // Bloquear rastreadores e anúncios
  defaultSession.webRequest.onBeforeRequest({ urls: TRACKER_BLOCK_LIST }, (details, callback) => {
    if (!adBlockStats.enabled) {
      callback({});
      return;
    }
    adBlockStats.blockedCount++;
    broadcastToWindows('tracker-blocked', { 
      url: details.url, 
      count: adBlockStats.blockedCount 
    });
    callback({ cancel: true });
  });

  // User-Agent padrão idêntico ao Google Chrome mais recente (garante compatibilidade 100% com WhatsApp Web, Google Docs, etc.)
  const CHROME_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

  defaultSession.setUserAgent(CHROME_USER_AGENT);

  defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    // Registra a última página visitada por host para garantir Referer em servlets de download (ex: CNES/DATASUS)
    if (details.resourceType === 'mainFrame') {
      rememberPageUrlForHost(details.url);
    }

    const lowerUrl = (details.url || '').toLowerCase();
    const isGovOrDatasus = lowerUrl.includes('.gov.br') || lowerUrl.includes('datasus');

    if (!isGovOrDatasus) {
      // DNT (Do Not Track) e GPC (Global Privacy Control)
      details.requestHeaders['DNT'] = '1';
      details.requestHeaders['Sec-GPC'] = '1';
    } else if ((lowerUrl.includes('downloadservlet') || lowerUrl.includes('download')) && !details.requestHeaders['Referer'] && !details.requestHeaders['referer']) {
      // Garante Referer válido em servlets legados do DATASUS/CNES caso a requisição venha de downloadURL
      const ref = getBestRefererForUrl(details.url);
      if (ref) details.requestHeaders['Referer'] = ref;
    }

    // Sempre envia o User-Agent oficial do Google Chrome para eliminar detecções e alertas em WhatsApp Web, DIO, etc.
    details.requestHeaders['User-Agent'] = CHROME_USER_AGENT;

    callback({ requestHeaders: details.requestHeaders });
  });

  // Política de Proteção e Bloqueio de Cookies + Cache de Content-Disposition para servlets legados
  defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders = { ...details.responseHeaders };

    // Salva Content-Disposition / Content-Type temporariamente para o resolvedor de nomes de download
    try {
      const cdKey = Object.keys(responseHeaders).find(k => k.toLowerCase() === 'content-disposition');
      const ctKey = Object.keys(responseHeaders).find(k => k.toLowerCase() === 'content-type');
      const cdVal = cdKey && Array.isArray(responseHeaders[cdKey]) ? responseHeaders[cdKey][0] : (cdKey ? responseHeaders[cdKey] : '');
      const ctVal = ctKey && Array.isArray(responseHeaders[ctKey]) ? responseHeaders[ctKey][0] : (ctKey ? responseHeaders[ctKey] : '');
      if (cdVal || (details.url && details.url.toLowerCase().includes('downloadservlet'))) {
        recentDownloadHeaders.set(details.url, {
          contentDisposition: cdVal || '',
          contentType: ctVal || '',
          ts: Date.now()
        });
        if (recentDownloadHeaders.size > 80) {
          const firstKey = recentDownloadHeaders.keys().next().value;
          recentDownloadHeaders.delete(firstKey);
        }
      }
    } catch (e) {}

    // Portais governamentais/DATASUS compartilham cookies de sessão entre subdomínios (.gov.br)
    const isGovDomain = (details.url || '').toLowerCase().includes('.gov.br');

    // Se a política for bloquear todos os cookies
    if (cookieSettings.policy === 'block_all' && !isGovDomain) {
      delete responseHeaders['set-cookie'];
      delete responseHeaders['Set-Cookie'];
      callback({ responseHeaders });
      return;
    }

    // Se a política for bloquear cookies de terceiros
    if (!isGovDomain && cookieSettings.policy === 'block_third_party' && (responseHeaders['set-cookie'] || responseHeaders['Set-Cookie'])) {
      try {
        const reqHost = new URL(details.url).hostname.toLowerCase();
        let topHost = '';
        if (details.initiator) {
          topHost = new URL(details.initiator).hostname.toLowerCase();
        } else if (details.referrer) {
          topHost = new URL(details.referrer).hostname.toLowerCase();
        }

        const getBaseDomain = (h) => {
          const parts = h.split('.');
          if (parts.length >= 2) return parts.slice(-2).join('.');
          return h;
        };

        if (topHost && getBaseDomain(reqHost) !== getBaseDomain(topHost) && details.resourceType !== 'mainFrame') {
          // Requisição de terceiro inserindo cookie de rastreamento
          delete responseHeaders['set-cookie'];
          delete responseHeaders['Set-Cookie'];
        }
      } catch (e) {}
    }

    callback({ responseHeaders });
  });

  // Gerenciador Nativo de Downloads HTTP/HTTPS do Vortex (assíncrono estilo Chrome)
  attachDownloadHandler(defaultSession, false);
}

// ── Gerenciador de Estado da Janela (Estilo Google Chrome) ──────────────────
const windowStateFile = path.join(vortexDataDir, 'window-state.json');

function loadWindowState() {
  let primaryWorkArea = { x: 0, y: 0, width: 1280, height: 820 };
  try {
    const primary = screen.getPrimaryDisplay();
    if (primary && primary.workArea) {
      primaryWorkArea = primary.workArea;
    }
  } catch (e) {}

  // Padrão Google Chrome: primeira inicialização abre MAXIMIZADO preenchendo toda a tela
  const state = {
    x: undefined,
    y: undefined,
    width: Math.min(1366, primaryWorkArea.width || 1280),
    height: Math.min(860, primaryWorkArea.height || 820),
    isMaximized: true
  };

  try {
    if (fs.existsSync(windowStateFile)) {
      const saved = JSON.parse(fs.readFileSync(windowStateFile, 'utf8'));
      if (typeof saved.isMaximized === 'boolean') {
        state.isMaximized = saved.isMaximized;
      }
      if (Number.isInteger(saved.width) && saved.width >= 600) {
        state.width = saved.width;
      }
      if (Number.isInteger(saved.height) && saved.height >= 400) {
        state.height = saved.height;
      }
      if (Number.isInteger(saved.x) && Number.isInteger(saved.y)) {
        // Valida se as coordenadas salvas ainda estão visíveis em algum monitor atualmente conectado
        try {
          const displays = screen.getAllDisplays();
          const isVisible = displays.some(d => {
            const b = d.bounds;
            return (
              saved.x >= b.x - 20 &&
              saved.x < b.x + b.width - 50 &&
              saved.y >= b.y - 20 &&
              saved.y < b.y + b.height - 50
            );
          });
          if (isVisible) {
            state.x = saved.x;
            state.y = saved.y;
          }
        } catch (e) {}
      }
    }
  } catch (err) {
    console.warn('[WindowState] Falha ao ler estado salvo:', err.message);
  }

  return state;
}

let saveWindowStateTimer = null;
function saveWindowState(win) {
  if (!win || win.isDestroyed()) return;
  try {
    const isMax = win.isMaximized();
    let bounds = {};
    if (!isMax && !win.isMinimized() && !win.isFullScreen()) {
      bounds = win.getNormalBounds ? win.getNormalBounds() : win.getBounds();
    } else if (win.getNormalBounds) {
      bounds = win.getNormalBounds();
    }

    const state = {
      isMaximized: isMax,
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height
    };
    fs.writeFileSync(windowStateFile, JSON.stringify(state, null, 2), 'utf8');
  } catch (e) {}
}

function debouncedSaveWindowState(win) {
  if (saveWindowStateTimer) clearTimeout(saveWindowStateTimer);
  saveWindowStateTimer = setTimeout(() => {
    saveWindowState(win);
  }, 400);
}

function createWindow() {
  const appIconPath = path.join(__dirname, 'assets', 'icon.png');
  const winState = loadWindowState();

  const win = new BrowserWindow({
    x: winState.x,
    y: winState.y,
    width: winState.width,
    height: winState.height,
    minWidth: 900,
    minHeight: 600,
    show: false, // Inicia invisível para aplicar o estado maximizado suavemente sem "pulo" visual
    icon: fs.existsSync(appIconPath) ? appIconPath : undefined,
    frame: false, // Frame customizado moderno / minimalista estilo Dev
    backgroundColor: '#0a0d14',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      webviewTag: true, // Habilita tags <webview> para isolamento de abas
      plugins: true     // Habilita visualizador de PDF embutido (evita abrir o Edge para PDFs)
    }
  });

  mainWindow = win;

  // Se o usuário fechou maximizado (ou é o primeiro acesso), abre maximizado
  if (winState.isMaximized) {
    win.maximize();
  }

  win.once('ready-to-show', () => {
    if (winState.isMaximized && !win.isMaximized()) {
      win.maximize();
    }
    win.show();
    try {
      win.webContents.send('window-maximized-change', win.isMaximized());
    } catch (e) {}
  });

  win.loadFile('index.html');

  // Monitora redimensionamento e movimento para persistir como no Google Chrome
  win.on('resize', () => {
    if (!win.isMaximized() && !win.isMinimized()) {
      debouncedSaveWindowState(win);
    }
  });

  win.on('move', () => {
    if (!win.isMaximized() && !win.isMinimized()) {
      debouncedSaveWindowState(win);
    }
  });

  win.on('maximize', () => {
    debouncedSaveWindowState(win);
    try {
      win.webContents.send('window-maximized-change', true);
    } catch (e) {}
  });

  win.on('unmaximize', () => {
    debouncedSaveWindowState(win);
    try {
      win.webContents.send('window-maximized-change', false);
    } catch (e) {}
  });

  win.on('close', () => {
    saveWindowState(win);
  });

  win.on('focus', () => {
    mainWindow = win;
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      const remaining = BrowserWindow.getAllWindows().filter(w => w !== win && !w.isDestroyed());
      mainWindow = remaining.length > 0 ? remaining[remaining.length - 1] : null;
    }
  });

  return win;
}

// IPC Controls da Janela Customizada
ipcMain.handle('window-is-maximized', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender) || getActiveWindow();
  return win && !win.isDestroyed() ? win.isMaximized() : false;
});

ipcMain.on('window-minimize', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender) || getActiveWindow();
  if (win && !win.isDestroyed()) win.minimize();
});

ipcMain.on('window-maximize', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender) || getActiveWindow();
  if (win && !win.isDestroyed()) {
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
    debouncedSaveWindowState(win);
  }
});

ipcMain.on('window-close', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender) || getActiveWindow();
  if (win && !win.isDestroyed()) {
    saveWindowState(win);
    win.close();
  }
});

ipcMain.on('get-block-stats', (event) => {
  event.returnValue = adBlockStats;
});

// Posição física e instantânea do mouse relativo à janela Vortex para o menu de contexto abrir exatamente na ponta da seta (igual ao Chrome)
function resolveCursorPoint(event) {
  try {
    const point = screen.getCursorScreenPoint();
    const win = (event && event.sender && BrowserWindow.fromWebContents(event.sender)) || getActiveWindow();
    if (win && !win.isDestroyed()) {
      const winBounds = win.getContentBounds ? win.getContentBounds() : win.getBounds();
      return { 
        x: Math.round(point.x - winBounds.x), 
        y: Math.round(point.y - winBounds.y) 
      };
    }
    return point;
  } catch (e) {
    return null;
  }
}

ipcMain.on('get-cursor-point', (event) => {
  event.returnValue = resolveCursorPoint(event);
});

ipcMain.handle('get-cursor-point', async (event) => {
  return resolveCursorPoint(event);
});

ipcMain.on('recover-keyboard-focus', (event) => {
  if (!isTrustedSender(event)) return;
  const win = BrowserWindow.fromWebContents(event.sender) || getActiveWindow();
  recoverWindowKeyboardFocus(win);
});

ipcMain.on('set-adblock-enabled', (event, enabled) => {
  if (!isTrustedSender(event)) return;
  adBlockStats.enabled = !!enabled;
});

ipcMain.handle('get-downloads-path', () => {
  return app.getPath('downloads');
});

ipcMain.handle('get-download-settings', () => {
  return downloadSettings;
});

ipcMain.handle('set-download-settings', (event, settings) => {
  if (!isTrustedSender(event)) return { success: false };
  if (settings && typeof settings === 'object') {
    saveDownloadSettings({ askDownload: settings.askDownload !== false });
  }
  return { success: true, settings: downloadSettings };
});

// IPC para acionar download FTP
ipcMain.on('download-ftp', (event, url) => {
  if (!isTrustedSender(event)) return;
  const win = BrowserWindow.fromWebContents(event.sender) || getActiveWindow();
  if (url) downloadFtpUrl(url, win);
});

// IPC para acionar download HTTP (aceita string URL ou { url, referer, webContentsId })
ipcMain.on('download-url', (event, payload) => {
  if (!isTrustedSender(event)) return;
  let url = '';
  let referer = '';
  let sourceWc = null;
  if (typeof payload === 'string') {
    url = payload;
  } else if (payload && typeof payload === 'object') {
    url = payload.url || '';
    referer = payload.referer || '';
    if (payload.webContentsId) {
      try { sourceWc = webContents.fromId(payload.webContentsId); } catch (e) {}
    }
  }
  if (url) downloadHttpUrl(url, sourceWc, referer);
});

// IPC para mostrar arquivo baixado na pasta
ipcMain.on('show-item-in-folder', (event, fullPath) => {
  if (!isTrustedSender(event)) return;
  if (fullPath && typeof fullPath === 'string' && !fullPath.startsWith('\\\\') && fs.existsSync(fullPath)) {
    shell.showItemInFolder(fullPath);
  } else {
    shell.openPath(app.getPath('downloads'));
  }
});

// IPC para abrir arquivo baixado (bloqueia caminhos UNC remotos por segurança)
ipcMain.on('open-path', (event, fullPath) => {
  if (!isTrustedSender(event)) return;
  if (fullPath && typeof fullPath === 'string' && !fullPath.startsWith('\\\\') && fs.existsSync(fullPath)) {
    shell.openPath(fullPath);
  }
});

// IPC para descompactar arquivo .ZIP automaticamente (Super Download Manager / CNES TXT)
ipcMain.handle('extract-zip', async (event, zipFilePath) => {
  if (!isTrustedSender(event)) return { success: false, error: 'Acesso negado' };
  if (!zipFilePath || typeof zipFilePath !== 'string' || zipFilePath.startsWith('\\\\') || !fs.existsSync(zipFilePath)) {
    return { success: false, error: 'Arquivo ZIP não encontrado no disco.' };
  }
  try {
    const ext = path.extname(zipFilePath).toLowerCase();
    if (ext !== '.zip') {
      return { success: false, error: 'Apenas arquivos .zip são suportados para extração automática.' };
    }
    const baseName = path.basename(zipFilePath, ext);
    const parentDir = path.dirname(zipFilePath);
    const targetFolder = path.join(parentDir, baseName);

    if (!fs.existsSync(targetFolder)) {
      fs.mkdirSync(targetFolder, { recursive: true });
    }

    const { execFile } = require('child_process');
    await new Promise((resolve, reject) => {
      execFile(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Expand-Archive -LiteralPath $env:VORTEX_ZIP_SRC -DestinationPath $env:VORTEX_ZIP_DST -Force'
        ],
        {
          timeout: 60000,
          env: {
            ...process.env,
            VORTEX_ZIP_SRC: zipFilePath,
            VORTEX_ZIP_DST: targetFolder
          }
        },
        (err) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });

    // Lista arquivos extraídos para retorno rápido
    let extractedFiles = [];
    try {
      extractedFiles = fs.readdirSync(targetFolder).map(f => ({
        name: f,
        path: path.join(targetFolder, f),
        size: fs.statSync(path.join(targetFolder, f)).size
      }));
    } catch (e) {}

    shell.openPath(targetFolder);
    return { success: true, folderPath: targetFolder, files: extractedFiles };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// IPC para ler prévia de arquivo TXT/CSV (Visualizador de Tabelas CNES/DATASUS)
ipcMain.handle('read-text-file-preview', async (event, filePath) => {
  if (!isTrustedSender(event)) return { success: false, error: 'Acesso negado' };
  try {
    let targetPath = filePath;
    if (!targetPath) {
      const win = BrowserWindow.fromWebContents(event.sender) || getActiveWindow();
      const openRes = await dialog.showOpenDialog(win || undefined, {
        title: 'Abrir Arquivo TXT / CSV no Visualizador Vortex',
        defaultPath: app.getPath('downloads'),
        properties: ['openFile'],
        filters: [
          { name: 'Arquivos de Dados (TXT, CSV, LOG, DBC)', extensions: ['txt', 'csv', 'tsv', 'log', 'dat', 'ini', 'json', 'xml'] },
          { name: 'Todos os Arquivos', extensions: ['*'] }
        ]
      });
      recoverWindowKeyboardFocus(win);
      if (openRes.canceled || !openRes.filePaths || !openRes.filePaths.length) return { success: false, canceled: true };
      targetPath = openRes.filePaths[0];
    }

    if (!fs.existsSync(targetPath)) {
      return { success: false, error: 'Arquivo não encontrado.' };
    }

    const stats = fs.statSync(targetPath);
    // Lê até os primeiros 256 KB para visualização ultrarrápida sem travar a RAM
    const maxBytes = Math.min(stats.size, 256 * 1024);
    const fd = fs.openSync(targetPath, 'r');
    const buffer = Buffer.alloc(maxBytes);
    fs.readSync(fd, buffer, 0, maxBytes, 0);
    fs.closeSync(fd);

    const content = buffer.toString('latin1'); // CNES/DATASUS usa ISO-8859-1 / latin1 ou UTF-8
    return {
      success: true,
      fileName: path.basename(targetPath),
      filePath: targetPath,
      totalSize: stats.size,
      truncated: stats.size > maxBytes,
      content
    };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// IPC para Tradução Nativa In-Place estilo Google Chrome (sem sair da URL e sem quebrar o site)
function fetchGoogleTranslateChunk(textChunk, targetLang = 'pt') {
  return new Promise((resolve) => {
    const https = require('https');
    const pathUrl = `/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(textChunk)}`;
    const req = https.request(
      {
        hostname: 'translate.googleapis.com',
        path: pathUrl,
        method: 'GET',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'
        }
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed) && Array.isArray(parsed[0])) {
              const fullTranslated = parsed[0].map((part) => (part && part[0]) ? part[0] : '').join('');
              const detectedLang = parsed[2] || 'auto';
              resolve({ ok: true, text: fullTranslated, detectedLang });
              return;
            }
          } catch (e) {}
          resolve({ ok: false, text: textChunk, detectedLang: 'auto' });
        });
      }
    );
    req.on('error', () => resolve({ ok: false, text: textChunk, detectedLang: 'auto' }));
    req.setTimeout(8000, () => {
      req.destroy();
      resolve({ ok: false, text: textChunk, detectedLang: 'auto' });
    });
    req.end();
  });
}

ipcMain.handle('translate-batch', async (event, { texts, targetLang = 'pt' }) => {
  if (!isTrustedSender(event)) return { success: false, translations: [] };
  if (!Array.isArray(texts) || texts.length === 0) return { success: true, translations: [] };

  try {
    // Agrupa textos em lotes de até ~1400 caracteres separados por quebra de linha
    const batches = [];
    let currentBatch = [];
    let currentLen = 0;

    for (let i = 0; i < texts.length; i++) {
      const cleanLine = String(texts[i] || '').replace(/[\r\n]+/g, ' ').trim();
      if (currentLen + cleanLine.length > 1400 && currentBatch.length > 0) {
        batches.push(currentBatch);
        currentBatch = [];
        currentLen = 0;
      }
      currentBatch.push({ index: i, text: cleanLine });
      currentLen += cleanLine.length + 1;
    }
    if (currentBatch.length > 0) batches.push(currentBatch);

    const results = new Array(texts.length);
    let detectedSourceLang = 'auto';

    // Processa em paralelo (até 5 lotes por vez para máxima velocidade)
    const CONCURRENCY = 5;
    for (let b = 0; b < batches.length; b += CONCURRENCY) {
      const slice = batches.slice(b, b + CONCURRENCY);
      await Promise.all(
        slice.map(async (batch) => {
          const joined = batch.map((item) => item.text).join('\n');
          const res = await fetchGoogleTranslateChunk(joined, targetLang);
          if (res.detectedLang && res.detectedLang !== 'auto') {
            detectedSourceLang = res.detectedLang;
          }
          const splitLines = res.text.split('\n');
          for (let j = 0; j < batch.length; j++) {
            results[batch[j].index] = (splitLines[j] !== undefined ? splitLines[j] : batch[j].text).trim();
          }
        })
      );
    }

    return { success: true, translations: results, detectedLang: detectedSourceLang };
  } catch (err) {
    return { success: false, error: err.message, translations: texts };
  }
});

// Limpeza de rastros ao fechar / modo privado
ipcMain.on('clear-browsing-data', async (event) => {
  if (!isTrustedSender(event)) return;
  await session.defaultSession.clearStorageData({
    storages: ['cookies', 'localstorage', 'cache']
  });
  event.sender.send('browsing-data-cleared');
});

// Abertura de nova janela isolada
ipcMain.on('open-new-window', (event) => {
  if (!isTrustedSender(event)) return;
  createWindow();
});

// ── Validação Estrita de Remetente (Prevenção de Ataques IPC) ───────────
// Garante que APENAS a janela nativa do próprio Vortex possa acessar o cofre de senhas
function isTrustedSender(event) {
  if (!event || !event.sender) return false;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return false;
  return event.sender.id === win.webContents.id;
}

// ── IPC Handlers: Gerenciamento Avançado de Cookies e Segurança de Sites ─────
ipcMain.handle('get-cookies', async (event, filter = {}) => {
  if (!isTrustedSender(event)) return { success: false, cookies: [] };
  try {
    const cookies = await session.defaultSession.cookies.get(filter || {});
    return { success: true, cookies };
  } catch (err) {
    return { success: false, error: err.message, cookies: [] };
  }
});

ipcMain.handle('delete-cookie', async (event, { url, name }) => {
  if (!isTrustedSender(event)) return { success: false, error: 'Acesso negado' };
  try {
    if (!url || !name) return { success: false, error: 'Parâmetros inválidos' };
    await session.defaultSession.cookies.remove(url, name);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('clear-cookies-domain', async (event, domain) => {
  if (!isTrustedSender(event)) return { success: false, error: 'Acesso negado' };
  try {
    if (!domain) return { success: false, error: 'Domínio inválido' };
    const cookies = await session.defaultSession.cookies.get({ domain });
    let removed = 0;
    for (const c of cookies) {
      const protocol = c.secure ? 'https' : 'http';
      const cleanDomain = c.domain.startsWith('.') ? c.domain.substring(1) : c.domain;
      const url = `${protocol}://${cleanDomain}${c.path || '/'}`;
      try {
        await session.defaultSession.cookies.remove(url, c.name);
        removed++;
      } catch (e) {}
    }
    return { success: true, count: removed };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('clear-all-cookies', async (event) => {
  if (!isTrustedSender(event)) return { success: false, error: 'Acesso negado' };
  try {
    await session.defaultSession.clearStorageData({ storages: ['cookies'] });
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('get-site-security-info', async (event, pageUrl) => {
  if (!isTrustedSender(event)) return { success: false };
  try {
    if (!pageUrl || pageUrl.startsWith('about:') || pageUrl.startsWith('vortex://')) {
      return { 
        success: true,
        isInternal: true, 
        secure: true, 
        protocol: 'vortex://', 
        domain: 'vortex://interna', 
        cookieCount: 0, 
        cookies: [] 
      };
    }
    let urlObj;
    try {
      urlObj = new URL(pageUrl);
    } catch(e) {
      return { success: false, isInternal: false, secure: false, error: 'URL inválida', cookieCount: 0, cookies: [] };
    }
    const domain = urlObj.hostname;
    const cookies = await session.defaultSession.cookies.get({ domain });
    return {
      success: true,
      domain,
      protocol: urlObj.protocol,
      isHttps: urlObj.protocol === 'https:',
      cookieCount: cookies.length,
      cookies: cookies.map(c => ({
        name: c.name,
        value: c.value ? (c.value.length > 50 ? c.value.substring(0, 50) + '...' : c.value) : '',
        domain: c.domain,
        path: c.path,
        secure: !!c.secure,
        httpOnly: !!c.httpOnly,
        session: !!c.session,
        expires: c.expirationDate ? new Date(c.expirationDate * 1000).toLocaleDateString('pt-BR') : 'Sessão'
      }))
    };
  } catch (err) {
    return { success: false, error: err.message, cookieCount: 0, cookies: [] };
  }
});

ipcMain.handle('get-cookie-settings', (event) => {
  if (!isTrustedSender(event)) return cookieSettings;
  return cookieSettings;
});

ipcMain.handle('set-cookie-settings', (event, newSettings) => {
  if (!isTrustedSender(event)) return { success: false };
  saveCookieSettings(newSettings);
  return { success: true, settings: cookieSettings };
});

// ── IPC Handlers: Gerenciador de Senhas e Sincronização por E-mail ─────
ipcMain.handle('get-saved-passwords', (event) => {
  if (!isTrustedSender(event)) return [];
  return loadPasswords();
});

ipcMain.handle('save-password', (event, entry) => {
  if (!isTrustedSender(event)) return { success: false, error: 'Acesso negado' };
  if (!entry || !entry.url || !entry.password) return { success: false };
  const list = loadPasswords();
  const index = list.findIndex(item => item.url === entry.url && item.username === entry.username);
  const now = Date.now();
  if (index >= 0) {
    list[index] = { ...list[index], ...entry, updatedAt: now };
  } else {
    list.push({
      id: 'pwd_' + now + '_' + Math.random().toString(36).slice(2, 7),
      url: entry.url,
      domain: entry.domain || (new URL(entry.url).hostname),
      username: entry.username || '',
      password: entry.password,
      createdAt: now,
      updatedAt: now
    });
  }
  const ok = savePasswords(list);
  return { success: ok, passwords: list };
});

ipcMain.handle('delete-password', (event, id) => {
  if (!isTrustedSender(event)) return { success: false, error: 'Acesso negado' };
  let list = loadPasswords();
  list = list.filter(item => item.id !== id);
  const ok = savePasswords(list);
  return { success: ok, passwords: list };
});

ipcMain.handle('get-user-profile', (event) => {
  if (!isTrustedSender(event)) return null;
  // Retorna APENAS o perfil salvo pelo próprio usuário no Vortex.
  // NUNCA lê dados de outros navegadores automaticamente.
  // O usuário deve conectar seu perfil manualmente pela interface.
  return loadUserProfile();
});

ipcMain.handle('sync-chrome-data', () => {
  try {
    const chromeUserData = path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'User Data');
    const defaultProfile = path.join(chromeUserData, 'Default');
    const prefFile = path.join(defaultProfile, 'Preferences');
    const bookmarksFile = path.join(defaultProfile, 'Bookmarks');
    const photoFile = path.join(defaultProfile, 'Google Profile Picture.png');

    let profile = loadUserProfile();
    let importedBookmarks = [];
    let photoData = '';

    // 1. Extrair foto do perfil
    if (fs.existsSync(photoFile)) {
      const imgBuf = fs.readFileSync(photoFile);
      if (imgBuf && imgBuf.length > 0) {
        photoData = `data:image/png;base64,${imgBuf.toString('base64')}`;
        profile.photoUrl = photoData;
      }
    }

    // 2. Extrair dados da conta Google logada no Chrome
    if (fs.existsSync(prefFile)) {
      const prefData = JSON.parse(fs.readFileSync(prefFile, 'utf8'));
      const acc = prefData.account_info?.[0] || {};
      const foundEmail = acc.email || prefData.google?.services?.signin?.email;
      const foundName = acc.full_name || prefData.profile?.name;
      if (foundEmail) {
        profile.email = foundEmail;
        profile.name = foundName || foundEmail.split('@')[0];
        profile.syncEnabled = true;
      }
      if (!photoData && acc.picture_url) {
        profile.photoUrl = acc.picture_url;
      }
      saveUserProfile(profile);
    }

    // 3. Extrair Favoritos
    if (fs.existsSync(bookmarksFile)) {
      const bData = JSON.parse(fs.readFileSync(bookmarksFile, 'utf8'));
      function extract(node, list = []) {
        if (!node) return list;
        if (node.type === 'url' && node.url) {
          list.push({ title: node.name || node.url, url: node.url, icon: '⭐' });
        }
        if (Array.isArray(node.children)) {
          node.children.forEach(c => extract(c, list));
        }
        return list;
      }
      const b1 = extract(bData.roots?.bookmark_bar);
      const b2 = extract(bData.roots?.other);
      importedBookmarks = [...b1, ...b2];
    }

    return {
      success: true,
      profile,
      bookmarks: importedBookmarks,
      bookmarksCount: importedBookmarks.length
    };
  } catch(err) {
    console.error('Erro ao sincronizar dados do Chrome:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('save-user-profile', (event, profile) => {
  const current = loadUserProfile();
  const updated = { ...current, ...profile, lastSync: Date.now() };
  const ok = saveUserProfile(updated);
  return { success: ok, profile: updated };
});

ipcMain.handle('export-vault', (event) => {
  if (!isTrustedSender(event)) return null;
  const passwords = loadPasswords();
  const profile = loadUserProfile();
  const vaultPayload = {
    vortexVersion: app.getVersion(),
    exportDate: new Date().toISOString(),
    profile,
    passwords
  };
  return JSON.stringify(vaultPayload, null, 2);
});

ipcMain.handle('import-vault', (event, jsonString) => {
  if (!isTrustedSender(event)) return { success: false, count: 0, error: 'Acesso negado' };
  try {
    const data = JSON.parse(jsonString);
    if (Array.isArray(data.passwords)) {
      const current = loadPasswords();
      const map = new Map();
      current.forEach(p => map.set(`${p.domain || p.url}_${p.username}`, p));
      data.passwords.forEach(p => {
        const key = `${p.domain || p.url}_${p.username}`;
        map.set(key, { ...p, id: p.id || ('pwd_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7)) });
      });
      const merged = Array.from(map.values());
      savePasswords(merged);
      if (data.profile && data.profile.email) {
        saveUserProfile(data.profile);
      }
      return { success: true, count: merged.length };
    }
  } catch (e) {
    console.error('Erro ao importar cofre:', e);
  }
  return { success: false, count: 0 };
});


// ── Modo Anônimo / Privado ───────────────────────────────────────────
// Cada chamada cria uma partição única completamente isolada:
//   - Sem cookies persistentes, sem cache, sem localStorage, sem sessão salva
//   - Bloqueio de rastreadores igual ao modo normal
//   - Não aparece no histórico

ipcMain.on('open-private-tab', (event, initialUrl) => {
  // Gera uma partição única para este tab anônimo (memória volátil, sem persistência)
  const partitionId = `incognito-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const privateSession = session.fromPartition(partitionId, { cache: false });
  activePrivateSessions.add(privateSession);

  // Aplica proxy da VPN caso já esteja conectada
  if (vpnState.connected && vpnState.proxyHost && vpnState.proxyPort) {
    privateSession.setProxy({ proxyRules: `socks5://${vpnState.proxyHost}:${vpnState.proxyPort}` }).catch(() => {});
  }

  // Copiar bloqueio de rastreadores para a sessão anônima
  privateSession.webRequest.onBeforeRequest({ urls: TRACKER_BLOCK_LIST }, (details, callback) => {
    if (!adBlockStats.enabled) { callback({}); return; }
    adBlockStats.blockedCount++;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('tracker-blocked', { url: details.url, count: adBlockStats.blockedCount });
    }
    callback({ cancel: true });
  });

  // Aplicar headers de privacidade na sessão anônima
  privateSession.webRequest.onBeforeSendHeaders((details, callback) => {
    details.requestHeaders['DNT'] = '1';
    details.requestHeaders['Sec-GPC'] = '1';
    callback({ requestHeaders: details.requestHeaders });
  });

  // Gerenciar downloads na sessão anônima (assíncrono e unificado)
  attachDownloadHandler(privateSession, true);

  // Informar o renderer qual partição usar e qual URL carregar
  if (!event.sender.isDestroyed()) {
    event.sender.send('private-tab-ready', {
      partition: partitionId,
      url: initialUrl || null
    });
  }
});


// ── VPN Gratuita Integrada (Vortex Secure Tunnel) ────────────────────────
// Usa servidores SOCKS5/HTTP dinâmicos testados em tempo real por região.
// 100% gratuito, sem cadastro ou chaves de API.
let vpnState = {
  connected: false,
  region: 'auto',
  proxyHost: null,
  proxyPort: null,
  protocol: 'direct'
};

const activePrivateSessions = new Set();

function testSocks5Connection(ip, port, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host: ip, port: parseInt(port, 10), timeout: timeoutMs });
    s.on('connect', () => { s.write(Buffer.from([0x05, 0x01, 0x00])); });
    s.on('data', (d) => { s.destroy(); resolve(d[0] === 0x05 && d[1] === 0x00); });
    s.on('error', () => resolve(false));
    s.on('timeout', () => { s.destroy(); resolve(false); });
  });
}

function fetchLiveRegionalProxy(regionCode) {
  return new Promise((resolve) => {
    const url = (!regionCode || regionCode === 'auto')
      ? 'https://proxmint.com/api/free-proxies?protocol=socks5&pageSize=8'
      : `https://proxmint.com/api/free-proxies?protocol=socks5&country=${encodeURIComponent(regionCode)}&pageSize=8`;

    const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 4000 }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', async () => {
        try {
          const json = JSON.parse(data);
          const candidates = json.rows || [];
          for (const cand of candidates) {
            const isAlive = await testSocks5Connection(cand.ip, cand.port, 2000);
            if (isAlive) {
              resolve({ host: cand.ip, port: cand.port, protocol: 'socks5', country: cand.countryCode });
              return;
            }
          }
        } catch (e) {}
        resolve(null);
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

async function applyProxyToAllSessions(proxyConfig) {
  const sessionsToUpdate = [session.defaultSession, ...activePrivateSessions];
  for (const sess of sessionsToUpdate) {
    try {
      if (sess && !sess.isDestroyed?.()) {
        await sess.setProxy(proxyConfig);
      }
    } catch (e) {
      console.error('Erro ao aplicar proxy na sessão:', e);
    }
  }
}

ipcMain.handle('set-vpn-proxy', async (event, { enable, region }) => {
  try {
    if (enable) {
      // 1. Tenta resolver um servidor ativo dinamicamente com teste de conexão SOCKS5
      let liveServer = await fetchLiveRegionalProxy(region);
      
      // 2. Se a região específica não tiver resposta em 4s, tenta a melhor localização (auto)
      if (!liveServer && region !== 'auto') {
        liveServer = await fetchLiveRegionalProxy('auto');
      }

      // 3. Fallback estável de contingência
      if (!liveServer) {
        liveServer = { host: '107.174.30.92', port: 1080, protocol: 'socks5', country: 'us' };
      }

      const proxyRules = `socks5://${liveServer.host}:${liveServer.port}`;
      await applyProxyToAllSessions({ proxyRules });

      vpnState = {
        connected: true,
        region: region || 'auto',
        proxyHost: liveServer.host,
        proxyPort: liveServer.port,
        protocol: liveServer.protocol
      };
    } else {
      await applyProxyToAllSessions({ proxyRules: 'direct://' });
      vpnState = {
        connected: false,
        region: region || 'auto',
        proxyHost: null,
        proxyPort: null,
        protocol: 'direct'
      };
    }
    return { success: true, ...vpnState };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('get-vpn-status', async () => {
  return { success: true, ...vpnState };
});

ipcMain.handle('get-app-version', () => {
  return app.getVersion();
});

// ── DevTools Acoplado — Electron 33+ (setDevToolsWebContents foi removido no Electron 28+)
// Usa openDevTools({ mode: 'right' }) que é o método oficial suportado.
// O DevTools abre nativo do Chromium acoplado à direita da webview, igual ao Chrome.

ipcMain.handle('dock-devtools', async (event, { targetWebContentsId, devtoolsWebContentsId, x, y }) => {
  try {
    const targetWc = webContents.fromId(targetWebContentsId);
    if (!targetWc || targetWc.isDestroyed()) {
      return { success: false, error: 'WebContents não encontrado' };
    }

    let dockedInContainer = false;
    if (devtoolsWebContentsId) {
      const devtoolsWc = webContents.fromId(devtoolsWebContentsId);
      if (devtoolsWc && !devtoolsWc.isDestroyed() && typeof targetWc.setDevToolsWebContents === 'function') {
        try {
          targetWc.setDevToolsWebContents(devtoolsWc);
          targetWc.openDevTools();
          dockedInContainer = true;
        } catch (e) {
          console.warn('setDevToolsWebContents falhou, usando modo dock lateral:', e.message);
        }
      }
    }

    if (!dockedInContainer) {
      targetWc.openDevTools({ mode: 'right' });
    }

    // Coordenadas para inspeção de elemento
    // Se x e y não foram especificados (ex: F12 ou clique no botão), usa (100, 100) para forçar o Chromium
    // a inicializar o DOM agent e renderizar a árvore de código HTML imediatamente na primeira abertura!
    const px = (typeof x === 'number') ? Math.max(0, Math.round(x)) : 100;
    const py = (typeof y === 'number') ? Math.max(0, Math.round(y)) : 100;

    const doInspect = () => {
      try {
        if (!targetWc.isDestroyed()) {
          targetWc.inspectElement(px, py);
        }
      } catch (e) {}
    };

    setTimeout(doInspect, 150);
    setTimeout(doInspect, 450);
    setTimeout(doInspect, 800);

    return { success: true, dockedInContainer };
  } catch (err) {
    console.error('Erro ao acoplar DevTools:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('open-devtools', async (event, { targetWebContentsId, mode, x, y }) => {
  try {
    const targetWc = webContents.fromId(targetWebContentsId);
    if (!targetWc || targetWc.isDestroyed()) {
      return { success: false, error: 'WebContents não encontrado' };
    }
    const devMode = mode || 'detach';
    targetWc.openDevTools({ mode: devMode });

    const px = (typeof x === 'number') ? Math.max(0, Math.round(x)) : 100;
    const py = (typeof y === 'number') ? Math.max(0, Math.round(y)) : 100;
    setTimeout(() => {
      try {
        if (!targetWc.isDestroyed()) targetWc.inspectElement(px, py);
      } catch(e) {}
    }, 200);
    return { success: true };
  } catch (err) {
    console.error('Erro ao abrir DevTools:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('close-devtools', async (event, { targetWebContentsId }) => {
  try {
    const targetWc = webContents.fromId(targetWebContentsId);
    if (targetWc && !targetWc.isDestroyed()) {
      targetWc.closeDevTools();
      return { success: true };
    }
  } catch (err) {
    return { success: false, error: err.message };
  }
  return { success: false };
});

ipcMain.handle('is-devtools-open', async (event, { targetWebContentsId }) => {
  try {
    const targetWc = webContents.fromId(targetWebContentsId);
    if (targetWc && !targetWc.isDestroyed()) {
      return { open: targetWc.isDevToolsOpened() };
    }
  } catch (err) {}
  return { open: false };
});

// Captura de tela da página ativa (Screenshot)
ipcMain.handle('capture-page', async (event, { targetWebContentsId }) => {
  try {
    let wc = null;
    if (targetWebContentsId) {
      wc = webContents.fromId(targetWebContentsId);
    }
    if (!wc || wc.isDestroyed()) {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (win && !win.isDestroyed()) {
        const img = await win.capturePage();
        return { success: true, dataUrl: img.toDataURL() };
      }
      return { success: false, error: 'WebContents não encontrado' };
    }
    const image = await wc.capturePage();
    return { success: true, dataUrl: image.toDataURL() };
  } catch (err) {
    console.error('Erro ao capturar tela:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('save-screenshot-dialog', async (event, { dataUrl, defaultName }) => {
  if (!isTrustedSender(event)) return { success: false, error: 'Acesso negado' };
  try {
    const win = BrowserWindow.fromWebContents(event.sender) || getActiveWindow();
    const base64Data = dataUrl.replace(/^data:image\/png;base64,/, '');
    const buffer = Buffer.from(base64Data, 'base64');

    const saveRes = await dialog.showSaveDialog(win || undefined, {
      title: 'Salvar Captura de Tela',
      defaultPath: path.join(app.getPath('pictures') || app.getPath('downloads'), defaultName || `Vortex_Screenshot_${Date.now()}.png`),
      filters: [{ name: 'Imagens PNG', extensions: ['png'] }]
    });
    recoverWindowKeyboardFocus(win);

    if (!saveRes.canceled && saveRes.filePath) {
      fs.writeFileSync(saveRes.filePath, buffer);
      return { success: true, path: saveRes.filePath };
    }
    return { success: false, canceled: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── Sistema de Atualizações Automáticas (Auto-Updater / GitHub Releases) ──
// Compara versões semver
function isNewerVersion(remote, local) {
  if (!remote || !local) return false;
  const r = remote.replace(/^v/, '').split('.').map(n => parseInt(n, 10));
  const l = local.replace(/^v/, '').split('.').map(n => parseInt(n, 10));
  for (let i = 0; i < Math.max(r.length, l.length); i++) {
    const rv = r[i] || 0;
    const lv = l[i] || 0;
    if (rv > lv) return true;
    if (rv < lv) return false;
  }
  return false;
}

// Fallback direto via API pública do GitHub (caso autoUpdater falhe ou em ambiente de desenvolvimento)
function checkGitHubReleaseDirect() {
  return new Promise((resolve) => {
    const https = require('https');
    const headers = {
      'User-Agent': 'VortexBrowser-AutoUpdater'
    };
    if (process.env.GH_TOKEN) {
      headers['Authorization'] = 'token ' + process.env.GH_TOKEN;
    }
    const req = https.request({
      hostname: 'api.github.com',
      path: '/repos/vortexbrowser/vortex-browser/releases/latest',
      headers
    }, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          if (res.statusCode === 200) {
            const rel = JSON.parse(data);
            const tagVer = (rel.tag_name || rel.name || '').replace(/^v/, '');
            const exeAsset = rel.assets?.find(a => a.name?.endsWith('.exe'));
            resolve({
              found: true,
              version: tagVer,
              releaseNotes: rel.body || '',
              publishedAt: rel.published_at,
              downloadUrl: exeAsset?.browser_download_url || rel.html_url
            });
            return;
          }
        } catch (e) {}
        resolve({ found: false });
      });
    });
    req.on('error', () => resolve({ found: false }));
    req.setTimeout(8000, () => { req.destroy(); resolve({ found: false }); });
    req.end();
  });
}

function setupAutoUpdater() {
  if (!autoUpdater) return;

  try {
    const feedConfig = {
      provider: 'github',
      owner: 'vortexbrowser',
      repo: 'vortex-browser',
      releaseType: 'release'
    };
    autoUpdater.setFeedURL(feedConfig);
  } catch (err) {
    console.warn('[AutoUpdater] Erro ao configurar FeedURL:', err.message);
  }

  // Baixa a atualização automaticamente em segundo plano (como o Chrome)
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('checking-for-update', () => {
    console.log('[AutoUpdater] Verificando se há novas atualizações...');
  });

  autoUpdater.on('update-available', (info) => {
    const currentVer = app.getVersion();
    console.log(`[AutoUpdater] Versão instalada: ${currentVer} | Versão no GitHub: ${info.version}`);

    if (!isNewerVersion(info.version, currentVer)) {
      console.log('[AutoUpdater] Versão remota é igual ou menor. Nenhuma notificação necessária.');
      return;
    }

    console.log('[AutoUpdater] Nova versão disponível encontrada:', info.version);
    broadcastToWindows('update-available', {
      version: info.version,
      releaseDate: info.releaseDate,
      releaseNotes: info.releaseNotes || ''
    });
  });

  autoUpdater.on('update-not-available', (info) => {
    console.log('[AutoUpdater] Vortex já está na versão mais recente:', info?.version);
  });

  autoUpdater.on('error', (err) => {
    console.warn('[AutoUpdater] Aviso ao verificar atualização:', err.message);
  });

  autoUpdater.on('download-progress', (progress) => {
    broadcastToWindows('update-download-progress', {
      percent: Math.round(progress.percent || 0),
      bytesPerSecond: progress.bytesPerSecond,
      transferred: progress.transferred,
      total: progress.total
    });
  });

  autoUpdater.on('update-downloaded', (info) => {
    console.log('[AutoUpdater] Nova versão baixada e pronta para instalar:', info.version);
    broadcastToWindows('update-downloaded', {
      version: info.version
    });

    // Pergunta ativamente ao usuário se deseja reiniciar para aplicar a nova versão
    const targetWin = getActiveWindow();
    dialog.showMessageBox(targetWin || undefined, {
      type: 'info',
      title: 'Atualização Pronta - Vortex Browser',
      message: `A nova versão ${info.version} do Vortex Browser foi baixada e está pronta para instalar!`,
      detail: 'Deseja reiniciar o navegador agora para aplicar a atualização?',
      buttons: ['Reiniciar e Atualizar Agora', 'Mais Tarde'],
      defaultId: 0,
      cancelId: 1
    }).then(({ response }) => {
      recoverWindowKeyboardFocus(targetWin);
      if (response === 0) {
        try {
          autoUpdater.quitAndInstall(false, true);
        } catch (e) {
          console.error('Erro ao reiniciar para aplicar atualização:', e);
        }
      }
    }).catch(() => { recoverWindowKeyboardFocus(targetWin); });
  });
}

ipcMain.handle('check-for-updates', async () => {
  const currentVersion = app.getVersion();
  let updaterResult = null;
  let updaterError = null;

  if (autoUpdater && app.isPackaged) {
    try {
      updaterResult = await autoUpdater.checkForUpdates();
    } catch (err) {
      updaterError = err.message;
      console.warn('[AutoUpdater] autoUpdater falhou, tentando fallback GitHub:', err.message);
    }
  }

  if (updaterResult && updaterResult.updateInfo) {
    const isNewer = isNewerVersion(updaterResult.updateInfo.version, currentVersion);
    return {
      success: true,
      updateAvailable: isNewer,
      version: updaterResult.updateInfo.version,
      currentVersion,
      releaseNotes: updaterResult.updateInfo.releaseNotes || ''
    };
  }

  // Fallback via API do GitHub
  const direct = await checkGitHubReleaseDirect();
  if (direct && direct.found) {
    const isNewer = isNewerVersion(direct.version, currentVersion);
    return {
      success: true,
      updateAvailable: isNewer,
      version: direct.version,
      currentVersion,
      releaseNotes: direct.releaseNotes,
      downloadUrl: direct.downloadUrl
    };
  }

  if (updaterError) {
    return { success: false, error: updaterError, currentVersion };
  }

  return { success: true, updateAvailable: false, currentVersion };
});

ipcMain.handle('download-update', async () => {
  if (autoUpdater && app.isPackaged) {
    try {
      await autoUpdater.downloadUpdate();
      return { success: true };
    } catch (err) {
      console.warn('[AutoUpdater] Download via autoUpdater falhou:', err.message);
    }
  }

  // Fallback: Baixa diretamente DENTRO do Vortex Browser, NUNCA abrindo o Chrome ou navegador externo
  const direct = await checkGitHubReleaseDirect();
  if (direct && direct.downloadUrl) {
    try {
      console.log('[AutoUpdater] Baixando atualização diretamente no Vortex Browser:', direct.downloadUrl);
      session.defaultSession.downloadURL(direct.downloadUrl);
      return { success: true, internalDownload: true };
    } catch (e) {
      console.error('[AutoUpdater] Erro ao iniciar download interno da atualização:', e);
    }
  }

  return { success: false, error: 'Não foi possível iniciar o download da atualização.' };
});

ipcMain.handle('install-update', () => {
  if (!autoUpdater) return { success: false };
  try {
    autoUpdater.quitAndInstall(false, true);
    return { success: true };
  } catch (err) {
    console.error('Erro ao reiniciar para instalar atualização:', err);
    return { success: false, error: err.message };
  }
});

app.whenReady().then(() => {
  if (!gotTheLock) return;

  // DNS-over-HTTPS (DoH) automático com Cloudflare Security & Quad9 para proteção contra DNS Spoofing e Phishing
  try {
    app.configureHostResolver({
      secureDnsMode: 'automatic',
      secureDnsServers: [
        'https://cloudflare-dns.com/dns-query',
        'https://dns.quad9.net/dns-query'
      ]
    });
  } catch (e) {}

  initDefaultSession();
  createWindow();
  setupAutoUpdater();

  // Verificação de atualização estilo Google Chrome:
  // Checa 2 segundos após iniciar e periodicamente a cada 15 minutos em segundo plano
  let isCheckingBackgroundUpdate = false;
  async function runBackgroundUpdateCheck() {
    if (isCheckingBackgroundUpdate) return;
    isCheckingBackgroundUpdate = true;
    const currentVer = app.getVersion();

    try {
      if (app.isPackaged && autoUpdater) {
        const res = await autoUpdater.checkForUpdates();
        if (res && res.updateInfo && isNewerVersion(res.updateInfo.version, currentVer)) {
          // electron-updater iniciou o download em segundo plano automaticamente (autoDownload = true)
          isCheckingBackgroundUpdate = false;
          return;
        }
      }
    } catch (err) {
      console.warn('[AutoUpdater] Verificação do autoUpdater falhou, tentando fallback GitHub:', err.message);
    }

    // Fallback: Verifica diretamente a Release no GitHub caso autoUpdater não consiga
    try {
      const direct = await checkGitHubReleaseDirect();
      if (direct && direct.found && isNewerVersion(direct.version, currentVer)) {
        console.log('[AutoUpdater] Nova versão encontrada via API GitHub:', direct.version);
        broadcastToWindows('update-available', {
          version: direct.version,
          releaseDate: direct.publishedAt,
          releaseNotes: direct.releaseNotes || '',
          downloadUrl: direct.downloadUrl
        });

        // Pergunta ao usuário se deseja atualizar agora
        const targetWin = getActiveWindow();
        dialog.showMessageBox(targetWin || undefined, {
          type: 'info',
          title: 'Atualização Disponível - Vortex Browser',
          message: `A nova versão ${direct.version} do Vortex Browser está disponível!`,
          detail: 'Deseja baixar e aplicar a nova versão agora?',
          buttons: ['Atualizar Agora', 'Lembrar Mais Tarde'],
          defaultId: 0,
          cancelId: 1
        }).then(({ response }) => {
          recoverWindowKeyboardFocus(targetWin);
          if (response === 0 && direct.downloadUrl) {
            console.log('[AutoUpdater] Baixando instalador da nova versão:', direct.downloadUrl);
            session.defaultSession.downloadURL(direct.downloadUrl);
          }
        }).catch(() => { recoverWindowKeyboardFocus(targetWin); });
      }
    } catch (e) {
      console.warn('[AutoUpdater] Erro no fallback de verificação:', e.message);
    } finally {
      isCheckingBackgroundUpdate = false;
    }
  }

  setTimeout(runBackgroundUpdateCheck, 2000);
  setInterval(runBackgroundUpdateCheck, 15 * 60 * 1000);

  // Garante isolamento estrito contra injeção maliciosa em webviews (reforço de segurança do Chromium)
  app.on('web-contents-created', (event, contents) => {
    // Define User-Agent padrão em todo webContents (garante que navigator.userAgent em JS retorne Chrome 134)
    if (typeof contents.setUserAgent === 'function') {
      contents.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36');
    }

    contents.on('will-attach-webview', (wvEvent, webPreferences, params) => {
      // Impede qualquer script em páginas web de tentar acessar módulos Node.js
      delete webPreferences.preload;
      webPreferences.nodeIntegration = false;
      webPreferences.nodeIntegrationInWorker = false;
      webPreferences.nodeIntegrationInSubFrames = false;
      webPreferences.contextIsolation = true;
      webPreferences.sandbox = true;
      webPreferences.backgroundThrottling = false; // Não congelar requisições em segundo plano ou carregamento
      webPreferences.images = true;
      webPreferences.webgl = true;
      webPreferences.spellcheck = false; // Evita overhead de checagem ortográfica durante render pesado de SPAs
      // Compatibilidade com portais legados (ex: DATASUS, SEFAZ, scripts HTTP em páginas e iframes)
      webPreferences.allowRunningInsecureContent = true;
    });

    // Permitir certificados ICP-Brasil / legados APENAS em portais governamentais e redes locais;
    // sites públicos da internet mantêm validação TLS/SSL estrita contra ataques MITM.
    contents.on('certificate-error', (event, url, error, certificate, callback) => {
      if (isTrustedGovOrLocalHost(url)) {
        event.preventDefault();
        callback(true);
      } else {
        callback(false);
      }
    });

    // Intercepta window.open ou links com target="_blank"
    contents.setWindowOpenHandler((details) => {
      const url = details && details.url ? details.url : '';
      const hasPostBody = !!(details && details.postBody);

      // Permitir URLs internas do DevTools
      if (url.startsWith('devtools://') || url.startsWith('chrome-devtools://')) {
        return { action: 'allow' };
      }
      // Se a URL for vazia ou about:blank
      if (!url || url === 'about:blank' || url === 'about:blank#') {
        return { action: 'deny' };
      }

      const targetWin = safeGetWindowFromWebContents(contents);
      if (url.startsWith('ftp://')) {
        downloadFtpUrl(url, targetWin);
        return { action: 'deny' };
      }

      // Se for formulário POST com target="_blank" para um servlet de download, permite a janela temporária invisível
      // para preservar 100% o corpo POST e disparar o will-download nativo sem converter em GET
      if (hasPostBody && isDownloadableUrl(url)) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            show: false,
            width: 800,
            height: 600,
            webPreferences: {
              nodeIntegration: false,
              contextIsolation: true,
              sandbox: true,
              session: contents.session
            }
          }
        };
      }

      if (isDownloadableUrl(url)) {
        const ref = (details && details.referrer && details.referrer.url) || (typeof contents.getURL === 'function' ? contents.getURL() : '');
        downloadHttpUrl(url, contents, ref);
        return { action: 'deny' };
      }
      if (targetWin && !targetWin.isDestroyed()) {
        const isIncognito = contents.session && (
          contents.session !== session.defaultSession ||
          (contents.session.partition && contents.session.partition.startsWith('incognito-'))
        );
        if (isIncognito) {
          targetWin.webContents.send('open-in-new-tab', {
            url,
            partition: contents.session.partition || ''
          });
        } else {
          targetWin.webContents.send('open-in-new-tab', url);
        }
      }
      return { action: 'deny' };
    });

    // Fecha automaticamente janelas ocultas temporárias criadas para downloads POST assim que concluírem
    contents.on('did-create-window', (childWin, details) => {
      if (details && details.postBody && details.url && isDownloadableUrl(details.url)) {
        const autoCloseTimer = setTimeout(() => {
          try { if (childWin && !childWin.isDestroyed()) childWin.close(); } catch (e) {}
        }, 12000);
        childWin.on('closed', () => clearTimeout(autoCloseTimer));
      }
    });

    // Intercepta navegações diretas para evitar que o SO repasse para o navegador padrão (Edge)
    // e impede que páginas web acessem arquivos locais (file://)
    contents.on('will-navigate', (event, url) => {
      if (url.startsWith('ftp://')) {
        event.preventDefault();
        downloadFtpUrl(url);
        return;
      }
      if (url.startsWith('file://') && contents.getType && contents.getType() === 'webview') {
        event.preventDefault();
        return;
      }
    });
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', async () => {
  if (cookieSettings && cookieSettings.clearOnExit) {
    try {
      await session.defaultSession.clearStorageData({ storages: ['cookies'] });
    } catch (e) {}
  }
});

