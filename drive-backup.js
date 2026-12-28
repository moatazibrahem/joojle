/* drive-backup.js — نسخة احتياطية تلقائية على جوجل درايف لبرنامج جوجل
   بتحتاج من index.html: BKEYS (متغير عام) + عنصر <input id="imp"> (استرجاع نسخة)
   الـ OAuth client: joojle-backup (project: joojle-backup) */
(function(){
  var CLIENT_ID = '923598014275-98ridmbti5kjrbca5ro3qucdg09p93kd.apps.googleusercontent.com';
  var SCOPE = 'https://www.googleapis.com/auth/drive.file';
  var META_KEY = 'googl_drive_v1';
  var FOLDER_NAME = 'نسخ جوجل';
  var KEEP = 30;                 /* عدد النسخ اللي تتخزن على الدرايف */
  var DUE_MS = 20 * 3600 * 1000; /* النسخة اليومية: أول فتحة بعد 20 ساعة */

  var token = null, tokenClient = null, gisLoading = null;
  var TOK_KEY = 'googl_drive_tok_v1';
  var gestureAt = 0;             /* آخر مرة دُس فيها زرار بنفسه */

  function loadTok(){
    try{
      var o = JSON.parse(sessionStorage.getItem(TOK_KEY) || 'null');
      if (o && o.value && o.exp > Date.now() + 60000) token = { value: o.value, exp: o.exp };
    }catch(e){}
  }
  function saveTok(){
    try{
      if (token) sessionStorage.setItem(TOK_KEY, JSON.stringify(token));
      else sessionStorage.removeItem(TOK_KEY);
    }catch(e){}
  }
  function tokenValid(){ return !!(token && token.exp > Date.now() + 60000); }
  function markGesture(){ gestureAt = Date.now(); }
  function gestureRecent(){ return (Date.now() - gestureAt) < 120000; }

  function $(id){ return document.getElementById(id); }
  function pad(n){ return (n < 10 ? '0' : '') + n; }
  function stamp(d){ return d.getFullYear() + '-' + pad(d.getMonth()+1) + '-' + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()); }
  function fmt(iso){ try { return new Date(iso).toLocaleString('ar-EG', {day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit'}); } catch(e){ return iso; } }
  function meta(){ try { return JSON.parse(localStorage.getItem(META_KEY) || '{}'); } catch(e){ return {}; } }
  function setMeta(o){ try { localStorage.setItem(META_KEY, JSON.stringify(o)); } catch(e){} }

  function status(txt){
    var el = $('drv_status'); if (el) el.textContent = txt;
    var b = $('drv_btn');
    if (b) b.textContent = meta().linked ? 'نسخة على الدرايف دلوقتي' : 'اربط جوجل';
  }

  /* ---- Google Identity Services ---- */
  function loadGis(){
    if (window.google && google.accounts && google.accounts.oauth2) return Promise.resolve();
    if (gisLoading) return gisLoading;
    gisLoading = new Promise(function(res, rej){
      var s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true; s.defer = true;
      s.onload = function(){ res(); };
      s.onerror = function(){ gisLoading = null; rej(new Error('تعذر تحميل جوجل')); };
      document.head.appendChild(s);
    });
    return gisLoading;
  }

  /* لازم تتندّه من ضغطة زرار لو interactive=1 */
  function getToken(interactive){
    loadTok();
    return loadGis().then(function(){
      return new Promise(function(res, rej){
        if (tokenValid()) return res(token.value);
        /* مفيش توكن صالح: ممنوع نفتح شاشة جوجل من غير ما هو يدوس بنفسه */
        if (!interactive && !gestureRecent()) return rej(new Error('need-tap'));
        if (!tokenClient){
          tokenClient = google.accounts.oauth2.initTokenClient({
            client_id: CLIENT_ID,
            scope: SCOPE,
            callback: function(){}
          });
        }
        tokenClient.callback = function(r){
          if (r && r.access_token){
            token = { value: r.access_token, exp: Date.now() + (r.expires_in ? r.expires_in * 1000 : 3000000) };
            saveTok();
            res(token.value);
          } else {
            rej(new Error((r && r.error) || 'no_token'));
          }
        };
        tokenClient.error_callback = function(e){ rej(new Error((e && e.type) || 'popup')); };
        try { tokenClient.requestAccessToken({ prompt: interactive ? 'consent' : '' }); }
        catch(e){ rej(e); }
      });
    });
  }

  function api(path, opts){
    opts = opts || {};
    return getToken(false).then(function(tk){
      opts.headers = opts.headers || {};
      opts.headers.Authorization = 'Bearer ' + tk;
      return fetch('https://www.googleapis.com' + path, opts);
    }).then(function(r){
      if (r.status === 401){ token = null; saveTok(); throw new Error('auth'); }
      if (!r.ok) return r.text().then(function(t){ throw new Error(String(t).slice(0, 160)); });
      return r;
    });
  }

  /* ---- Drive ---- */
  function ensureFolder(){
    var m = meta();
    if (m.folderId) return Promise.resolve(m.folderId);
    var q = encodeURIComponent("name='" + FOLDER_NAME + "' and mimeType='application/vnd.google-apps.folder' and trashed=false");
    return api('/drive/v3/files?q=' + q + '&fields=files(id)&pageSize=10')
      .then(function(r){ return r.json(); })
      .then(function(j){
        if (j.files && j.files.length){ m.folderId = j.files[0].id; setMeta(m); return m.folderId; }
        return api('/drive/v3/files?fields=id', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' })
        }).then(function(r){ return r.json(); }).then(function(f){ m.folderId = f.id; setMeta(m); return f.id; });
      });
  }

  function buildPack(){
    var all = {}, i, v;
    for (i = 0; i < BKEYS.length; i++){
      try { v = localStorage.getItem(BKEYS[i]); if (v !== null && v !== '') all[BKEYS[i]] = JSON.parse(v); } catch(e){}
    }
    return { app: 'googl', kind: 'full-backup', version: 2, at: new Date().toISOString(), data: all };
  }

  function upload(folderId){
    var pack = buildPack();
    var name = 'googl-full-' + stamp(new Date()) + '.json';
    var fd = new FormData();
    fd.append('metadata', new Blob([JSON.stringify({ name: name, parents: [folderId], mimeType: 'application/json' })], { type: 'application/json' }));
    fd.append('file', new Blob([JSON.stringify(pack, null, 1)], { type: 'application/json' }));
    return api('/upload/drive/v3/files?uploadType=multipart&fields=id,name,createdTime', { method: 'POST', body: fd })
      .then(function(r){ return r.json(); });
  }

  function prune(folderId){
    var q = encodeURIComponent("'" + folderId + "' in parents and trashed=false");
    api('/drive/v3/files?q=' + q + '&orderBy=createdTime desc&pageSize=100&fields=files(id)')
      .then(function(r){ return r.json(); })
      .then(function(j){
        (j.files || []).slice(KEEP).forEach(function(f){
          api('/drive/v3/files/' + f.id, { method: 'DELETE' })['catch'](function(){});
        });
      })['catch'](function(){});
  }

  function doBackup(){
    var fid;
    return ensureFolder()
      .then(function(f){ fid = f; return upload(fid); })
      .then(function(file){
        var m = meta();
        m.linked = true; m.folderId = fid; m.lastAt = new Date().toISOString(); m.lastId = file.id;
        setMeta(m);
        status('آخر نسخة على الدرايف: ' + fmt(m.lastAt));
        prune(fid);
        return file;
      });
  }

  /* ---- استرجاع ---- */
  function listBackups(){
    return ensureFolder().then(function(fid){
      var q = encodeURIComponent("'" + fid + "' in parents and trashed=false");
      return api('/drive/v3/files?q=' + q + '&orderBy=createdTime desc&pageSize=50&fields=files(id,name,createdTime)')
        .then(function(r){ return r.json(); })
        .then(function(j){ return j.files || []; });
    });
  }

  function applyFile(f){
    return api('/drive/v3/files/' + f.id + '?alt=media')
      .then(function(r){ return r.text(); })
      .then(function(txt){
        var inp = $('imp');
        if (!inp) throw new Error('زرار الاسترجاع مش موجود');
        var file = new File([txt], f.name || 'backup.json', { type: 'application/json' });
        var dt = new DataTransfer();
        dt.items.add(file);
        inp.files = dt.files;
        inp.dispatchEvent(new Event('change', { bubbles: true }));
      });
  }

  function showPicker(files){
    var old = $('drv_pick'); if (old) old.remove();
    var box = document.createElement('div');
    box.id = 'drv_pick';
    box.setAttribute('style', 'position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:9999;display:flex;align-items:flex-end;direction:rtl;font-family:inherit');
    var inner = document.createElement('div');
    inner.setAttribute('style', 'background:#fff;width:100%;max-height:70vh;overflow:auto;border-radius:16px 16px 0 0;padding:14px');
    var h = document.createElement('div');
    h.textContent = 'اختار النسخة اللي ترجعها';
    h.setAttribute('style', 'font-weight:700;margin-bottom:10px;color:#0f766e');
    inner.appendChild(h);
    files.forEach(function(f){
      var row = document.createElement('button');
      row.type = 'button';
      row.textContent = fmt(f.createdTime);
      row.setAttribute('style', 'display:block;width:100%;text-align:right;padding:12px;margin-bottom:8px;border:1px solid #e2e8f0;border-radius:10px;background:#f8fafc;font-size:15px');
      row.onclick = function(){
        box.remove();
        if (!confirm('هيتم دمج البيانات الناقصة من النسخة دي. اللي عندك مش هيتمسح. أكمل؟')) return;
        applyFile(f)['catch'](function(e){ alert('الاسترجاع ماحصلش: ' + e.message); });
      };
      inner.appendChild(row);
    });
    var close = document.createElement('button');
    close.type = 'button'; close.textContent = 'إلغاء';
    close.setAttribute('style', 'display:block;width:100%;padding:12px;border:0;border-radius:10px;background:#e2e8f0;font-size:15px');
    close.onclick = function(){ box.remove(); };
    inner.appendChild(close);
    box.appendChild(inner);
    document.body.appendChild(box);
  }

  /* ---- الواجهة ---- */
  window.DriveBackup = {
    /* اربط جوجل: أول مرة بتظهر شاشة الموافقة، وبعدها بيعمل نسخة على طول.
       لو مربوط خلاص: بيعمل نسخة دلوقتي من غير شاشة. */
    connect: function(){
      markGesture();
      var first = !meta().linked;
      status('بيتصل بجوجل...');
      getToken(first).then(function(){ return doBackup(); })['catch'](function(e){
        status(first ? 'محتاج إذن جوجل — دوس «اربط جوجل» تاني' : 'النسخة ماحصلتش: ' + e.message);
      });
    },

    restore: function(){
      markGesture();
      getToken(false).then(function(){ return listBackups(); }).then(function(files){
        if (!files.length){ alert('مفيش نسخ على الدرايف لسه'); return; }
        showPicker(files);
      })['catch'](function(e){
        alert('مش عارف أجيب النسخ من الدرايف: ' + e.message);
      });
    },

    /* النسخة اليومية: بتتنادى أول ما البرنامج يفتح */
    init: function(){
      loadTok();
      var m = meta();
      if (!m.linked){ status('النسخة التلقائية على جوجل درايف مش مفعّلة — دوس «اربط جوجل» مرة واحدة'); return; }
      var due = !m.lastAt || (Date.now() - new Date(m.lastAt).getTime()) > DUE_MS;
      if (!due){ status('آخر نسخة على الدرايف: ' + fmt(m.lastAt)); return; }
      /* مش بنفتح شاشة جوجل لوحده. لو الجلسة فيها توكن ساري بنعمل النسخة،
         وإلا بنستنى ضغطة منه على الزرار. */
      if (!tokenValid()){
        status('نسخة النهاردة مستنية — دوس «نسخة على الدرايف دلوقتي»');
        return;
      }
      status('بيحفظ نسخة على الدرايف...');
      doBackup()['catch'](function(e){
        if (String((e && e.message) || e) === 'need-tap'){ status('نسخة النهاردة مستنية — دوس «نسخة على الدرايف دلوقتي»'); return; }
        status('النسخة اليومية محتاجة تدوس «نسخة على الدرايف دلوقتي»');
      });
    },

    lastBackup: function(){ return meta().lastAt || null; },

    /* للمزامنة: نفس التوكن ونفس الفولدر */
    _api: api,
    _folder: ensureFolder,
    _token: getToken,
    _linked: function(){ return !!meta().linked; },
    _tokenValid: tokenValid,
    _markGesture: markGesture,
    _status: status
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function(){ window.DriveBackup.init(); });
  else setTimeout(function(){ window.DriveBackup.init(); }, 1500);
})();
