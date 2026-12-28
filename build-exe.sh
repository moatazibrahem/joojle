#!/usr/bin/env bash
# يبني نسخة ويندوز (exe) من برنامج جوجل وينشرها كـ Release على نفس الريبو.
# البرنامج جوه الـexe بيفتح نسخة الويب الحالية من جيت هاب، فالتحديثات بتوصله لوحدها.
set -euo pipefail

ELEC_VER=22.3.27          # آخر نسخة Electron بتشتغل على ويندوز 7
TAG=exe-v61
ZIPNAME=Joojle-win7-v61.zip
APPNAME=Joojle
LIVE=https://moatazibrahem.github.io/joojle

work="$(mktemp -d)"
cd "$work"

echo "== 1) البيلد الحالي على الموقع =="
curl -sSL --max-time 90 -o live-index.html "$LIVE/index.html"
LIVE_SHA=$(sha256sum live-index.html | cut -d' ' -f1)
LIVE_SIZE=$(stat -c%s live-index.html)
echo "live index.html sha256=$LIVE_SHA size=$LIVE_SIZE"
grep -o "BUILD='[0-9]\+'" live-index.html | head -1 || true

echo "== 2) Electron $ELEC_VER (win32 ia32) =="
curl -sSL --max-time 600 -o electron.zip \
  "https://github.com/electron/electron/releases/download/v$ELEC_VER/electron-v$ELEC_VER-win32-ia32.zip"
unzip -q electron.zip -d app
cd app
rm -rf resources/default_app.asar
rm -f LICENSES.chromium.html
( cd locales && ls | grep -vE '^(ar|en-US|en-GB)\.pak$' | xargs -r rm -f )
mkdir -p resources/app/web
mv electron.exe "$APPNAME.exe"

echo "== 3) ملفات البرنامج =="
cat > resources/app/package.json <<'JSON'
{
  "name": "joojle",
  "productName": "Joojle",
  "version": "61.0.0",
  "description": "جوجل | نظام إدارة المحل",
  "main": "main.js",
  "author": "Moataz",
  "license": "UNLICENSED"
}
JSON

cat > resources/app/main.js <<'JSM'
/* جوجل | نظام إدارة المحل — غلاف سطح المكتب (Electron 22.3.27)
   البرنامج نفسه هو نسخة الويب الحالية على جيت هاب، بيفتح جوه نافذة لوحده
   من غير متصفح. كده أي تحديث ينزل على الموقع بيوصله أوتوماتيك،
   وجوجل درايف (النسخ والربط) شغال لأن العنوان هو نفسه المسجّل عند جوجل. */
'use strict';

const { app, BrowserWindow, Menu, session, shell } = require('electron');
const path = require('path');

const APP_URL = 'https://moatazibrahem.github.io/joojle/?src=exe';
const APP_ORIGIN = 'https://moatazibrahem.github.io/';
const TITLE = 'جوجل | نظام إدارة المحل';
const UA = 'Mozilla/5.0 (Windows NT 6.1) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0.0.0 Safari/537.36';

let win = null;
let offline = false;
let retryTimer = null;

/* كروت الشاشة القديمة على ويندوز 7 بتكسر العرض لو خدنا تسريع الهاردوير */
app.disableHardwareAcceleration();
app.setAppUserModelId('com.joojle.pos');

function stopRetry() {
  if (retryTimer) { clearInterval(retryTimer); retryTimer = null; }
}

function showOffline() {
  if (!win || win.isDestroyed()) return;
  if (offline) return;
  offline = true;
  stopRetry();
  win.loadFile(path.join(__dirname, 'web', 'offline.html')).catch(function () {});
  retryTimer = setInterval(function () {
    if (!win || win.isDestroyed()) { stopRetry(); return; }
    win.loadURL(APP_URL).catch(function () {});
  }, 12000);
}

function isAppUrl(u) { return typeof u === 'string' && u.indexOf(APP_ORIGIN) === 0; }
function isGoogleAuth(u) {
  return /^https:\/\/([a-z0-9-]+\.)*(google\.com|googleapis\.com|gstatic\.com)\//i.test(u || '');
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1000,
    minHeight: 620,
    title: TITLE,
    backgroundColor: '#0B3D2E',
    icon: path.join(__dirname, 'web', 'icon-192.png'),
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false
    }
  });

  Menu.setApplicationMenu(null);
  win.setMenuBarVisibility(false);

  /* نفس المتصفح اللي جوجل تعرفه، عشان شاشة إذن الدرايف تفتح عادي */
  session.defaultSession.setUserAgent(UA);
  win.webContents.setUserAgent(UA);

  /* النوافذ اللي البرنامج بيفتحها: إذن جوجل وفواتير الطباعة جوه البرنامج،
     وأي لينك بره (واتساب) يفتح في المتصفح العادي */
  win.webContents.setWindowOpenHandler(function (details) {
    var u = details.url || '';
    if (isAppUrl(u) || isGoogleAuth(u)) return { action: 'allow' };
    if (u.indexOf('blob:') === 0 || u.indexOf('data:') === 0) return { action: 'allow' };
    if (/^https?:/i.test(u)) { shell.openExternal(u); return { action: 'deny' }; }
    return { action: 'deny' };
  });

  /* أي تنقّل خارج البرنامج يفتح بره، إلا رجوع صفحة «مفيش نت» للبرنامج */
  win.webContents.on('will-navigate', function (e, url) {
    if (isAppUrl(url) || url.indexOf('file://') === 0) return;
    e.preventDefault();
    if (/^https?:/i.test(url)) shell.openExternal(url);
  });

  win.webContents.on('did-finish-load', function () {
    var u = win.webContents.getURL();
    if (isAppUrl(u)) {
      offline = false;
      stopRetry();
      /* شريط «ثبّت التطبيق على الموبايل» مالوش لازمة هنا */
      win.webContents.insertCSS('#instBar,#instLock{display:none !important}').catch(function () {});
    }
  });

  win.webContents.on('did-fail-load', function (e, code, desc, url, isMainFrame) {
    if (!isMainFrame) return;
    if (code === -3) return; /* اتلغى، مش فشل */
    showOffline();
  });

  win.webContents.on('render-process-gone', function () {
    if (win && !win.isDestroyed()) win.reload();
  });

  /* اختصارات بسيطة: F5 تحديث، F11 ملء الشاشة، Ctrl+0/+/- حجم الخط */
  win.webContents.on('before-input-event', function (event, input) {
    if (input.type !== 'keyDown') return;
    var k = (input.key || '').toLowerCase();
    if (k === 'f5' || (input.control && k === 'r')) {
      event.preventDefault();
      win.webContents.reloadIgnoringCache();
    } else if (k === 'f11') {
      event.preventDefault();
      win.setFullScreen(!win.isFullScreen());
    } else if (input.control && (k === '0' || k === '+' || k === '=' || k === '-')) {
      event.preventDefault();
      var z = win.webContents.getZoomLevel();
      if (k === '0') z = 0;
      else if (k === '-') z = Math.max(-3, z - 0.5);
      else z = Math.min(3, z + 0.5);
      win.webContents.setZoomLevel(z);
    }
  });

  win.once('ready-to-show', function () {
    win.maximize();
    win.show();
  });

  win.on('closed', function () { win = null; stopRetry(); });

  win.loadURL(APP_URL).catch(function () { showOffline(); });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', function () {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });

  app.whenReady().then(function () {
    createWindow();
    app.on('activate', function () {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', function () { app.quit(); });
}
JSM

cat > resources/app/web/offline.html <<'HTMLX'
<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>جوجل | مفيش اتصال</title>
<style>
  *{box-sizing:border-box;font-family:"Segoe UI",Tahoma,Arial,sans-serif}
  html,body{height:100%}
  body{margin:0;background:linear-gradient(180deg,#0B3D2E 0%,#0E4634 100%);color:#fff;display:flex;align-items:center;justify-content:center;padding:24px}
  .box{max-width:520px;width:100%;background:#fff;color:#1B2621;border-radius:16px;padding:28px 26px;box-shadow:0 10px 40px rgba(0,0,0,.25);text-align:center}
  .logo{width:54px;height:54px;border-radius:14px;margin:0 auto 14px;background:linear-gradient(135deg,#C9A227,#E3C25A);display:flex;align-items:center;justify-content:center;font-size:26px;font-weight:bold;color:#0B3D2E}
  h1{margin:0 0 10px;font-size:19px;color:#0B3D2E}
  p{margin:0 0 12px;font-size:14.5px;line-height:1.9;color:#41504A}
  .muted{color:#74827A;font-size:13px}
  button{margin-top:8px;width:100%;padding:13px 16px;border:0;border-radius:10px;background:linear-gradient(135deg,#0B3D2E,#12523D);color:#fff;font-size:15.5px;cursor:pointer}
  button:active{opacity:.9}
  .dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#C9A227;margin-left:6px}
</style>
</head>
<body>
  <div class="box">
    <div class="logo">ج</div>
    <h1>مفيش اتصال بالإنترنت</h1>
    <p>البرنامج محتاج نت عشان يفتح، وعشان يزامن ويحفظ نسخة على جوجل درايف.</p>
    <p class="muted">وصّل اللابتوب بالنت (واي فاي أو كابل)، وبعدين دوس «حاول تاني».<br>لو النت رجع لوحده، البرنامج هيحاول كل ١٢ ثانية لوحده.</p>
    <button onclick="location.replace('https://moatazibrahem.github.io/joojle/?src=exe')">حاول تاني</button>
  </div>
  <script>
    /* لو النت رجع، ارجع للبرنامج من غير ما يستنى */
    setInterval(function () {
      var im = new Image();
      im.onload = function () { location.replace('https://moatazibrahem.github.io/joojle/?src=exe'); };
      im.src = 'https://moatazibrahem.github.io/joojle/favicon-48.png?t=' + Date.now();
    }, 15000);
  </script>
</body>
</html>
HTMLX

curl -sSL --max-time 90 -o resources/app/web/icon-192.png "$LIVE/icon-192.png"
curl -sSL --max-time 90 -o resources/app/web/favicon-48.png "$LIVE/favicon-48.png"

cd ..
echo "== 4) الضغط =="
zip -q -r -9 "$ZIPNAME" app
SHA=$(sha256sum "$ZIPNAME" | cut -d' ' -f1)
SIZE=$(stat -c%s "$ZIPNAME")
echo "asset sha256=$SHA"
echo "asset bytes=$SIZE"

echo "== 5) الريلز =="
gh release delete "$TAG" --repo "$GITHUB_REPOSITORY" --yes --cleanup-tag >/dev/null 2>&1 || true
gh release create "$TAG" "$ZIPNAME" --repo "$GITHUB_REPOSITORY" \
  --title "برنامج جوجل — نسخة ويندوز (exe)" \
  --notes "نسخة سطح المكتب من برنامج المحل لويندوز 7 و 8 و 10 و 11.

- Electron $ELEC_VER (آخر نسخة بتشتغل على ويندوز 7) — 32-بت، بتشتغل على 64-بت كمان.
- البرنامج جوه الـexe بيفتح أحدث نسخة من $LIVE — أي تحديث ينزل هناك بيوصله لوحده.
- البيلد وقت البناء: sha256=$LIVE_SHA ($LIVE_SIZE بايت)
- الملف: \`$ZIPNAME\` — فك الضغط ودوس \`$APPNAME.exe\`."

echo "== تم =="
echo "https://github.com/$GITHUB_REPOSITORY/releases/download/$TAG/$ZIPNAME"
