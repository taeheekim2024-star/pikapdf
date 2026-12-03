// PDF 뷰어: 호스트(PdfViewer.exe)와 PDF.js 뷰어를 잇는 스크립트.
// 뷰어 페이지(와 시작 화면)가 만들어질 때 PDF.js보다 먼저 실행된다.
(function () {
  "use strict";
  if (!window.chrome || !window.chrome.webview) return;
  if (location.hostname !== "pdfjs.local") return;
  var wv = window.chrome.webview;
  var isViewer = location.pathname.indexOf("/web/viewer.html") >= 0;
  function post(s) { try { wv.postMessage(String(s)); } catch (e) {} }

  // 1) 뷰어 기본 설정 (이미 값이 있으면 건드리지 않음)
  //    댓글, 서명, 글자 선택 시 형광펜 버튼, 페이지 관리(선택·삭제·추출·순서 바꾸기), 파일 추가(합치기), 밝은 테마 고정
  try {
    var KEY = "pdfjs.preferences";
    var want = {
      enableComment: true,
      enableSignatureEditor: true,
      enableHighlightFloatingButton: true,
      enableSplitMerge: true,
      enableMerge: true,
      viewerCssTheme: 1
    };
    var prefs = null;
    try { prefs = JSON.parse(localStorage.getItem(KEY) || "null"); } catch (e) { prefs = null; }
    if (!prefs || typeof prefs !== "object") prefs = {};
    var changed = false;
    for (var k in want) { if (!(k in prefs)) { prefs[k] = want[k]; changed = true; } }
    if (changed) localStorage.setItem(KEY, JSON.stringify(prefs));
  } catch (e) {}

  // 1b) 뷰어 툴바 색을 프로그램 헤더에 맞춤 (흰 툴바, 연한 테두리, 남색 진행 막대)
  if (isViewer) {
    var css =
      ":root{--toolbar-bg-color:#fff !important;--toolbar-border-color:#d9dde3 !important;--body-bg-color:#e9ebef !important;" +
      "--sidebar-bg-color:#fff !important;--sidebar-toolbar-bg-color:#f5f6f8 !important;--progressBar-color:#1b4e91 !important;" +
      "--progressBar-bg-color:#dfe3ea !important;--button-background-color-hover:rgba(27,78,145,.10);--button-background-color-active:rgba(27,78,145,.16)}" +
      "#toolbarContainer{box-shadow:none}";
    function addStyle() {
      try {
        var st = document.createElement("style");
        st.id = "hostTheme";
        st.textContent = css;
        (document.head || document.documentElement).appendChild(st);
      } catch (e) {}
    }
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", addStyle);
    else addStyle();
  }

  var app = null;
  var saveAsNext = false;    // 다음 저장은 "다른 이름으로"
  var exportNext = false;    // 다음 저장은 "추출한 페이지를 다른 파일로"
  var rotateSaveNext = false; // 다음 저장은 "회전 저장" (끝나면 다시 불러옴)
  var cancelled = false;     // 내보내기 취소 요청
  var flattenAuto = false;   // 저장할 때 서명·그림을 쪽 내용으로 박아 넣기 (호스트의 설정; 이 스크립트가 시작하면서 물어 받는다)
  var carriedRects = [];     // 합치기로 다시 불러온 문서에 주석으로 들어가 있는 "아직 박지 못한 서명·그림"의 자리들
  var carryNext = null;      // 합치기가 끝나 새 문서가 열리면 carriedRects 가 될 것
  var workerSaved = false;   // 방금 넘어온 저장 데이터가 PDF.js의 저장 처리(SaveDocument)를 거친 것인지
  var saveFailed = false;    // 방금 PDF.js의 저장 처리가 실패했는지 (그 뒤에 넘어오는 것은 수정 내용이 빠진 원본이다)
  var structSaveNext = false; // 다음 저장은 "쪽을 지우거나 순서를 바꾼 것의 저장" (끝나면 다시 불러옴)
  var saveDepth = 0;         // PDF.js의 저장 함수(downloadOrSave·save·download)나 박아 넣기 저장이 도는 중
  var savePosting = 0;       // 저장할 데이터를 호스트에 넘기는 중 (파일에 다 쓸 때까지)
  // 저장이 도는 동안에는 글자를 고치지 않고, 글자를 고치는 동안에는 저장을 시작하지 않는다
  // (저장은 고치기 전의 문서로 만들어지므로, 사이에 끼어든 고침이 파일에 빠진 채 "저장됨"이 될 수 있다)
  function saveActive() { return saveDepth > 0 || savePosting > 0 || !!(app && app._saveInProgress); }

  // 수정 상태: 주석(annotationStorage) + 페이지 구조(삭제·순서·합치기)
  var annDirty = false;
  var savedStruct = "";
  var dirty = false;
  var contentEdited = false;  // 쪽 내용을 고친 뒤(글자 고치기·가리고 쓰기) 아직 파일에 쓰지 않았다

  function structKey() {
    try {
      var tv = app && app.pdfThumbnailViewer;
      if (!tv || !tv.hasStructuralChanges()) return "";
      var c = tv.getStructuralChanges();
      return c ? JSON.stringify(c) : "";
    } catch (e) { return ""; }
  }
  var mergedPending = false;  // 합친 문서를 아직 파일에 쓰지 않았다 (PDF.js 의 표시는 저장이 실패하거나 건너뛰어도 지워지므로 따로 든다)
  function recomputeDirty() {
    if (app && app._mergedDocumentNeedsSaving) mergedPending = true;
    // (열려 있는 입력 상자에 쳐 둔 글자도 "수정됨"이다: 닫을 때 묻고, 저장하면 먼저 적용한다)
    var v = annDirty || mergedPending || contentEdited || (structKey() !== savedStruct) || editBoxChanged();
    if (dirty !== v) { dirty = v; window.__hostDirty = v; post("dirty|" + (v ? "1" : "0")); }
  }
  function markSaved() {
    annDirty = false;
    contentEdited = false;
    mergedPending = false;
    savedStruct = structKey();
    recomputeDirty();
  }

  // 2) 화면 아래 알림
  function toast(text, isError) {
    try {
      var el = document.getElementById("hostToast");
      if (!el) {
        el = document.createElement("div");
        el.id = "hostToast";
        el.style.cssText = "position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:100000;" +
          "padding:10px 18px;border-radius:8px;font:14px/1.4 'Malgun Gothic','Segoe UI',sans-serif;color:#fff;" +
          "background:rgba(30,30,30,.92);box-shadow:0 4px 16px rgba(0,0,0,.35);pointer-events:none;opacity:0;" +
          "transition:opacity .2s;max-width:70vw;white-space:nowrap;overflow:hidden;text-overflow:ellipsis";
        (document.body || document.documentElement).appendChild(el);
      }
      el.style.background = isError ? "rgba(170,30,30,.95)" : "rgba(30,30,30,.92)";
      el.textContent = text;
      el.style.opacity = "1";
      clearTimeout(el._t);
      el._t = setTimeout(function () { el.style.opacity = "0"; }, isError ? 5000 : 2200);
    } catch (e) {}
  }

  // 보던 모양(배율의 숫자와 이름표·돌린 각도·굴린 자리)을 keep 과 똑같이 맞춘다. 돌려주는 값: 0 = 맞출 것이 없었다,
  // 1 = 굴린 자리나 이름표만 맞췄다, 2 = 배율이나 각도를 맞췄다(쪽이 다시 그려진다).
  // ("자동" 같은 배율은 그때 보이는 쪽을 기준으로 계산되므로, 이름표만 되돌리면 쪽 크기가 다른 문서에서는 전과 다른 배율이 된다)
  function viewFix(keep) {
    var viewer = app.pdfViewer, box = document.getElementById("viewerContainer"), changed = 0;
    try { if (typeof keep.rotation === "number" && viewer.pagesRotation !== keep.rotation) { viewer.pagesRotation = keep.rotation; changed = 2; } } catch (e) {}
    try {
      if (keep.scale > 0 && Math.abs(viewer.currentScale - keep.scale) > 1e-6) { viewer.currentScale = keep.scale; changed = 2; }
      if (keep.label && isNaN(Number(keep.label)) && viewer._currentScaleValue !== keep.label) {
        viewer._currentScaleValue = keep.label;
        app.eventBus.dispatch("scalechanging", { source: viewer, scale: viewer.currentScale, presetValue: keep.label });
        changed = Math.max(changed, 1);
      }
    } catch (e) {}
    try {
      if (Math.abs(box.scrollTop - keep.top) > 0.5 || Math.abs(box.scrollLeft - keep.left) > 0.5) {
        box.scrollTop = keep.top; box.scrollLeft = keep.left;
        // (문서 끝이라 더 못 내려가는 경우는 바뀐 것으로 치지 않는다)
        if (Math.abs(box.scrollTop - keep.top) <= 0.5 && Math.abs(box.scrollLeft - keep.left) <= 0.5) changed = Math.max(changed, 1);
      }
    } catch (e) {}
    return changed;
  }
  function viewNow() {
    var viewer = app.pdfViewer, box = document.getElementById("viewerContainer");
    return { label: viewer.currentScaleValue, scale: viewer.currentScale, rotation: viewer.pagesRotation, top: box.scrollTop, left: box.scrollLeft, page: viewer.currentPageNumber };
  }
  // 저장한 뒤 문서를 다시 불러올 때(쪽을 지우거나 옮긴 저장): 보던 모양과 알림을 다음 화면으로 넘긴다 (이 탭 안에서만 남는 저장소)
  function carryView(text) {
    try {
      var keep = viewNow();
      keep.at = Date.now();
      keep.text = text || "";
      sessionStorage.setItem("pkCarryView", JSON.stringify(keep));
    } catch (e) {}
  }
  function carriedViewRestore() {
    var keep = null;
    try { keep = JSON.parse(sessionStorage.getItem("pkCarryView") || "null"); sessionStorage.removeItem("pkCarryView"); } catch (e) {}
    if (!keep || !(Date.now() - keep.at < 20000)) return;
    if (keep.text) toast(keep.text);
    delete keep.rotation;       // (돌린 각도는 넘기지 않는다: 보기 전용 회전은 문서를 다시 열면 원래대로다)
    // PDF.js 가 처음 보기 모양을 잡은 뒤에도 맞춰지도록, 잠깐 동안 되풀이해 맞춘다
    var t0 = Date.now(), stable = 0;
    var timer = setInterval(function () {
      try { stable = viewFix(keep) ? 0 : stable + 1; } catch (e) { stable++; }
      if (stable >= 6 || Date.now() - t0 > 3000) clearInterval(timer);
    }, 70);
  }
  // 다른 저장이 돌고 있으면 새로 시작하지 않는다 (PDF.js 는 그런 저장을 말없이 돌려보내므로, 여기서 세워 둔 표시가 다음 저장에 잘못 쓰인다)
  function saveBlocked() {
    if (!saveActive()) return false;
    toast("저장하는 중입니다. 끝난 뒤에 다시 해 주세요", true);
    post("savefailed|" + ((app && app._docFilename) || ""));
    return true;
  }
  function save() {
    if (!app || !app.pdfDocument) { toast("열린 문서가 없습니다", true); return; }
    if (saveBlocked()) return;
    saveAsNext = false;
    app.downloadOrSave();
  }
  function saveAs() {
    if (!app || !app.pdfDocument) { toast("열린 문서가 없습니다", true); return; }
    if (saveBlocked()) return;
    saveAsNext = true;
    app.downloadOrSave();
  }
  function doPrint() {
    if (!app || !app.pdfDocument) { toast("열린 문서가 없습니다", true); return; }
    try {
      if (typeof app.triggerPrinting === "function") app.triggerPrinting();
      else window.print();
    } catch (e) { toast("인쇄 실패: " + e, true); }
  }

  // 회전 저장: pdf.js(패치됨)의 증분 저장에 /Rotate 변경을 끼워 넣는다. 주석·책갈피는 그대로 보존된다.
  function doRotate(pages, delta) {
    if (!app || !app.pdfDocument) { toast("열린 문서가 없습니다", true); return; }
    var map = {};
    for (var i = 0; i < pages.length; i++) map[String(pages[i] - 1)] = delta;
    editSettle().then(function (ok) {
      if (ok !== true || !app.pdfDocument) { toast("회전 저장을 하지 못했습니다: 고치던 글자를 먼저 끝내 주세요", true); return; }
      if (saveActive()) { toast("저장하는 중입니다. 끝난 뒤에 다시 해 주세요", true); return; }
      var tr = app.pdfDocument._transport;
      tr.pageRotations = map;
      rotateSaveNext = true;
      return Promise.resolve()
        .then(function () { return app.save(); })
        .then(null, function (e) { rotateSaveNext = false; toast("회전 저장 실패: " + e, true); })
        .then(function () { tr.pageRotations = null; });
    });
  }

  // 서명·주석 박아 넣기: pdf.js(패치됨)가 저장할 때 주석의 모양을 쪽 내용으로 옮기고 주석 목록에서 뺀다.
  // 그러면 다른 프로그램에서 주석처럼 따로 집어 옮기거나 복사·삭제할 수 없다.
  //   평소 저장: 설정이 켜져 있으면 이번 저장에서 새로 넣었거나 자리를 옮긴 서명·그림(Stamp)만
  //   도구 메뉴: 고른 종류를 문서에 이미 있던 것까지 전부 (끝나면 다시 불러옴)
  var INFO_KEYS = ["done", "skipped", "blocked", "failedPages", "noAppearance", "special", "comment", "overlap", "content"];
  function setFlattenDefault() {
    try {
      var tr = app && app.pdfDocument && app.pdfDocument._transport;
      if (!tr) return;
      tr.pkFlatten = flattenAuto ? { subtypes: ["Stamp"], all: false } : null;
      if (!tr.__hostSaveWrapped) {
        // 저장 데이터가 PDF.js의 저장 처리를 거쳤는지 표시해 둔다 (거치지 않은 "원본 그대로 저장"·"쪽 편집 저장"과 구별).
        // 저장 처리가 실패하면 PDF.js는 원본을 그대로 내려받는 쪽으로 넘어가는데, 그것을 파일에 덮어쓰면
        // 수정한 내용이 빠진 채 "저장됨"이 되므로 실패도 표시해 둔다 (아래 download 에서 확인하고 지운다).
        var orig = tr.saveDocument;
        tr.__hostSaveWrapped = true;
        tr.saveDocument = function () {
          workerSaved = false;
          saveFailed = false;
          return orig.apply(this, arguments).then(
            function (d) { workerSaved = true; return d; },
            function (e) {
              saveFailed = true;
              post("log|saveDocument failed: " + (e && e.message ? e.message : e));
              throw e;
            });
        };
        // 쪽을 뽑아 새 문서를 만드는 동안(쪽 편집 저장·내보내기·합치기)에도 글자 고치기를 시작하지 않게 표시해 둔다
        if (typeof tr.extractPages === "function") {
          var origExtract = tr.extractPages;
          tr.extractPages = function () {
            saveDepth++;
            var done = function () { saveDepth--; };
            // 만들지 못하면(빈 답) PDF.js 는 저장을 그만둔다 → 이 저장을 위해 세워 둔 표시가 다음 저장에 쓰이지 않게 내린다
            var failed = function () {
              var pending = exportNext || structSaveNext || saveAsNext;
              exportNext = false; structSaveNext = false; saveAsNext = false;
              if (pending) { toast("저장할 문서를 만들지 못했습니다", true); post("savefailed|" + ((app && app._docFilename) || "")); }
            };
            try {
              return Promise.resolve(origExtract.apply(this, arguments)).then(
                function (v) { done(); if (!v) failed(); return v; },
                function (e) { done(); failed(); throw e; });
            } catch (e) { done(); failed(); throw e; }
          };
        }
      }
    } catch (e) {}
  }
  // 방금 끝난 저장에서 박아 넣은 결과 { done, skipped, blocked, failedPages, 이유별 수 } (한 번 읽으면 지워진다)
  function flattenResult(transport) {
    try {
      var tr = transport || app.pdfDocument._transport;
      return tr.messageHandler.sendWithPromise("PkFlattenResult", null).then(null, function () { return null; });
    } catch (e) { return Promise.resolve(null); }
  }
  function addInfo(a, b) {
    if (!a && !b) return null;
    var o = {};
    for (var i = 0; i < INFO_KEYS.length; i++) {
      var k = INFO_KEYS[i];
      o[k] = ((a && a[k]) | 0) + ((b && b[k]) | 0);
    }
    return o;
  }
  function encodeInfo(o) {
    var s = "";
    for (var k in o) s += k + "=" + String(o[k]).replace(/[;\r\n]/g, " ") + ";";
    return s;
  }
  function postSave(data, name, query) {
    var body = (typeof Blob !== "undefined" && data instanceof Blob) ? data : new Blob([data], { type: "application/pdf" });
    return fetch("https://pdfjs.local/save/" + encodeURIComponent(name) + (query || ""), { method: "POST", body: body, cache: "no-store" })
      .then(function (r) { return r.json(); });
  }
  // 저장소에 있는 "새로 넣었거나 자리를 옮긴" 서명·그림의 자리(쪽 좌표 사각형)들
  function pendingStampRects() {
    var out = [];
    try {
      var T = globalThis.pdfjsLib.AnnotationEditorType;
      var st = app.pdfDocument.annotationStorage;
      var ser = st.serializable;
      if (!ser || !ser.map) return out;
      ser.map.forEach(function (v, key) {
        if (!v) return;
        var rawValue = st.getRawValue(key);
        var isEditor = rawValue !== v;       // 편집기는 매번 새로 직렬화된 사본을 내놓는다
        // 직렬화하며 만들어진 그림 사본은 여기서 쓰지 않으므로 바로 닫는다 (저장소에 직접 든 객체의 그림은 닫으면 안 된다)
        if (isEditor) { try { if (v.bitmap && typeof v.bitmap.close === "function") v.bitmap.close(); } catch (e) {} }
        if (v.deleted || !v.rect || v.rect.length < 4) return;
        if (v.annotationType !== T.STAMP && v.annotationType !== T.SIGNATURE) return;
        // 원래 있던 것은 자리나 크기를 바꾼 경우만 (댓글·설명만 고친 것은 박지 않는다)
        if (v.id && isEditor && !(rawValue && (rawValue._hasBeenMoved || rawValue._hasBeenResized))) return;
        out.push([v.rect[0], v.rect[1], v.rect[2], v.rect[3]]);
      });
    } catch (e) {}
    return out;
  }
  // 이미 만들어진 PDF 바이트에 주석으로 들어가 있는 서명·그림을, 자리(rects)로 찾아 박아 넣는다.
  // 쪽을 지우거나 순서를 바꾼 저장, 합친 문서의 저장은 PDF.js의 다른 길(ExtractPages)로 만들어져 평소의 박아 넣기를 거치지 않는다.
  // 그 바이트를 임시 문서로 열어 저장 처리(패치됨)를 한 번 더 거친다. 실패하면 받은 바이트를 그대로 돌려준다.
  function bakeBytes(data, rects) {
    var task = null;
    function finish(result) {
      var p;
      try { p = task ? Promise.resolve(task.destroy()) : Promise.resolve(); } catch (e) { p = Promise.resolve(); }
      return p.then(function () { return result; }, function () { return result; });
    }
    return Promise.resolve().then(function () {
      var opts = { data: data.slice(0) };      // 사본을 넘긴다 (넘긴 버퍼는 작업자 쪽으로 옮겨 가 못 쓰게 된다)
      try {
        var w = app.pdfLoadingTask && app.pdfLoadingTask._worker;
        if (w && !w.destroyed) opts.worker = w;
      } catch (e) {}
      task = globalThis.pdfjsLib.getDocument(opts);
      return task.promise;
    }).then(function (tmp) {
      tmp._transport.pkFlatten = { subtypes: ["Stamp"], all: true, rects: rects };
      return tmp.saveDocument().then(function (out) {
        return flattenResult(tmp._transport).then(function (res) {
          return finish({ data: (res && res.done) ? out : data, info: res });
        });
      });
    }).then(null, function (e) {
      post("log|bakeBytes failed: " + (e && e.message ? e.message : e));
      return finish({ data: data, info: { skipped: rects.length, content: rects.length, failedPages: 1 } });
    });
  }
  // 저장이 끝난 뒤의 알림: 박아 넣은 수를 덧붙이고, 박지 못해 주석으로 남은 것이 있으면 호스트에도 알린다
  function reportSaved(text, info) {
    var n = info ? (info.done | 0) : 0;
    var missed = info ? ((info.skipped | 0) + (info.blocked | 0)) : 0;
    var failedPages = info ? (info.failedPages | 0) : 0;
    toast(text + (n ? "  (서명·그림 " + n + "개를 문서에 박아 넣음)" : "") + (missed ? "  ※ " + missed + "개는 박지 못해 주석으로 남음" : ""), false);
    if (missed || failedPages) post("flatnote|" + encodeInfo(info));
  }
  function flattenReply(o) {
    post("flattendone|" + encodeInfo(o));
  }
  function doFlatten(subtypes) {
    if (!app || !app.pdfDocument) { flattenReply({ error: "열린 문서가 없습니다" }); return; }
    // 고치던 글자가 있으면 먼저 끝내고, 다른 저장이 돌고 있으면 하지 않는다
    editSettle().then(function (ok) {
      if (ok !== true || saveActive() || !app.pdfDocument) { flattenReply({ error: "지금은 할 수 없습니다 (고치던 글자나 저장이 끝난 뒤에 다시 해 주세요)" }); return; }
      saveDepth++;
      var released = false;
      doFlattenNow(subtypes, function () { if (!released) { released = true; saveDepth--; } });
    });
  }
  function doFlattenNow(subtypes, release) {
    var doc = app.pdfDocument, tr = doc._transport;
    var wasDirty = annDirty;
    function keepDirty() { if (wasDirty) { annDirty = true; recomputeDirty(); } }
    setFlattenDefault();
    tr.pkFlatten = { subtypes: subtypes, all: true };
    Promise.resolve()
      .then(function () { return doc.saveDocument(); })
      .then(function (data) {
        workerSaved = false;
        return flattenResult().then(function (res) {
          var info = addInfo(res, null) || addInfo({}, null);
          if (!info.done) {
            // 박아 넣은 것이 없으면 파일을 건드리지 않는다
            keepDirty();
            flattenReply(info);
            return;
          }
          // 되돌릴 수 없는 일이므로, 저장 전의 파일을 백업하지 못하면 저장하지 않는다
          return postSave(data, app._docFilename || "document.pdf", "?needbackup=1").then(function (r) {
            if (r && r.ok) {
              markSaved();
              flattenReply(info);
              post("reload");
            } else {
              keepDirty();
              info.error = (r && r.cancelled) ? "저장을 취소했습니다" : ((r && r.error) || "파일을 쓰지 못했습니다");
              flattenReply(info);
            }
          });
        });
      })
      .then(null, function (e) {
        workerSaved = false;
        saveFailed = false;
        keepDirty();
        flattenReply({ error: (e && e.message) ? e.message : String(e) });
      })
      .then(function () { setFlattenDefault(); release(); }, function () { release(); });
  }

  // 서명 놓기: 서명을 고르거나 새로 만들면 화면 가운데에 바로 놓이는 대신, 마우스를 따라다니다가 누른 자리에 놓인다.
  // PDF.js는 서명을 "지금 보이는 쪽의 한가운데"에 만든다. 여기서는 그 순간을 붙잡아 만들지 않고 기다렸다가,
  // 마우스가 쪽 위에 오면 그 쪽에 임시 서명을 만들어 마우스에 붙이고(아직 문서에는 넣지 않는다), 쪽을 누르면 그 자리에 확정한다.
  var lastPointer = null;    // 마지막 마우스 위치 (창 좌표)
  var placing = null;        // { ui, value, ed, since }: 놓을 자리를 기다리는 서명. ed = 마우스에 붙은 임시 서명 (마우스가 쪽 위에 있을 때만 있다)
  var sigCreating = false;   // 우리가 서명을 만드는 중 (PDF.js의 addSignature를 그대로 통과시킨다)
  var sigDialogNext = false; // 곧 만들어질 서명 편집기는 "새 서명 추가" 창의 빈 편집기다
  var swallowClick = false;  // 자리를 정한 그 누름이 다른 일(선택 풀림, 끌기 시작)을 일으키지 않게
  var swallowAt = 0;
  var PLACE_HINT = "서명을 놓을 자리를 누르세요  (Esc: 취소)";
  function hintHide() {      // 안내 문구는 자리를 정했거나 그만두면 바로 거둔다 (다른 알림이 떠 있으면 건드리지 않는다)
    try { var t = document.getElementById("hostToast"); if (t && t.textContent === PLACE_HINT) t.style.opacity = "0"; } catch (e) {}
  }
  function sigMode() { try { return globalThis.pdfjsLib.AnnotationEditorType.SIGNATURE; } catch (e) { return 101; } }
  function isSignatureEditor(ed) { try { return !!ed && !!ed.constructor && ed.constructor._type === "signature"; } catch (e) { return false; } }
  function sigAlive(ed) {
    try { return !!(ed && ed.div && ed.parent && ed._uiManager.getEditor(ed.id) === ed); } catch (e) { return false; }
  }
  // 마우스 아래가 정말 쪽인가. 쪽의 사각형은 도구 줄 밑으로도 이어져 있으므로, 도구 줄·펼침 목록·창·스크롤 막대에 가려진 곳은 빼야 한다.
  // 돌려주는 값: 쪽 위면 그 쪽의 편집 층, 쪽과 쪽 사이의 틈이면 false, 쪽 영역 밖이면 null
  function pageLayerAt(ui, x, y) {
    try {
      var el = document.elementFromPoint(x, y);
      if (!el || !el.closest || !el.closest("#viewer")) return null;
      return ui.findParent(x, y) || false;
    } catch (e) { return null; }
  }
  // 창 좌표 → 그 쪽 편집 층 안의 좌표 (돌려 놓은 쪽은 층도 돌아가 있다)
  function layerOffset(layer, x, y) {
    var r = layer.div.getBoundingClientRect();
    switch (layer.viewport.rotation) {
      case 90: return [y - r.top, r.right - x];
      case 180: return [r.right - x, r.bottom - y];
      case 270: return [r.bottom - y, x - r.left];
      default: return [x - r.left, y - r.top];
    }
  }
  // 임시 서명은 주석 저장소에 넣지 않는다: 저장·인쇄에 나가지 않고, 문서가 "수정됨"으로 바뀌지도 않는다
  function quietly(ui, fn) {
    var own = Object.prototype.hasOwnProperty.call(ui, "addToAnnotationStorage"), prev = ui.addToAnnotationStorage;
    ui.addToAnnotationStorage = function () {};
    try { return fn(); }
    finally { if (own) ui.addToAnnotationStorage = prev; else delete ui.addToAnnotationStorage; }
  }
  // 아직 놓지 않은 서명은 흐리게 그린다 (놓으면 또렷해진다)
  function ghostFaint(ed, on) {
    try { ed.parent.drawLayer.updateProperties(ed._drawId, { root: { opacity: on ? 0.55 : null } }); } catch (e) {}
  }
  // 마우스가 있는 쪽에 임시 서명을 만든다 (PDF.js가 저장해 둔 서명을 넣을 때 쓰는 길 그대로, 자리만 마우스 위치로)
  function ghostCreate(layer, x, y) {
    var p = placing, ed = null, off = layerOffset(layer, x, y), focused = document.activeElement;
    var box = document.getElementById("viewerContainer"), top = box ? box.scrollTop : 0, left = box ? box.scrollLeft : 0;
    sigCreating = true;
    layer.addUndoableEditor = function () {};     // 임시 서명은 실행 취소 목록에 올리지 않는다 (놓을 때 한 번 올린다)
    try {
      ed = quietly(p.ui, function () { return layer.createAndAddNewEditor({ offsetX: off[0], offsetY: off[1] }, true, p.value); });
    } finally {
      sigCreating = false;
      delete layer.addUndoableEditor;
      // PDF.js가 새 편집기에 초점을 주면서 화면을 굴릴 수 있다(서명이 보기 영역 끝에 걸쳐 있을 때) → 굴린 것을 되돌린다
      try { if (box && (box.scrollTop !== top || box.scrollLeft !== left)) { box.scrollTop = top; box.scrollLeft = left; } } catch (e) {}
    }
    if (!ed || !ed.div || ed._drawId === null) {
      try { if (ed) quietly(p.ui, function () { ed.remove(); }); } catch (e) {}
      return null;
    }
    ed.serialize = function () {                  // 안전장치: 혹시 저장소에 들어가더라도 놓기 전에는 저장·인쇄에 나가지 않는다 (놓이면 스스로 걷힌다)
      if (placing && placing.ed === ed) return null;
      delete ed.serialize;
      return ed.serialize.apply(ed, arguments);
    };
    try { p.ui.unselect(ed); } catch (e) {}
    ed.div.style.pointerEvents = "none";          // 따라다니는 동안에는 마우스에도 글쇠에도 반응하지 않는다 (테두리나 도구 줄이 뜨지 않게)
    try { ed.div.inert = true; } catch (e) {}
    try { ed._onStartDragging(); } catch (e) {}   // 다른 그림보다 위에 그린다
    ghostFaint(ed, true);
    try {                                         // 만들면서 옮겨 간 글쇠 초점을 되돌린다 (쪽 번호 칸 등에 입력하던 중일 수 있다)
      if (focused && focused !== document.activeElement && focused !== document.body && document.contains(focused)) focused.focus({ preventScroll: true });
    } catch (e) {}
    p.ed = ed;
    return ed;
  }
  function ghostDrop() {
    var p = placing, ed = p && p.ed;
    if (!ed) return;
    p.ed = null;
    try { delete ed.serialize; } catch (e) {}
    try { if (ed._uiManager.getEditor(ed.id) === ed) quietly(p.ui, function () { ed.remove(); }); } catch (e) {}
  }
  // 서명의 가운데를 마우스 자리에 맞춘다 (쪽 밖으로는 나가지 않는다: 놓일 자리 그대로 보인다)
  function ghostMove(ed, x, y) {
    for (var i = 0; i < 3; i++) {
      var r = ed.div.getBoundingClientRect();
      var dx = x - (r.left + r.width / 2), dy = y - (r.top + r.height / 2);
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
      var t = ed.screenToPageTranslation(dx, dy), pd = ed.parentDimensions;
      ed.x += t[0] / pd[0];
      ed.y += t[1] / pd[1];
      ed.fixAndSetPosition();
      ed._onTranslating(ed.x, ed.y);
    }
  }
  // 임시 서명을 이 쪽(layer)의 마우스 자리에 둔다. 없으면 만든다.
  // 다른 쪽에 있던 것은 옮기지 않고 그 쪽에 맞게 새로 만든다: 쪽마다 크기·방향·좌표 원점이 다를 수 있고, PDF.js는 편집기를 만들 때의 쪽 값을 계속 쓴다.
  function ghostAt(layer, x, y) {
    var p = placing, ed = p.ed;
    if (ed && (!sigAlive(ed) || ed.parent !== layer)) { ghostDrop(); ed = null; }
    if (!ed) ed = ghostCreate(layer, x, y);
    if (ed) ghostMove(ed, x, y);
    return ed;
  }
  function placingCancel() {
    if (!placing) return;
    ghostDrop();
    placing = null;
    window.__hostPlacing = false;
    hintHide();
  }
  function placingFail(err) {
    placingCancel();
    toast("서명을 넣지 못했습니다" + (err ? ": " + err : ""), true);
  }
  function placingTrack(x, y) {
    var p = placing;
    if (!p) return;
    try {
      if (p.ui.getMode() !== sigMode()) { placingCancel(); return; }
      var layer = pageLayerAt(p.ui, x, y);
      if (layer === null) { ghostDrop(); return; }    // 쪽 영역 밖(도구 줄, 창, 스크롤 막대): 임시 서명을 거둔다. 돌아오면 다시 생긴다
      if (!layer) return;                             // 쪽과 쪽 사이의 틈: 그대로 둔다
      if (!ghostAt(layer, x, y)) placingFail("");
    } catch (e) { placingFail(e); }
  }
  // 쪽을 눌렀다: 임시 서명을 그 자리에 확정하고 문서에 넣는다
  function placingCommit(layer, x, y) {
    var p = placing, ed = ghostAt(layer, x, y);
    if (!ed) return false;
    placing = null;
    window.__hostPlacing = false;
    try { delete ed.serialize; } catch (e) {}
    try { ed.div.inert = false; } catch (e) {}
    ed.div.style.pointerEvents = "";
    ghostFaint(ed, false);
    try { ed._onStopDragging(); } catch (e) {}
    try { ed._setParentAndPosition(layer, ed.x, ed.y); } catch (e) {}   // 쪽 안쪽으로 맞추고 그려진 서명을 그 자리에 확정한다
    p.ui.addToAnnotationStorage(ed);                                    // 여기서 문서에 들어간다 (이때부터 "수정됨")
    try { layer.addUndoableEditor(ed); } catch (e) {}                   // Ctrl+Z 한 번으로 이 서명이 빠진다
    try { p.ui.setSelected(ed); } catch (e) {}
    try { ed.div.focus({ preventScroll: true }); } catch (e) {}         // 화살표 글쇠로 조금씩 옮기거나 Delete 로 지울 수 있게
    hintHide();
    return true;
  }
  function placingStart(ui, value) {
    placingCancel();               // 아직 놓지 않은 서명이 있으면 그것은 버리고 새로 고른 것으로
    placing = { ui: ui, value: value, ed: null, since: Date.now() };
    window.__hostPlacing = true;
    toast(PLACE_HINT);
    if (lastPointer) placingTrack(lastPointer.x, lastPointer.y);
  }
  window.addEventListener("pointermove", function (e) {
    lastPointer = { x: e.clientX, y: e.clientY };
    if (placing) placingTrack(e.clientX, e.clientY);
  }, true);
  document.addEventListener("scroll", function () {        // 굴려서 쪽이 움직여도 임시 서명은 마우스 아래에 있게
    if (placing && placing.ed && lastPointer) placingTrack(lastPointer.x, lastPointer.y);
  }, true);
  window.addEventListener("mouseout", function (e) {       // 마우스가 창 밖(위쪽 메뉴 등)으로 나가면 임시 서명을 거둔다
    if (placing && !e.relatedTarget) ghostDrop();
  }, true);
  window.addEventListener("blur", function () { swallowClick = false; if (placing) ghostDrop(); });
  window.addEventListener("pointercancel", function () { swallowClick = false; }, true);
  window.addEventListener("pointerdown", function (e) {
    swallowClick = false;     // 새 누름이 시작됐다: 앞선 누름의 뒤처리는 끝난 것이다
    var p = placing;
    if (!p) return;
    lastPointer = { x: e.clientX, y: e.clientY };
    if (e.button !== 0) return;
    if (Date.now() - p.since < 400) return;   // 서명을 고른 누름에 바로 이어진 누름(두 번 누르기)은 놓는 것으로 치지 않는다
    var layer = null;
    try { if (p.ui.getMode() === sigMode()) layer = pageLayerAt(p.ui, e.clientX, e.clientY); } catch (x) {}
    if (!layer) return;       // 쪽이 아닌 곳(도구 줄, 창, 스크롤 막대, 쪽 사이)을 누른 것은 원래대로 처리되고, 자리 정하기는 이어진다
    var ok = false, err = "";
    try { ok = placingCommit(layer, e.clientX, e.clientY); } catch (x) { err = x; }
    if (!ok) placingFail(err);
    swallowClick = true;      // 이 누름이 방금 놓은 서명의 선택을 풀거나 끌기를 시작하지 않게
    swallowAt = Date.now();
    e.preventDefault(); e.stopImmediatePropagation();
  }, true);
  ["pointerup", "click"].forEach(function (type) {
    window.addEventListener(type, function (e) {
      if (!swallowClick) return;
      if (Date.now() - swallowAt > 3000) { swallowClick = false; return; }   // 그 누름의 것이 아니다 (떼는 신호를 못 받은 경우)
      e.preventDefault(); e.stopImmediatePropagation();
      if (type === "click") swallowClick = false;
      else setTimeout(function () { swallowClick = false; }, 300);   // 누름 뒤에 click 이 오지 않는 경우에 대비
    }, true);
  });
  // 서명 편집기를 처음 만날 때 한 번: 서명 창의 "추가"가 서명을 넣는 순간(addSignature)을 붙잡는다
  function hookSignatureEditor(editor) {
    if (!isSignatureEditor(editor)) return;
    var proto = Object.getPrototypeOf(editor);
    if (!proto || proto.__hostAddHooked || typeof proto.addSignature !== "function") return;
    proto.__hostAddHooked = true;
    // 서명 창이 열려 있는 동안의 빈 서명 편집기는 저장할 것이 없다 (PDF.js는 이때 저장하려 하면 오류를 낸다)
    var origSerialize = proto.serialize;
    proto.serialize = function () { return this._drawOutlines ? origSerialize.apply(this, arguments) : null; };
    var orig = proto.addSignature;
    proto.addSignature = function (data, heightInPage, description, uuid) {
      if (sigCreating) return orig.apply(this, arguments);        // 우리가 임시 서명을 만드는 중
      // 서명 창에서 "추가"를 누른 경우만 붙잡는다: 그때의 편집기는 창이 떠 있는 동안 숨겨져 있다(div.hidden).
      // 그 밖의 경우(PDF.js가 직접 그리는 경우, 모르는 꼴의 자료)는 그대로 둔다.
      if (!data || !data.newCurves || !this.div || !this.div.hidden) {
        var r = orig.apply(this, arguments);
        if (this.__hostNoUndo) {                                  // 창의 빈 편집기에 그대로 그려 넣은 경우: 빼 두었던 실행 취소 항목을 올린다
          this.__hostNoUndo = false;
          try { this.parent.addUndoableEditor(this); } catch (e) {}
        }
        return r;
      }
      // 가운데에 넣지 않고 놓을 자리를 기다린다 (저장해 둔 서명을 고를 때와 같은 꼴의 자료로 바꿔 둔다)
      var self = this;
      placingStart(this._uiManager, { signatureData: {
        lines: { curves: data.newCurves.map(function (pts) { return { points: pts }; }), thickness: data.thickness, width: data.width, height: data.height },
        mustSmooth: false, areContours: data.areContours, description: description, uuid: uuid, heightInPage: heightInPage } });
      // 비어 있는 이 편집기는 창이 닫히면서 PDF.js가 치운다. 혹시 남으면 여기서 치운다
      setTimeout(function () {
        try { if (self._drawId === null && self._uiManager.getEditor(self.id) === self) self.remove(); } catch (e) {}
      }, 500);
    };
  }
  // "새 서명 추가": PDF.js는 빈 서명 편집기를 먼저 만들고 창을 띄운다. 이 빈 편집기는
  //  - 실행 취소 목록에 올리지 않는다 (창이 닫히면 지워지는데, 목록에 남으면 "다시 실행"이 오류를 내고 실행 취소 기록이 멈춘다)
  //  - 그려진 것이 없는 동안에는 "비었다"고 답하게 한다 (PDF.js는 빈 것도 주석 저장소에 넣어, 창을 열기만 해도 문서가 "수정됨"이 된다)
  function newSignatureDialog(ui, origParams, args) {
    var layer = ui.currentLayer;
    if (!layer) return origParams.apply(ui, args);
    sigDialogNext = true;
    layer.addUndoableEditor = function () {};
    try { return origParams.apply(ui, args); }
    finally { sigDialogNext = false; delete layer.addUndoableEditor; }
  }
  function hookSignatures(ui) {
    if (!ui || ui.__hostSigHooked) return;
    ui.__hostSigHooked = true;
    if (placing && placing.ui !== ui) placingCancel();    // 다른 문서로 바뀌었다
    try {
      // 놓인 서명 위의 도구 줄에서 "설명 편집" 단추를 만들지 않는다 (PDF.js는 단추가 없으면 그냥 건너뛴다)
      var sm = ui.signatureManager;
      if (sm) sm.renderEditButton = function () { return Promise.resolve(null); };
    } catch (e) {}
    try {
      var origAdd = ui.addEditor;
      ui.addEditor = function (editor) {
        try {
          hookSignatureEditor(editor);
          if (sigDialogNext && isSignatureEditor(editor)) {
            sigDialogNext = false;
            editor.__hostNoUndo = true;
            editor.isEmpty = function () { return !this._drawOutlines; };
          }
        } catch (e) {}
        return origAdd.apply(this, arguments);
      };
    } catch (e) {}
    try {
      // 그릴 것이 없는 빈 서명 편집기는 되살리지 않는다 (PDF.js는 여기서 오류를 내고, 그러면 실행 취소 기록이 멈춘다)
      var origRebuild = ui.rebuild;
      ui.rebuild = function (editor) {
        if (isSignatureEditor(editor) && !editor._drawOutlines) return;
        return origRebuild.apply(this, arguments);
      };
    } catch (e) {}
    try {
      var origParams = ui.updateParams, CREATE = globalThis.pdfjsLib.AnnotationEditorParamsType.CREATE;
      ui.updateParams = function (type, value) {
        if (type === CREATE && this.getMode() === sigMode()) {
          // 저장해 둔 서명을 골랐다: PDF.js가 가운데에 만들기 전에 붙잡아, 놓을 자리를 기다린다
          if (value && value.signatureData && value.signatureData.lines) { placingStart(this, value); return; }
          if (!value || !value.signatureData) return newSignatureDialog(this, origParams, arguments);
        }
        return origParams.apply(this, arguments);
      };
    } catch (e) {}
  }

  // PDF.js가 띄우는 브라우저의 "변경 사항이 저장되지 않았습니다" 경고창 막기 (저장 여부는 탭을 닫을 때 프로그램이 직접 묻는다)
  window.addEventListener("beforeunload", function (e) { e.stopImmediatePropagation(); }, true);

  // 3) 단축키 (PDF.js보다 먼저 받음)
  //    Ctrl+Shift+S 다른 이름으로 저장, Ctrl+W 탭 닫기, Ctrl+Tab / Ctrl+Shift+Tab / Ctrl+PgDn / Ctrl+PgUp 탭 이동,
  //    F5·Ctrl+R 막기(편집 내용 보호), F12 개발자 도구, 시작 화면에서는 Ctrl+O 열기
  window.addEventListener("keydown", function (e) {
    var ctrl = e.ctrlKey || e.metaKey;
    var k = (e.key || "").toLowerCase();
    if (editMode) {
      var inBox = !!editBox && document.activeElement === editBox.input;
      if (k === "escape" && !document.querySelector("dialog[open]")) {
        // Esc: 열려 있는 입력 상자를 닫고, 없으면 고치기를 끝낸다
        e.preventDefault(); e.stopImmediatePropagation();
        if (editBox || editDrag) editCancel(); else setEditMode(null);
        return;
      }
      if (inBox) {
        if (k === "enter") {
          e.stopImmediatePropagation();
          if (!e.isComposing && e.keyCode !== 229) { e.preventDefault(); editCommit(); }   // (한글 조합 중의 Enter 는 조합만 끝낸다)
          return;
        }
        // 입력 상자에 치는 글쇠가 뷰어의 단축키(쪽 넘기기, 실행 취소 등)로 가지 않게 한다. 저장·탭 닫기 같은 프로그램 단축키는 그대로 둔다
        var hostKey = k === "f5" || k === "f12" || (ctrl && (k === "s" || k === "w" || k === "tab" || k === "pagedown" || k === "pageup" || k === "r" || k === "o" || k === "p"));
        if (!hostKey) { e.stopImmediatePropagation(); return; }
      } else if (ctrl && !e.altKey && (k === "z" || k === "y")) {
        // 고치기 중의 Ctrl+Z / Ctrl+Y (Ctrl+Shift+Z): 글자 고치기·가리고 쓰기를 되돌리거나 다시 한다
        e.preventDefault(); e.stopImmediatePropagation();
        editStep(k === "y" || e.shiftKey);
        return;
      }
    }
    if (placing) {
      // Esc: 놓을 자리를 기다리던 서명을 그만둔다 (창이 떠 있으면 Esc 는 그 창의 것이다)
      if (k === "escape" && !document.querySelector("dialog[open]")) { e.preventDefault(); e.stopImmediatePropagation(); placingCancel(); return; }
      // 다른 글쇠: 글쇠 명령(모두 선택, 지우기, 실행 취소 등)이 임시 서명을 건드리지 않게 거둔다. 마우스를 움직이면 다시 생긴다
      if (placing.ed && k !== "control" && k !== "shift" && k !== "alt" && k !== "meta") ghostDrop();
    }
    if (ctrl && e.shiftKey && k === "s") { e.preventDefault(); e.stopImmediatePropagation(); saveAs(); return; }
    if (ctrl && !e.shiftKey && !e.altKey && k === "w") { e.preventDefault(); e.stopImmediatePropagation(); post("close"); return; }
    if (ctrl && (k === "tab" || k === "pagedown" || k === "pageup")) {
      e.preventDefault(); e.stopImmediatePropagation();
      var back = k === "pageup" || (k === "tab" && e.shiftKey);
      post(back ? "prevtab" : "nexttab");
      return;
    }
    if (!isViewer && ctrl && !e.shiftKey && k === "o") { e.preventDefault(); e.stopImmediatePropagation(); post("open"); return; }
    if (k === "f5" || (ctrl && !e.shiftKey && k === "r")) { e.preventDefault(); e.stopImmediatePropagation(); return; }
    if (k === "f12") { e.preventDefault(); e.stopImmediatePropagation(); post("devtools"); return; }
  }, true);

  // 4) 열기 버튼 / Ctrl+O → 호스트의 열기 대화상자 (실제 경로를 알아야 덮어쓰기 저장이 되므로)
  document.addEventListener("click", function (e) {
    var t = e.target;
    if (t && t.id === "fileInput") { e.preventDefault(); e.stopImmediatePropagation(); post("open"); }
  }, true);

  // 5) 파일 끌어다 놓기 → 호스트가 실제 경로로 연다 (페이지 관리자 안으로의 끌어놓기는 PDF.js에 맡긴다: 그림을 쪽으로 끼워 넣기 등)
  function hasFiles(e) {
    try { return !!e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types, "Files") >= 0; }
    catch (x) { return false; }
  }
  function insideViewsManager(e) {
    try { var vm = document.getElementById("viewsManager"); return !!(vm && e.target && vm.contains(e.target)); }
    catch (x) { return false; }
  }
  window.addEventListener("dragover", function (e) {
    if (!hasFiles(e) || insideViewsManager(e)) return;
    e.preventDefault(); e.stopImmediatePropagation();
    try { e.dataTransfer.dropEffect = "copy"; } catch (x) {}
  }, true);
  window.addEventListener("drop", function (e) {
    if (!hasFiles(e) || insideViewsManager(e)) return;
    e.preventDefault(); e.stopImmediatePropagation();
    // PDF는 탭으로 열고, 그림 파일은 호스트가 PDF로 바꾸는 창을 띄운다
    var files = Array.prototype.filter.call(e.dataTransfer.files || [], function (f) {
      return /\.(pdf|jpe?g|jpe|jfif|png|bmp|dib|gif|tiff?|webp|heic|heif|avif)$/i.test(f.name);
    });
    if (!files.length) { toast("PDF나 그림 파일만 열 수 있습니다", true); return; }
    try { wv.postMessageWithAdditionalObjects("drop", files); }
    catch (x) { toast("파일을 열지 못했습니다: " + x, true); }
  }, true);

  // 6) 내보내기 도우미: 호스트의 /export/<이름> 으로 파일을 보낸다 (호스트가 정한 폴더에 저장)
  function postFile(name, blob) {
    return fetch("https://pdfjs.local/export/" + encodeURIComponent(name), { method: "POST", body: blob, cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (j) { if (!j.ok) throw new Error(j.error || "파일을 쓰지 못했습니다"); });
  }
  function pad(n, w) { var s = String(n); while (s.length < w) s = "0" + s; return s; }
  function withTimeout(p, ms) {
    return new Promise(function (res) {
      var t = setTimeout(function () { res(null); }, ms);
      p.then(function (v) { clearTimeout(t); res(v); }, function () { clearTimeout(t); res(null); });
    });
  }
  function getObj(page, name) {
    return withTimeout(new Promise(function (res, rej) {
      var store = (typeof name === "string" && name.indexOf("g_") === 0) ? page.commonObjs : page.objs;
      try { store.get(name, res); } catch (e) { rej(e); }
    }), 8000);
  }
  function canvasToBlob(c, mime, q) { return new Promise(function (res) { c.toBlob(res, mime, q); }); }

  // PDF.js가 넘겨주는 그림 객체(ImageBitmap 또는 원시 픽셀)를 캔버스로
  function imgToCanvas(img) {
    var w = img.width, h = img.height;
    if (!w || !h) return null;
    var c = document.createElement("canvas");
    c.width = w; c.height = h;
    var ctx = c.getContext("2d");
    if (img.bitmap) { ctx.drawImage(img.bitmap, 0, 0); return c; }
    if (!img.data) return null;
    var out = ctx.createImageData(w, h), d = out.data, src = img.data, kind = img.kind, i, j, o;
    if (kind === 3) {               // RGBA 32bpp
      d.set(src.subarray(0, w * h * 4));
    } else if (kind === 2) {        // RGB 24bpp
      for (i = 0, j = 0; i < w * h; i++, j += 3) { o = i * 4; d[o] = src[j]; d[o + 1] = src[j + 1]; d[o + 2] = src[j + 2]; d[o + 3] = 255; }
    } else if (kind === 1) {        // 흑백 1bpp (비트 1 = 흰색)
      var rowBytes = (w + 7) >> 3;
      for (var y = 0; y < h; y++) {
        for (var x = 0; x < w; x++) {
          var bit = (src[y * rowBytes + (x >> 3)] >> (7 - (x & 7))) & 1;
          var v = bit ? 255 : 0;
          o = (y * w + x) * 4; d[o] = d[o + 1] = d[o + 2] = v; d[o + 3] = 255;
        }
      }
    } else return null;
    ctx.putImageData(out, 0, 0);
    return c;
  }

  // 문서에 들어 있는 그림(XObject) 꺼내기 → PNG
  async function extractImages() {
    var doc = app.pdfDocument, OPS = globalThis.pdfjsLib.OPS, seen = {}, count = 0;
    for (var p = 1; p <= doc.numPages && !cancelled; p++) {
      post("progress|" + count + "|" + p + " / " + doc.numPages + " 쪽 살피는 중 (" + count + "개 저장)");
      var page = await doc.getPage(p);
      var ops = await page.getOperatorList();
      for (var i = 0; i < ops.fnArray.length && !cancelled; i++) {
        var fn = ops.fnArray[i], img = null;
        if (fn === OPS.paintImageXObject || fn === OPS.paintImageXObjectRepeat) {
          var key = ops.argsArray[i][0];
          if (seen[key]) continue;
          seen[key] = true;
          img = await getObj(page, key);
        } else if (fn === OPS.paintInlineImageXObject) {
          img = ops.argsArray[i][0];
        } else continue;
        if (!img || !img.width || !img.height || img.width < 24 || img.height < 24) continue;
        var c = imgToCanvas(img);
        if (!c) continue;
        var blob = await canvasToBlob(c, "image/png");
        c.width = c.height = 0;
        if (!blob) continue;
        count++;
        await postFile(pad(p, 3) + "쪽_" + pad(count, 3) + ".png", blob);
      }
      try { page.cleanup(); } catch (e) {}
    }
    return count;
  }

  // 페이지를 그림으로 렌더 → PNG/JPG
  async function pagesToImages(opts) {
    var doc = app.pdfDocument, count = 0;
    var jpeg = opts.format === "jpeg";
    var mime = jpeg ? "image/jpeg" : "image/png", ext = jpeg ? ".jpg" : ".png";
    var dpi = Math.max(36, Math.min(600, opts.dpi || 150));
    for (var k = 0; k < opts.pages.length && !cancelled; k++) {
      var n = opts.pages[k];
      post("progress|" + count + "|" + (k + 1) + " / " + opts.pages.length + " 쪽 그리는 중");
      var page = await doc.getPage(n);
      var vp = page.getViewport({ scale: dpi / 72 });
      var c = document.createElement("canvas");
      c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
      var ctx = c.getContext("2d");
      if (jpeg) { ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, c.width, c.height); }
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      var blob = await canvasToBlob(c, mime, 0.92);
      c.width = c.height = 0;
      if (!blob) continue;
      await postFile(pad(n, 3) + "쪽" + ext, blob);
      count++;
    }
    return count;
  }

  // 글자만 뽑기 → 텍스트 파일
  async function extractText() {
    var doc = app.pdfDocument, parts = [];
    for (var p = 1; p <= doc.numPages && !cancelled; p++) {
      post("progress|" + (p - 1) + "|" + p + " / " + doc.numPages + " 쪽");
      var page = await doc.getPage(p);
      var tc = await page.getTextContent();
      var s = "";
      for (var i = 0; i < tc.items.length; i++) {
        var it = tc.items[i];
        if (typeof it.str !== "string") continue;
        s += it.str;
        if (it.hasEOL) s += "\n";
      }
      parts.push("===== " + p + "쪽 =====\n" + s.replace(/[ \t]+\n/g, "\n").trim());
    }
    var blob = new Blob([parts.join("\n\n")], { type: "text/plain" });
    await postFile("__text__.txt", blob);
    return parts.length;
  }

  function runExport(fn) {
    if (!app || !app.pdfDocument) { post("exporterror|열린 문서가 없습니다"); return; }
    cancelled = false;
    Promise.resolve().then(fn).then(
      function (n) { post("exportdone|" + (n || 0)); },
      function (e) { post("exporterror|" + (e && e.message ? e.message : e)); });
  }

  // 8) 글자 고치기·가리고 쓰기 -------------------------------------------------------------------
  // 고친 것은 그때그때 문서(메모리)에 반영하고 문서를 그 자리에서 다시 연다. 파일에는 평소처럼 저장할 때 쓴다.
  // 쪽 내용을 읽고 고치는 일은 PDF.js 작업자(패치: pk_edit.js)가 하고, 문서의 글꼴에 없는 글자는 호스트가 글꼴 조각을 잘라 준다.
  var editMode = null;            // null | "text"(글자 고치기) | "cover"(가리고 쓰기)
  var editBusy = false;
  var editReopening = false;
  var editUndo = [], editRedo = [];   // { page, before, after }: 쪽 내용이 가리키던 객체들 (되돌리기는 그 객체들을 다시 가리키게 한다)
  var editLines = {};             // 쪽 번호(0부터) → Promise<{ ok, why, lines, contents }>
  var editBox = null;             // 열려 있는 입력 상자
  var editHover = null;           // 마우스 아래 줄의 테두리
  var editDrag = null;            // 가리고 쓰기: 끌어서 네모를 그리는 중
  var editButtons = {};
  var editPassword = null;        // 암호로 잠긴 문서를 열 때 넣은 암호 (이 창이 열려 있는 동안만 기억한다)
  var editLast = null;            // 방금 고친 결과 (작업자가 알려 준 것: 고친 수, 실패한 까닭, 문서의 글꼴/넣어 준 글꼴로 쓴 글자 수)
  var editLastWhy = "";           // 방금 고치지 못한 까닭 (알림에 보여 준 글)
  var editAbort = null;           // 고치는 도중에 문서가 다른 길로 바뀌면 부른다: 기다리던 것을 그만두게 한다
  var EDIT_WHY = {
    timeout: "PDF 엔진이 응답하지 않습니다 (프로그램을 다시 설치해 보세요)",
    pages: "쪽을 지우거나 옮긴 것을 먼저 저장한 뒤에 고칠 수 있습니다",
    saving: "저장하는 중입니다. 끝난 뒤에 다시 해 주세요",
    stale: "문서가 바뀌었습니다. 다시 눌러 주세요",
    structure: "이 쪽은 내용의 짜임 때문에 고칠 수 없습니다",
    parse: "이 쪽의 내용을 읽지 못했습니다",
    signed: "전자서명이 들어 있는 문서는 내용을 고칠 수 없습니다",
    unicode: "글자 정보가 없는 글꼴이라 고칠 수 없습니다 (가리고 쓰기를 써 보세요)",
    actual: "이 글자는 고칠 수 없습니다 (가리고 쓰기를 써 보세요)",
    restore: "되돌릴 수 없습니다"
  };
  function editWhy(code) {
    code = String(code || "");
    if (code.indexOf("glyph:") === 0) return "넣을 수 없는 글자가 있습니다: " + code.slice(6);
    return EDIT_WHY[code] || ("고치지 못했습니다" + (code ? " (" + code + ")" : ""));
  }
  function editHandler() { return app.pdfDocument._transport.messageHandler; }
  // 작업자에게 묻는다. 작업자가 이 물음을 모르면(패치가 안 된 PDF.js) 답이 영영 오지 않으므로 기다리는 시간을 둔다
  function editAsk(handler, name, payload, ms) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () { reject(new Error("timeout")); }, ms);
      handler.sendWithPromise(name, payload).then(
        function (v) { clearTimeout(timer); resolve(v); },
        function (e) { clearTimeout(timer); reject(e); });
    });
  }
  function editLinesOf(pageIndex) {
    if (!editLines[pageIndex]) {
      editLines[pageIndex] = editAsk(editHandler(), "PkTextLines", { pageIndex: pageIndex }, 20000)
        .then(null, function (e) { return { ok: false, why: e && e.message === "timeout" ? "timeout" : "parse", lines: [], contents: null }; });
    }
    return editLines[pageIndex];
  }
  // 쪽을 지우거나 순서를 바꾼 것이 아직 저장되지 않았는가 (그동안은 화면의 쪽 번호가 문서의 쪽 번호와 다르고,
  // 고친 문서를 다시 열면 그 쪽 편집이 사라지므로 고치지 않는다)
  function editPagesMoved() { return structKey() !== ""; }
  // 열려 있는 입력 상자에 아직 적용하지 않은 것이 있는가 (글자 상자: 글자가 바뀌었다, 가리는 네모: 글자를 썼다)
  function editBoxChanged() {
    var b = editBox;
    if (!b) return false;
    try { return b.kind === "text" ? b.input.value.replace(/[\r\n\t]/g, " ") !== b.line.text : !!b.input.value; } catch (e) { return false; }
  }
  // 저장하기 전에: 열려 있는 입력 상자를 적용하고, 고치는 중이면 끝나기를 기다린다.
  // 돌려주는 값: true = 저장해도 된다. 아니면 까닭: "reopen"(고친 문서를 다시 여는 중: PDF.js 가 문서를 닫으며 스스로 하려는 저장),
  // "box"(입력 상자의 글자를 적용하지 못했다), "timeout"
  function editSettle() {
    if (editReopening) return Promise.resolve("reopen");
    try {
      if (editBox && !editBusy) {
        if (editBox.kind === "cover" && !editBox.input.value) editBoxClose();     // 글자 없는 네모: 가리지 않고 닫는다
        else editCommit();
      }
      editDragCancel();
    } catch (e) {}
    return new Promise(function (resolve) {
      var t0 = Date.now();
      (function wait() {
        if (!editBusy) { resolve(editBox ? "box" : true); return; }
        if (Date.now() - t0 > 30000) { resolve("timeout"); return; }
        setTimeout(wait, 30);
      })();
    });
  }
  // 마우스 아래의 쪽 (도구 줄·창 등에 가려지지 않은 곳만)
  function editPageAt(x, y) {
    try {
      var el = document.elementFromPoint(x, y);
      var pg = el && el.closest ? el.closest("#viewer .page") : null;
      if (!pg) return null;
      var n = parseInt(pg.getAttribute("data-page-number"), 10);
      var pv = n > 0 ? app.pdfViewer.getPageView(n - 1) : null;
      return pv && pv.viewport && pv.div ? pv : null;
    } catch (e) { return null; }
  }
  // 창 좌표 ↔ 쪽 상자 안의 화면 좌표 ↔ 쪽 좌표(PDF)
  function editLocal(pv, x, y) {
    var r = pv.div.getBoundingClientRect();
    return [x - r.left - pv.div.clientLeft, y - r.top - pv.div.clientTop];
  }
  function editToPdf(pv, x, y) { var l = editLocal(pv, x, y); return pv.viewport.convertToPdfPoint(l[0], l[1]); }
  function editToView(pv, px, py) { return pv.viewport.convertToViewportPoint(px, py); }
  // 줄의 상자: 왼쪽 위 귀(화면 좌표), 너비·높이, 기울기
  function editLineBox(pv, line) {
    var ux = line.p1[0] - line.p0[0], uy = line.p1[1] - line.p0[1];
    var len = Math.hypot(ux, uy) || 1;
    var tx = line.p0[0] + line.n[0] * line.asc * line.size, ty = line.p0[1] + line.n[1] * line.asc * line.size;
    var a = editToView(pv, tx, ty), b = editToView(pv, tx + ux, ty + uy);
    var c = editToView(pv, line.p0[0] + line.n[0] * line.desc * line.size, line.p0[1] + line.n[1] * line.desc * line.size);
    var w = Math.hypot(b[0] - a[0], b[1] - a[1]);
    return { x: a[0], y: a[1], w: w, h: Math.hypot(c[0] - a[0], c[1] - a[1]), angle: Math.atan2(b[1] - a[1], b[0] - a[0]) * 180 / Math.PI, scale: w / len };
  }
  function editLineAt(lines, p) {
    var best = null, bestD = 1e9;
    for (var i = 0; i < lines.length; i++) {
      var L = lines[i];
      var ux = L.p1[0] - L.p0[0], uy = L.p1[1] - L.p0[1];
      var len = Math.hypot(ux, uy);
      if (!(len > 0)) continue;
      var dx = p[0] - L.p0[0], dy = p[1] - L.p0[1];
      var t = (dx * ux + dy * uy) / len, h = dx * L.n[0] + dy * L.n[1];
      var pad = L.size * 0.15;
      if (t < -pad || t > len + pad || h < L.desc * L.size - pad || h > L.asc * L.size + pad) continue;
      var d = Math.abs(h - (L.asc + L.desc) * L.size / 2);
      if (d < bestD) { bestD = d; best = { line: L, t: Math.max(0, Math.min(1, t / len)) }; }
    }
    return best;
  }
  function editCss(rgb) {
    return "rgb(" + Math.round(rgb[0] * 255) + "," + Math.round(rgb[1] * 255) + "," + Math.round(rgb[2] * 255) + ")";
  }
  // 쪽 그림에서 네모 둘레의 색을 읽어 바탕색을 고른다 (가운데 값). 못 읽으면 흰색
  function editSampleBg(pv, x, y, w, h) {
    try {
      var c = pv.canvas || pv.div.querySelector(".canvasWrapper canvas");
      var cr = c.getBoundingClientRect(), pr = pv.div.getBoundingClientRect();
      var kx = c.width / cr.width, ky = c.height / cr.height;
      var ox = pr.left + pv.div.clientLeft - cr.left, oy = pr.top + pv.div.clientTop - cr.top;
      var ctx = c.getContext("2d", { willReadFrequently: true });
      var rs = [], gs = [], bs = [];
      var pts = [];
      for (var i = 0; i <= 6; i++) {
        pts.push([x + w * i / 6, y - 2], [x + w * i / 6, y + h + 2]);
        if (i > 0 && i < 6) pts.push([x - 2, y + h * i / 6], [x + w + 2, y + h * i / 6]);
      }
      for (var k = 0; k < pts.length; k++) {
        var px = Math.round((pts[k][0] + ox) * kx), py = Math.round((pts[k][1] + oy) * ky);
        if (px < 0 || py < 0 || px >= c.width || py >= c.height) continue;
        var d = ctx.getImageData(px, py, 1, 1).data;
        if (d[3] < 200) continue;
        rs.push(d[0]); gs.push(d[1]); bs.push(d[2]);
      }
      if (rs.length < 4) return [1, 1, 1];
      var mid = function (a) { a.sort(function (p, q) { return p - q; }); return a[a.length >> 1] / 255; };
      return [mid(rs), mid(gs), mid(bs)];
    } catch (e) { return [1, 1, 1]; }
  }
  // 편집 중에는 그려진 쪽마다 투명한 층을 깔아, 마우스 모양을 바꾸고 글자 선택 같은 원래 동작이 일어나지 않게 한다
  function editLayersSync() {
    try {
      var pages = document.querySelectorAll("#viewer .page");
      for (var i = 0; i < pages.length; i++) {
        var el = null, kids = pages[i].children;
        for (var k = 0; k < kids.length; k++) if (kids[k].className === "pkEditLayer") { el = kids[k]; break; }
        if (!editMode) { if (el) el.remove(); continue; }
        if (!el) {
          el = document.createElement("div");
          el.className = "pkEditLayer";
          el.style.cssText = "position:absolute;left:0;top:0;width:100%;height:100%;z-index:60;";
          pages[i].appendChild(el);
        }
        el.style.cursor = editMode === "cover" ? "crosshair" : "text";
      }
    } catch (e) {}
  }
  function editHoverHide() { if (editHover) { editHover.remove(); editHover = null; } }
  function editHoverShow(pv, line) {
    var box = editLineBox(pv, line);
    if (!editHover || !editHover.isConnected || editHover.parentNode !== pv.div) {
      editHoverHide();
      editHover = document.createElement("div");
      editHover.style.cssText = "position:absolute;z-index:61;pointer-events:none;transform-origin:0 0;border-radius:2px;box-sizing:border-box;";
      pv.div.appendChild(editHover);
    }
    editHover.style.outline = line.editable ? "1.5px solid rgba(27,110,243,.85)" : "1.5px dashed rgba(120,120,120,.8)";
    editHover.style.background = line.editable ? "rgba(27,110,243,.08)" : "transparent";
    editHover.style.left = (box.x - 2) + "px"; editHover.style.top = (box.y - 1) + "px";
    editHover.style.width = (box.w + 4) + "px"; editHover.style.height = (box.h + 2) + "px";
    editHover.style.transform = "rotate(" + box.angle + "deg)";
  }
  function editBoxClose() {
    var b = editBox;
    editBox = null;
    if (b) { try { b.wrap.remove(); } catch (e) {} recomputeDirty(); }
  }
  // 입력 상자의 자리와 크기를 지금의 쪽 모양(배율·돌린 각도)에 맞추고, 쪽에서 떨어져 있으면 다시 붙인다.
  // (자리는 쪽 좌표로 기억해 둔 것에서 다시 계산한다: 글자 상자는 줄, 가리는 네모는 rect)
  function editBoxLayout(b) {
    var pv = null;
    try { pv = app.pdfViewer.getPageView(b.page); } catch (e) {}
    if (!pv || !pv.div || !pv.viewport) return false;
    b.pv = pv;
    b.vp = pv.viewport;
    if (b.kind === "text") {
      var box = editLineBox(pv, b.line);
      b.view = box;
      b.fontPx = b.line.size * box.scale;
      b.minW = Math.max(box.w + b.fontPx * 0.6, b.fontPx * 3);
      b.wrap.style.left = (box.x - 2) + "px"; b.wrap.style.top = box.y + "px";
      b.wrap.style.transform = "rotate(" + box.angle + "deg)";
      b.input.style.fontSize = b.fontPx + "px";
      b.input.style.height = box.h + "px"; b.input.style.lineHeight = box.h + "px";
    } else {
      var p1 = pv.viewport.convertToViewportPoint(b.rect[0], b.rect[1]), p2 = pv.viewport.convertToViewportPoint(b.rect[2], b.rect[3]);
      var x = Math.min(p1[0], p2[0]), y = Math.min(p1[1], p2[1]), w = Math.abs(p2[0] - p1[0]), h = Math.abs(p2[1] - p1[1]);
      b.box = [x, y, w, h];
      b.wrap.style.left = x + "px"; b.wrap.style.top = y + "px"; b.wrap.style.width = w + "px"; b.wrap.style.height = h + "px";
      b.input.style.fontSize = (b.size * pv.viewport.scale) + "px";
      b.input.style.width = Math.max(10, w - 4) + "px"; b.input.style.height = h + "px"; b.input.style.lineHeight = h + "px";
    }
    if (b.wrap.parentNode !== pv.div) pv.div.appendChild(b.wrap);
    if (b.kind === "text") b.input.style.width = Math.max(b.minW, editTextWidth(b.input) + b.fontPx * 0.6) + "px";
    return true;
  }
  // 입력 상자가 열려 있는 쪽의 배율·각도가 바뀌었거나 쪽이 다시 만들어졌으면(그때 PDF.js 는 쪽 안의 낯선 것을 치운다)
  // 상자를 다시 맞춰 붙인다: 쳐 둔 글자를 잃지 않는다
  function editBoxRefresh() {
    var b = editBox;
    if (!b || editBusy || editReopening || !app || !app.pdfViewer) return;
    try {
      var pv = app.pdfViewer.getPageView(b.page);
      if (!pv || !pv.div) return;
      if (b.wrap.parentNode === pv.div && b.vp === pv.viewport) return;
      var focusLost = !document.activeElement || document.activeElement === document.body || document.activeElement === b.input;
      var s = b.input.selectionStart, e = b.input.selectionEnd;
      if (!editBoxLayout(b)) return;
      if (focusLost) { b.input.focus({ preventScroll: true }); try { b.input.setSelectionRange(s, e); } catch (x) {} }
    } catch (e) {}
  }
  function editDragCancel() {
    if (editDrag) { try { editDrag.el.remove(); } catch (e) {} editDrag = null; }
  }
  var editMeasure = null;
  function editTextWidth(input) {
    try {
      editMeasure = editMeasure || document.createElement("canvas").getContext("2d");
      var cs = getComputedStyle(input);
      editMeasure.font = cs.fontStyle + " " + cs.fontWeight + " " + cs.fontSize + " " + cs.fontFamily;
      return editMeasure.measureText(input.value).width;
    } catch (e) { return 0; }
  }
  function editFontFamily(style) {
    return style && style.serif ? '"Batang","바탕","Times New Roman",serif' : '"Malgun Gothic","맑은 고딕","Segoe UI",sans-serif';
  }
  function editInput(fontPx, style, rgb) {
    var input = document.createElement("input");
    input.type = "text";
    input.spellcheck = false;
    input.autocomplete = "off";
    input.style.cssText = "box-sizing:content-box;display:block;margin:0;padding:0 2px;border:0;outline:0;border-radius:0;min-width:0;";
    input.style.fontSize = fontPx + "px";
    input.style.fontFamily = editFontFamily(style);
    input.style.fontWeight = style && style.bold ? "700" : "400";
    input.style.fontStyle = style && style.italic ? "italic" : "normal";
    input.style.color = editCss(rgb);
    return input;
  }
  // 글자 고치기: 줄 위에 입력 상자를 연다
  function editOpenText(pv, pageIndex, hit) {
    editBoxClose();
    editHoverHide();
    var line = hit.line, box = editLineBox(pv, line);
    var wrap = document.createElement("div");
    wrap.style.cssText = "position:absolute;z-index:70;transform-origin:0 0;outline:2px solid #1b6ef3;border-radius:1px;";
    var bg = editSampleBg(pv, box.x, box.y, box.w, box.h);
    var input = editInput(line.size * box.scale, line.style, line.rgb);
    input.value = line.text;
    input.style.background = editCss(bg);
    wrap.appendChild(input);
    var state = { kind: "text", wrap: wrap, input: input, pv: pv, page: pageIndex, line: line, vp: null, fontPx: 0, minW: 0 };
    input.addEventListener("input", function () {
      input.style.width = Math.max(state.minW, editTextWidth(input) + state.fontPx * 0.6) + "px";
      recomputeDirty();
    });
    editBoxLayout(state);
    editBox = state;
    input.focus({ preventScroll: true });
    var at = Math.round(hit.t * line.text.length);
    try { input.setSelectionRange(at, at); } catch (e) {}
  }
  // 가리고 쓰기: 끌어 그린 네모(쪽 상자 기준 화면 좌표) 위에 입력 상자를 연다
  function editOpenCover(pv, pageIndex, x, y, w, h) {
    editBoxClose();
    var a = pv.viewport.convertToPdfPoint(x, y), b = pv.viewport.convertToPdfPoint(x + w, y + h);
    var rect = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
    var bg = editSampleBg(pv, x, y, w, h);
    var wrap = document.createElement("div");
    wrap.style.cssText = "position:absolute;z-index:70;outline:2px solid #1b6ef3;border-radius:1px;";
    wrap.style.background = editCss(bg);
    var state = { kind: "cover", wrap: wrap, input: null, pv: pv, page: pageIndex, rect: rect, bg: bg, size: Math.max(5, Math.min(72, h / pv.viewport.scale * 0.62)), color: [0, 0, 0], hint: null, box: [x, y, w, h], style: null, vp: null };
    var input = editInput(state.size * pv.viewport.scale, null, state.color);
    input.style.background = "transparent";
    input.addEventListener("input", recomputeDirty);
    state.input = input;
    wrap.appendChild(input);
    // 글자 크기 단추 (작게 / 크게)
    var bar = document.createElement("div");
    bar.style.cssText = "position:absolute;right:0;bottom:100%;margin-bottom:4px;display:flex;gap:2px;";
    function sizeButton(label, title, factor) {
      var bt = document.createElement("button");
      bt.type = "button"; bt.textContent = label; bt.title = title; bt.tabIndex = -1;
      bt.style.cssText = "width:26px;height:22px;padding:0;border:1px solid #9aa0a6;border-radius:4px;background:#fff;color:#222;font:12px/1 'Malgun Gothic',sans-serif;cursor:pointer;";
      bt.addEventListener("pointerdown", function (ev) { ev.preventDefault(); ev.stopPropagation(); });
      bt.addEventListener("click", function (ev) {
        ev.preventDefault(); ev.stopPropagation();
        state.size = Math.max(4, Math.min(144, Math.round(state.size * factor * 2) / 2));
        input.style.fontSize = (state.size * state.vp.scale) + "px";
        input.focus({ preventScroll: true });
      });
      return bt;
    }
    bar.appendChild(sizeButton("가-", "글자 작게", 1 / 1.1));
    bar.appendChild(sizeButton("가+", "글자 크게", 1.1));
    wrap.appendChild(bar);
    editBoxLayout(state);
    editBox = state;
    input.focus({ preventScroll: true });
    // 덮이는 줄이 있으면 그 줄의 글꼴·크기·색·자리를 따른다
    editLinesOf(pageIndex).then(function (info) {
      if (editBox !== state || !info || !info.lines) return;
      var best = null, bestLen = 0;
      for (var i = 0; i < info.lines.length; i++) {
        var L = info.lines[i];
        var mx = (L.p0[0] + L.p1[0]) / 2 + L.n[0] * L.size * 0.3, my = (L.p0[1] + L.p1[1]) / 2 + L.n[1] * L.size * 0.3;
        var inside = function (px, py) { return px >= rect[0] && px <= rect[2] && py >= rect[1] && py <= rect[3]; };
        var hits = (inside(mx, my) ? 2 : 0) + (inside(L.p0[0] + L.n[0] * L.size * 0.3, L.p0[1] + L.n[1] * L.size * 0.3) ? 1 : 0) + (inside(L.p1[0] + L.n[0] * L.size * 0.3, L.p1[1] + L.n[1] * L.size * 0.3) ? 1 : 0);
        if (!hits) continue;
        var len = Math.hypot(L.p1[0] - L.p0[0], L.p1[1] - L.p0[1]) * hits;
        if (len > bestLen) { bestLen = len; best = L; }
      }
      if (!best) return;
      state.hint = best;
      state.size = best.size;
      state.color = best.rgb;
      state.style = best.style;
      input.style.fontSize = (state.size * state.vp.scale) + "px";
      input.style.color = editCss(state.color);
      input.style.fontFamily = editFontFamily(best.style);
      input.style.fontWeight = best.style.bold ? "700" : "400";
    });
  }
  function editCoverEdit(b) {
    // (b.vp, b.box: 상자의 자리를 마지막으로 맞춘 때의 쪽 모양과 화면 좌표. 그 뒤에 배율이 바뀌었어도 이 둘은 서로 맞는다)
    var vp = b.vp, x = b.box[0], y = b.box[1], w = b.box[2], h = b.box[3];
    var edit = { type: "cover", page: b.page, rect: b.rect, rgb: b.bg, text: b.input.value, size: b.size, color: b.color, line: b.hint ? b.hint.id : null };
    // 화면에서 오른쪽을 향하는 방향이 쪽 좌표에서는 어느 쪽인가 (돌려 놓은 쪽에서도 글자가 똑바로 서게)
    var o = vp.convertToPdfPoint(x, y), r1 = vp.convertToPdfPoint(x + 1, y);
    var ux = r1[0] - o[0], uy = r1[1] - o[1];
    var ul = Math.hypot(ux, uy) || 1;
    ux /= ul; uy /= ul;
    var L = b.hint;
    if (L) {
      // 덮이는 줄의 밑줄(기준선) 위에서, 네모의 왼쪽 끝과 줄의 시작 가운데 더 오른쪽에서 시작한다
      var lx = L.p1[0] - L.p0[0], ly = L.p1[1] - L.p0[1];
      var ll = Math.hypot(lx, ly) || 1;
      lx /= ll; ly /= ll;
      var corners = [[b.rect[0], b.rect[1]], [b.rect[0], b.rect[3]], [b.rect[2], b.rect[1]], [b.rect[2], b.rect[3]]];
      var tmin = 1e9;
      for (var i = 0; i < 4; i++) tmin = Math.min(tmin, (corners[i][0] - L.p0[0]) * lx + (corners[i][1] - L.p0[1]) * ly);
      var t0 = Math.max(0, tmin + L.size * 0.1);
      edit.origin = [L.p0[0] + lx * t0, L.p0[1] + ly * t0];
      edit.angle = Math.atan2(ly, lx) * 180 / Math.PI;
    } else {
      var fontPx = b.size * vp.scale;
      edit.origin = vp.convertToPdfPoint(x + 2 + fontPx * 0.05, y + h / 2 + fontPx * 0.35);
      edit.angle = Math.atan2(uy, ux) * 180 / Math.PI;
    }
    return edit;
  }
  function editCommit() {
    var b = editBox;
    if (!b || editBusy) return;
    var edit;
    if (b.kind === "text") {
      var value = b.input.value.replace(/[\r\n\t]/g, " ");
      if (value === b.line.text) { editBoxClose(); return; }
      edit = { type: "text", page: b.page, line: b.line.id, oldText: b.line.text, text: value };
    } else {
      edit = editCoverEdit(b);
    }
    b.input.disabled = true;
    editApply([edit], true).then(function (ok) {
      if (ok) { if (editBox === b) editBoxClose(); else { try { b.wrap.remove(); } catch (e) {} } }
      else if (editBox === b) { b.input.disabled = false; b.input.focus({ preventScroll: true }); }
    });
  }
  function editCancel() {
    editDragCancel();
    editBoxClose();
  }
  // 화면을 그대로 찍어 덮어 둔다 (문서를 다시 여는 동안 깜박이지 않게)
  function editFreeze(box) {
    try {
      var r = box.getBoundingClientRect();
      var dpr = window.devicePixelRatio || 1;
      var c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(box.clientWidth * dpr)); c.height = Math.max(1, Math.round(box.clientHeight * dpr));
      c.style.cssText = "position:fixed;z-index:9000;pointer-events:none;";
      c.style.left = (r.left + box.clientLeft) + "px"; c.style.top = (r.top + box.clientTop) + "px";
      c.style.width = box.clientWidth + "px"; c.style.height = box.clientHeight + "px";
      var ctx = c.getContext("2d");
      ctx.fillStyle = getComputedStyle(document.body).backgroundColor || "#d4d4d7";
      ctx.fillRect(0, 0, c.width, c.height);
      var list = box.querySelectorAll(".page .canvasWrapper canvas");
      for (var i = 0; i < list.length; i++) {
        var q = list[i].getBoundingClientRect();
        if (q.bottom < r.top || q.top > r.bottom || q.width < 1 || !list[i].width) continue;
        ctx.drawImage(list[i], (q.left - r.left - box.clientLeft) * dpr, (q.top - r.top - box.clientTop) * dpr, q.width * dpr, q.height * dpr);
      }
      // 입력 상자에 쳐 둔 글자도 그려 둔다 (다시 여는 동안 옛 글자가 잠깐 되돌아와 보이지 않게)
      try {
        var b = editBox;
        if (b && b.wrap.isConnected) {
          var w = b.wrap.getBoundingClientRect(), cs = getComputedStyle(b.input);
          var flat = Math.abs(w.height - b.wrap.offsetHeight) < 2;       // 기울어진 상자는 그리지 않는다
          if (flat) {
            var bx = (w.left - r.left - box.clientLeft) * dpr, by = (w.top - r.top - box.clientTop) * dpr;
            ctx.fillStyle = b.kind === "cover" ? b.wrap.style.background : cs.backgroundColor;
            ctx.fillRect(bx, by, w.width * dpr, w.height * dpr);
            ctx.fillStyle = cs.color;
            ctx.font = cs.fontStyle + " " + cs.fontWeight + " " + (parseFloat(cs.fontSize) * dpr) + "px " + cs.fontFamily;
            ctx.textBaseline = "middle";
            ctx.fillText(b.input.value, bx + 2 * dpr, by + w.height * dpr / 2);
          }
        }
      } catch (e) {}
      document.body.appendChild(c);
      return c;
    } catch (e) { return null; }
  }
  // 고친 문서(바이트)를 그 자리에서 다시 연다: 배율·돌린 각도·보던 자리를 그대로 둔다
  function editReopen(data) {
    return new Promise(function (resolve) {
      var viewer = app.pdfViewer, box = document.getElementById("viewerContainer"), bus = app.eventBus;
      var keep = viewNow();
      var shot = editFreeze(box);
      var finished = false, ready = false, rendered = false, stable = 0, timer = null, ticker = null;
      var mine = null;      // 우리가 연 문서 (그사이에 다른 길로 다른 문서가 열렸으면 실패로 친다)
      // 배율·돌린 각도·굴린 자리를 전과 똑같이 맞춘다 (0 = 맞출 것이 없었다, 1 = 굴린 자리만, 2 = 배율이나 각도: 쪽이 다시 그려진다)
      function fix() { return viewFix(keep); }
      function off() { bus.off("pagesinit", onInit); bus.off("pagerendered", onRendered); clearInterval(ticker); clearTimeout(timer); }
      function finish() {
        if (finished) return;
        finished = true;
        off();
        var ours = ready && (!mine || app.pdfDocument === mine);
        if (ours) fix();
        if (shot) shot.remove();
        editReopening = false;
        editLayersSync();
        resolve(ours);
      }
      function onInit() { ready = true; fix(); }
      function onRendered(evt) {
        if (evt && evt.pageNumber === keep.page && Math.abs(viewer.currentScale - keep.scale) <= 1e-6) rendered = true;
      }
      function tick() {
        if (finished || !ready) return;
        // 보던 쪽이 전과 같은 배율로 그려졌고, 맞출 것이 더 없는 상태가 이어지면 끝낸다
        // (굴린 자리만 맞춘 경우에는 쪽이 다시 그려지지 않으므로, 이미 그려진 것을 다시 기다리지 않는다)
        var fixed = fix();
        if (fixed) { stable = 0; if (fixed > 1) rendered = false; return; }
        if (rendered && ++stable >= 3) finish();
      }
      // 문서가 열린 뒤 6초 안에 보던 쪽이 그려지지 않으면 그만 기다린다 (아주 큰 문서는 열리는 데 더 걸릴 수 있어 30초까지 본다)
      timer = setTimeout(function () { if (ready) finish(); else timer = setTimeout(finish, 24000); }, 6000);
      ticker = setInterval(tick, 40);
      bus.on("pagesinit", onInit);
      bus.on("pagerendered", onRendered);
      editLines = {};
      editHoverHide();
      editReopening = true;
      Promise.resolve()
        .then(function () {
          var args = { data: data, filename: app._docFilename || "document.pdf" };
          if (editPassword) args.password = editPassword;     // 암호로 잠긴 문서: 열 때 넣은 암호를 다시 묻지 않는다
          // PDF.js는 주석을 고친 문서를 닫을 때 스스로 저장하려 든다 → 여기서는 파일에 쓰지 않게 그 표시를 지운다
          // (아직 저장하지 않은 주석은 방금 만든 문서 데이터에 이미 들어 있다)
          try { delete app._annotationStorageModified; } catch (e) {}
          return app.open(args);
        })
        .then(function () { mine = app.pdfDocument; },
              function (e) { toast("문서를 다시 열지 못했습니다: " + (e && e.message ? e.message : e), true); finish(); });
    });
  }
  // 고칠 것들을 적용한다. history: 되돌리기 목록에 올릴지. 돌려주는 값: 성공 여부
  // 만들어진 문서 데이터가 제대로 열리는지 임시 문서로 먼저 확인한다 (보던 문서를 닫은 뒤에 열기에 실패하면 돌아갈 곳이 없다)
  async function editValidate(data, pageIndex, numPages) {
    var task = null;
    try {
      var opts = { data: data.slice(0) };      // 사본을 넘긴다 (넘긴 버퍼는 작업자 쪽으로 옮겨 가 못 쓰게 된다)
      if (editPassword) opts.password = editPassword;
      try {
        var w = app.pdfLoadingTask && app.pdfLoadingTask._worker;
        if (w && !w.destroyed) opts.worker = w;
      } catch (e) {}
      task = globalThis.pdfjsLib.getDocument(opts);
      var tmp = await task.promise;
      if (tmp.numPages !== numPages) throw new Error("쪽 수가 달라졌습니다");
      await tmp.getPage(pageIndex + 1);
    } finally {
      try { if (task) await task.destroy(); } catch (e) {}
    }
  }
  // 고치지 못한 까닭을 알리고 기억해 둔다 (저장하려다 입력 상자를 적용하지 못한 경우에 그 까닭을 다시 보여 준다)
  function editFail(text) {
    editLastWhy = text;
    toast(text, true);
    return false;
  }
  async function editApply(list, history) {
    if (editBusy || !app || !app.pdfDocument) return false;
    if (saveActive()) return editFail(EDIT_WHY.saving);
    if (editPagesMoved()) return editFail(EDIT_WHY.pages);
    editBusy = true;
    editLastWhy = "";
    var wasDirty = false, sent = false, applied = false;
    // 기다리는 동안 문서가 다른 길로 바뀌면(합치기, 탭이 다른 파일을 여는 경우) 닫힌 문서의 작업자는 답을 주지 않는다
    // → 그때 바로 그만두게 하고(editAbort), 아주 오래 걸려도 그만둔다
    var goneReject = null;
    var gone = new Promise(function (_, reject) { goneReject = reject; });
    gone.then(null, function () {});
    editAbort = function () { goneReject(new Error("문서가 바뀌었습니다")); };
    function wait(promise, ms) {
      return new Promise(function (resolve, reject) {
        var timer = setTimeout(function () { reject(new Error("timeout")); }, ms);
        gone.then(null, function (e) { clearTimeout(timer); reject(e); });
        Promise.resolve(promise).then(function (v) { clearTimeout(timer); resolve(v); }, function (e) { clearTimeout(timer); reject(e); });
      });
    }
    try {
      var doc = app.pdfDocument, tr = doc._transport, h = tr.messageHandler;
      var pageIndex = list[0].page;
      var fonts = {};
      if (list[0].type !== "restore") {
        for (var i = 0; i < list.length; i++) list[i].key = "k" + i;
        var plan = await wait(editAsk(h, "PkEditPlan", { edits: list }, 30000), 40000);
        if (plan && plan.errors && plan.errors.length) return editFail(editWhy(plan.errors[0]));
        var need = (plan && plan.need) || [];
        for (var n = 0; n < need.length; n++) {
          var resp = await wait(fetch("https://pdfjs.local/fontsubset", { method: "POST", cache: "no-store", body: JSON.stringify({ chars: need[n].chars, style: need[n].style }) }), 30000);
          var payload = await wait(resp.json(), 30000);
          if (!payload || !payload.ok) return editFail("글꼴을 준비하지 못했습니다" + (payload && payload.error ? ": " + payload.error : ""));
          if (payload.missing) return editFail("넣을 수 없는 글자가 있습니다: " + payload.missing);
          payload.key = need[n].key;
          fonts[need[n].key] = payload;
        }
      }
      var before = history ? (await wait(editLinesOf(pageIndex), 30000)).contents : null;
      // (글꼴을 준비하는 사이에 저장이 시작됐거나 문서가 바뀌었으면 그만둔다)
      if (saveActive() || app.pdfDocument !== doc) return editFail(EDIT_WHY.saving);
      // 문서(메모리)에 반영한다. 아직 저장하지 않은 주석도 이때 문서에 들어간다(서명·그림은 파일에 저장할 때 박는다)
      var rects = pendingStampRects();
      setFlattenDefault();
      var keepFlatten = tr.pkFlatten;
      tr.pkFlatten = null;
      tr.pkEdits = { list: list, fonts: fonts };
      var data = null, res = null;
      try {
        wasDirty = annDirty;
        sent = true;
        data = await wait(doc.saveDocument(), 180000);
        res = await wait(editAsk(h, "PkEditResult", null, 15000), 20000);
      } finally {
        tr.pkEdits = null;
        tr.pkFlatten = keepFlatten;
        workerSaved = false;
        saveFailed = false;
      }
      editLast = res;
      if (!res || !res.done || res.failed) return editFail(editWhy(res && res.errors && res.errors[0]));
      try { await wait(editValidate(data, pageIndex, doc.numPages), 60000); }
      catch (e) {
        post("log|editApply: the edited document does not open: " + (e && e.message ? e.message : e));
        return editFail("고친 문서를 다시 읽지 못해 그만두었습니다 (문서는 그대로입니다)");
      }
      if (app.pdfDocument !== doc) return editFail("문서가 바뀌어 고치지 못했습니다");
      carryNext = carriedRects.concat(rects);
      contentEdited = true;
      applied = true;
      editAbort = null;                       // 여기부터는 우리가 문서를 닫고 다시 연다
      var opened = await editReopen(data);
      recomputeDirty();
      if (!opened) { editUndo.length = 0; editRedo.length = 0; return false; }
      if (history) {
        var after = (await editLinesOf(pageIndex)).contents;
        if (before && after) { editUndo.push({ page: pageIndex, before: before, after: after }); editRedo.length = 0; }
        else { editUndo.length = 0; editRedo.length = 0; }
        if (editUndo.length > 100) editUndo.shift();
      }
      return true;
    } catch (e) {
      var msg = e && e.message ? e.message : String(e);
      post("log|editApply failed: " + msg);
      return editFail(msg === "timeout" ? EDIT_WHY.timeout : "고치지 못했습니다: " + msg);
    } finally {
      editAbort = null;
      // 저장 처리를 거치면 "주석을 고쳤다"는 표시가 꺼진다. 고치기가 반영되지 않았으면(문서를 다시 열지 않았으면)
      // 저장하지 않은 주석이 그대로 남아 있으므로 그 표시를 되살린다
      if (sent && !applied && wasDirty) { annDirty = true; recomputeDirty(); }
      editBusy = false;
    }
  }
  // 되돌리기 / 다시 실행 (글자 고치기·가리고 쓰기로 한 일만)
  function editStep(redo) {
    var from = redo ? editRedo : editUndo, to = redo ? editUndo : editRedo;
    var entry = from[from.length - 1];
    if (!entry) { toast(redo ? "다시 실행할 것이 없습니다" : "되돌릴 것이 없습니다"); return Promise.resolve(false); }
    if (editBusy) return Promise.resolve(false);
    editCancel();
    return editApply([{ type: "restore", page: entry.page, contents: redo ? entry.after : entry.before }], false).then(function (ok) {
      if (ok) { from.pop(); to.push(entry); }
      return ok;
    });
  }
  function editButtonsSync() {
    for (var k in editButtons) { try { editButtons[k].classList.toggle("toggled", editMode === k); } catch (e) {} }
  }
  function setEditMode(mode) {
    if (mode !== "text" && mode !== "cover") mode = null;
    if (mode && !(app && app.pdfDocument)) { toast("열린 문서가 없습니다", true); return; }
    if (mode && editPagesMoved()) { toast(EDIT_WHY.pages, true); mode = null; if (!editMode) return; }
    editCancel();
    editHoverHide();
    editMode = mode;
    window.__hostEditMode = mode || "";
    if (mode) {
      placingCancel();
      try {
        var T = globalThis.pdfjsLib.AnnotationEditorType;
        if (app.pdfViewer.annotationEditorMode !== T.NONE) app.eventBus.dispatch("switchannotationeditormode", { source: app, mode: T.NONE });
      } catch (e) {}
      toast(mode === "text" ? "고칠 글자를 누르세요  (Esc: 끝내기)" : "가릴 곳을 끌어서 네모로 표시하세요  (Esc: 끝내기)");
      // 이 쪽을 고칠 수 없는 까닭이 있으면 미리 알린다
      try {
        editLinesOf(app.pdfViewer.currentPageNumber - 1).then(function (info) {
          if (editMode && info && !info.ok && info.why) toast(editWhy(info.why), true);
        });
      } catch (e) {}
    }
    editLayersSync();
    editButtonsSync();
    post("editmode|" + (mode || ""));
  }
  window.addEventListener("pointermove", function (e) {
    if (!editMode || editBusy) return;
    if (editDrag) {
      var l = editLocal(editDrag.pv, e.clientX, e.clientY);
      var x = Math.min(l[0], editDrag.x), y = Math.min(l[1], editDrag.y);
      editDrag.el.style.left = x + "px"; editDrag.el.style.top = y + "px";
      editDrag.el.style.width = Math.abs(l[0] - editDrag.x) + "px"; editDrag.el.style.height = Math.abs(l[1] - editDrag.y) + "px";
      return;
    }
    if (editMode !== "text" || editBox) { editHoverHide(); return; }
    var pv = editPageAt(e.clientX, e.clientY);
    if (!pv) { editHoverHide(); return; }
    var x0 = e.clientX, y0 = e.clientY, pageIndex = pv.id - 1;
    editLinesOf(pageIndex).then(function (info) {
      if (editMode !== "text" || editBox || editBusy || !lastPointer || lastPointer.x !== x0 || lastPointer.y !== y0) return;
      var hit = info && info.ok ? editLineAt(info.lines, editToPdf(pv, x0, y0)) : null;
      if (hit) editHoverShow(pv, hit.line); else editHoverHide();
    });
  }, true);
  window.addEventListener("pointerdown", function (e) {
    if (!editMode || e.button !== 0) return;
    if (editBox && editBox.wrap.contains(e.target)) return;          // 입력 상자 안: 그대로 둔다
    var pv = editPageAt(e.clientX, e.clientY);
    if (!pv) return;                                                 // 쪽이 아닌 곳(도구 줄 등): 원래대로
    e.preventDefault(); e.stopImmediatePropagation();
    if (editBusy) return;
    if (editBox) {
      // 상자 밖을 누르면 적용한다 (바뀐 것이 없으면 닫기만). 글자를 쓰지 않은 네모는 가리지 않고 닫는다: 가리기만 하려면 Enter
      if (editBox.kind === "cover" && !editBox.input.value) editBoxClose(); else editCommit();
      return;
    }
    if (editPagesMoved()) { setEditMode(null); toast(EDIT_WHY.pages, true); return; }
    var pageIndex = pv.id - 1, x0 = e.clientX, y0 = e.clientY;
    if (editMode === "cover") {
      var l = editLocal(pv, x0, y0);
      var el = document.createElement("div");
      el.style.cssText = "position:absolute;z-index:70;pointer-events:none;border:1.5px dashed #1b6ef3;background:rgba(27,110,243,.10);box-sizing:border-box;";
      el.style.left = l[0] + "px"; el.style.top = l[1] + "px";
      pv.div.appendChild(el);
      editDrag = { pv: pv, page: pageIndex, x: l[0], y: l[1], el: el };
      return;
    }
    editLinesOf(pageIndex).then(function (info) {
      if (editMode !== "text" || editBox || editBusy) return;
      if (!info || !info.ok) { toast(editWhy(info && info.why), true); return; }
      var hit = editLineAt(info.lines, editToPdf(pv, x0, y0));
      if (!hit) return;
      if (!hit.line.editable) { toast(editWhy(hit.line.why), true); return; }
      editOpenText(pv, pageIndex, hit);
    });
  }, true);
  window.addEventListener("pointerup", function (e) {
    if (!editDrag) return;
    var d = editDrag;
    editDrag = null;
    var l = editLocal(d.pv, e.clientX, e.clientY);
    var x = Math.min(l[0], d.x), y = Math.min(l[1], d.y), w = Math.abs(l[0] - d.x), h = Math.abs(l[1] - d.y);
    try { d.el.remove(); } catch (x2) {}
    e.preventDefault(); e.stopImmediatePropagation();
    if (w < 4 || h < 4 || editBusy) return;
    editOpenCover(d.pv, d.page, x, y, w, h);
  }, true);
  window.addEventListener("click", function (e) {
    // 편집 중에 쪽을 누른 것이 링크를 열거나 다른 동작을 일으키지 않게 한다
    if (!editMode || (editBox && editBox.wrap.contains(e.target))) return;
    if (editPageAt(e.clientX, e.clientY)) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);
  // 도구 줄에 단추 두 개를 넣는다 (그림은 PDF.js 단추와 같은 방식: 색을 칠한 네모를 그림 모양으로 도려낸다)
  function editAddButtons() {
    try {
      var group = document.getElementById("editorModeButtons");
      if (!group || document.getElementById("pkEditTextButton")) return;
      var icons = {
        text: "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><path d='M1.5 2.5h8v2h-3v8.5h-2V4.5h-3z'/><path d='M12.6 7.2l2.2 2.2-4.6 4.6H8v-2.2z'/></svg>",
        cover: "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><path d='M0 7.4h2.2v1.2H0zM13.8 7.4H16v1.2h-2.2z'/><path d='M4 4h8a1 1 0 011 1v6a1 1 0 01-1 1H4a1 1 0 01-1-1V5a1 1 0 011-1z'/></svg>"
      };
      var titles = { text: "글자 고치기", cover: "가리고 쓰기" };
      var ids = { text: "pkEditTextButton", cover: "pkEditCoverButton" };
      var sheet = null;
      for (var i = 0; i < document.styleSheets.length && !sheet; i++) {
        try { if (document.styleSheets[i].cssRules) sheet = document.styleSheets[i]; } catch (e) {}
      }
      ["text", "cover"].forEach(function (kind) {
        var holder = document.createElement("div");
        holder.className = "toolbarButtonWithContainer";
        var bt = document.createElement("button");
        bt.id = ids[kind];
        bt.className = "toolbarButton";
        bt.type = "button";
        bt.tabIndex = 0;
        bt.title = titles[kind];
        bt.setAttribute("aria-label", titles[kind]);
        var url = "url(\"data:image/svg+xml," + encodeURIComponent(icons[kind]) + "\")";
        try { sheet.insertRule("#" + ids[kind] + "::before{-webkit-mask-image:" + url + ";mask-image:" + url + ";}", sheet.cssRules.length); } catch (e) {}
        bt.addEventListener("click", function () { setEditMode(editMode === kind ? null : kind); });
        holder.appendChild(bt);
        group.appendChild(holder);
        editButtons[kind] = bt;
      });
    } catch (e) { post("log|editAddButtons failed: " + e); }
  }
  // 시험과 호스트가 쓰는 창구
  window.__pkEdit = {
    lines: function (pageNumber) { return editLinesOf(pageNumber - 1); },
    apply: function (list) { return editApply(list, true); },
    undo: function () { return editStep(false); },
    redo: function () { return editStep(true); },
    mode: function (m) { setEditMode(m); return editMode; },
    last: function () { return editLast || {}; },
    state: function () {
      return { mode: editMode || "", busy: editBusy, undo: editUndo.length, redo: editRedo.length, edited: contentEdited, box: editBox ? editBox.kind : "",
        value: editBox ? editBox.input.value : "", attached: !!(editBox && editBox.wrap.isConnected), hover: !!(editHover && editHover.isConnected), drag: !!editDrag };
    }
  };

  // 7) 호스트 → 뷰어
  wv.addEventListener("message", function (e) {
    var m = String(e.data == null ? "" : e.data);
    var i = m.indexOf("|");
    var type = i < 0 ? m : m.slice(0, i);
    var arg = i < 0 ? "" : m.slice(i + 1);
    if (type === "save") save();
    else if (type === "saveas") saveAs();
    else if (type === "print") doPrint();
    else if (type === "toast") toast(arg);
    else if (type === "toasterr") toast(arg, true);
    else if (type === "cancel") cancelled = true;
    else if (type === "rotate") { try { var o = JSON.parse(arg); doRotate(o.pages, o.delta); } catch (x) { toast("회전 실패: " + x, true); } }
    else if (type === "flattenauto") { flattenAuto = arg === "1"; setFlattenDefault(); }
    else if (type === "flatten") { try { doFlatten(JSON.parse(arg)); } catch (x) { flattenReply({ error: String(x) }); } }
    else if (type === "extract") runExport(extractImages);
    else if (type === "pages2img") { try { var po = JSON.parse(arg); runExport(function () { return pagesToImages(po); }); } catch (x) { post("exporterror|" + x); } }
    else if (type === "text") runExport(extractText);
    else if (type === "edittool") setEditMode(editMode === arg ? null : arg);
    else if (type === "editundo") editStep(false);
    else if (type === "editredo") editStep(true);
  });

  if (isViewer) post("hello");   // 호스트가 설정(저장할 때 박아 넣기)을 바로 알려 준다

  if (!isViewer) {
    // 시작 화면: 다 그려지면 호스트에 준비됨 신호
    if (document.readyState === "complete") post("ready");
    else window.addEventListener("load", function () { post("ready"); });
    return;
  }

  // 8) PDF.js가 준비되면: 저장을 가로채 호스트로 보내고, 수정 여부를 추적한다
  function whenApp(cb) {
    var a = window.PDFViewerApplication;
    if (a && a.initializedPromise) { a.initializedPromise.then(function () { cb(a); }); }
    else setTimeout(function () { whenApp(cb); }, 25);
  }

  whenApp(function (a) {
    app = a;
    if (!a.downloadManager) { post("log|no downloadManager"); return; }

    // PDF.js의 "내려받기"를 "호스트에 저장"으로 바꿈
    a.downloadManager.download = function (data, url, filename) {
      var useSaveAs = saveAsNext;
      var isExport = exportNext;
      var wasRotate = rotateSaveNext;
      var wasStruct = structSaveNext && !exportNext;
      var viaWorker = workerSaved;
      // PDF.js는 저장 처리가 실패하면 같은 save() 안에서 원본을 내려받는 쪽으로 넘어온다 (그동안 _saveInProgress 가 켜져 있다)
      var failed = saveFailed && !!a._saveInProgress;
      saveAsNext = false;
      exportNext = false;
      rotateSaveNext = false;
      structSaveNext = false;
      workerSaved = false;
      saveFailed = false;
      if (failed && !isExport) {
        toast("저장 실패: 수정한 내용을 PDF에 넣지 못했습니다 (파일은 그대로입니다)", true);
        post("savefailed|" + (filename || ""));
        return;
      }
      if (editBusy || editReopening) {
        // 글자를 고치는 사이에 만들어진 저장 데이터: 고치기 전의 문서일 수 있으므로 파일에 쓰지 않는다
        toast("글자를 고치는 중이라 저장하지 않았습니다. 다시 저장해 주세요", true);
        post("savefailed|" + (filename || ""));
        return;
      }
      if (!data) { toast("저장할 데이터가 없습니다", true); return; }
      var name = filename || "document.pdf";
      if (isExport) name = "export:" + name.replace(/\.pdf$/i, "") + "_추출.pdf";
      var query = useSaveAs || isExport ? "?saveas=1" : "";
      // 평소의 저장 처리를 거치지 않은 데이터(쪽 편집 저장, 합친 문서)에는 서명·그림이 주석으로 들어가 있다 → 자리로 찾아 박아 넣는다
      var extraRects = [];
      if (flattenAuto) {
        extraRects = carriedRects.slice();
        if (!viaWorker) extraRects = extraRects.concat(pendingStampRects());
      }
      var first = viaWorker ? flattenResult() : Promise.resolve(null);
      savePosting++;
      return first
        .then(function (fi) {
          if (!extraRects.length || !(data instanceof Uint8Array)) return { data: data, info: fi };
          return bakeBytes(data, extraRects).then(function (b) { return { data: b.data, info: addInfo(fi, b.info) }; });
        })
        .then(function (ready) {
          return postSave(ready.data, name, query).then(function (res) {
            if (res.ok) {
              if (!isExport) markSaved();
              reportSaved(wasRotate ? "회전을 저장했습니다" : "저장됨: " + res.name, ready.info);
              if (wasRotate) post("reload");
              else if (wasStruct) {
                // 쪽을 지우거나 순서를 바꾼 저장: 화면은 바뀐 모양이지만 열려 있는 문서는 아직 옛 짜임이다 → 저장된 파일을 다시 불러온다
                // (그래야 글자 고치기처럼 쪽 번호로 문서를 다루는 일이 맞게 된다). 보던 자리와 알림은 넘겨 둔다.
                carryView("저장됨: " + res.name);
                post("reload");
              }
            } else if (!res.cancelled) {
              toast("저장 실패: " + (res.error || ""), true);
            }
          });
        })
        .catch(function (err) { toast("저장 실패: " + err, true); })
        .then(function () { savePosting--; });
    };

    // 저장과 글자 고치기가 서로 끼어들지 않게 한다: 저장을 시작하기 전에 열려 있는 입력 상자를 적용하고, 고치는 중이면 끝나기를 기다린다.
    // (도구 줄의 저장 단추는 PDF.js가 처음에 묶어 둔 downloadOrSave 를 부르지만, 그 안에서 아래 함수들을 this 로 부르므로 여기를 거친다)
    ["downloadOrSave", "save", "download", "onSavePages"].forEach(function (name) {
      var orig = a[name];
      if (typeof orig !== "function") return;
      a[name] = function () {
        var self = this, args = arguments;
        return editSettle().then(function (ok) {
          if (ok !== true) {
            // 입력 상자를 적용하지 못했거나, 고친 문서를 다시 여는 중이다: 저장하지 않는다
            saveAsNext = false;
            rotateSaveNext = false;
            if (ok !== "reopen") {
              // 호스트는 저장이 끝나기를 기다리고 있을 수 있다(저장하고 닫기) → 하지 않았다고 알린다
              toast(ok === "timeout" ? "글자를 고치는 일이 끝나지 않아 저장하지 않았습니다"
                : "저장하지 않았습니다 — " + (editLastWhy || "입력 상자의 글자를 적용하지 못했습니다"), true);
              post("savefailed|" + (a._docFilename || ""));
            }
            return undefined;
          }
          if (name === "onSavePages") structSaveNext = true;      // 쪽을 지우거나 옮긴 것을 저장하는 길
          saveDepth++;
          return Promise.resolve()
            .then(function () { return orig.apply(self, args); })
            .then(function (v) { saveDepth--; return v; }, function (e) { saveDepth--; throw e; });
        });
      };
    });

    // 페이지 관리자의 "선택한 페이지 내보내기"는 현재 파일을 덮어쓰면 안 되므로 표시해 둔다
    a.eventBus.on("saveextractedpages", function () { exportNext = true; });

    // 주석 수정 감지: PDF.js가 annotationStorage에 심어 둔 콜백을 감싼다
    function wrapStorage() {
      var doc = a.pdfDocument;
      if (!doc) return false;
      var st = doc.annotationStorage;
      if (!st) return false;
      if (st.__hostWrapped) return true;
      if (typeof st.onSetModified !== "function") return false;
      var os = st.onSetModified, orr = st.onResetModified;
      st.__hostWrapped = true;
      st.onSetModified = function () { try { os.apply(this, arguments); } catch (e) {} annDirty = true; recomputeDirty(); };
      st.onResetModified = function () { try { if (orr) orr.apply(this, arguments); } catch (e) {} annDirty = false; recomputeDirty(); };
      return true;
    }
    ["documentloaded", "pagesinit", "pagesloaded", "annotationeditoruimanager"].forEach(function (ev) {
      a.eventBus.on(ev, function () { wrapStorage(); });
    });
    // 합치기: 지금 저장소에 있는 서명·그림은 합친 문서에 주석으로 들어간다 → 자리를 기억해 두었다가 저장할 때 박아 넣는다
    a.eventBus.on("saveandload", function () { carryNext = carriedRects.concat(pendingStampRects()); });
    a.eventBus.on("documentloaded", function () {
      carriedRects = carryNext || [];
      carryNext = null;
      setFlattenDefault();
      annDirty = false;
      savedStruct = "";
      recomputeDirty(); // 합치기 뒤 다시 불러온 문서는 _mergedDocumentNeedsSaving 때문에 수정 상태가 된다
      var tries = 0;
      (function retry() { if (!wrapStorage() && tries++ < 40) setTimeout(retry, 250); })();
    });
    // 페이지 삭제·순서 바꾸기·합치기 등 구조 변경
    a.eventBus.on("pagesedited", function () { setTimeout(recomputeDirty, 0); });
    a.eventBus.on("saveandload", function () { setTimeout(recomputeDirty, 0); });
    a.eventBus.on("documenterror", function (e) { post("error|" + (e && e.message)); });
    // 서명: 넣는 창의 설명 칸을 숨기고(값은 PDF.js가 알아서 채운다), 편집기 관리자가 생길 때마다 위의 갈고리를 건다
    try { var dc = document.getElementById("addSignatureDescriptionContainer"); if (dc) dc.style.display = "none"; } catch (e) {}
    a.eventBus.on("annotationeditoruimanager", function (evt) { hookSignatures(evt && evt.uiManager); });
    a.eventBus.on("pagesloaded", function () {
      try { hookSignatures(a.pdfViewer._layerProperties.annotationEditorUIManager); } catch (e) {}
    });
    // 놓을 자리를 기다리는 서명: 다른 도구로 바꾸거나 문서·쪽 구성이 바뀌면 그만두고, 확대·회전 중에는 임시 서명만 거둔다(마우스를 움직이면 다시 생긴다)
    a.eventBus.on("annotationeditormodechanged", function (evt) { if (placing && (!evt || evt.mode !== sigMode())) placingCancel(); });
    ["scalechanging", "rotationchanging"].forEach(function (ev) { a.eventBus.on(ev, function () { if (placing) ghostDrop(); }); });
    ["pagesedited", "pagesdestroy", "documentloaded"].forEach(function (ev) { a.eventBus.on(ev, function () { placingCancel(); }); });
    // 글자 고치기·가리고 쓰기: 도구 줄 단추, 쪽이 다시 그려질 때마다 편집 층, 다른 도구로 바꾸면 끝내기
    editAddButtons();
    try {
      var pp = a.passwordPrompt, setCb = pp.setUpdateCallback;
      pp.setUpdateCallback = function (cb, reason) {
        return setCb.call(this, function (pw) { if (typeof pw === "string") editPassword = pw; return cb(pw); }, reason);
      };
    } catch (e) {}
    a.eventBus.on("pagerendered", function () { if (editMode) { editLayersSync(); editBoxRefresh(); } });
    // 고치는 도중에 문서가 다른 길로 닫히면(합치기 등): 답을 기다리던 것을 바로 그만둔다
    a.eventBus.on("pagesdestroy", function () { if (editBusy && !editReopening && editAbort) editAbort(); });
    // 합치기·고른 쪽 내보내기는 PDF.js 가 처음에 묶어 둔 함수로 바로 가므로(위에서 감싼 저장 함수들을 거치지 않는다),
    // 글자를 고치는 중이거나 입력 상자가 열려 있으면 그 신호를 고치기가 끝난 뒤로 미룬다 (고치기 전의 문서로 만들어지지 않게)
    // (신호 버스 객체는 봉해져 있어 새 속성을 달 수 없으므로, 그 틀(prototype)의 dispatch 를 감싼다. 이 화면의 버스는 하나뿐이다)
    try {
      var busProto = Object.getPrototypeOf(a.eventBus), busDispatch = busProto.dispatch;
      busProto.dispatch = function (name, data) {
        if (this === a.eventBus && (name === "saveandload" || name === "saveextractedpages") && (editBusy || editBox || editReopening)) {
          var bus = this, tries = 0;
          (function retry() {
            if (editReopening && tries++ < 200) { setTimeout(retry, 50); return; }
            editSettle().then(function (ok) {
              if (ok === true) busDispatch.call(bus, name, data);
              else toast("지금은 할 수 없습니다 — " + (editLastWhy || "고치던 글자를 먼저 끝내 주세요"), true);
            });
          })();
          return undefined;
        }
        return busDispatch.apply(this, arguments);
      };
    } catch (e) { post("log|could not wrap the event bus: " + e); }
    // 저장 뒤에 다시 불러온 문서라면: 넘겨 둔 보던 자리와 알림을 되살린다 (화면마다 한 번)
    var carriedOnce = false;
    a.eventBus.on("pagesinit", function () { if (!carriedOnce) { carriedOnce = true; carriedViewRestore(); } });
    a.eventBus.on("annotationeditormodechanged", function (evt) {
      try { if (editMode && evt && evt.mode !== globalThis.pdfjsLib.AnnotationEditorType.NONE) setEditMode(null); } catch (e) {}
    });
    a.eventBus.on("documentloaded", function () {
      editLines = {};
      if (!editReopening) { editUndo.length = 0; editRedo.length = 0; }   // 다른 길로 문서가 바뀌었다(쪽 편집, 합치기): 되돌리기 목록은 못 쓴다
    });
    // 배율·각도가 바뀌면: 끌던 네모와 줄 테두리는 거두고, 열려 있는 입력 상자는 새 모양에 맞춰 다시 붙인다(쳐 둔 글자를 잃지 않게).
    // (창 크기만 바뀌어도 "자동" 배율에서는 이 신호가 온다)
    ["scalechanging", "rotationchanging"].forEach(function (ev) {
      a.eventBus.on(ev, function () { if (editMode) { editDragCancel(); editHoverHide(); editBoxRefresh(); setTimeout(editBoxRefresh, 0); } });
    });
    // 쪽을 지우거나 옮기면(아직 저장 전) 고치는 도구를 끈다: 화면의 쪽 번호와 문서의 쪽 번호가 달라진다
    a.eventBus.on("pagesedited", function () {
      setTimeout(function () { if (editMode && editPagesMoved()) { setEditMode(null); toast(EDIT_WHY.pages, true); } }, 0);
    });
    a.eventBus.on("pagesloaded", function () { post("ready"); });
  });
})();
