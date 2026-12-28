/* sync.js — مزامنة بين الموبايل واللابتوب عن طريق جوجل درايف
   فكرة الشغل:
   - ملف واحد على الدرايف (googl-sync.json) جوّه نفس فولدر النسخ، فيه آخر صورة من البيانات
     + بصمة كل سجل + سجل حركات المخزون.
   - كل شوية (٦٠ ثانية) ووقت الفتح: بنقرأ الملف، ندمج، ونرفع.
   - الدمج بالسجلات (id): الجديد بيتضاف، المعدّل بياخد الأحدث، ومفيش حذف غير لما حد يحذف بنفسه.
   - المخزون والمدفوع والرصيد بيتحسبوا كحركات (زي دفتر) مش كأرقام، عشان بيعة على الموبايل
     وبيعة على اللابتوب ما يضيعوش بعض.
   بتحتاج: BKEYS (متغير عام من index.html) و DriveBackup من drive-backup.js */
(function(){
  'use strict';

  var DOC_NAME = 'googl-sync.json';
  var ST_KEY = 'googl_sync_v1';
  var TICK_MS = 60000;

  /* مفتاح الدخول القديم مش بنزامنه: كل جهاز ليه جلسته */
  var EXCLUDE = { 'googl_auth_v1': 1 };

  /* حقول بتتغير بالجمع/الطرح مش بالاستبدال */
  var COUNTER_FIELD = { 'googl_items_v1': 'qty', 'googl_invoices_v1': 'paid' };
  var CREDIT_KEY = 'googl_credit_v1';

  var MAX_OPS = 2000;        /* لو الحركات كترت نقصّرها */
  var OPS_KEEP_DAYS = 45;
  var TOMB_DAYS = 120;       /* مدة تذكر الحذف */

  var busy = false, timer = null, pendingRender = false, lastDoc = null;

  /* ---------------- أدوات ---------------- */
  function $(id){ return document.getElementById(id); }
  function r2(x){ return Math.round((+x || 0) * 100) / 100; }
  function isObj(v){ return v && typeof v === 'object' && !Array.isArray(v); }
  function clone(v){ try{ return JSON.parse(JSON.stringify(v)); }catch(e){ return v; } }

  function canon(v){
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)){
      var a = [], i;
      for (i = 0; i < v.length; i++) a.push(canon(v[i]));
      return '[' + a.join(',') + ']';
    }
    var ks = Object.keys(v).sort(), o = [], j;
    for (j = 0; j < ks.length; j++) o.push(JSON.stringify(ks[j]) + ':' + canon(v[ks[j]]));
    return '{' + o.join(',') + '}';
  }
  function hstr(s){
    var h1 = 0x811c9dc5, h2 = 0x1000193, i, c;
    for (i = 0; i < s.length; i++){
      c = s.charCodeAt(i);
      h1 = (h1 ^ c) >>> 0; h1 = Math.imul(h1, 16777619) >>> 0;
      h2 = (Math.imul(h2, 33) + c) >>> 0;
    }
    return h1.toString(36) + '.' + h2.toString(36) + '.' + s.length.toString(36);
  }
  function hrec(o){ return hstr(canon(o)); }

  function cmpRev(a, b){
    if (!a) return b ? -1 : 0;
    if (!b) return 1;
    var at = a.t || 0, bt = b.t || 0;
    if (at !== bt) return at - bt;
    var ad = String(a.d || ''), bd = String(b.d || '');
    return ad < bd ? -1 : ad > bd ? 1 : 0;
  }
  function newer(a, b){ return cmpRev(a, b) >= 0 ? a : b; }

  function fmt(iso){
    try{ return new Date(iso).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' }); }
    catch(e){ return ''; }
  }

  /* ---------------- الحالة المحلية ---------------- */
  function loadState(){
    var s = null;
    try{ s = JSON.parse(localStorage.getItem(ST_KEY) || 'null'); }catch(e){}
    if (!isObj(s)) s = {};
    if (!s.device) s.device = 'd-' + Math.random().toString(36).slice(2, 7) + '-' + Date.now().toString(36).slice(-4);
    if (!s.revs) s.revs = {};
    if (!s.ops) s.ops = [];
    if (!s.del) s.del = {};
    if (!s.seen) s.seen = {};
    if (typeof s.seq !== 'number') s.seq = 0;
    return s;
  }
  function saveState(s){
    try{ localStorage.setItem(ST_KEY, JSON.stringify(s)); }catch(e){}
  }
  function linked(){
    try{ return !!(window.DriveBackup && window.DriveBackup._linked && window.DriveBackup._linked()); }
    catch(e){ return false; }
  }

  /* ---------------- قراءة البيانات ---------------- */
  function snapshot(){
    var out = {}, keys = window.BKEYS || [], i, k, raw;
    for (i = 0; i < keys.length; i++){
      k = keys[i];
      if (EXCLUDE[k]) continue;
      raw = null;
      try{ raw = localStorage.getItem(k); }catch(e){}
      if (raw === null || raw === '') continue;
      try{ out[k] = JSON.parse(raw); }catch(e){}
    }
    return out;
  }

  function recKey(k, r, i){
    if (isObj(r)){
      if (r.id !== undefined && r.id !== null && r.id !== '') return 'id:' + String(r.id);
      return 'h:' + hrec(r);
    }
    return 'v:' + canon(r);
  }

  function stripC(k, rec){
    var f = COUNTER_FIELD[k];
    if (!f || !isObj(rec) || rec[f] === undefined) return rec;
    var c = {}, p;
    for (p in rec) if (rec.hasOwnProperty(p) && p !== f) c[p] = rec[p];
    return c;
  }

  /* ---------------- حركات المخزون/المدفوع/الرصيد ---------------- */
  function opId(s){ return s.device + ':' + (s.seq || 0); }

  function track(s, k, id, val, ops, t){
    var sk = k + '|' + id, prev = s.seen[sk], d;
    if (prev === undefined){
      ops.push({ k: k, it: String(id), v: r2(val), t: t, dv: s.device, n: ++s.seq });
      s.seen[sk] = r2(val);
      return;
    }
    d = r2(val - prev);
    if (d !== 0){
      ops.push({ k: k, it: String(id), dl: d, t: t, dv: s.device, n: ++s.seq });
      s.seen[sk] = r2(val);
    }
  }

  function genCounters(s, data, ops, t){
    var arr = data['googl_items_v1'], i;
    if (Array.isArray(arr)){
      for (i = 0; i < arr.length; i++){
        if (arr[i] && arr[i].id !== undefined) track(s, 'googl_items_v1', String(arr[i].id), +arr[i].qty || 0, ops, t);
      }
    }
    arr = data['googl_invoices_v1'];
    if (Array.isArray(arr)){
      for (i = 0; i < arr.length; i++){
        if (arr[i] && arr[i].id !== undefined) track(s, 'googl_invoices_v1', String(arr[i].id), +arr[i].paid || 0, ops, t);
      }
    }
    var cr = data[CREDIT_KEY];
    if (isObj(cr)){
      var n;
      for (n in cr) if (cr.hasOwnProperty(n)) track(s, CREDIT_KEY, n, +cr[n] || 0, ops, t);
      for (var sk in s.seen){
        if (!s.seen.hasOwnProperty(sk)) continue;
        if (sk.indexOf(CREDIT_KEY + '|') !== 0) continue;
        var name = sk.slice(CREDIT_KEY.length + 1);
        if (!cr.hasOwnProperty(name)) track(s, CREDIT_KEY, name, 0, ops, t);
      }
    }
  }

  /* حذف حقيقي: بنسجّل علامة حذف عشان ما ترجعش من الجهاز التاني.
     ولو الجهاز فاضي خالص (اتمسح / نسخة قديمة اترجعت) مش بنعتبره حذف. */
  function genDeletes(s, data, t){
    var keys = Object.keys(s.revs), i, j, totalLocal = 0, totalRevs = 0;
    for (i = 0; i < keys.length; i++){
      if (Array.isArray(data[keys[i]])) totalLocal += data[keys[i]].length;
      totalRevs += Object.keys(s.revs[keys[i]] || {}).length;
    }
    var wiped = (totalLocal === 0 && totalRevs > 0);

    for (i = 0; i < keys.length; i++){
      var k = keys[i], arr = data[k];
      if (!Array.isArray(arr)) continue;
      var revs = s.revs[k] || {};
      if (wiped){
        /* الجهاز فاضي: نسيب الدمج يرجع البيانات من الدرايف */
        s.revs[k] = {};
        continue;
      }
      var present = {};
      for (j = 0; j < arr.length; j++) present[recKey(k, arr[j], j)] = 1;
      var ids = Object.keys(revs), missing = [];
      for (j = 0; j < ids.length; j++) if (!present[ids[j]]) missing.push(ids[j]);
      if (!missing.length) continue;
      if (missing.length > Math.max(4, ids.length * 0.5)){
        /* حذف بالجملة مش طبيعي — بنسيبه وما بنحذفش عند التاني */
        for (j = 0; j < missing.length; j++) delete revs[missing[j]];
        s.revs[k] = revs;
        continue;
      }
      var d = s.del[k] || (s.del[k] = {});
      for (j = 0; j < missing.length; j++){
        if (!d[missing[j]]) d[missing[j]] = t;
        delete revs[missing[j]];
      }
      s.revs[k] = revs;
    }
  }

  /* بصمة تعديلات الجهاز ده */
  function stampLocal(s, data, t){
    var keys = Object.keys(data), i, j;
    for (i = 0; i < keys.length; i++){
      var k = keys[i], v = data[k], revs = s.revs[k] || (s.revs[k] = {});
      if (Array.isArray(v)){
        for (j = 0; j < v.length; j++){
          var id = recKey(k, v[j], j), h = hrec(stripC(k, v[j]));
          if (!revs[id] || revs[id].h !== h) revs[id] = { h: h, t: t, d: s.device };
        }
      } else if (isObj(v)){
        for (var f in v) if (v.hasOwnProperty(f)){
          var fh = hrec(v[f]);
          if (!revs[f] || revs[f].h !== fh) revs[f] = { h: fh, t: t, d: s.device };
        }
      }
    }
  }

  function applyOps(k, s){
    var list = [], i;
    for (i = 0; i < s.ops.length; i++) if (s.ops[i] && s.ops[i].k === k) list.push(s.ops[i]);
    list.sort(function(a, b){
      var d = (a.t || 0) - (b.t || 0);
      if (d) return d;
      var x = String(a.dv || ''), y = String(b.dv || '');
      if (x !== y) return x < y ? -1 : 1;
      return (a.n || 0) - (b.n || 0);
    });
    var val = {}, j;
    for (j = 0; j < list.length; j++){
      var o = list[j], id = String(o.it);
      if (o.v !== undefined && o.v !== null) val[id] = r2(o.v);
      else val[id] = r2((val[id] || 0) + (+o.dl || 0));
    }
    return val;
  }

  /* لو الحركات كترت: الحركات الأقدم من OPS_KEEP_DAYS بتتحول لقيمة واحدة لكل صنف.
     المفتاح ثابت (اسم اليوم) عشان الجهازين لو ضغطوا في نفس الوقت ما يتكررش الحساب. */
  function compactOps(s){
    if (s.ops.length <= MAX_OPS) return;
    var cutDay = Math.floor((Date.now() - OPS_KEEP_DAYS * 86400000) / 86400000);
    var cut = cutDay * 86400000;
    var old = [], rest = [], i;
    for (i = 0; i < s.ops.length; i++) (s.ops[i].t < cut ? old : rest).push(s.ops[i]);
    if (!old.length) return;
    old.sort(function(a, b){
      var d = (a.t || 0) - (b.t || 0);
      if (d) return d;
      var x = String(a.dv || ''), y = String(b.dv || '');
      if (x !== y) return x < y ? -1 : 1;
      return (a.n || 0) - (b.n || 0);
    });
    var vals = {}, j;
    for (j = 0; j < old.length; j++){
      var o = old[j], id = o.k + '|' + String(o.it);
      if (o.v !== undefined && o.v !== null) vals[id] = { k: o.k, it: String(o.it), v: r2(o.v) };
      else {
        if (!vals[id]) vals[id] = { k: o.k, it: String(o.it), v: 0 };
        vals[id].v = r2(vals[id].v + (+o.dl || 0));
      }
    }
    var base = [], key;
    for (key in vals) if (vals.hasOwnProperty(key)){
      base.push({ k: vals[key].k, it: vals[key].it, v: vals[key].v, t: cut, dv: 'base', n: cutDay });
    }
    s.ops = base.concat(rest);
  }

  function pruneTombstones(s){
    var cut = Date.now() - TOMB_DAYS * 86400000, k, id;
    for (k in s.del) if (s.del.hasOwnProperty(k)){
      for (id in s.del[k]) if (s.del[k].hasOwnProperty(id) && (s.del[k][id] || 0) < cut) delete s.del[k][id];
      if (!Object.keys(s.del[k]).length) delete s.del[k];
    }
  }

  /* ---------------- الدمج ---------------- */
  function mergeArray(k, larr, rarr, s, rrevs, rdel){
    var out = [], lmap = {}, rmap = {}, lr = s.revs[k] || {}, id, i;
    for (i = 0; i < larr.length; i++){ id = recKey(k, larr[i], i); if (!lmap[id]) lmap[id] = larr[i]; }
    for (i = 0; i < rarr.length; i++){ id = recKey(k, rarr[i], i); if (!rmap[id]) rmap[id] = rarr[i]; }

    for (id in lmap) if (lmap.hasOwnProperty(id)){
      var l = lmap[id], r = rmap[id];
      if (r === undefined){ out.push(l); continue; }
      var lh = hrec(stripC(k, l)), rh = hrec(stripC(k, r));
      var rr = rrevs[id] || { h: rh, t: 0, d: '~' };
      if (lh === rh){ lr[id] = newer(lr[id], rr); out.push(l); continue; }
      var lrev = lr[id] || { h: lh, t: 0, d: '~' };
      if (cmpRev(rr, lrev) > 0){ lr[id] = rr; out.push(r); }
      else out.push(l);
    }
    for (id in rmap) if (rmap.hasOwnProperty(id)){
      if (lmap[id]) continue;
      var rr2 = rrevs[id] || { h: hrec(stripC(k, rmap[id])), t: 0, d: '~' };
      var tomb = Math.max((s.del[k] || {})[id] || 0, rdel[id] || 0);
      if (tomb && tomb >= (rr2.t || 0)) continue;   /* اتحذف ولسه مرجعش */
      out.push(rmap[id]);
      lr[id] = rr2;
    }
    s.revs[k] = lr;
    return out;
  }

  function applyTombstones(k, arr, s, rdel){
    var out = [], lr = s.revs[k] || {}, ld = s.del[k] || {}, i;
    for (i = 0; i < arr.length; i++){
      var id = recKey(k, arr[i], i);
      var t = Math.max(ld[id] || 0, rdel[id] || 0);
      if (t){
        var rev = lr[id];
        if (!rev || (rev.t || 0) <= t) continue;   /* اتحذف */
      }
      out.push(arr[i]);
    }
    return out;
  }

  function mergeObject(k, lobj, robj, s, rrevs){
    var out = {}, revs = s.revs[k] || {}, f;
    for (f in lobj) if (lobj.hasOwnProperty(f)) out[f] = lobj[f];
    for (f in robj) if (robj.hasOwnProperty(f)){
      var rv = robj[f], rr = rrevs[f] || { h: hrec(rv), t: 0, d: '~' };
      if (!out.hasOwnProperty(f)){ out[f] = rv; revs[f] = rr; continue; }
      var lh = hrec(out[f]);
      if (lh === rr.h){ revs[f] = newer(revs[f], rr); continue; }
      var lrev = revs[f] || { h: lh, t: 0, d: '~' };
      if (cmpRev(rr, lrev) > 0){ out[f] = rv; revs[f] = rr; }
    }
    s.revs[k] = revs;
    return out;
  }

  function oid(o){ return String(o.dv) + ':' + String(o.n) + ':' + String(o.k) + ':' + String(o.it); }

  function mergeOps(s, remoteOps){
    if (!Array.isArray(remoteOps) || !remoteOps.length) return;
    var have = {}, i, o, id;
    for (i = 0; i < s.ops.length; i++){ o = s.ops[i]; if (o) have[oid(o)] = 1; }
    for (i = 0; i < remoteOps.length; i++){
      o = remoteOps[i];
      if (!isObj(o)) continue;
      id = oid(o);
      if (have[id]) continue;
      have[id] = 1;
      s.ops.push(o);
    }
  }

  function mergeDel(s, rdel){
    var k, id;
    for (k in rdel) if (rdel.hasOwnProperty(k)){
      var box = s.del[k] || (s.del[k] = {});
      for (id in rdel[k]) if (rdel[k].hasOwnProperty(id)){
        var t = rdel[k][id] || 0;
        if (!box[id] || box[id] < t) box[id] = t;
      }
    }
  }

  function mergeAll(local, doc, s){
    var rdata = (doc && doc.data) || {}, rrevs = (doc && doc.revs) || {}, rdel = (doc && doc.del) || {};
    var keys = {}, k, out = {};
    mergeOps(s, doc && doc.ops);
    mergeDel(s, rdel);
    for (k in local) if (local.hasOwnProperty(k)) keys[k] = 1;
    for (k in rdata) if (rdata.hasOwnProperty(k)) keys[k] = 1;

    for (k in keys) if (keys.hasOwnProperty(k)){
      var l = local[k], r = rdata[k];
      if (r === undefined){ out[k] = l; continue; }
      if (l === undefined){
        if (EXCLUDE[k]) continue;
        out[k] = clone(r);
        s.revs[k] = clone(rrevs[k] || {});
        if (Array.isArray(out[k])) out[k] = applyTombstones(k, out[k], s, rdel[k] || {});
        continue;
      }
      if (Array.isArray(l) && Array.isArray(r)){
        out[k] = applyTombstones(k, mergeArray(k, l, r, s, rrevs[k] || {}, rdel[k] || {}), s, rdel[k] || {});
      } else if (isObj(l) && isObj(r)){
        out[k] = mergeObject(k, l, r, s, rrevs[k] || {});
      } else {
        var lr = s.revs[k], rr = rrevs[k];
        out[k] = (rr && cmpRev(rr, lr) > 0) ? r : l;
        if (rr && cmpRev(rr, lr) > 0) s.revs[k] = rr;
      }
    }
    return out;
  }

  function applyCounters(data, s){
    var arr = data['googl_items_v1'], i, id;
    if (Array.isArray(arr)){
      var q = applyOps('googl_items_v1', s);
      for (i = 0; i < arr.length; i++){
        if (!isObj(arr[i]) || arr[i].id === undefined) continue;
        id = String(arr[i].id);
        if (q.hasOwnProperty(id)) arr[i].qty = q[id];
        s.seen['googl_items_v1|' + id] = +arr[i].qty || 0;
      }
    }
    arr = data['googl_invoices_v1'];
    if (Array.isArray(arr)){
      var p = applyOps('googl_invoices_v1', s);
      for (i = 0; i < arr.length; i++){
        if (!isObj(arr[i]) || arr[i].id === undefined) continue;
        id = String(arr[i].id);
        if (p.hasOwnProperty(id)){
          var paid = p[id], tot = +arr[i].total || 0;
          if (tot > 0 && paid > tot) paid = tot;
          if (paid < 0) paid = 0;
          arr[i].paid = paid;
        }
        s.seen['googl_invoices_v1|' + id] = +arr[i].paid || 0;
      }
    }
    var cr = data[CREDIT_KEY];
    if (isObj(cr)){
      var cv = applyOps(CREDIT_KEY, s), n;
      for (n in cv) if (cv.hasOwnProperty(n)){
        if (cv[n] > 0) cr[n] = cv[n];
        else if (cr.hasOwnProperty(n)) delete cr[n];
        s.seen[CREDIT_KEY + '|' + n] = cv[n];
      }
    }
  }

  /* ---------------- الدرايف ---------------- */
  function api(path, opts){
    if (!window.DriveBackup || !window.DriveBackup._api) return Promise.reject(new Error('no-drive'));
    return window.DriveBackup._api(path, opts);
  }
  function folder(){
    if (!window.DriveBackup || !window.DriveBackup._folder) return Promise.reject(new Error('no-drive'));
    return window.DriveBackup._folder();
  }

  function createDoc(fid, s, data){
    var doc = { app: 'googl', kind: 'sync', v: 1, at: new Date().toISOString(), device: s.device, data: data || {}, revs: s.revs, ops: s.ops, del: s.del };
    var body = JSON.stringify(doc);
    var fd = new FormData();
    fd.append('metadata', new Blob([JSON.stringify({ name: DOC_NAME, parents: [fid], mimeType: 'application/json' })], { type: 'application/json' }));
    fd.append('file', new Blob([body], { type: 'application/json' }));
    return api('/upload/drive/v3/files?uploadType=multipart&fields=id,name', { method: 'POST', body: fd })
      .then(function(r){ return r.json(); })
      .then(function(f){ s.fileId = f.id; saveState(s); lastDoc = doc; return { id: f.id, doc: doc }; });
  }

  function findDoc(s, data){
    if (s.fileId){
      return Promise.resolve({ id: s.fileId, fresh: false });
    }
    return folder().then(function(fid){
      var q = encodeURIComponent("name='" + DOC_NAME + "' and '" + fid + "' in parents and trashed=false");
      return api('/drive/v3/files?q=' + q + '&fields=files(id,name)&pageSize=5')
        .then(function(r){ return r.json(); })
        .then(function(j){
          if (j.files && j.files.length){ s.fileId = j.files[0].id; saveState(s); return { id: s.fileId, fresh: false }; }
          return createDoc(fid, s, data).then(function(res){ return { id: res.id, fresh: true, doc: res.doc }; });
        });
    });
  }

  function stripAt(doc){
    var c = {}, p;
    for (p in doc) if (doc.hasOwnProperty(p) && p !== 'at') c[p] = doc[p];
    return c;
  }

  function readDoc(id){
    return api('/drive/v3/files/' + id + '?alt=media')
      .then(function(r){ return r.text(); })
      .then(function(txt){
        if (!txt || !txt.replace(/\s/g, '')) return { doc: null, raw: txt };
        var d;
        try{ d = JSON.parse(txt); }catch(e){ throw new Error('doc-unreadable'); }
        if (!isObj(d) || d.kind !== 'sync') throw new Error('doc-unreadable');
        return { doc: d, raw: txt };
      });
  }

  function writeDoc(id, doc){
    var body = JSON.stringify(doc);
    if (body.length > 4500000) return Promise.reject(new Error('doc-too-big'));
    return api('/upload/drive/v3/files/' + id + '?uploadType=media&fields=id,modifiedTime', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: body
    });
  }

  /* ---------------- تطبيق النتيجة على البرنامج ---------------- */
  function refreshApp(){
    try{
      if (typeof window.load === 'function') window.db = window.load();
      if (typeof window.loadItems === 'function') window.items = window.loadItems();
      if (typeof window.loadContacts === 'function') window.contacts = window.loadContacts();
      if (typeof window.loadInvoices === 'function') window.invoices = window.loadInvoices();
      if (typeof window.loadAcc === 'function') window.accs = window.loadAcc();
      if (typeof window.loadEmp === 'function') window.emps = window.loadEmp();
      if (typeof window.loadAtt === 'function') window.atts = window.loadAtt();
      if (typeof window.loadSettings === 'function') window.loadSettings();
      if (typeof window.render === 'function'){
        if (safeToRender()){ pendingRender = false; window.render(); }
        else pendingRender = true;
      }
    }catch(e){}
  }

  function safeToRender(){
    var a = document.activeElement;
    if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName || '')) return false;
    var lock = $('lock');
    if (lock && lock.style && lock.style.display !== 'none') return false;
    if (document.querySelector('.bk-card, #drv_pick')) return false;
    return true;
  }

  function writeBack(data){
    var keys = window.BKEYS || [], dirty = false, i, k, cur, next;
    for (i = 0; i < keys.length; i++){
      k = keys[i];
      if (EXCLUDE[k]) continue;
      if (data[k] === undefined) continue;           /* مفيش حذف */
      next = JSON.stringify(data[k]);
      cur = null;
      try{ cur = localStorage.getItem(k); }catch(e){}
      if (cur === next) continue;
      try{ localStorage.setItem(k, next); dirty = true; }catch(e){}
    }
    if (dirty) refreshApp();
    return dirty;
  }

  /* ---------------- دورة المزامنة ---------------- */
  function status(txt, short){
    var el = $('sync_status');
    if (el){ el.textContent = txt; }
    var chip = $('sync_chip');
    if (chip){ chip.textContent = short || txt; }
  }

  function setStatusOk(s){
    status('متزامن — آخر تحديث ' + fmt(s.lastAt) + ' — البيانات واحدة على الجهازين', 'متزامن ' + fmt(s.lastAt));
  }
  function setStatusErr(s, e){
    var m = String((e && e.message) || e || '');
    if (m === 'need-tap'){
      status('المزامنة جاهزة — دوس «زامن دلوقتى» عشان جوجل يفتح مرة', 'المزامنة جاهزة');
      return;
    }
    if (m === 'auth' || m === 'no_token' || m === 'popup' || m === 'no-drive'){
      status('المزامنة محتاجة تدوس «اربط جوجل» فوق مرة واحدة', 'المزامنة مش مفعّلة');
      return;
    }
    if (m === 'doc-unreadable'){
      status('ملف المزامنة على الدرايف مش مقروء — مش هلمسه. البيانات على الجهاز زي ما هي', 'المزامنة واقفة');
      return;
    }
    if (m === 'doc-too-big'){
      status('البيانات كبرت على المزامنة — البيانات على الجهاز زي ما هي', 'المزامنة واقفة');
      return;
    }
    status('مش قادر يزامن دلوقتي (مفيش نت؟) — البيانات على الجهاز سليمة' + (s.lastAt ? ' — آخر تحديث ' + fmt(s.lastAt) : ''),
           s.lastAt ? ('آخر مزامنة ' + fmt(s.lastAt)) : 'مفيش نت');
  }

  function tick(depth){
    depth = depth || 0;
    if (busy) return Promise.resolve(false);
    if (!linked()){ status('المزامنة مش مفعّلة — دوس «اربط جوجل» فوق مرة واحدة', 'البيانات على الجهاز'); return Promise.resolve(false); }
    busy = true;
    var s = loadState(), data, t = Date.now();
    return Promise.resolve()
      .then(function(){
        data = snapshot();
        var ops = [];
        genCounters(s, data, ops, t);
        if (ops.length) s.ops = s.ops.concat(ops);
        genDeletes(s, data, t);
        /* أول مزامنة للجهاز: تعديلاته المحلية مش أحدث من اللي على الدرايف،
           عشان اللابتوب ما يكتبش إعداداته الافتراضية فوق إعدادات الموبايل */
        stampLocal(s, data, s.firstDone ? t : 0);
        saveState(s);
        return findDoc(s, data);
      })
      .then(function(found){
        if (found.fresh){
          /* أول مرة: الملف اتعمل بالبيانات اللي عندنا */
          var doc = found.doc;
          applyCounters(data, s);
          var first = { app: 'googl', kind: 'sync', v: 1, at: new Date().toISOString(), device: s.device, data: data, revs: s.revs, ops: s.ops, del: s.del };
          saveState(s);
          return writeDoc(found.id, first).then(function(){
            s.lastAt = new Date().toISOString(); s.firstDone = 1; saveState(s);
            status('المزامنة اشتغلت — البيانات اترفعت على الدرايف ' + fmt(s.lastAt), 'متزامن ' + fmt(s.lastAt));
            return true;
          });
        }
        return readDoc(found.id).then(function(res){
          /* لو المستخدم سجّل حاجة والقراءة شغالة، منكتبش فوقها — نعيد الدورة من الأول */
          if (depth < 2 && canon(snapshot()) !== canon(data)){
            busy = false;
            return tick(depth + 1);
          }
          var remote = res && res.doc, rawRemote = res && res.raw;
          var merged = mergeAll(data, remote || { data: {} }, s);
          compactOps(s);
          pruneTombstones(s);
          applyCounters(merged, s);
          saveState(s);
          var dirty = writeBack(merged);
          var doc = { app: 'googl', kind: 'sync', v: 1, at: new Date().toISOString(), device: s.device, data: merged, revs: s.revs, ops: s.ops, del: s.del };
          /* مفيش جديد؟ مش بنكتب على الدرايف كل دقيقة */
          if (remote && rawRemote && canon(stripAt(remote)) === canon(stripAt(doc))){
            lastDoc = doc;
            s.lastAt = new Date().toISOString();
            s.err = null;
            s.firstDone = 1;
            saveState(s);
            setStatusOk(s);
            return true;
          }
          return writeDoc(found.id, doc).then(function(){
            lastDoc = doc;
            s.lastAt = new Date().toISOString();
            s.err = null;
            s.firstDone = 1;
            saveState(s);
            setStatusOk(s);
            return true;
          });
        });
      })
      ['catch'](function(e){
        var s2 = loadState();
        if (String((e && e.message) || e) === 'doc-unreadable') { setStatusErr(s2, e); return false; }
        if (/404/.test(String((e && e.message) || e)) && s2.fileId){
          s2.fileId = null; saveState(s2);
        }
        setStatusErr(s2, e);
        return false;
      })
      .then(function(ok){ busy = false; return ok; });
  }

  /* ---------------- التشغيل ---------------- */
  function init(){
    var s = loadState();
    if (!linked()){
      status('المزامنة مش مفعّلة — دوس «اربط جوجل» فوق مرة واحدة', 'البيانات على الجهاز');
      return;
    }
    if (!(window.DriveBackup && window.DriveBackup._tokenValid && window.DriveBackup._tokenValid())){
      /* مفيش توكن ساري في الجلسة: منفتحش شاشة جوجل من نفسنا */
      status('المزامنة جاهزة — دوس «زامن دلوقتى» عشان جوجل يفتح مرة', 'المزامنة جاهزة');
      return;
    }
    status(s.lastAt ? ('آخر مزامنة ' + fmt(s.lastAt) + ' — بيزامن دلوقتي...') : 'بيزامن دلوقتي...', 'بيزامن...');
    tick();
    if (timer) clearInterval(timer);
    timer = setInterval(function(){
      if (document.hidden) return;
      if (navigator.onLine === false){ status('مفيش نت — البيانات على الجهاز سليمة', 'مفيش نت'); return; }
      tick();
    }, TICK_MS);
  }

  window.SyncHelp = function(){
    alert('عشان المزامنة تشتغل على الجهاز التانى:\n\n'
      + '١) افتح نفس اللينك: https://moatazibrahem.github.io/joojle/\n'
      + '٢) من الإعدادات ← «نسخة احتياطية» دوس «اربط جوجل» مرة واحدة، واختار نفس حساب جوجل\n'
      + '٣) ارجع للإعدادات ← «مزامنة بين الموبايل واللابتوب» وهتلاقيها بتزامن لوحدها\n\n'
      + 'لازم الجهازين على نفس حساب جوجل، والجهاز يكون على النت وقت المزامنة.');
  };

  window.Sync = {
    init: init,
    now: function(){ if (window.DriveBackup && window.DriveBackup._markGesture) window.DriveBackup._markGesture(); return tick(); },
    status: status,
    last: function(){ return loadState().lastAt || null; },
    _tick: tick,
    _state: loadState
  };

  /* بعد ما يربط جوجل، نبدأ نزامن على طول */
  document.addEventListener('focusout', function(){
    setTimeout(function(){
      if (pendingRender && safeToRender()){
        pendingRender = false;
        try{ if (typeof window.render === 'function') window.render(); }catch(e){}
      }
    }, 500);
  }, true);
  setInterval(function(){
    if (!linked()) return;
    if (window.DriveBackup && window.DriveBackup._tokenValid && !window.DriveBackup._tokenValid()) return;
    if (!timer) init();
  }, 15000);
  function canRunSilently(){
    return !!(window.DriveBackup && window.DriveBackup._tokenValid && window.DriveBackup._tokenValid());
  }
  document.addEventListener('visibilitychange', function(){
    if (!document.hidden && linked() && canRunSilently()) tick();
  });
  window.addEventListener('online', function(){ if (linked() && canRunSilently()) tick(); });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function(){ setTimeout(init, 2500); });
  else setTimeout(init, 2500);
})();
