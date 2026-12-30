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
  var saveRunning = 0;       // 열려 있는 문서의 저장 처리(SaveDocument)나 쪽 뽑기(ExtractPages)가 도는 중 — 서명한 쪽을 그림으로 바꿀 때는 저장 처리가 두 번 돈다
  var annLate = false;       // 저장이 주석을 읽어 간 뒤에 주석이 또 바뀌었다 → 그것은 이번 저장에 들어 있지 않으므로, 저장이 끝나도 "수정됨"으로 남긴다
  var chainSync = 0;         // 감싼 저장 함수(downloadOrSave·save·download·onSavePages)가 PDF.js 의 원래 함수를 부르고 있는 바로 그 자리 (그 안에서 곧바로 불리는 것은 같은 저장의 일부다)
  var extractRefused = false; // 방금 쪽 뽑기(내보내기·합치기)를 받지 않았다: 같은 사건의 뒤따르는 듣개가 표시를 세우지 않게 한다 (곧바로 내린다)
  var hostAsked = false;      // 프로그램(호스트)이 시킨 저장이 감싼 저장 함수로 막 들어가는 참이다 (그 저장을 받지 않게 되면 호스트에 알린다: '저장하고 닫기'를 기다리고 있을 수 있다)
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
  // 파일에 쓴 서명·주석을 기억해 둔다. PDF.js 는 저장소에 새로 들어온 것만 "수정됨"으로 알린다. 그래서 이미 파일에 쓴 서명을
  // 지우거나 옮기면, 화면은 파일과 달라졌는데도 닫을 때 묻지 않는다 → 그것을 여기서 잡는다 (annRemoved · annMovedCheck).
  // 파일에 원래 있던 주석도 같다: 편집 도구에 들어가면 PDF.js 가 그 주석마다 편집기를 만들어 저장소에 넣어 두는데, 저장한 뒤에
  // 그것을 지우거나 옮겨도 알리지 않는다 → 저장 처리가 읽어 갈 때 저장소에 있던 것은, 손대지 않아 파일에 쓰이지 않은 것까지 모두 적어 둔다.
  var readKeys = null;       // 지금 도는(방금 돈) 저장 처리가 읽어 갈 때 저장소에 있던 것: 저장소의 열쇠 → 그때의 모습(annSeen)
  var readCapture = false;   // 저장 처리가 저장소를 읽는 바로 그 순간이다 (그때 있던 것을 readKeys 에 적는다: wrapStorage)
  var savedKeys = Object.create(null);   // 이 문서의 파일에 마지막으로 쓴 저장의 것 (같은 꼴). 문서를 다시 불러오면 비운다
  var savedCount = 0;        // 그 가운데 파일에 쓰인 것의 수
  var savedSeen = 0;         // 그 모두의 수 (손대지 않아 파일에 쓰이지 않은, 원래 있던 주석의 편집기까지)
  // 저장소에 든 것(편집기, 또는 값으로 바로 든 것)의 자리: [쪽, x1, y1, x2, y2] (쪽 좌표). 알 수 없으면 null
  function annPlace(v) {
    try {
      if (!v) return null;
      var r = null;
      // 서명·그리기 편집기: 편집기의 상자에는 화면 배율에 따라 달라지는 여백이 들어 있어서, 확대·축소만 해도 상자가 바뀐다
      // → 그 여백을 뺀 상자(파일에 쓰이는 선의 상자)를 쓴다. 이것은 옮기거나 크기를 바꿀 때만 달라진다
      if (typeof v.serializeDraw === "function") {
        try { var d = v.serializeDraw(false); if (d && d.rect && d.rect.length === 4) r = d.rect; } catch (e) {}
      }
      if (!r) r = typeof v.getRect === "function" ? v.getRect(0, 0) : v.rect;
      if (!r || r.length < 4) return null;
      for (var i = 0; i < 4; i++) if (typeof r[i] !== "number" || !isFinite(r[i])) return null;
      return [v.pageIndex | 0, r[0], r[1], r[2], r[3]];
    } catch (e) { return null; }
  }
  // 저장 처리가 읽어 갈 때의 모습. p: 자리(모르면 null), d: 지운 것으로 표시돼 있었는지, m: 저장 처리에 넘어갔는지(파일에 쓰인다).
  // m 이 false 인 것은 파일에 원래 있던 주석의 편집기로, 그때까지 손대지 않은 것이다 (PDF.js 는 그런 것을 저장 처리에 넘기지 않는다)
  function annSeen(v, inMap) {
    return { p: annPlace(v), d: !!(v && v.deleted), m: !!inMap };
  }
  // 그때의 모습(was)과 지금(v)이 다른지 (저장소에서 없어진 것은 annRemoved 가 잡는다)
  function annDiffers(was, v) {
    if (!v || !was) return false;
    try {
      if (!!v.deleted !== was.d) return true;                      // 지웠다 (PDF.js 는 원래 있던 주석을 지우면 저장소에 둔 채 표시만 한다), 또는 지운 것을 되살렸다
      // 손대지 않았던 원래 주석: 이제 PDF.js 가 저장할 것으로 치면(옮김·크기·글자·색을 바꿨다) 달라진 것이다
      if (!was.m) return typeof v.serialize === "function" && !!v.serialize(false, null);
      if (!was.p) return false;                                    // (자리를 모르면 견주지 않는다)
      var now = annPlace(v);
      if (!now) return false;
      if (was.p[0] !== now[0]) return true;
      for (var i = 1; i < 5; i++) if (Math.abs(was.p[i] - now[i]) > 0.1) return true;   // (0.1pt: 화면에서 알아볼 수 없는 차이는 넘긴다)
    } catch (e) {}
    return false;
  }
  // 저장소에서 하나가 빠졌다 (지웠거나, 넣은 것을 되돌렸다). 파일에 쓰이지 않은 것(손대지 않은 원래 주석의 편집기: 편집 도구에서 나가면 빠진다)은 상관없다
  function annRemoved(key) {
    var rd = readKeys && readKeys[key], sv = savedKeys[key];
    var late = saveActive() && !!(rd && rd.m);                     // 도는 저장이 이미 읽어 갔다 → 그 파일에는 들어간다
    var differs = !!(sv && sv.m);                                  // 파일에 쓴 것이다 → 화면에서만 없어졌다
    if (!late && !differs) return;
    annDirty = true;
    if (late) annLate = true;
    recomputeDirty();
  }
  // 저장소가 비었다: 파일에 쓴 서명·주석이 없으면 저장할 것이 없고, 있으면 화면이 파일과 다르다
  function annEmptied() {
    if (annLate) return;                                         // (도는 저장이 읽어 간 뒤에 바뀐 것이 있다: 저장이 끝날 때 정한다)
    annDirty = savedCount > 0;
    recomputeDirty();
  }
  // 파일에 쓴(또는 도는 저장이 읽어 간) 서명·주석이 그때와 달라졌는지: 옮겼거나 크기를 바꿨거나, 원래 있던 주석을 지웠거나 고쳤다.
  // PDF.js 는 이런 것을 저장소에 알리지 않는다. 마우스 단추나 글쇠를 뗀 뒤에 본다 (끌어 옮기기·크기 바꾸기·화살표 글쇠·지우기·
  // 실행 취소는 모두 그렇게 끝난다). 올리기만 하고 내리지는 않는다.
  function annMovedCheck() {
    try {
      var busy = saveActive() && !!readKeys;
      if (!savedSeen && !busy) return;
      if (annDirty && !busy) return;                               // (이미 "수정됨"이다: 여기서는 올리기만 하므로 볼 것이 없다)
      var st = app && app.pdfDocument && app.pdfDocument.annotationStorage;
      if (!st) return;
      var moved = false, late = false, k;
      for (k in savedKeys) if (annDiffers(savedKeys[k], st.getRawValue(k))) { moved = true; break; }
      if (busy) for (k in readKeys) if (annDiffers(readKeys[k], st.getRawValue(k))) { late = true; break; }
      if (!moved && !late) return;
      annDirty = true;
      if (late) annLate = true;
      recomputeDirty();
    } catch (e) {}
  }
  // read: 파일에 쓴 데이터를 만든 저장 처리가 저장소에서 읽어 간 것 (그때의 readKeys). 저장 처리를 거치지 않은 데이터면 null
  function markSaved(read) {
    savedKeys = read || Object.create(null);
    if (readKeys === read) readKeys = null;
    savedCount = 0;
    savedSeen = 0;
    for (var sk in savedKeys) { savedSeen++; if (savedKeys[sk].m) savedCount++; }
    // 파일에 썼다. 다만 저장이 주석을 읽어 간 뒤에 넣은 주석이 있으면 그것은 파일에 없다 → "수정됨"으로 남긴다.
    // (호스트는 파일을 쓰면서 "수정 없음"으로 돌려 두었으므로, 지금의 상태를 언제나 다시 알린다)
    var late = annLate;
    annLate = false;
    annDirty = late;
    contentEdited = false;
    mergedPending = false;
    savedStruct = structKey();
    dirty = null;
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
    hostAsked = true;
    try { app.downloadOrSave(); } finally { hostAsked = false; }
  }
  function saveAs() {
    if (!app || !app.pdfDocument) { toast("열린 문서가 없습니다", true); return; }
    if (saveBlocked()) return;
    saveAsNext = true;
    hostAsked = true;
    try { app.downloadOrSave(); } finally { hostAsked = false; }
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
  // 서명 도구로 넣은 서명을 박는 쪽은 쪽 전체를 그림 한 장으로 바꾼다 (아래 sigSave)
  var INFO_KEYS = ["done", "skipped", "blocked", "failedPages", "noAppearance", "special", "comment", "overlap", "content",
                   "sigDone", "sigKept", "sigRaster", "sigVector", "wiped", "wipeFailed"];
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
          var self = this, args = arguments;
          workerSaved = false;
          saveFailed = false;
          self.__pkInfo = undefined;
          readKeys = null;                     // (앞선 저장이 적어 둔 것은 버린다: 아래 once 가 읽어 갈 때 새로 적는다)
          saveRunning++;
          // (저장 처리는 불리는 그 자리에서 주석을 읽어 간다: 그 뒤에 바뀐 주석만 "늦은 것"이다)
          // PDF.js 는 이미 "수정됨"인 동안에는 주석이 더 바뀌어도 알리지 않고, 저장 처리가 끝난 뒤에야 "수정 없음"으로 돌린다.
          // 주석을 읽어 간 바로 지금 돌려 두어야 그 뒤에 바뀐 것을 알 수 있다 (우리 표시는 saveRunning 동안에는 내려가지 않는다)
          var once = function () {
            annLate = false;
            readKeys = Object.create(null);    // (이번에 읽어 갈 때 저장소에 있는 것을 새로 적는다: wrapStorage 의 serializable)
            readCapture = true;
            var p;
            try { p = orig.apply(self, args); } finally { readCapture = false; }
            try { self.annotationStorage.resetModified(); } catch (e) {}
            return p;
          };
          // 박아 넣기가 켜져 있으면: 서명을 박은 쪽은 그림으로 바꾼다 (그럴 쪽이 없으면 저장 처리는 한 번으로 끝난다)
          var run = self.pkFlatten
            ? sigSave(self, once, true).then(function (r) { self.__pkInfo = r.info; return r.data; })
            : Promise.resolve().then(once);
          // "수정됨" 표시는 여기서 내리지 않는다: 만든 데이터를 파일에 다 쓴 뒤에 내린다(markSaved).
          // 파일을 쓰지 못했거나 저장을 취소했으면 저장하지 않은 주석이 그대로 있으므로 표시도 그대로다.
          return run.then(
            function (d) {
              saveRunning--;
              workerSaved = true;
              return d;
            },
            function (e) {
              saveRunning--;
              saveFailed = true;
              post("log|saveDocument failed: " + (e && e.message ? e.message : e));
              throw e;
            });
        };
        // 쪽을 뽑아 새 문서를 만드는 동안(쪽 편집 저장·내보내기·합치기)에도 글자 고치기를 시작하지 않게 표시해 둔다
        if (typeof tr.extractPages === "function") {
          var origExtract = tr.extractPages;
          tr.extractPages = function () {
            // 고른 쪽 내보내기와 합치기는 저장 단추를 거치지 않고 여기로 바로 온다. 다른 저장이 돌고 있으면(만든 데이터를 파일에 쓰는 중이어도)
            // 받지 않는다: 둘이 섞이면 "다음에 넘어올 데이터는 내보낼 것"이라는 표시가 엉뚱한 데이터에 쓰여, 내보낼 쪽들이 이 문서의 파일을
            // 덮어쓸 수 있다. (쪽을 지우거나 옮긴 것의 저장은 감싼 저장 함수 안에서 곧바로 불리므로 그대로 간다)
            if (chainSync === 0 && saveActive()) {
              extractRefused = true;
              Promise.resolve().then(function () { extractRefused = false; });
              toast("저장하는 중입니다. 끝난 뒤에 다시 해 주세요", true);
              return Promise.resolve(null);
            }
            saveDepth++;
            // PDF.js 는 쪽을 뽑고 나면 "주석 수정 없음"으로 돌린다. 뽑은 것을 다른 파일로 내보냈을 뿐이면 열려 있는 문서에 넣은
            // 주석(서명 등)은 아직 저장되지 않았다 → 저장 처리와 마찬가지로 그것을 받지 않는다 (이 문서의 파일에 쓴 저장이면 markSaved 가 내린다)
            saveRunning++;
            annLate = false;                 // (쪽을 뽑는 일도 불리는 그 자리에서 주석을 읽어 간다)
            readKeys = null;                 // (이 길로 쓴 파일은 다시 불러오므로, 무엇이 들어갔는지는 적어 두지 않는다)
            var done = function () { saveDepth--; saveRunning--; };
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
      // 박아 넣기가 켜진 저장은 결과를 이미 읽어 두었다 (서명한 쪽을 그림으로 바꿀지 정하느라)
      if (tr.__pkInfo !== undefined) { var kept = tr.__pkInfo; tr.__pkInfo = undefined; return Promise.resolve(kept); }
      return tr.messageHandler.sendWithPromise("PkFlattenResult", null).then(null, function () { return null; });
    } catch (e) { return Promise.resolve(null); }
  }

  // 서명한 쪽은 그림으로 ------------------------------------------------------------------------------
  // 서명 도구로 넣은 서명은 선 그림(벡터)이라, 쪽 내용으로 박아도 다른 프로그램에서 그 선 그림만 깨끗하게 떼어 낼 수 있다.
  // 그래서 서명을 박는 쪽은 쪽 전체를 그림 한 장으로 바꿔 저장한다 (원래 내용은 보이지 않게 남으므로 글자 찾기·선택은 그대로 된다).
  //   1) 평소대로 저장 처리를 돌린다. 작업자는 서명을 선 그림으로 박고, 그런 쪽이 어디인지(sigPages) 알려 준다. 없으면 이것이 결과다.
  //   2) 그 결과를 임시 문서로 열어 그 쪽들을 그린다 (서명이 박힌 모습 그대로, 남는 주석은 빼고).
  //   3) 그린 그림을 실어 저장 처리를 다시 돌린다 → 작업자는 선 그림 대신 쪽 전체 그림을 넣고, 선 그림은 파일에 쓰지 않는다.
  //      그린 그림이 뷰어에 열려 있는 문서의 그 쪽과 같은 모습인지도 본다 (sigSameAsShown: 임시 문서가 글자나 그림을 빠뜨리고 그리는 경우를 잡는다).
  //   4) 결과를 다시 열어, 그 쪽이 2)에서 그린 것과 같게 보이는지 확인한다.
  // 2)~4)가 잘못되면 1)의 결과(선 그림)를 쓰고, 그렇게 됐다는 것을 알린다(sigVector). 저장 자체를 막지는 않는다.
  var SIG_SCALE = 4;                 // 쪽을 그리는 배율: 1pt 에 4화소 (288 dpi)
  var SIG_MAX_PIXELS = 24e6;         // 한 쪽의 화소 수 상한 (넘으면 배율을 낮춘다)
  var SIG_MAX_SIDE = 16000;          // 한 변의 화소 수 상한
  var SIG_JPEG_OVER = 1024 * 1024;   // 무손실로 압축한 그림이 이보다 크면(사진·스캔이 든 쪽) JPEG 도 만들어 보고, 훨씬 작으면 그것을 쓴다
  var SIG_BLOCK = 8;                 // 확인할 때 견주는 칸의 크기 (화소)
  var SIG_DRAW_SWITCH = 30000;       // 화면용으로 한 쪽을 그리는 데 이보다 오래 걸리면(ms) 인쇄용으로 다시 그린다
  var SIG_DRAW_LIMIT = 120000;       // 인쇄용으로도 이보다 오래 걸리면 그만둔다
  var SIG_TOTAL_LIMIT = 240000;      // 한 번의 저장에서 쪽을 그리는 데(그림 만들기 + 확인) 쓰는 시간의 상한. 넘으면 그만두고 평소대로 저장한다
  // 열려 있는 문서와 견줄 때의 기준 (칸 평균의 차이, 0~255). 같은 내용을 같은 설정으로 그린 것이라 보통은 0 이다.
  // 글자나 그림이 빠지면 그 칸은 훨씬 크게 다르다 (옅은 것이 빠져도 걸리도록, 저장 결과를 확인할 때의 기준보다 빡빡하게 둔다)
  var SIG_SAME_MEAN = 0.5, SIG_SAME_MAX = 8;
  var SIG_SEEN_MIN = 0.5;            // 박은 자리를 뺀 나머지가 쪽의 이만큼도 안 되면, 박기 전의 쪽을 따로 그려 통째로 견준다
  var sigLastInfo = null;            // 마지막 저장의 박아 넣기 결과 (자체 시험이 읽는다)
  var sigLastDiff = null;            // 마지막 확인에서 잰 차이 (자체 시험이 읽는다)
  var sigLastWhy = "";               // 마지막 저장에서 서명한 쪽을 그림으로 바꾸지 못한 까닭 (자체 시험이 읽는다)
  var sigUnbaked = 0;                // 박기 전의 쪽을 따로 그려 견준 횟수 (자체 시험이 읽는다)
  var sigSwitches = 0;               // 화면용으로 그리다 인쇄용으로 바꿔 다시 그린 횟수 (자체 시험이 읽는다)
  // 자체 시험이 쓰는 창구. test 는 평소에는 비어 있다:
  //   { forceJpeg: JPEG 길로, print: 화면이 가려졌을 때처럼 그린다, failCheck: 확인이 실패한 것으로, between(): 쪽을 그린 뒤 다시 저장하기 전에 부른다,
  //     drawLimits: [화면용으로 그리다 인쇄용으로 바꾸는 시간, 인쇄용을 그만두는 시간] (ms), afterLast(): 마지막 저장 처리가 끝난 뒤(확인하기 전)에 부른다,
  //     budget: 한 번의 저장에서 쪽을 그리는 데 쓰는 시간의 상한 (ms), plainOpen: 임시 문서를 뷰어의 설정 없이 연다,
  //     maskAll: 박은 것이 쪽을 다 덮은 것으로 본다 (박기 전의 쪽을 따로 그려 견주게 된다) }
  window.__pkSig = {
    last: function () { return sigLastInfo || {}; },
    diff: function () { return sigLastDiff || {}; },
    why: function () { return sigLastWhy; },
    unbaked: function () { return sigUnbaked; },
    switches: function () { return sigSwitches; },
    test: null
  };
  function sigTest() { return (window.__pkSig && window.__pkSig.test) || {}; }

  function sigAsk(tr) {
    return tr.messageHandler.sendWithPromise("PkFlattenResult", null).then(null, function () { return null; });
  }
  // 서명을 박았지만 아직 그림으로 바꾸지 않은 쪽들 (0부터)
  function sigTodo(info) {
    var out = [];
    var pages = info && info.sigPages, done = (info && info.rastered) || [];
    if (!pages) return out;
    for (var i = 0; i < pages.length; i++) if (done.indexOf(pages[i]) < 0) out.push(pages[i]);
    return out;
  }
  // 뷰어가 문서를 열 때 넘기는 것과 같은 설정 (글자 대응표 cmaps·기본 글꼴·wasm·색 프로파일이 있는 곳 등).
  // 임시 문서를 이것 없이 열면 ① 글꼴이 들어 있지 않은 한글·일본어·중국어 문서는 글자 대응표를 읽지 못해 그 글자가 빠진 채 그려지고
  // (그 그림으로 쪽을 바꾸면 글자가 사라진다), ② 작업자 쪽의 공통 설정이 임시 문서의 것으로 바뀌어, 임시 문서를 닫은 뒤
  // 본 문서의 스캔 그림(JBIG2·JPEG 2000)이 풀리지 않을 수 있다.
  // 설정을 읽지 못하면 null (그러면 임시 문서로 쪽 그림을 만들지 않는다: sigOpen 이 오류를 낸다)
  function apiOptions() {
    try {
      var ao = window.PDFViewerApplicationOptions;
      var all = ao && typeof ao.getAll === "function" ? ao.getAll(0x04) : null;     // 0x04 = OptionKind.API (viewer.mjs 의 open() 과 같다)
      if (!all || typeof all.cMapUrl !== "string" || typeof all.standardFontDataUrl !== "string") return null;
      var out = {};
      for (var k in all) out[k] = all[k];
      return out;
    } catch (e) { return null; }
  }
  function sigOpen(bytes) {            // bytes 는 작업자 쪽으로 옮겨 간다 (더 쓸 것이면 사본을 넘길 것)
    // (plainOpen: 자체 시험이, 설정 없이 열었을 때 글자가 빠진 그림을 알아채는지 보려고 쓴다)
    var opts = sigTest().plainOpen === true ? {} : apiOptions();
    if (!opts) throw new Error("뷰어의 설정을 읽지 못했습니다");
    opts.data = bytes;
    if (editPassword) opts.password = editPassword;
    try {
      var w = app.pdfLoadingTask && app.pdfLoadingTask._worker;
      if (w && !w.destroyed) opts.worker = w;
    } catch (e) {}
    return globalThis.pdfjsLib.getDocument(opts);
  }
  function sigClose(task) {
    try { return task ? Promise.resolve(task.destroy()).then(null, function () {}) : Promise.resolve(); }
    catch (e) { return Promise.resolve(); }
  }
  function sigDeflate(bytes) {
    var cs = new CompressionStream("deflate");
    var w = cs.writable.getWriter();
    w.write(bytes).then(function () { return w.close(); }).then(null, function () {});
    return new Response(cs.readable).arrayBuffer().then(function (b) { return new Uint8Array(b); });
  }
  // 한 쪽을 돌리지 않은 채(쪽 좌표 그대로) 흰 바탕에 그린다. 주석은 그리지 않는다. ppu: 쪽 좌표 1 에 몇 화소인지
  // PDF.js 는 화면용으로 그릴 때 화면이 보일 때만 도는 시계(requestAnimationFrame)를 쓴다. 창을 내리거나 다른 탭으로 가면
  // 그리다 만 채 멈춰 저장이 끝나지 않으므로, 화면이 가려져 있으면(또는 그리는 도중에 가려지면) "인쇄용"으로 그린다
  // (그 시계를 쓰지 않는다. 주석은 어차피 그리지 않으므로 모습은 같다).
  // deadline: 이 저장에서 쪽을 그리는 일을 끝내야 하는 때 (Date.now() 기준; 없으면 쪽마다의 상한만 본다)
  async function sigDraw(page, scale, deadline) {
    var vp = page.getViewport({ scale: scale, rotation: 0 });
    var w = Math.max(1, Math.ceil(vp.width - 0.001)), h = Math.max(1, Math.ceil(vp.height - 0.001));
    var forPrint = !!document.hidden || sigTest().print === true;
    for (var attempt = 0; ; attempt++) {
      var left = deadline ? deadline - Date.now() : Infinity;
      if (left <= 0) throw new Error("쪽을 그리는 데 너무 오래 걸립니다");
      var c = document.createElement("canvas");
      c.width = w; c.height = h;
      var ctx = c.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new Error("그림판을 만들지 못했습니다");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, w, h);
      var args = { canvasContext: ctx, viewport: vp, annotationMode: globalThis.pdfjsLib.AnnotationMode.DISABLE };
      if (forPrint) args.intent = "print";
      var task = page.render(args), switched = false, late = false;
      var onHide = function () { if (document.hidden && !forPrint && !switched) { switched = true; try { task.cancel(); } catch (e) {} } };
      document.addEventListener("visibilitychange", onHide);
      // 끝나지 않는 그리기 때문에 저장이 영영 끝나지 않는 일이 없게 한다: 화면용이 오래 걸리면 인쇄용으로 다시 그리고,
      // 그것도 끝나지 않으면 그만둔다 (그러면 이 쪽은 그림으로 바꾸지 못한 것으로 저장하고 알린다)
      var limits = sigTest().drawLimits || [SIG_DRAW_SWITCH, SIG_DRAW_LIMIT];
      var limit = forPrint ? limits[1] : limits[0];
      var watch = setTimeout((function (print, total) {
        return function () {
          if (print || total) late = true; else switched = true;
          try { task.cancel(); } catch (e) {}
        };
      })(forPrint, left <= limit), Math.min(limit, left));
      try {
        await task.promise;
      } catch (e) {
        c.width = c.height = 0;
        if (late) throw new Error("쪽을 그리는 데 너무 오래 걸립니다");
        if (!switched || attempt > 0) throw e;
        forPrint = true;                 // 그리는 도중에 화면이 가려졌다(또는 오래 걸린다): 인쇄용으로 처음부터 다시 그린다
        sigSwitches++;
        continue;
      } finally {
        clearTimeout(watch);
        document.removeEventListener("visibilitychange", onHide);
      }
      var px = ctx.getImageData(0, 0, w, h).data;
      return { canvas: c, px: px, w: w, h: h, ppu: vp.scale * (vp.userUnit || 1) };
    }
  }
  // 견주기용으로 줄인 그림: 가로세로 SIG_BLOCK 화소 칸마다의 평균 (빨강·초록·파랑 따로)
  function sigSmall(px, w, h) {
    var B = SIG_BLOCK, sw = Math.floor(w / B), sh = Math.floor(h / B);
    if (sw < 1 || sh < 1) return null;
    var sum = new Float32Array(sw * sh * 3);
    for (var y = 0; y < sh * B; y++) {
      var row = ((y / B) | 0) * sw * 3, base = y * w * 4;
      for (var x = 0; x < sw * B; x++) {
        var o = row + ((x / B) | 0) * 3, i = base + x * 4;
        sum[o] += px[i]; sum[o + 1] += px[i + 1]; sum[o + 2] += px[i + 2];
      }
    }
    return { w: sw, h: sh, sum: sum };
  }
  // 두 줄인 그림의 차이: 칸 평균의 차이(0~255)의 평균과 최댓값
  function sigDiff(a, b) {
    if (!a || !b || a.w !== b.w || a.h !== b.h) return null;
    var n = a.sum.length, k = SIG_BLOCK * SIG_BLOCK, total = 0, max = 0;
    for (var i = 0; i < n; i++) {
      var d = Math.abs(a.sum[i] - b.sum[i]) / k;
      total += d;
      if (d > max) max = d;
    }
    return { mean: total / n, max: max };
  }
  // 한 쪽을 그려, 쪽 전체 그림으로 쓸 데이터를 만든다 → { w, h, ppu, gray, filter, data, small }
  async function sigRasterPage(page, deadline) {
    var scale = SIG_SCALE;
    var vp = page.getViewport({ scale: scale, rotation: 0 });
    var k = Math.min(1, Math.sqrt(SIG_MAX_PIXELS / (vp.width * vp.height)), SIG_MAX_SIDE / Math.max(vp.width, vp.height));
    if (k < 1) scale *= k;
    var shot = await sigDraw(page, scale, deadline);
    var px = shot.px, w = shot.w, h = shot.h, n = w * h, i, j;
    // 견주기용으로 줄인 그림은 파일에 넣는 값 그대로 만든다. 그린 색 그대로 줄인 것을 먼저 만들어 둔다 (회색으로 줄이지 않고 넣을 때 쓴다)
    var shown = sigSmall(px, w, h);
    // 색이 없는 쪽(글자만 있는 쪽이 대개 그렇다)은 회색 한 가지로 줄인다. 색이 거의 없는 쪽(빨강·초록·파랑이 2 안에서만 다르다)도 그렇게 한다
    var gray = true, tinted = false;
    for (i = 0, j = 0; i < n; i++, j += 4) {
      var r = px[j], g = px[j + 1], b = px[j + 2];
      if (r !== g || g !== b) {
        tinted = true;
        if (Math.abs(r - g) > 2 || Math.abs(g - b) > 2 || Math.abs(r - b) > 2) { gray = false; break; }
      }
    }
    var raw;
    if (gray) {
      raw = new Uint8Array(n);
      for (i = 0, j = 0; i < n; i++, j += 4) {
        var v = (px[j] + 2 * px[j + 1] + px[j + 2] + 2) >> 2;
        raw[i] = v;
        px[j] = px[j + 1] = px[j + 2] = v;       // (아래에서 견주기용 그림을 만들 때 파일에 넣는 값 그대로 쓰도록)
      }
    } else {
      raw = new Uint8Array(n * 3);
      for (i = 0, j = 0; i < n; i++, j += 4) { raw[i * 3] = px[j]; raw[i * 3 + 1] = px[j + 1]; raw[i * 3 + 2] = px[j + 2]; }
    }
    var out = { w: w, h: h, ppu: shot.ppu, gray: gray, filter: "FlateDecode", data: await sigDeflate(raw),
                small: (gray && tinted) ? sigSmall(px, w, h) : shown };
    raw = null;
    var force = sigTest().forceJpeg === true;
    if (out.data.length > SIG_JPEG_OVER || force) {
      var blob = await canvasToBlob(shot.canvas, "image/jpeg", 0.92);
      var jpeg = blob ? new Uint8Array(await blob.arrayBuffer()) : null;
      if (jpeg && jpeg.length > 3 && jpeg[0] === 0xff && jpeg[1] === 0xd8 && (force || jpeg.length < out.data.length * 0.7)) {
        out.gray = false;
        out.filter = "DCTDecode";
        out.data = jpeg;
        // JPEG 은 그림판에 그린 색 그대로 만든다 → 견주기용 그림도 회색으로 줄이기 전의 것이어야 한다. (회색으로 줄인 것을 그대로 두면,
        // 색이 옅게 도는 스캔 쪽은 열려 있는 문서와 견줄 때 칸마다 1쯤 달라 "다르다"로 잘못 나오고, 서명이 보호되지 않은 채 저장된다)
        out.small = shown;
      }
    }
    shot.canvas.width = shot.canvas.height = 0;
    return out;
  }
  // 색이 없는 쪽은 회색 한 가지로 줄여 파일에 넣는다 (sigRasterPage). 그런 쪽 그림과 견줄 그림도 같은 식으로 줄여 놓는다
  function sigToGray(px) {
    for (var j = 0, n = px.length; j < n; j += 4) {
      var v = (px[j] + 2 * px[j + 1] + px[j + 2] + 2) >> 2;
      px[j] = px[j + 1] = px[j + 2] = v;
    }
  }
  // 두 줄인 그림의 차이를, 가린 칸(mask 가 1 인 칸)은 빼고 잰다
  function sigDiffMasked(a, b, mask) {
    if (!a || !b || a.w !== b.w || a.h !== b.h) return null;
    var k = SIG_BLOCK * SIG_BLOCK, total = 0, max = 0, count = 0;
    for (var j = 0, n = a.w * a.h; j < n; j++) {
      if (mask[j]) continue;
      for (var c = 0; c < 3; c++) {
        var d = Math.abs(a.sum[j * 3 + c] - b.sum[j * 3 + c]) / k;
        total += d;
        if (d > max) max = d;
      }
      count += 3;
    }
    return { mean: count ? total / count : 0, max: max, count: count };
  }
  // 쪽 그림(ra)이, 뷰어에 열려 있는 문서의 그 쪽과 같은 모습인지 — 서명·그림을 박은 자리(rects, 쪽 좌표) 밖에서. 다르면 까닭을 적은 글, 같으면 "".
  // 쪽 그림은 저장 결과를 임시 문서로 열어 그린 것이다. 임시 문서가 본 문서와 다르게 그려지면(글꼴이나 그림을 읽지 못한 경우 등)
  // 글자가 빠진 그림으로 쪽이 바뀐다. 아래 sigCheck 는 그 그림과 저장 결과(둘 다 임시 문서로 그린 것)만 견주므로 이것을 잡지 못한다.
  async function sigSameAsShown(tr, pageIndex, ra, rects, deadline) {
    if (!ra.small) return "";            // (견주는 칸 하나보다 작은 쪽: 견줄 것이 없다)
    var doc = app && app.pdfDocument;
    if (!doc || doc._transport !== tr) return "the document was replaced while it was being saved";
    var page = await doc.getPage(pageIndex + 1);
    var scale = ra.ppu / (page.userUnit || 1);
    var shot = await sigDraw(page, scale, deadline);
    var small = null;
    if (shot.w === ra.w && shot.h === ra.h) {
      if (ra.gray) sigToGray(shot.px);
      small = sigSmall(shot.px, shot.w, shot.h);
    }
    shot.canvas.width = shot.canvas.height = 0;
    if (!small) return "page " + (pageIndex + 1) + ": size " + ra.w + "x" + ra.h + " vs the open document " + shot.w + "x" + shot.h;
    // 박은 자리의 칸은 견주지 않는다 (그림에는 서명·그림이 있고, 열려 있는 문서의 쪽 내용에는 없다). 가장자리 번짐을 생각해 한 칸씩 넓힌다
    var vp = page.getViewport({ scale: scale, rotation: 0 });
    var mask = new Uint8Array(small.w * small.h), B = SIG_BLOCK;
    for (var i = 0; i < (rects || []).length; i++) {
      var r = rects[i];
      if (!r || r.length < 4) continue;
      var p = vp.convertToViewportPoint(r[0], r[1]), q = vp.convertToViewportPoint(r[2], r[3]);
      var x0 = Math.max(0, Math.floor(Math.min(p[0], q[0]) / B) - 1), x1 = Math.min(small.w - 1, Math.floor(Math.max(p[0], q[0]) / B) + 1);
      var y0 = Math.max(0, Math.floor(Math.min(p[1], q[1]) / B) - 1), y1 = Math.min(small.h - 1, Math.floor(Math.max(p[1], q[1]) / B) + 1);
      for (var y = y0; y <= y1; y++) for (var x = x0; x <= x1; x++) mask[y * small.w + x] = 1;
    }
    if (sigTest().maskAll === true) for (var m = 0; m < mask.length; m++) mask[m] = 1;
    var same = sigDiffMasked(ra.small, small, mask);
    if (!same) return "page " + (pageIndex + 1) + ": could not be compared with the open document";
    if (same.mean > SIG_SAME_MEAN || same.max > SIG_SAME_MAX) {
      return "page " + (pageIndex + 1) + ": not what the open document shows (mean " + same.mean.toFixed(2) + ", max " + same.max.toFixed(1) + ")";
    }
    // (기준에는 못 미쳐도 0 이 아닌 차이는 적어 둔다)
    if (same.mean > 0.05 || same.max > 1) {
      post("log|sigSave: page " + (pageIndex + 1) + " is slightly different from the open document (mean " + same.mean.toFixed(2) + ", max " + same.max.toFixed(1) + ")");
    }
    // 박은 것이 쪽을 넓게 덮으면 위에서 견준 칸이 얼마 안 된다 (그 밑의 글자가 그림에서 빠져도 모른다)
    // → 박기 전의 쪽을 임시 문서로 그려, 열려 있는 문서가 그린 것과 통째로 견준다
    if (same.count < small.w * small.h * 3 * SIG_SEEN_MIN) {
      return await sigSameUnbaked(doc, pageIndex, scale, small, ra.gray, deadline);
    }
    return "";
  }
  // 박기 전의 쪽: 열려 있는 문서의 바이트를 임시 문서로 열어 그린 것이, 열려 있는 문서가 그린 것(shown: 줄인 그림)과 같은지.
  // 다르면 까닭을 적은 글, 같으면 "". (쪽 그림을 만드는 임시 문서와 같은 방식으로 여는 문서다: 이것이 다르게 그려지면 쪽 그림도 믿을 수 없다)
  async function sigSameUnbaked(doc, pageIndex, scale, shown, gray, deadline) {
    sigUnbaked++;
    var task = sigOpen(await doc.getData());
    try {
      var tmp = await task.promise;
      var page = await tmp.getPage(pageIndex + 1);
      var shot = await sigDraw(page, scale, deadline);
      if (gray) sigToGray(shot.px);
      var same = sigDiff(shown, sigSmall(shot.px, shot.w, shot.h));
      shot.canvas.width = shot.canvas.height = 0;
      try { page.cleanup(); } catch (e) {}
      if (!same) return "page " + (pageIndex + 1) + ": a copy of the open document could not be compared with it";
      if (same.mean > SIG_SAME_MEAN || same.max > SIG_SAME_MAX) {
        return "page " + (pageIndex + 1) + ": a copy of the open document is not drawn like it (mean " + same.mean.toFixed(2) + ", max " + same.max.toFixed(1) + ")";
      }
      return "";
    } finally {
      await sigClose(task);
    }
  }
  // 저장 결과(bytes)에서 그 쪽들이 그림을 만들 때 그린 모습과 같게 보이는지. 다르면 까닭을 적은 글, 같으면 "".
  async function sigCheck(bytes, rasters, deadline) {
    if (sigTest().failCheck === true) return "failed on purpose (test)";
    var task = sigOpen(bytes.slice(0));
    try {
      var doc = await task.promise;
      for (var key in rasters) {
        var ra = rasters[key];
        var page = await doc.getPage(parseInt(key, 10) + 1);
        var shot = await sigDraw(page, ra.ppu / (page.userUnit || 1), deadline);
        var same = shot.w === ra.w && shot.h === ra.h ? sigDiff(ra.small, sigSmall(shot.px, shot.w, shot.h)) : null;
        shot.canvas.width = shot.canvas.height = 0;
        try { page.cleanup(); } catch (e) {}
        if (ra.small && !same) return "page " + (parseInt(key, 10) + 1) + ": size " + shot.w + "x" + shot.h + " vs " + ra.w + "x" + ra.h;
        if (same) {
          sigLastDiff = same;
          // 무손실 그림이면 거의 0 이다. JPEG 은 칸 평균이 조금 달라진다. 그림이 깨졌거나 자리가 어긋나면 훨씬 크다
          var limit = ra.filter === "DCTDecode" ? { mean: 3, max: 40 } : { mean: 1.5, max: 24 };
          if (same.mean > limit.mean || same.max > limit.max) {
            return "page " + (parseInt(key, 10) + 1) + ": differs (mean " + same.mean.toFixed(2) + ", max " + same.max.toFixed(1) + ")";
          }
        }
      }
      return "";
    } finally {
      await sigClose(task);
    }
  }
  // 저장소에 편집기가 아니라 값으로 바로 든 그림(자체 시험이 그렇게 심는다)은, 저장 처리에 넘기면 작업자 쪽으로 옮겨 가 다시 못 쓴다.
  // 저장 처리를 두 번 돌릴 수 있도록, 넘길 때마다 사본을 대신 넣었다가 끝나면 원래 것으로 되돌린다.
  // (편집기는 저장할 때마다 그림 사본을 새로 내놓으므로 이럴 필요가 없다)
  async function sigRawBitmaps(tr, list) {
    var st = tr.annotationStorage, i;
    if (st && typeof ImageBitmap !== "undefined" && typeof Symbol !== "undefined" && typeof st[Symbol.iterator] === "function") {
      var it = st[Symbol.iterator]();
      for (var e = it.next(); !e.done; e = it.next()) {
        var v = e.value && e.value[1], known = false;
        if (!v || typeof v.serialize === "function" || !(v.bitmap instanceof ImageBitmap)) continue;
        for (i = 0; i < list.length; i++) if (list[i].value === v) known = true;
        if (!known) list.push({ value: v, bitmap: v.bitmap });      // (처음 본 것: 지금 든 그림이 원래 것이다)
      }
    }
    for (i = 0; i < list.length; i++) list[i].value.bitmap = await createImageBitmap(list[i].bitmap);
    return list;
  }
  function sigRawRestore(list) {
    for (var i = 0; i < list.length; i++) list[i].value.bitmap = list[i].bitmap;
  }
  // tr: 저장할 문서의 transport (tr.pkFlatten 에 박아 넣기 조건이 들어 있다). once(): 저장 처리를 한 번 돌려 바이트를 돌려준다.
  // 돌려주는 것: { data, info } — info 는 박아 넣기 결과에 sigRaster(그림으로 바꾼 쪽 수)·sigVector(바꾸지 못한 쪽 수)를 더한 것
  async function sigSave(tr, once, mainDoc) {
    var base = tr.pkFlatten;
    // 박아 넣기 조건에 쪽 그림을 실었다가 끝나면 되돌린다. 그 사이에 다른 곳에서 조건을 바꿨으면(설정을 끈 경우) 그것을 건드리지 않는다
    var mine = base;
    function setFlatten(v) { if (tr.pkFlatten === mine) tr.pkFlatten = v; mine = v; }
    var raws = [];
    if (mainDoc) await sigRawBitmaps(tr, raws);
    var probe = null;
    sigLastWhy = "";
    function finish(data, info) {
      info.sigRaster = (info.rastered || []).length;
      info.sigVector = sigTodo(info).length;
      return { data: data, info: info };
    }
    try {
      var data = await once();
      var info = (await sigAsk(tr)) || {};
      if (!sigTodo(info).length) return finish(data, info);
      // 서명을 선 그림으로 박은 쪽이 있다 → 그 쪽들을 그림으로 바꿔 다시 저장한다
      var why = "";
      try {
        if (mainDoc) toast("서명한 쪽을 그림으로 바꾸는 중…");
        var rasters = {}, send = {};
        var deadline = Date.now() + (sigTest().budget || SIG_TOTAL_LIMIT);
        // 그리는 사이에 서명·그림을 더 넣거나 옮기면 작업자는 그 쪽의 그림을 쓰지 않고 다시 알려 온다 → 그 쪽을 새로 그려 다시 저장한다
        for (var round = 0; round < 3; round++) {
          var todo = sigTodo(info);
          if (!todo.length) break;
          await sigClose(probe);
          probe = sigOpen(data);               // (data 는 임시 문서가 가져간다)
          data = null;
          var pdoc = await probe.promise;
          for (var i = 0; i < todo.length; i++) {
            var page = await pdoc.getPage(todo[i] + 1);
            var ra = await sigRasterPage(page, deadline);
            try { page.cleanup(); } catch (e) {}
            var placed = info.sigRects[info.sigPages.indexOf(todo[i])];
            if (mainDoc) {
              // 그 그림이 지금 화면에 보이는 문서의 그 쪽과 같은 모습인지 (박은 자리 밖에서). 다르면 그림으로 바꾸지 않는다
              var differs = await sigSameAsShown(tr, todo[i], ra, placed, deadline);
              if (differs) throw new Error(differs);
            }
            rasters[todo[i]] = ra;
            send[todo[i]] = { w: ra.w, h: ra.h, ppu: ra.ppu, gray: ra.gray, filter: ra.filter, data: ra.data, rects: placed };
          }
          var between = sigTest().between;
          if (typeof between === "function") { window.__pkSig.test.between = null; await between(); }
          if (mainDoc) await sigRawBitmaps(tr, raws);
          setFlatten(Object.assign({}, base, { raster: send }));
          data = await once();
          info = (await sigAsk(tr)) || {};
        }
        await sigClose(probe);                 // (임시 문서는 더 쓰지 않는다: 큰 문서에서 메모리를 먼저 돌려준다)
        probe = null;
        var afterLast = sigTest().afterLast;
        if (typeof afterLast === "function") { window.__pkSig.test.afterLast = null; await afterLast(); }
        if (sigTodo(info).length) why = "the worker did not use the page images";
        else {
          // 그림으로 바꾼 쪽이 그림을 만들 때 그린 모습 그대로 보이는지 확인한다
          var used = {}, done = info.rastered || [];
          for (var u = 0; u < done.length; u++) if (rasters[done[u]]) used[done[u]] = rasters[done[u]];
          why = await sigCheck(data, used, deadline);
          if (!why) return finish(data, info);
        }
      } catch (e) {
        why = (e && e.message) ? e.message : String(e);
      }
      // 그림으로 바꾸지 못했다: 평소대로(서명을 선 그림으로 박아) 저장한다
      sigLastWhy = why;
      post("log|sigSave: could not turn the signed page(s) into images: " + why);
      setFlatten(base);
      if (mainDoc) await sigRawBitmaps(tr, raws);
      data = await once();
      info = (await sigAsk(tr)) || {};
      return finish(data, info);
    } finally {
      setFlatten(base);
      sigRawRestore(raws);
      await sigClose(probe);
    }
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
  // 서명을 박은 쪽은 여기서도 쪽 전체 그림으로 바꾼다(sigSave). 이 길에서는 서명의 선 그림이 받은 바이트 안에 이미 들어 있으므로,
  // 작업자가 저장 결과에서 그 객체 자리를 빈 객체로 덮어쓴다 (넣었다가 지운 서명의 것도 함께: wiped).
  function bakeBytes(data, rects) {
    var task = null;
    function finish(result) {
      return sigClose(task).then(function () { return result; });
    }
    return Promise.resolve().then(function () {
      task = sigOpen(data.slice(0));           // 사본을 넘긴다 (넘긴 버퍼는 작업자 쪽으로 옮겨 가 못 쓰게 된다)
      return task.promise;
    }).then(function (tmp) {
      tmp._transport.pkFlatten = { subtypes: ["Stamp"], all: true, rects: rects };
      return sigSave(tmp._transport, function () { return tmp.saveDocument(); }, false).then(function (r) {
        var res = r.info;
        return finish({ data: (res && (res.done || res.wiped)) ? r.data : data, info: res });
      });
    }).then(null, function (e) {
      post("log|bakeBytes failed: " + (e && e.message ? e.message : e));
      return finish({ data: data, info: { skipped: rects.length, content: rects.length, failedPages: 1 } });
    });
  }
  // 저장이 끝난 뒤의 알림: 박아 넣은 수를 덧붙인다.
  // (박지 못해 주석으로 남은 것이 있거나 서명을 보호하지 못했으면 호스트가 창으로도 알린다: 저장할 데이터에 결과를 함께 실어 보낸다 — 아래 download)
  function reportSaved(text, info) {
    sigLastInfo = info || null;
    var n = info ? (info.done | 0) : 0;
    var missed = info ? ((info.skipped | 0) + (info.blocked | 0)) : 0;
    var raster = info ? (info.sigRaster | 0) : 0;
    // 서명을 보호하지 못한 경우: 쪽을 그림으로 바꾸지 못했거나(sigVector), 파일 안에 남은 선 그림을 지우지 못했다(wipeFailed)
    var unsafe = info ? ((info.sigVector | 0) + (info.wipeFailed | 0)) : 0;
    toast(text + (n ? "  (서명·그림 " + n + "개를 문서에 박아 넣음" + (raster ? ", 서명한 쪽은 그림으로 저장" : "") + ")" : "") +
      (missed ? "  ※ " + missed + "개는 박지 못해 주석으로 남음" : "") + (unsafe ? "  ※ 서명을 보호하지 못함" : ""), false);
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
        readKeys = null;                 // (이 길로 쓴 파일은 곧바로 다시 불러온다: 무엇이 들어갔는지는 적어 두지 않는다)
        return flattenResult().then(function (res) {
          var info = addInfo(res, null) || addInfo({}, null);
          sigLastInfo = info;
          if (!info.done && !info.wiped) {
            // 박아 넣은 것이 없으면 파일을 건드리지 않는다 (파일에 남아 있던 서명의 선 그림을 지웠으면 그것은 저장한다)
            keepDirty();
            flattenReply(info);
            return;
          }
          // 되돌릴 수 없는 일이므로, 저장 전의 파일을 백업하지 못하면 저장하지 않는다
          return postSave(data, app._docFilename || "document.pdf", "?needbackup=1").then(function (r) {
            if (r && r.ok) {
              markSaved(null);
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
          inkHookClass(editor && editor.constructor);     // (보통은 편집 층이 만들어질 때 이미 걸려 있다)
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

  // ── 그리기: 획마다 따로 된 그림으로, 선을 눌러야 잡히게 ─────────────────────────────────
  // PDF.js 는 그리기 도구를 쓰는 동안 그은 획을 모두 한 그림에 쌓는다 (도구를 바꾸거나 Esc 를 눌러야 그 그림이 끝난다).
  // 그래서 여기저기 그린 것이 한 덩어리가 되어 하나씩 고르거나 옮기거나 지울 수 없고, 그 덩어리를 둘러싼 네모 안에는 새로 그릴 수도 없다.
  // 여기서는
  //   1) 획 하나를 그을 때마다 그것만으로 그림 하나를 끝낸다 (획 하나 = 그림 하나, Ctrl+Z 한 번 = 획 하나)
  //   2) 그림은 둘러싼 네모가 아니라 선을 눌러야 잡히게 한다: 고르지 않은 그림은 마우스를 통과시키고(CSS), 선 위인지는 여기서 잰다
  //        선을 누른다            → 그 그림을 고른다 (Ctrl·Shift 와 함께면 고른 것에 더하거나 뺀다)
  //        선에서 끌기 시작한다   → 새 획을 긋는다 (그려 둔 선에 닿게 이어 그릴 수 있어야 한다)
  //        고른 채 빈 곳을 누른다 → 고른 것만 풀린다 (점이 찍히지 않는다)
  //      고른 그림은 PDF.js 가 하던 대로다: 네모 안 어디를 끌어도 옮겨지고, 귀퉁이로 크기를 바꾼다.
  var INK_MODES = ".inkEditing,.freetextEditing,.stampEditing,.signatureEditing,.highlightEditing";   // 이 도구들에서 그림을 고를 수 있다
  var INK_SLOP = 4;          // 이만큼(px)은 움직여야 끌기로 본다
  var INK_TOL = 5;           // 선에서 이만큼(px) 떨어진 곳까지는 선을 누른 것으로 본다
  var inkPend = null;        // 눌렀지만 고르기인지 끌기인지 아직 모르는 누름
  var inkHot = null;         // { ed, layer }: 마우스가 선 위에 올라가 있는 그림 (테두리로 알려 준다)
  var inkHooked = false;     // 획마다 끝내는 갈고리를 걸었는가
  var inkInside = false;     // 마우스가 창 안에 있는가
  var inkDown = false;       // 단추(손가락)가 눌려 있는가
  function inkUi() { try { return app.pdfViewer._layerProperties.annotationEditorUIManager || null; } catch (e) { return null; } }
  function isInkEditor(ed) { try { return !!ed && !!ed.constructor && ed.constructor._type === "ink"; } catch (e) { return false; } }
  function inkAlive(ed) { try { return !!(ed && ed.div && ed.parent && ed._uiManager.getEditor(ed.id) === ed); } catch (e) { return false; } }
  // 그리기 편집기의 틀(class)에 한 번: 획이 끝날 때마다 그리던 그림을 바로 끝낸다.
  // (끝낼 때 "그만둠"으로 알리는 것은 버리라는 뜻이 아니다: PDF.js 는 그때도 그린 것을 그림으로 만들고, 다만 고르거나 초점을 옮기지 않는다.
  //  방금 그은 획이 골라지면 그 네모가 다음 획을 막는다)
  function inkHookClass(C) {
    try {
      if (!C || C._type !== "ink" || Object.prototype.hasOwnProperty.call(C, "__pkStroke")) return;
      var endDraw = C._endDraw;
      if (typeof endDraw !== "function") return;
      C.__pkStroke = true;
      C._endDraw = function () {
        var r = endDraw.apply(this, arguments);
        try { var layer = this._currentParent; if (layer) layer.endDrawingSession(true); }
        catch (e) { post("log|ink: could not end the stroke: " + e); }
        return r;
      };
      inkHooked = true;
      // 화면에서 멀어져 버려졌던 쪽이 다시 그려지면 PDF.js 는 그 쪽의 그림들을 다시 붙이면서 "새로 그렸다"를 되돌리기 목록에 한 번씩 더 올린다.
      // 획마다 그림이 하나라 목록이 그것들로 차서, Ctrl+Z 가 방금 한 일 대신 (화면 밖의) 예전 획을 지우게 된다 → 처음 붙을 때만 올리게 한다
      // (Ctrl+Z·Ctrl+Y 로 되살릴 때는 PDF.js 가 되돌리기를 실행하는 중이라 원래도 올라가지 않는다.
      //  지운 뒤 아래 알림 막대의 [실행 취소] 단추로 되살릴 때는 원래 한 번 더 올라가서, 이어서 누르는 Ctrl+Z 가 되살린 그림을 다시 지웠다(또 누르면 돌아왔다).
      //  이제는 그때도 올라가지 않아 그 Ctrl+Z 한 번은 아무 일 없이 지나간다: PDF.js 에서 글상자·그림 도장을 그렇게 되살린 뒤와 같은 동작이다)
      var onceAdded = C.prototype.onceAdded;
      if (typeof onceAdded === "function") {
        C.prototype.onceAdded = function () {
          if (!this.__pkAdded) { this.__pkAdded = true; return onceAdded.apply(this, arguments); }
          var layer = this.parent, own = !!layer && Object.prototype.hasOwnProperty.call(layer, "addUndoableEditor"), keep = own ? layer.addUndoableEditor : null;
          if (layer) layer.addUndoableEditor = function () {};
          try { return onceAdded.apply(this, arguments); }
          finally { if (layer) { if (own) layer.addUndoableEditor = keep; else delete layer.addUndoableEditor; } }
        };
      }
      // 지웠다 되살리거나(Ctrl+Z·Ctrl+Y) 쪽이 다시 그려질 때 PDF.js 는 그림을 예전에 보던 방향의 모양으로 다시 만든다 → 지금 보는 방향에 맞춘다
      var rebuild = C.prototype.rebuild;
      if (typeof rebuild === "function") {
        C.prototype.rebuild = function () {
          var r = rebuild.apply(this, arguments);
          try { if (this.parent && this._drawId !== null) this.rotate(); } catch (e) {}
          return r;
        };
      }
    } catch (e) { post("log|ink hook failed: " + e); }
  }
  function inkSetup() {
    try {
      var sheet = null;
      for (var i = 0; i < document.styleSheets.length && !sheet; i++) {
        try { if (document.styleSheets[i].cssRules) sheet = document.styleSheets[i]; } catch (e) {}
      }
      // (PDF.js 는 보기 상태에서 두 번 누른 곳의 편집기를 찾을 때 잠깐 .getElements 를 붙여 모든 편집기가 마우스를 받게 한다: 그때는 건드리지 않는다)
      var loose = ".annotationEditorLayer:is(" + INK_MODES + "):not(.getElements) .inkEditor:not(.selectedEditor)";
      var hot = ".annotationEditorLayer .inkEditor.pkInkHot:not(.selectedEditor)";
      [
        loose + "{pointer-events:none}",
        loose + " .annotationCommentButton{pointer-events:auto}",
        hot + "{border:var(--hover-outline);outline:var(--hover-outline-around)}",
        hot + "::before{content:'';position:absolute;inset:0;border:var(--focus-outline-around)}",
        ".annotationEditorLayer.pkInkOver{cursor:pointer}",
        // 고른 것을 풀면 PDF.js 가 초점을 쪽 크기의 편집 층으로 옮긴다. 그 전에 글쇠를 한 번이라도 눌렀으면(Ctrl+Z 따위)
        // 브라우저가 거기에 초점 테두리를 그려서 쪽 전체에 검은 틀이 생긴다 → 그리지 않게 한다 (PDF.js 도 문서 칸에는 같은 규칙을 둔다)
        ".annotationEditorLayer:focus-visible{outline:none}"
      ].forEach(function (rule) { try { sheet.insertRule(rule, sheet.cssRules.length); } catch (e) { post("log|ink css: " + e); } });
    } catch (e) { post("log|ink css failed: " + e); }
    try {
      // 편집 층이 만들어질 때마다 PDF.js 가 편집기 종류들을 여기에 알린다 → 첫 획을 긋기 전에 갈고리를 걸 수 있다
      var proto = globalThis.pdfjsLib.AnnotationEditorUIManager.prototype, reg = proto.registerEditorTypes;
      proto.registerEditorTypes = function (types) {
        try { for (var i = 0; i < types.length; i++) inkHookClass(types[i]); } catch (e) {}
        return reg.apply(this, arguments);
      };
    } catch (e) { post("log|ink setup failed: " + e); }
  }
  // 그림의 획들을 쪽 좌표(PDF)의 꺾은선으로 (그림에 붙여 두었다가, 옮기거나 크기·굵기가 바뀌면 다시 만든다)
  function inkGeom(ed) {
    try {
      var w = 1, ob = null;
      try { w = +ed._drawingOptions["stroke-width"] || 1; } catch (e) {}
      // 끄는 동안에는 편집기의 자리(x, y)만 바뀌고 선의 좌표는 놓을 때 바뀐다 → 선과 같은 때에 바뀌는 윤곽의 상자도 열쇠에 넣는다
      // (자리만 보면, 끄는 중에 잰 옛 선이 놓은 뒤의 자리 열쇠로 남아 옮긴 그림이 옛 자리에서 잡힌다)
      try { ob = ed._drawOutlines.box; } catch (e) {}
      var key = [ed.x, ed.y, ed.width, ed.height, ed.rotation, ed.pageIndex, w].join(",") + "|" + (ob ? Array.prototype.join.call(ob, ",") : "");
      var g = ed.__pkGeom;
      if (g && g.key === key) return g;
      var lines = ed.serializeDraw(true).lines, polys = [], box = [Infinity, Infinity, -Infinity, -Infinity];
      for (var i = 0; i < lines.length; i++) {
        // 한 획: [ㆍ,ㆍ,ㆍ,ㆍ, 첫 점] 뒤에 마디마다 [조절점 둘, 끝점]. 조절점이 비어 있으면(NaN) 곧은 마디다
        var L = lines[i], n = L.length, q = [], px = L[4], py = L[5];
        if (n < 6 || px !== px || py !== py) continue;
        q.push(px, py);
        for (var j = 6; j + 5 < n; j += 6) {
          var x = L[j + 4], y = L[j + 5];
          if (x !== x || y !== y) continue;
          if (L[j] === L[j] && L[j + 2] === L[j + 2]) {
            for (var k = 1; k < 8; k++) {          // 굽은 마디는 여덟 토막으로 편다
              var t = k / 8, u = 1 - t, c0 = u * u * u, c1 = 3 * u * u * t, c2 = 3 * u * t * t, c3 = t * t * t;
              q.push(c0 * px + c1 * L[j] + c2 * L[j + 2] + c3 * x, c0 * py + c1 * L[j + 1] + c2 * L[j + 3] + c3 * y);
            }
          }
          q.push(x, y);
          px = x; py = y;
        }
        for (var m = 0; m < q.length; m += 2) {
          if (q[m] < box[0]) box[0] = q[m];
          if (q[m] > box[2]) box[2] = q[m];
          if (q[m + 1] < box[1]) box[1] = q[m + 1];
          if (q[m + 1] > box[3]) box[3] = q[m + 1];
        }
        polys.push(q);
      }
      g = { key: key, polys: polys, box: box, half: w / 2 };
      ed.__pkGeom = g;
      return g;
    } catch (e) { return null; }
  }
  // 점 (px, py) 에서 그림의 선(가운데 줄)까지의 거리. max 보다 멀리 떨어진 것이 뻔하면 재지 않는다
  function inkDist(g, px, py, max) {
    var b = g.box;
    if (px < b[0] - max || px > b[2] + max || py < b[1] - max || py > b[3] + max) return Infinity;
    var best = Infinity;
    for (var i = 0; i < g.polys.length; i++) {
      var q = g.polys[i], n = q.length, d;
      if (n === 2) { d = Math.hypot(px - q[0], py - q[1]); if (d < best) best = d; continue; }     // 점 하나
      for (var j = 0; j + 3 < n; j += 2) {
        var ax = q[j], ay = q[j + 1], dx = q[j + 2] - ax, dy = q[j + 3] - ay, len = dx * dx + dy * dy;
        var t = len > 0 ? ((px - ax) * dx + (py - ay) * dy) / len : 0;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
        if (d < best) best = d;
      }
    }
    return best;
  }
  // 창 좌표 ↔ 쪽 좌표(PDF) 를 잇는 틀.
  // 쪽의 상자는 화면 픽셀에 맞추느라 계산한 크기(viewport)보다 몇 px 작게 놓이고(화면 배율 175% 에서 4 px 까지), 그린 선은 그 실제 상자에 비례해 놓인다.
  // 그래서 상자 안에서의 비율로 따져야 선이 보이는 자리와 맞는다 (계산한 크기로 따지면 쪽의 오른쪽·아래쪽으로 갈수록 몇 px 씩 어긋난다)
  function inkFrame(c) {
    try {
      var vp = c.pv.viewport, r = c.layer && c.layer.div ? c.layer.div.getBoundingClientRect() : null;
      if (!r || !(r.width > 0 && r.height > 0)) {
        var cw = c.pv.div.querySelector(".canvasWrapper");
        r = cw ? cw.getBoundingClientRect() : null;
      }
      if (!r || !(r.width > 0 && r.height > 0) || !(vp.width > 0 && vp.height > 0)) return null;
      var a = vp.convertToViewportPoint(0, 0), b = vp.convertToViewportPoint(1, 0), sx = vp.width / r.width, sy = vp.height / r.height;
      return { vp: vp, left: r.left, top: r.top, sx: sx, sy: sy,
        unit: (Math.hypot(b[0] - a[0], b[1] - a[1]) || 1) * 2 / (sx + sy) };      // 쪽 좌표 1 이 화면에서 몇 px 인가
    } catch (e) { return null; }
  }
  function inkToPdf(f, x, y) { return f.vp.convertToPdfPoint((x - f.left) * f.sx, (y - f.top) * f.sy); }
  function inkToClient(f, px, py) { var v = f.vp.convertToViewportPoint(px, py); return [f.left + v[0] / f.sx, f.top + v[1] / f.sy]; }
  // 창 좌표 (x, y) 에 선이 지나가는 그림: selected 가 참이면 고른 것들에서, 거짓이면 고르지 않은 것들에서 찾는다.
  // 여럿이면 선에 가장 가까운 것, 같으면 나중에 그린 것
  function inkHit(c, x, y, selected) {
    var pv = c.pv, f = inkFrame(c);
    if (!f) return null;
    var p = inkToPdf(f, x, y), tol = INK_TOL / f.unit, best = null, bestD = Infinity;
    for (var it = c.ui.getEditors(pv.id - 1), s = it.next(); !s.done; s = it.next()) {
      var ed = s.value;
      if (!isInkEditor(ed) || !!ed.isSelected !== selected || !ed.div || !ed.isAttachedToDOM || ed.div.classList.contains("hidden")) continue;
      var g = inkGeom(ed);
      if (!g) continue;
      var d = inkDist(g, p[0], p[1], g.half + tol) - g.half;
      if (d <= tol && d <= bestD) { best = ed; bestD = d; }
    }
    return best;
  }
  // 누른(또는 마우스가 올라간) 곳이 그림을 고를 수 있는 자리인가.
  // 그렇다면 { ui, pv, layer, ink(그리기 도구인가), inSel(고른 그림의 네모 안인가) }, 아니면 null (PDF.js 가 하던 대로 둔다)
  function inkWhere(t) {
    try {
      var ui = inkUi();
      if (!ui || !t || !t.closest) return null;
      var pg = t.closest("#viewer .page");
      if (!pg) return null;
      var n = parseInt(pg.getAttribute("data-page-number"), 10);
      var pv = n > 0 ? app.pdfViewer.getPageView(n - 1) : null, layer = pv ? ui.getLayer(n - 1) : null;
      if (!pv || !pv.viewport || !pv.div || !layer || !layer.div || !layer.div.matches(INK_MODES)) return null;
      var c = { ui: ui, pv: pv, layer: layer, ink: layer.div.classList.contains("inkEditing"), inSel: false };
      if (t === layer.div) return c;
      if (layer.div.contains(t)) {
        // 편집 층 안의 다른 것: 고른 그림의 네모 안(크기 손잡이·도구 줄은 빼고)만 본다. 글상자·그림 도장 같은 다른 편집기는 그대로 둔다
        var sel = t.closest(".selectedEditor");
        if (!sel || !sel.classList.contains("inkEditor") || t.closest(".resizer,.editToolbar,button,input,select,textarea")) return null;
        c.inSel = true;
        return c;
      }
      // 형광펜 도구에서는 편집 층이 마우스를 받지 않아, 그 밑의 글자 층이나 쪽 그림을 누른 것으로 온다
      if (!layer.div.classList.contains("disabled") || t.closest("button,input,select,textarea,.editToolbar")) return null;
      return c;
    } catch (e) { return null; }
  }
  function inkSelected() {    // 지금 고른 편집기들
    var out = [], ui = inkUi();
    try {
      var divs = document.querySelectorAll("#viewer .annotationEditorLayer .selectedEditor");
      for (var i = 0; i < divs.length; i++) { var ed = ui.getEditor(divs[i].id); if (ed) out.push(ed); }
    } catch (e) {}
    return out;
  }
  function inkHotSet(ed, layer) {
    var old = inkHot;
    if ((old ? old.ed : null) === (ed || null)) return;
    if (old) {
      try { old.ed.div.classList.remove("pkInkHot"); } catch (e) {}
      try { old.layer.div.classList.remove("pkInkOver"); } catch (e) {}
    }
    inkHot = ed ? { ed: ed, layer: layer } : null;
    if (ed) {
      try { ed.div.classList.add("pkInkHot"); } catch (e) {}
      try { layer.div.classList.add("pkInkOver"); } catch (e) {}
    }
  }
  // 마우스가 선 위에 있으면 그 그림에 테두리를 보인다 (누르면 이것이 골라진다는 표시). 한 화면에 한 번만 잰다
  var inkHoverAt = null, inkHoverBusy = false;
  function inkHoverAsk(x, y) {
    inkHoverAt = typeof x === "number" ? { x: x, y: y } : null;
    if (inkHoverBusy) return;
    inkHoverBusy = true;
    requestAnimationFrame(function () {
      inkHoverBusy = false;
      var h = inkHoverAt, hot = null, c = null;
      try {
        if (h && app && !placing && !editMode && !inkPend) {
          c = inkWhere(document.elementFromPoint(h.x, h.y));
          if (c && !(c.inSel && inkHit(c, h.x, h.y, true))) hot = inkHit(c, h.x, h.y, false);
        }
      } catch (e) {}
      inkHotSet(hot, c && c.layer);
    });
  }
  // 초점을 그림에 준다 (화살표 글쇠로 옮기고 Delete 로 지울 수 있게).
  // PDF.js 는 누르지 않았는데 초점이 오면 "글쇠로 옮겨 왔다 → 이것만 고른다"로 읽으므로, 그 처리는 잠깐 막는다 (여럿을 골라 둔 것이 풀리지 않게)
  function inkFocus(ed) {
    try {
      var keep = ed._focusEventsAllowed;
      ed._focusEventsAllowed = false;
      try { ed.div.focus({ preventScroll: true }); } finally { ed._focusEventsAllowed = keep; }
    } catch (e) {}
  }
  function inkPick(p) {       // 선을 눌렀다 뗐다: 그 그림을 고른다
    var ed = p.ed;
    if (!inkAlive(ed)) return;
    if (p.mods) p.layer.toggleSelected(ed); else p.layer.setSelected(ed);
    if (ed.isSelected) inkFocus(ed);
    else { try { p.layer.div.focus({ preventScroll: true }); } catch (e) {} }
  }
  function inkClear(p) {      // 고른 채 빈 곳을 눌렀다 뗐다: 고른 것을 푼다 (Ctrl·Shift 를 누른 채면 그대로 둔다)
    if (!p.mods) p.ui.unselectAll();
    try { p.layer.div.focus({ preventScroll: true }); } catch (e) {}
  }
  // 고른 그림의 네모 안에서 다른 그림의 선을 눌렀다 뗐다. PDF.js 는 이 누름을 "고른 그림을 눌렀다"로 이미 처리했다
  // (그냥 누름 → 그 그림만 고른다, Ctrl·Shift → 그 그림을 뺀다) → 누른 선의 그림으로 바로잡는다
  function inkSwitch(p) {
    var ed = p.ed;
    if (!inkAlive(ed)) return;
    if (p.mods) {
      p.sel.forEach(function (s) { if (inkAlive(s) && !s.isSelected) p.layer.toggleSelected(s); });
      if (!ed.isSelected) p.layer.toggleSelected(ed);
    } else {
      p.layer.setSelected(ed);
    }
    inkFocus(ed);
  }
  window.addEventListener("pointerdown", function (e) {
    inkPend = null;
    inkDown = true;
    if (e.button !== 0 || e.isPrimary === false || placing || editMode || !app) return;     // (둘째 손가락은 PDF.js 에 맡긴다: 두 손가락 확대)
    var c = inkWhere(e.target);
    if (!c) return;
    inkHotSet(null);
    var hit = null, kind = "";
    if (c.inSel) {
      // 끌면 고른 그림이 옮겨진다 (PDF.js 에 맡긴다). 고른 그림의 선이 아닌 다른 그림의 선을 눌렀다 떼면 그쪽을 고른다
      if (!inkHit(c, e.clientX, e.clientY, true)) hit = inkHit(c, e.clientX, e.clientY, false);
      if (hit) kind = "switch";
    } else {
      hit = inkHit(c, e.clientX, e.clientY, false);
      if (hit) kind = "pick";
      // (고른 것이 화면에 있을 때만: 멀리 굴려 와서 그 쪽이 버려졌으면 고른 것이 보이지 않으니, 누름은 평소대로 그리는 데 쓴다)
      else if (c.ink && inkSelected().length) kind = "clear";
    }
    if (!kind) return;        // 그릴 자리다 (또는 다른 도구의 빈 곳): PDF.js 가 하던 대로
    inkPend = {
      kind: kind, ui: c.ui, layer: c.layer, ink: c.ink, ed: hit, mods: !!(e.ctrlKey || e.shiftKey || e.metaKey),
      id: e.pointerId, type: e.pointerType, x: e.clientX, y: e.clientY, moved: false, sel: kind === "switch" ? inkSelected() : null,
      // 끌기로 판명되면 이 누름으로 획을 시작한다 (PDF.js 가 누름에서 읽는 값들)
      down: { target: c.layer.div, offsetX: e.offsetX, offsetY: e.offsetY, clientX: e.clientX, clientY: e.clientY, pointerId: e.pointerId,
        pointerType: e.pointerType, button: 0, buttons: 1, isPrimary: e.isPrimary, timeStamp: e.timeStamp,
        preventDefault: function () {}, stopPropagation: function () {} }
    };
    if (kind === "switch") return;
    // 이 누름은 여기서 맡는다: 편집 층이 바로 획을 시작하지(글상자를 만들지) 않게, 글자가 선택되지 않게
    e.preventDefault(); e.stopPropagation();
  }, true);
  window.addEventListener("pointermove", function (e) {
    inkInside = true;
    inkDown = !!e.buttons;
    var p = inkPend;
    if (!p) { if (e.buttons) inkHoverAsk(); else inkHoverAsk(e.clientX, e.clientY); return; }
    if (e.pointerId !== p.id) return;
    if (e.pointerType === "mouse" && !(e.buttons & 1)) { inkPend = null; return; }     // 단추를 뗀 것을 놓쳤다 (창 밖에서 뗐다)
    if (Math.hypot(e.clientX - p.x, e.clientY - p.y) <= INK_SLOP) return;
    p.moved = true;
    if (!p.ink || p.kind === "switch") return;
    // 그리기 도구에서 끌기 시작했다: 눌렀던 자리에서 새 획을 긋는다 (고른 것은 PDF.js 가 풀어 준다)
    inkPend = null;
    try { if (p.layer.div) p.layer.startDrawingSession(p.down); } catch (x) { post("log|ink: could not start the stroke: " + x); }
    // 이 움직임이 편집 층이 아닌 것(고른 그림의 네모, 글상자…) 위에서 일어났으면 PDF.js 의 획 긋기에는 넘기지 않는다:
    // 거기서는 마우스 자리를 그 요소 기준으로 읽어, 획에 엉뚱한 점이 하나 끼어든다 (다음 움직임부터는 편집 층이 직접 받는다)
    if (e.target !== p.layer.div) e.stopPropagation();
  }, true);
  window.addEventListener("pointerup", function (e) {
    inkDown = false;
    var p = inkPend;
    if (!p || e.pointerId !== p.id) return;
    inkPend = null;
    if (p.kind === "switch") {
      if (!p.moved) setTimeout(function () { try { inkSwitch(p); } catch (x) { post("log|ink switch failed: " + x); } }, 0);   // PDF.js 가 제 처리를 마친 뒤에
      return;
    }
    e.stopPropagation();
    try {
      if (p.kind === "clear") { if (!p.moved) inkClear(p); }
      else if (!p.moved || !p.ink) inkPick(p);      // (다른 도구에서는 PDF.js 처럼 조금 끌었다 떼어도 고른다)
    } catch (x) { post("log|ink pick failed: " + x); }
    inkHoverAsk(e.clientX, e.clientY);
  }, true);
  window.addEventListener("pointercancel", function () { inkPend = null; inkDown = false; }, true);
  window.addEventListener("blur", function () { inkPend = null; inkDown = false; inkInside = false; inkHoverAsk(); });
  window.addEventListener("mouseout", function (e) { if (!e.relatedTarget) { inkInside = false; inkHoverAsk(); } }, true);
  document.addEventListener("scroll", function () {       // 굴려서 쪽이 움직이면 마우스 아래가 달라진다 (누른 채 끄는 중에는 재지 않는다)
    if (inkInside && lastPointer && !inkDown) inkHoverAsk(lastPointer.x, lastPointer.y);
  }, true);
  function inkReset() { inkPend = null; inkHoverAsk(); }
  // PDF.js 는 보는 방향을 돌린 뒤에 그림을 엉뚱한 자리나 모양으로 그릴 때가 있다 (편집기의 네모는 제자리에 있어, 보이는 선과 잡히는 자리가 어긋난다):
  //   1) 방향을 돌리면서 배율도 바뀔 때(배율이 자동·쪽 맞춤일 때): 그림을 돌려 놓은 직후에, 배율 처리가 아직 예전 방향을 보고 그림의 자리를 다시 정한다
  //   2) 화면에서 멀어져 버려졌던 쪽이 방향이 바뀐 뒤 다시 그려질 때: 그림을 예전 방향으로 돌린 모양 그대로 다시 만든다
  // 그래서 방향이 바뀐 뒤와 쪽의 편집 층이 다시 그려진 뒤에, 그림에게 지금 방향으로 한 번 더 맞추게 한다 (몇 번을 해도 결과는 같다).
  // pageNumber 가 0 이면 화면에 있는 모든 쪽
  function inkRotateFix(pageNumber) {
    try {
      var ui = inkUi();
      if (!ui) return;
      var divs = document.querySelectorAll("#viewer .page" + (pageNumber ? "[data-page-number='" + pageNumber + "']" : "") + " .annotationEditorLayer .inkEditor");
      for (var i = 0; i < divs.length; i++) {
        var ed = ui.getEditor(divs[i].id);
        if (isInkEditor(ed) && ed.parent && typeof ed.rotate === "function") ed.rotate();
      }
    } catch (e) { post("log|ink: could not realign the drawings: " + e); }
  }
  // 시험이 쓰는 창구: 그 쪽의 그림들 (획 수, 골랐는지, 선 위의 한 점과 네모의 한가운데를 창 좌표로)
  window.__pkInk = {
    hooked: function () { return inkHooked; },
    pend: function () { return inkPend ? inkPend.kind : ""; },
    hot: function () { return inkHot ? inkHot.ed.id : ""; },
    at: function (pageNumber, x, y) {       // 창 좌표 (x, y) 에 선이 지나가는 그림 (없으면 빈 글)
      var ui = inkUi(), c = { ui: ui, pv: app.pdfViewer.getPageView(pageNumber - 1), layer: ui.getLayer(pageNumber - 1) }, h = inkHit(c, x, y, false) || inkHit(c, x, y, true);
      return h ? h.id : "";
    },
    list: function (pageNumber) {
      var out = [], ui = inkUi(), pv = app.pdfViewer.getPageView(pageNumber - 1), f = inkFrame({ pv: pv, layer: ui.getLayer(pageNumber - 1) });
      for (var it = ui.getEditors(pageNumber - 1), s = it.next(); !s.done; s = it.next()) {
        var ed = s.value;
        if (!isInkEditor(ed) || !ed.div) continue;
        var g = inkGeom(ed), q = g && g.polys[0], b = ed.div.getBoundingClientRect(), on = null, geo = null, svg = null;
        if (q && f) {
          var m = (q.length >> 2) << 1, v = inkToClient(f, q[m], q[m + 1]);
          on = [Math.round(v[0]), Math.round(v[1])];
          // 여기서 잰 선의 범위(geo)와 화면에 실제로 그려진 선의 범위(svg): 둘이 맞아야 선을 누른 것을 바르게 안다
          geo = [Infinity, Infinity, -Infinity, -Infinity];
          for (var i = 0; i < g.polys.length; i++) for (var j = 0; j < g.polys[i].length; j += 2) {
            var w = inkToClient(f, g.polys[i][j], g.polys[i][j + 1]);
            geo[0] = Math.min(geo[0], w[0]); geo[1] = Math.min(geo[1], w[1]); geo[2] = Math.max(geo[2], w[0]); geo[3] = Math.max(geo[3], w[1]);
          }
          try {
            var u = document.getElementById("path_" + ed._drawId).ownerSVGElement.querySelector("use").getBoundingClientRect();
            svg = [u.left, u.top, u.right, u.bottom];
          } catch (e) {}
        }
        out.push({ id: ed.id, strokes: g ? g.polys.length : -1, selected: !!ed.isSelected, saved: !!ed.annotationElementId, on: on, geo: geo, svg: svg,
          mid: [Math.round(b.left + b.width / 2), Math.round(b.top + b.height / 2)], box: [Math.round(b.left), Math.round(b.top), Math.round(b.right), Math.round(b.bottom)] });
      }
      return out;
    }
  };

  // ── 고른 주석을 화살표 글쇠로 옮길 때 쪽이 넘어가지 않게 ─────────────────────────────────
  // PDF.js 는 화살표 글쇠를 두 군데서 받는다. 뷰어는 쪽을 넘기고(가로 굴림 막대가 없을 때의 ←→, 쪽 맞춤일 때의 ↑↓, Ctrl+↑↓ 는 첫 쪽·끝 쪽),
  // 편집기 관리자는 고른 주석(그림·글상자·서명…)을 조금 옮긴 뒤 그것이 보이게 화면을 굴린다.
  // 그래서 그림을 골라 → 를 누르면 화면이 다음 쪽으로 갔다가, 옮겨진 그림을 창 맨 위에 붙여 놓고 돌아온다.
  // 주석이 옮겨질 상황이면(편집기 관리자가 따지는 조건 그대로) 그 글쇠는 편집기 관리자에게만 준다.
  // (이 듣개는 PDF.js 의 것들보다 먼저 걸려서 창 단계에서 먼저 불린다. 크기 손잡이처럼 글쇠를 직접 받는 것들은 그보다 앞서 이미 받아 갔다)
  window.addEventListener("keydown", function (e) {
    try {
      if (!app || e.altKey || e.shiftKey || e.metaKey || !/^Arrow(Left|Right|Up|Down)$/.test(e.key)) return;
      var ui = inkUi(), a = document.activeElement;
      if (!ui || ui.getMode() === 0 || ui.isEditorHandlingKeyboard || !ui.hasSomethingToControl()) return;       // (0 = 편집 도구를 쓰지 않는 중)
      if (!a || a.tagName === "BUTTON" || !app.pdfViewer.container.contains(a)) return;
      e.stopImmediatePropagation();
      try { if (app.editorUndoBar && app.editorUndoBar.isOpen) app.editorUndoBar.hide(); } catch (x) {}        // (뷰어가 글쇠마다 하던 일)
      ui.keydown(e);
    } catch (x) { post("log|arrow keys: " + x); }
  });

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
  // 저장하는 중에는 쪽 관리자의 "파일 추가"로 합치기를 시작하지 않는다 (합치기는 문서를 새로 여는 일이라 도는 저장과 섞이면 안 된다.
  // 뒤에서도 받지 않지만, PDF.js 가 '파일을 기다리는 중'으로 들어가기 전에 여기서 막는다)
  function mergeRefused(e) {
    if (!saveActive()) return false;
    e.preventDefault(); e.stopImmediatePropagation();
    toast("저장하는 중입니다. 끝난 뒤에 다시 해 주세요", true);
    return true;
  }
  window.addEventListener("click", function (e) {
    var t = e.target;
    if (t && t.closest && t.closest("#viewsManagerAddFileButton")) mergeRefused(e);
  }, true);
  window.addEventListener("change", function (e) {
    var t = e.target;
    if (t && t.id === "viewsManagerAddFilePicker" && mergeRefused(e)) { try { t.value = ""; } catch (x) {} }
  }, true);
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
    raster: "서명을 넣어 저장한 쪽은 쪽 전체가 그림이라 고칠 수 없습니다",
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
      var opts = apiOptions() || {};           // (뷰어가 문서를 열 때와 같은 설정으로: sigOpen 의 설명 참고)
      opts.data = data.slice(0);               // 사본을 넘긴다 (넘긴 버퍼는 작업자 쪽으로 옮겨 가 못 쓰게 된다)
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
      var docThen = a.pdfDocument;        // (파일에 쓰는 사이에 문서가 바뀌면, 아래에서 적어 둔 것을 새 문서의 것으로 삼지 않는다)
      // 이 데이터를 만든 저장 처리가 저장소에서 읽어 간 것 (저장 처리를 거친 데이터일 때만. 그 저장 처리가 끝난 바로 지금이므로 readKeys 가 그것이다)
      var readNow = viaWorker ? readKeys : null;
      if (!viaWorker) readKeys = null;
      // PDF.js는 저장 처리가 실패하면 같은 save() 안에서 원본을 내려받는 쪽으로 넘어온다 (그동안 _saveInProgress 가 켜져 있다)
      var failed = saveFailed && !!a._saveInProgress;
      saveAsNext = false;
      exportNext = false;
      rotateSaveNext = false;
      structSaveNext = false;
      workerSaved = false;
      saveFailed = false;
      if ((failed && !isExport) || editBusy || editReopening || !data) readKeys = null;   // (아래에서 그만둔다: 파일에 쓰지 않는다)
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
          // 박아 넣은 결과를 함께 보낸다: 주석으로 남은 것이 있거나 서명을 보호하지 못했으면 호스트가 창으로 알린다 (저장하고 닫는 중이어도 닫기 전에).
          // retry: 이 문서를 다시 저장하면 박아 넣기를 다시 해 볼 수 있다 (저장한 뒤에 다시 불러오지 않는 평소 저장)
          var q = query;
          if (ready.info) {
            q += (q ? "&" : "?") + "pk=" + encodeURIComponent(encodeInfo(addInfo(ready.info, null)));
            if (viaWorker && !isExport && !wasRotate && !wasStruct) q += "&retry=1";
          }
          return postSave(ready.data, name, q).then(function (res) {
            if (res.ok) {
              if (!isExport) {
                if (a.pdfDocument === docThen) markSaved(readNow);
                else { dirty = null; recomputeDirty(); }   // (쓰는 사이에 문서가 바뀌었다: 새 문서의 표시는 건드리지 않고, 호스트가 '수정 없음'으로 돌려 둔 것만 지금 상태로 다시 알린다)
              }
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
        .then(function () {
          savePosting--;
          if (readNow && readKeys === readNow) readKeys = null;   // (파일에 쓰지 못했거나 내보내기였다: 적어 둔 것은 쓸모가 없다)
        });
    };

    // 저장과 글자 고치기가 서로 끼어들지 않게 한다: 저장을 시작하기 전에 열려 있는 입력 상자를 적용하고, 고치는 중이면 끝나기를 기다린다.
    // (도구 줄의 저장 단추는 PDF.js가 처음에 묶어 둔 downloadOrSave 를 부르지만, 그 안에서 아래 함수들을 this 로 부르므로 여기를 거친다)
    ["downloadOrSave", "save", "download", "onSavePages"].forEach(function (name) {
      var orig = a[name];
      if (typeof orig !== "function") return;
      a[name] = function () {
        var self = this, args = arguments;
        // 같은 저장의 안쪽에서 불린 것인지: 감싼 함수가 원래 함수를 부르는 바로 그 자리에서 불렸거나(downloadOrSave → save·download·onSavePages),
        // 저장 처리가 실패해 PDF.js 가 원본을 내려받는 쪽으로 넘어온 것(save → download)이다
        var inner = chainSync > 0 || (name === "download" && saveFailed && !!a._saveInProgress);
        // 밖에서 새로 시작하는 저장: 다른 저장이 돌고 있으면(만든 데이터를 파일에 쓰는 중이어도) 시작하지 않는다.
        // PDF.js 는 저장 처리가 도는 동안만 새 저장을 막고 파일에 쓰는 동안은 막지 않는다. 그 사이에 Ctrl+S 를 한 번 더 누르면 두 저장이 겹쳐,
        // "수정됨" 표시와 다음 데이터에 쓸 표시(다른 이름으로·내보내기)가 서로의 것으로 쓰인다.
        // 쪽에서 시킨 저장(Ctrl+S·도구 줄)은 호스트에 알리지 않는다: 호스트가 기다리는 것이 있다면 도는 저장의 결과다.
        // 프로그램이 시킨 저장은 saveBlocked 가 먼저 거르지만, 입력 상자를 적용하느라 기다리는 사이에 다른 일(고른 쪽 내보내기)이 시작되면
        // 여기서 걸린다 → 호스트는 이 저장이 끝나기를 기다리고 있을 수 있으므로(저장하고 닫기) 하지 않았다고 알린다
        var fromHost = hostAsked;
        hostAsked = false;
        var busy = function () {
          if (inner || !saveActive()) return false;
          toast("저장하는 중입니다. 끝난 뒤에 다시 해 주세요", true);
          if (fromHost) post("savefailed|" + (a._docFilename || ""));
          return true;
        };
        if (busy()) return Promise.resolve(undefined);
        var settle = editSettle();
        // (자체 시험: 저장을 시작하기 전에 잠깐 붙든다 — 열려 있는 입력 상자를 적용하느라 기다리는 사이를 흉내 낸다)
        var hold = sigTest().beforeSave;
        if (typeof hold === "function") settle = settle.then(function (ok) { return Promise.resolve(hold()).then(function () { return ok; }); });
        return settle.then(function (ok) {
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
          if (busy()) return undefined;                           // (입력 상자를 적용하는 사이에 다른 저장이 시작됐다)
          if (name === "onSavePages") structSaveNext = true;      // 쪽을 지우거나 옮긴 것을 저장하는 길
          saveDepth++;
          var p;
          chainSync++;
          try { p = orig.apply(self, args); }
          catch (e) { p = Promise.reject(e); }
          finally { chainSync--; }
          return Promise.resolve(p).then(function (v) { saveDepth--; return v; }, function (e) { saveDepth--; throw e; });
        });
      };
    });

    // 페이지 관리자의 "선택한 페이지 내보내기"는 현재 파일을 덮어쓰면 안 되므로 표시해 둔다
    // (PDF.js 의 듣개가 먼저 불려 쪽을 뽑기 시작한다. 그것을 받지 않았으면(저장하는 중) 표시도 세우지 않는다: 세워 두면 도는 저장의 데이터가 내보내기로 쓰인다)
    a.eventBus.on("saveextractedpages", function () { if (!extractRefused) exportNext = true; });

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
      st.onSetModified = function () {
        try { os.apply(this, arguments); } catch (e) {}
        annDirty = true;
        if (saveActive()) annLate = true;     // 저장이 도는 중에 바뀌었다 (저장이 주석을 읽어 가기 전이면 그때 다시 내린다)
        recomputeDirty();
      };
      st.onResetModified = function () {
        try { if (orr) orr.apply(this, arguments); } catch (e) {}
        // PDF.js 는 저장 처리가 한 번 끝날 때마다 "수정 없음"으로 돌린다. 그때는 아직 파일에 쓰기 전이고, 서명한 쪽을 그림으로
        // 바꾸는 저장은 저장 처리를 두 번 넘게 돌린다 → 저장 처리가 도는 동안의 것은 받지 않는다 (파일에 쓴 뒤 markSaved 가 내린다)
        if (saveRunning > 0) return;
        // 저장이 아닌데 "수정 없음"으로 돌아오는 것은 세 가지다:
        //   ① 문서를 닫는 중이다 → 내린다
        //   ② 인쇄가 끝났다 (PDF.js 가 그렇게 한다) → 저장하지 않은 서명·주석은 그대로 있으므로 "수정됨"을 내리지 않는다
        //   ③ 넣은 것을 모두 지워(되돌려) 저장소가 비었다 → 파일에 쓴 것이 없으면 저장할 것이 없다 (annEmptied)
        var left = 0, closing = false;
        try { left = st.size | 0; } catch (e) {}
        try { closing = !!(doc._transport && doc._transport.destroyed); } catch (e) {}
        if (closing) { annDirty = false; annLate = false; recomputeDirty(); return; }
        if (left > 0) return;
        annEmptied();
      };
      // 저장소에서 하나가 빠질 때: 파일에 쓴 것이면 화면이 파일과 달라졌다(annRemoved).
      // 그리고 PDF.js 는 저장소가 비면 "수정 없음"으로 돌리지만, 이미 "수정 없음"인 동안에는(인쇄가 끝난 뒤, 저장한 뒤가 그렇다)
      // 알리지 않는다 → 비었으면 여기서도 위의 ③과 똑같이 한다
      var origRemove = st.remove;
      if (typeof origRemove === "function") {
        st.remove = function (key) {
          var had = false;
          try { had = st.has(key); } catch (e) {}
          var r = origRemove.apply(this, arguments);
          try {
            if (a.pdfDocument === doc) {         // (닫힌 문서의 저장소에서 오는 것은 지금 문서와 상관없다)
              if (had) annRemoved(key);
              if (saveRunning === 0 && (st.size | 0) === 0) annEmptied();
            }
          } catch (e) {}
          return r;
        };
      }
      // 저장 처리가 읽어 갈 때 저장소에 있던 것을 모두 적어 둔다: 저장 처리에 넘어가는 것(s.map 에 든 것 → 파일에 쓰인다)과,
      // 손대지 않아 넘어가지 않는 원래 주석의 편집기까지 (readCapture 는 저장 처리가 읽는 그 순간에만 켜진다)
      try {
        var sd = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(st), "serializable");
        if (sd && typeof sd.get === "function") {
          Object.defineProperty(st, "serializable", {
            configurable: true,
            get: function () {
              var s = sd.get.call(this);
              if (readCapture && readKeys && a.pdfDocument === doc) {
                try {
                  var map = s && s.map, it = st[Symbol.iterator]();
                  for (var en = it.next(); !en.done; en = it.next()) {
                    readKeys[en.value[0]] = annSeen(en.value[1], !!(map && map.has(en.value[0])));
                  }
                } catch (e) {}
              }
              return s;
            }
          });
        }
      } catch (e) {}
      return true;
    }
    ["documentloaded", "pagesinit", "pagesloaded", "annotationeditoruimanager"].forEach(function (ev) {
      a.eventBus.on(ev, function () { wrapStorage(); });
    });
    // 합치기: 지금 저장소에 있는 서명·그림은 합친 문서에 주석으로 들어간다 → 자리를 기억해 두었다가 저장할 때 박아 넣는다
    a.eventBus.on("saveandload", function () {
      if (extractRefused) {
        // 받지 않은 합치기(저장하는 중이었다): 쪽 관리 줄이 '파일을 기다리는 중'으로 남지 않게, 그 줄의 닫기 단추가 하는 일을 시킨다
        try { var wc = document.getElementById("viewsManagerStatusWaitingCloseButton"); if (wc) wc.click(); } catch (e) {}
        return;
      }
      carryNext = carriedRects.concat(pendingStampRects());
    });
    a.eventBus.on("documentloaded", function () {
      carriedRects = carryNext || [];
      carryNext = null;
      setFlattenDefault();
      annDirty = false;
      annLate = false;
      savedKeys = Object.create(null);
      savedCount = 0;
      savedSeen = 0;
      readKeys = null;
      savedStruct = "";
      recomputeDirty(); // 합치기 뒤 다시 불러온 문서는 _mergedDocumentNeedsSaving 때문에 수정 상태가 된다
      var tries = 0;
      (function retry() { if (!wrapStorage() && tries++ < 40) setTimeout(retry, 250); })();
    });
    // 파일에 쓴 서명·주석을 옮기거나 크기를 바꾼 것, 원래 있던 주석을 지우거나 고친 것은 PDF.js 가 알려 주지 않는다 → 마우스 단추나 글쇠를 뗄 때마다 살핀다
    // (저장할 때 저장소에 있던 것이 있거나 저장이 도는 동안에만 일을 한다. 조금 뒤에 한 번 더 보는 것은, 누른 것이 한 박자 늦게 반영되는 경우를 위해서다.
    //  pointercancel: 손가락으로 끌다 끝난 경우. change: 색 고르는 창처럼 쪽 밖에서 고른 값이 들어온 경우)
    var movedSoon = 0, movedLater = 0;
    ["pointerup", "pointercancel", "keyup", "click", "change"].forEach(function (ev) {
      window.addEventListener(ev, function () {
        if (!savedSeen && !saveActive()) return;
        if (!movedSoon) movedSoon = setTimeout(function () { movedSoon = 0; annMovedCheck(); }, 0);
        clearTimeout(movedLater);
        movedLater = setTimeout(function () { movedLater = 0; annMovedCheck(); }, 300);
      }, true);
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
    // 그리기: 획마다 따로 된 그림으로 (도구를 바꾸거나 문서·쪽 구성이 바뀌면 기다리던 누름과 테두리 표시는 거둔다)
    inkSetup();
    ["annotationeditormodechanged", "pagesedited", "pagesdestroy", "documentloaded"].forEach(function (ev) { a.eventBus.on(ev, inkReset); });
    a.eventBus.on("rotationchanging", function () { inkReset(); inkRotateFix(0); });
    a.eventBus.on("annotationeditorlayerrendered", function (evt) { if (evt && evt.pageNumber > 0) inkRotateFix(evt.pageNumber); });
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
