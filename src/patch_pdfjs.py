# pdf.js 배포본에 이 프로그램의 패치를 넣는다 (pdf.js 를 새 버전으로 바꾸면 다시 실행).
#   1) 페이지 회전 저장  : SaveDocument 가 pageRotations 를 받아 페이지 사전의 /Rotate 를 바꿔 증분 저장에 포함
#   2) 서명·주석 박아 넣기: SaveDocument 가 pkFlatten 을 받아, 주석의 모양(AP)을 쪽 내용으로 옮기고 주석 목록에서 뺀다
#   3) 글자 고치기·가리고 쓰기: SaveDocument 가 pkEdits 를 받아 쪽 내용을 고쳐 쓴다 (실제 처리는 pk_edit.js, 이 스크립트가 끼워 넣는다)
#   4) 서명한 쪽은 그림으로: 서명 도구의 서명에 표시(/PkSig)를 붙이고, 그 서명을 박는 쪽은 화면 쪽이 그려 보낸 그림
#      (pkFlatten.raster) 한 장으로 바꾼다. 서명의 선 그림은 파일에 쓰지 않고, 원래 바이트에 들어 있던 것은 지운다
#   - build/pdf.worker.mjs : 위 네 가지의 실제 처리
#   - build/pdf.mjs        : saveDocument 메시지에 transport.pageRotations / pkFlatten / pkEdits 를 실어 보냄
# 이전 판(v1: 회전 저장만, v2: + 박아 넣기, v3: + 글자 고치기)으로 패치된 파일은 먼저 원래대로 되돌린 뒤 새 판을 넣는다.
# 실행:  python3 patch_pdfjs.py <pdfjs 폴더>
import sys, os

root = sys.argv[1]
MARK = "PDFVIEWER-PATCH"
V2MARK = MARK + " v2"
V3MARK = MARK + " v3"
VERSION = MARK + " v4"

# ---------------------------------------------------------------------------------------------
# v1 (되돌리기용: 예전에 넣었던 문자열 그대로)
# ---------------------------------------------------------------------------------------------
SAVE_HEAD = (
    'handler.on("SaveDocument", async function ({\n'
    '      isPureXfa,\n'
    '      numPages,\n'
    '      annotationStorage,\n'
    '      supportsPrintToPDF,\n'
    '      filename\n'
    '    }) {'
)
SAVE_AFTER_PROMISES = (
    '      const refs = await Promise.all(promises);\n'
    '      let xfaData = null;\n'
)
MAIN_SAVE = (
    '    return this.messageHandler.sendWithPromise("SaveDocument", {\n'
    '      isPureXfa: !!this._htmlForXfa,\n'
    '      numPages: this._numPages,\n'
    '      annotationStorage: map,\n'
)

V1_WORKER = [
    (
        SAVE_HEAD,
        'handler.on("SaveDocument", async function ({\n'
        '      isPureXfa,\n'
        '      numPages,\n'
        '      annotationStorage,\n'
        '      supportsPrintToPDF,\n'
        '      filename,\n'
        '      pageRotations = null /* ' + MARK + ' */\n'
        '    }) {',
    ),
    (
        SAVE_AFTER_PROMISES,
        '      const refs = await Promise.all(promises);\n'
        '      /* ' + MARK + ': 페이지 회전 저장 - 페이지 사전을 복제해 /Rotate 만 바꿔 증분 저장에 넣는다 */\n'
        '      if (pageRotations && !isPureXfa) {\n'
        '        for (const key of Object.keys(pageRotations)) {\n'
        '          const delta = pageRotations[key] | 0;\n'
        '          if (!delta) continue;\n'
        '          const rotPage = await pdfManager.getPage(parseInt(key, 10));\n'
        '          const rotDict = rotPage.pageDict.clone();\n'
        '          rotDict.set("Rotate", (((rotPage.rotate + delta) % 360) + 360) % 360);\n'
        '          changes.put(rotPage.ref, { data: rotDict });\n'
        '        }\n'
        '      }\n'
        '      let xfaData = null;\n',
    ),
]
V1_MAIN = [
    (
        MAIN_SAVE,
        MAIN_SAVE +
        '      pageRotations: this.pageRotations || null, /* ' + MARK + ' */\n',
    ),
]

# ---------------------------------------------------------------------------------------------
# v2
# ---------------------------------------------------------------------------------------------
REFMAP_OLD = (
    '  putAlias(ref, aliasRef) {\n'
    '    this.#map.set(ref.toString(), this.get(aliasRef));\n'
    '  }\n'
    '  getOrPutComputed(ref, callback) {\n'
)
REFMAP_NEW = (
    '  putAlias(ref, aliasRef) {\n'
    '    this.#map.set(ref.toString(), this.get(aliasRef));\n'
    '  }\n'
    '  delete(ref) { /* ' + MARK + ' */\n'
    '    this.#map.delete(ref.toString());\n'
    '  }\n'
    '  getOrPutComputed(ref, callback) {\n'
)

HELPERS_ANCHOR = 'class WorkerMessageHandler {\n'
HELPERS = r'''/* PDFVIEWER-PATCH v2: 서명·주석 박아 넣기.
   주석의 모양(AP, 폼 XObject)을 쪽의 /Resources /XObject 에 등록하고 쪽 내용 끝에 "그리기" 한 줄을 덧붙인 뒤
   주석 목록(/Annots)에서 뺀다. 그러면 다른 프로그램에서 주석처럼 따로 집어 옮기거나 복사·삭제할 수 없다. */
let pkFlattenLast = null;
function pkFlattenSubtypeOf(value) {
  switch (value?.annotationType) {
    case AnnotationEditorType.STAMP:
    case AnnotationEditorType.SIGNATURE:
      return "Stamp";
    case AnnotationEditorType.INK:
      return "Ink";
    case AnnotationEditorType.HIGHLIGHT:
      return value.quadPoints ? "Highlight" : "Ink";
    case AnnotationEditorType.FREETEXT:
      return "FreeText";
  }
  return null;
}
// 전자서명(또는 인증·사용 권한 서명)이 들어 있는 문서인지. 쪽 내용을 바꾸면 그 서명의 검증이 깨지므로 박아 넣지 않는다.
async function pkHasDigitalSignature(xref, acroForm) {
  try {
    const catalog = xref.trailer?.get("Root");
    const perms = catalog instanceof Dict ? catalog.get("Perms") : null;
    if (perms instanceof Dict && perms.size > 0) {
      return true;
    }
    const fields = acroForm instanceof Dict ? acroForm.get("Fields") : null;
    if (!Array.isArray(fields)) {
      return false;
    }
    const seen = new RefSet();
    const stack = fields.slice();
    for (let guard = 0; stack.length > 0 && guard < 20000; guard++) {
      const item = stack.pop();
      if (item instanceof Ref) {
        if (seen.has(item)) {
          continue;
        }
        seen.put(item);
      }
      const field = await xref.fetchIfRefAsync(item);
      if (!(field instanceof Dict)) {
        continue;
      }
      if (isName(field.get("FT"), "Sig") && field.get("V") instanceof Dict) {
        return true;
      }
      const kids = field.get("Kids");
      if (Array.isArray(kids)) {
        stack.push(...kids);
      }
    }
  } catch (ex) {
    warn(`pkHasDigitalSignature: "${ex}".`);
  }
  return false;
}
// 모양의 테두리 상자(BBox 에 Matrix 를 적용한 것)를 주석의 사각형(Rect)에 맞추는 행렬 (PDF 규격 12.5.5 의 계산)
function pkPlacementMatrix(rect, bbox, m) {
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const [x, y] of [[bbox[0], bbox[1]], [bbox[2], bbox[1]], [bbox[0], bbox[3]], [bbox[2], bbox[3]]]) {
    const tx = m[0] * x + m[2] * y + m[4];
    const ty = m[1] * x + m[3] * y + m[5];
    minX = Math.min(minX, tx);
    maxX = Math.max(maxX, tx);
    minY = Math.min(minY, ty);
    maxY = Math.max(maxY, ty);
  }
  if (minX === maxX || minY === maxY) {
    return [1, 0, 0, 1, rect[0], rect[1]];
  }
  const sx = (rect[2] - rect[0]) / (maxX - minX);
  const sy = (rect[3] - rect[1]) / (maxY - minY);
  return [sx, 0, 0, sy, rect[0] - minX * sx, rect[1] - minY * sy];
}
function pkSameRect(a, b) {
  return Math.abs(a[0] - b[0]) < 0.05 && Math.abs(a[1] - b[1]) < 0.05 && Math.abs(a[2] - b[2]) < 0.05 && Math.abs(a[3] - b[3]) < 0.05;
}
function pkRectsOverlap(a, b) {
  return a[0] < b[2] - 0.1 && b[0] < a[2] - 0.1 && a[1] < b[3] - 0.1 && b[1] < a[3] - 0.1;
}
// 이번 저장에서 새로 만든 주석이거나, 원래 있던 주석의 자리·크기를 바꾼 것인가 (댓글이나 설명만 고친 기존 주석은 아니다)
async function pkIsNewOrMoved(xref, ref, dict) {
  if (!(ref instanceof Ref) || xref.getEntry(ref.num) === null) {
    return true;
  }
  let original = null;
  try {
    original = await xref.fetchAsync(ref);
  } catch {
    return true;
  }
  if (!(original instanceof Dict)) {
    return true;
  }
  const before = lookupNormalRect(original.getArray("Rect"), null);
  const after = lookupNormalRect(dict.getArray("Rect"), null);
  return !before || !after || !pkSameRect(before, after);
}
// 주석 하나를 쪽 내용으로 그릴 수 있으면 { apRef, matrix } 를, 아니면 { reason } 을 돌려준다 (그러면 주석으로 그대로 둔다).
//   hidden: 원래 보이지 않는 주석(세지 않는다) / special: 쪽 내용으로는 같게 그릴 수 없는 표시 방식 /
//   comment: 댓글이 달려 있음(박으면 댓글을 둘 곳이 없다) / noAppearance: 모양 정보가 없거나 온전치 않음
async function pkPlaceAppearance(dict, subtypeName, resolve, pageRotated) {
  const flags = dict.get("F");
  const f = Number.isInteger(flags) ? flags : 0;
  if (f & 0x22) {
    return {
      reason: "hidden"
    }; // 숨김(2), 화면에 보이지 않음(32)
  }
  if (f & 0x08 || f & 0x10 && pageRotated || dict.has("OC")) {
    return {
      reason: "special"
    }; // 확대해도 크기가 그대로인 주석, 돌려 놓은 쪽에서도 바로 서 있는 주석, 레이어에 따라 보였다 안 보였다 하는 주석
  }
  if (subtypeName !== "FreeText") {
    const contents = dict.get("Contents");
    if (typeof contents === "string" && stringToPDFString(contents).trim() !== "") {
      return {
        reason: "comment"
      };
    }
  }
  const ap = dict.get("AP");
  if (!(ap instanceof Dict)) {
    return {
      reason: "noAppearance"
    }; // 뷰어마다 알아서 그리는 주석 (pdf.js 가 저장한 한글 글상자 등)
  }
  let apRef = ap.getRaw("N");
  let stream = await resolve(apRef);
  if (stream instanceof Dict) {
    const state = dict.get("AS");
    if (!(state instanceof Name)) {
      return {
        reason: "noAppearance"
      };
    }
    apRef = stream.getRaw(state.name);
    stream = await resolve(apRef);
  }
  if (!(apRef instanceof Ref) || !(stream instanceof BaseStream) || !(stream.dict instanceof Dict)) {
    return {
      reason: "noAppearance"
    };
  }
  if (!isName(stream.dict.get("Subtype"), "Form")) {
    return {
      reason: "noAppearance"
    };
  }
  if (stream.dict.has("Group")) {
    return {
      reason: "special"
    }; // 투명 그룹으로 된 모양: 주석으로 그릴 때는 그룹을 무시하고 쪽 내용으로 그릴 때는 따르는 뷰어가 있어(pdf.js·poppler) 모습이 달라질 수 있다
  }
  const rect = lookupNormalRect(dict.getArray("Rect"), null);
  const bbox = lookupRect(stream.dict.getArray("BBox"), null);
  if (!rect || !bbox || !(rect[2] > rect[0]) || !(rect[3] > rect[1])) {
    return {
      reason: "noAppearance"
    };
  }
  const matrix = pkPlacementMatrix(rect, bbox, lookupMatrix(stream.dict.getArray("Matrix"), IDENTITY_MATRIX));
  if (!matrix.every(Number.isFinite)) {
    return {
      reason: "noAppearance"
    };
  }
  return {
    apRef,
    matrix
  };
}
// 쪽 내용 맨 앞에 q 하나를 붙였다고 치고 끝까지 읽어, 우리 그림을 덧붙이기 전에 닫아야 할 q 의 수(우리 것 포함)를 센다.
//   1 이상: 그만큼 Q 를 붙인다 / 0: 쪽 내용의 맨 마지막 Q 가 우리 q 를 닫았다(더 붙일 것 없음) /
//   -1: 덧붙이면 안 되는 쪽 — 우리 q 가 닫힌 뒤에도 내용이 이어지거나(앞뒤를 감싸면 쪽의 모습이 달라진다),
//       글자 묶음(BT)이나 표시 내용(BMC/BDC)이 닫히지 않은 채 끝난다(우리 그림이 그 안에 들어가 버린다)
async function pkUnclosedSaves(page, xref) {
  const stream = await page.getContentStream();
  const stateManager = new StateManager(new EvalState());
  stateManager.save();
  const preprocessor = new EvaluatorPreprocessor(stream, xref, stateManager);
  const operation = {
    fn: 0,
    args: null
  };
  let inText = false,
    marked = 0,
    closedEarly = false;
  for (let i = 0; i < 50000000; i++) {
    operation.args = null;
    if (!preprocessor.read(operation)) {
      return inText || marked > 0 ? -1 : stateManager.stateStack.length;
    }
    if (closedEarly) {
      return -1;
    }
    switch (operation.fn) {
      case OPS.beginText:
        inText = true;
        break;
      case OPS.endText:
        inText = false;
        break;
      case OPS.beginMarkedContent:
      case OPS.beginMarkedContentProps:
        marked++;
        break;
      case OPS.endMarkedContent:
        if (marked > 0) {
          marked--;
        }
        break;
    }
    if (stateManager.stateStack.length === 0) {
      closedEarly = true;
    }
  }
  return -1;
}
async function pkFlattenAnnotations({
  pdfManager,
  xref,
  changes,
  numPages,
  acroForm,
  options
}) {
  // done: 박아 넣은 수 / blocked: 전자서명 문서라 그대로 둔 수 / failedPages: 내용을 읽다 오류가 난 쪽 수
  // skipped: 박아 넣으려 했으나 주석으로 둔 수. 이유별로도 센다 —
  //   noAppearance(모양 정보 없음), special(쪽 내용으로는 같게 그릴 수 없음), comment(댓글이 달림),
  //   overlap(남는 주석·양식 칸 위에 겹쳐 있음), content(쪽 내용이 온전치 않아 덧붙일 수 없음)
  const result = {
    done: 0,
    skipped: 0,
    blocked: 0,
    failedPages: 0,
    pages: 0,
    noAppearance: 0,
    special: 0,
    comment: 0,
    overlap: 0,
    content: 0
  };
  const wanted = new Set(Array.isArray(options?.subtypes) ? options.subtypes : []);
  if (wanted.size === 0) {
    return result;
  }
  const all = !!options.all; // true: 문서에 이미 있던 주석까지, false: 이번 저장에서 새로 만들었거나 자리·크기를 바꾼 주석만
  // rects 가 있으면 사각형이 그 가운데 하나와 같은 주석만 (쪽 편집 저장처럼 다른 길로 먼저 저장된 서명을 찾아 박을 때)
  const rects = Array.isArray(options.rects) ? options.rects.filter(r => isNumberArray(r, 4)).map(r => Util.normalizeRect(r)) : null;
  const signed = await pkHasDigitalSignature(xref, acroForm);
  const resolve = async obj => {
    if (!(obj instanceof Ref)) {
      return obj;
    }
    const entry = changes.get(obj);
    return entry ? entry.data : xref.fetchAsync(obj);
  };
  const skip = (reason, count = 1) => {
    result[reason] += count;
    result.skipped += count;
  };
  for (let pageIndex = 0; pageIndex < numPages; pageIndex++) {
    let pending = 0; // 이 쪽에서 박으려는 수 (쪽을 읽다 오류가 나면 이만큼을 못 박은 것으로 센다)
    try {
      const page = await pdfManager.getPage(pageIndex);
      if (!(page.ref instanceof Ref)) {
        continue;
      }
      const changedDict = changes.get(page.ref)?.data;
      const pageChanged = changedDict instanceof Dict;
      if (!all && !pageChanged) {
        continue;
      }
      const basePageDict = pageChanged ? changedDict : page.pageDict;
      const annots = pageChanged ? changedDict.get("Annots") : page.annotations;
      if (!Array.isArray(annots) || annots.length === 0) {
        continue;
      }
      const changedRotate = pageChanged ? changedDict.get("Rotate") : undefined;
      const rotate = typeof changedRotate === "number" ? changedRotate : page.rotate;
      const pageRotated = (rotate % 360 + 360) % 360 !== 0;
      // 1) 쪽의 주석을 순서대로 살펴 박을 것을 고른다
      const entries = [];
      let candidates = 0;
      for (const item of annots) {
        const inChanges = item instanceof Ref && changes.has(item);
        let dict = null;
        try {
          dict = await resolve(item);
        } catch {
          dict = null;
        }
        const entry = {
          item,
          inChanges,
          dict: dict instanceof Dict ? dict : null,
          subtype: "",
          flags: 0,
          rect: null,
          placed: null,
          reason: null
        };
        entries.push(entry);
        if (!entry.dict) {
          continue;
        }
        const subtype = entry.dict.get("Subtype");
        entry.subtype = subtype instanceof Name ? subtype.name : "";
        const flags = entry.dict.get("F");
        entry.flags = Number.isInteger(flags) ? flags : 0;
        entry.rect = lookupNormalRect(entry.dict.getArray("Rect"), null);
        if (!wanted.has(entry.subtype)) {
          continue;
        }
        if (!all && !(inChanges && (await pkIsNewOrMoved(xref, item, entry.dict)))) {
          continue;
        }
        if (rects && !(entry.rect && rects.some(r => pkSameRect(r, entry.rect)))) {
          continue;
        }
        const placed = await pkPlaceAppearance(entry.dict, entry.subtype, resolve, pageRotated);
        if (placed.reason) {
          entry.reason = placed.reason;
        } else {
          entry.placed = placed;
          candidates++;
        }
      }
      // 2) 박지 않고 남는 "보이는" 주석(양식 칸 포함)보다 위에 겹쳐 있던 것은 박지 않는다.
      //    박으면 쪽 내용이 되어 남은 주석 밑으로 깔리므로 가려질 수 있다 (배경이 칠해진 양식 칸 위의 서명 등).
      const covering = [];
      for (const entry of entries) {
        if (entry.placed && covering.some(r => pkRectsOverlap(r, entry.rect))) {
          entry.placed = null;
          entry.reason = "overlap";
          candidates--;
        }
        if (!entry.placed && entry.dict && entry.rect && entry.subtype !== "Popup" && !(entry.flags & 0x22) && (entry.dict.has("AP") || entry.subtype === "Widget")) {
          covering.push(entry.rect);
        }
      }
      if (signed) {
        result.blocked += candidates;
        continue;
      }
      for (const entry of entries) {
        if (entry.reason && entry.reason !== "hidden") {
          skip(entry.reason);
        }
      }
      if (candidates === 0) {
        continue;
      }
      pending = candidates;
      const rawContents = basePageDict.getRaw("Contents");
      let items;
      if (rawContents instanceof Ref) {
        const fetched = await xref.fetchAsync(rawContents);
        items = Array.isArray(fetched) ? fetched.slice() : [rawContents];
      } else if (Array.isArray(rawContents)) {
        items = rawContents.slice();
      } else {
        items = [];
      }
      let unclosed = 0;
      if (items.length > 0) {
        unclosed = await pkUnclosedSaves(page, xref);
        if (unclosed < 0) {
          skip("content", candidates);
          pending = 0;
          continue;
        }
      }
      // 3) 쪽의 자원 사전을 복제해(물려받은 것 포함) 모양들을 XObject 로 등록한다. 원래 사전은 다른 쪽과 함께 쓰일 수 있어 건드리지 않는다.
      const baseResources = page.resources;
      const resources = new Dict(xref);
      if (baseResources instanceof Dict) {
        for (const [key, value] of baseResources.getRawEntries()) {
          resources.set(key, value);
        }
      }
      const baseXObjects = baseResources instanceof Dict ? baseResources.get("XObject") : null;
      const xobjects = new Dict(xref);
      if (baseXObjects instanceof Dict) {
        for (const [key, value] of baseXObjects.getRawEntries()) {
          xobjects.set(key, value);
        }
      }
      resources.set("XObject", xobjects);
      const ops = [];
      const drop = [];
      const popups = new Set();
      let counter = 0;
      for (const entry of entries) {
        if (!entry.placed) {
          continue;
        }
        let name;
        do {
          name = `PkF${++counter}`;
        } while (xobjects.has(name));
        xobjects.set(name, entry.placed.apRef);
        ops.push(`q ${entry.placed.matrix.map(numberToPDFString).join(" ")} cm /${name} Do Q`);
        if (entry.inChanges) {
          drop.push(entry.item); // 새로 만들어진 주석 객체는 파일에 쓰지 않는다
        }
        const popup = entry.dict.getRaw("Popup");
        if (popup instanceof Ref) {
          popups.add(popup.toString()); // (댓글이 있는 주석은 위에서 걸러졌으므로 여기 오는 것은 빈 팝업이다)
        }
      }
      const kept = [];
      for (const entry of entries) {
        if (entry.placed) {
          continue;
        }
        if (entry.item instanceof Ref && popups.has(entry.item.toString())) {
          if (entry.inChanges) {
            drop.push(entry.item);
          }
          continue;
        }
        kept.push(entry.item);
      }
      const pageDict = basePageDict.clone();
      pageDict.set("Resources", resources);
      const contents = [];
      const puts = [];
      if (items.length > 0) {
        // 원래 내용을 q ... Q 로 감싸, 원래 내용이 바꿔 놓은 좌표계·자르기 영역이 우리 그림에 미치지 않게 한다
        const preRef = xref.getNewTemporaryRef();
        puts.push([preRef, new StringStream("q\n", new Dict(xref))]);
        contents.push(preRef, ...items);
      }
      const postRef = xref.getNewTemporaryRef();
      puts.push([postRef, new StringStream(`${"\nQ".repeat(unclosed)}\n${ops.join("\n")}\n`, new Dict(xref))]);
      contents.push(postRef);
      pageDict.set("Contents", contents);
      pageDict.set("Annots", kept);
      // 여기부터는 실패할 일이 없는 대입만 한다 (중간에 끊겨 쪽이 반쯤 바뀐 채로 저장되는 일이 없게)
      for (const [ref, data] of puts) {
        changes.put(ref, {
          data
        });
      }
      changes.put(page.ref, {
        data: pageDict
      });
      for (const ref of drop) {
        changes.delete(ref);
      }
      result.done += candidates;
      result.pages++;
      pending = 0;
    } catch (ex) {
      result.failedPages++;
      if (pending > 0) {
        skip("content", pending);
      }
      warn(`pkFlattenAnnotations: page ${pageIndex + 1}: "${ex}".`);
    }
  }
  return result;
}
'''

V2_WORKER = [
    (REFMAP_OLD, REFMAP_NEW),
    (HELPERS_ANCHOR, HELPERS + HELPERS_ANCHOR),
    (
        SAVE_HEAD,
        'handler.on("PkFlattenResult", function () { /* ' + MARK + ': 방금 저장에서 박아 넣은 결과 (한 번 읽으면 지운다) */\n'
        '      const last = pkFlattenLast;\n'
        '      pkFlattenLast = null;\n'
        '      return last;\n'
        '    });\n'
        '    handler.on("SaveDocument", async function ({\n'
        '      isPureXfa,\n'
        '      numPages,\n'
        '      annotationStorage,\n'
        '      supportsPrintToPDF,\n'
        '      filename,\n'
        '      pageRotations = null, /* ' + MARK + ' */\n'
        '      pkFlatten = null /* ' + MARK + ' */\n'
        '    }) {\n'
        '      /* ' + MARK + ': 박아 넣을 주석에는 구조 트리 항목을 만들지 않게 한다 (주석 객체가 파일에 남지 않으므로) */\n'
        '      pkFlattenLast = null;\n'
        '      if (pkFlatten && !isPureXfa && annotationStorage instanceof Map) {\n'
        '        const pkWanted = new Set(Array.isArray(pkFlatten.subtypes) ? pkFlatten.subtypes : []);\n'
        '        let pkSigned = true;\n'
        '        try {\n'
        '          pkSigned = await pkHasDigitalSignature(await pdfManager.ensureDoc("xref"), await pdfManager.ensureCatalog("acroForm"));\n'
        '        } catch {}\n'
        '        if (!pkSigned) {\n'
        '          for (const value of annotationStorage.values()) {\n'
        '            /* 새로 만든 것이고 댓글이 없는 것만: 전자서명 문서의 주석, 댓글이 달린 주석, 원래 있던 주석은 주석으로 남으므로 설명을 지우지 않는다 */\n'
        '            if (value && !value.id && pkWanted.has(pkFlattenSubtypeOf(value)) && !(value.popup && !value.popup.deleted && value.popup.contents)) {\n'
        '              delete value.accessibilityData;\n'
        '            }\n'
        '          }\n'
        '        }\n'
        '      }',
    ),
    (
        SAVE_AFTER_PROMISES,
        '      const refs = await Promise.all(promises);\n'
        '      /* ' + MARK + ': 페이지 회전 저장 - 페이지 사전의 /Rotate 만 바꿔 증분 저장에 넣는다\n'
        '         (이번 저장에서 이미 바뀐 페이지 사전이 있으면 그것을 고친다: 새 주석 목록을 잃지 않게) */\n'
        '      if (pageRotations && !isPureXfa) {\n'
        '        for (const key of Object.keys(pageRotations)) {\n'
        '          const delta = pageRotations[key] | 0;\n'
        '          if (!delta) continue;\n'
        '          const rotPage = await pdfManager.getPage(parseInt(key, 10));\n'
        '          const rotPrev = changes.get(rotPage.ref)?.data;\n'
        '          const rotDict = rotPrev instanceof Dict ? rotPrev : rotPage.pageDict.clone();\n'
        '          rotDict.set("Rotate", (((rotPage.rotate + delta) % 360) + 360) % 360);\n'
        '          changes.put(rotPage.ref, { data: rotDict });\n'
        '        }\n'
        '      }\n'
        '      /* ' + MARK + ': 서명·주석 박아 넣기 */\n'
        '      if (pkFlatten && !isPureXfa) {\n'
        '        try {\n'
        '          pkFlattenLast = await pkFlattenAnnotations({\n'
        '            pdfManager,\n'
        '            xref,\n'
        '            changes,\n'
        '            numPages,\n'
        '            acroForm,\n'
        '            options: pkFlatten\n'
        '          });\n'
        '        } catch (ex) {\n'
        '          /* 박아 넣기에 실패해도 저장은 평소대로(주석으로) 한다 */\n'
        '          pkFlattenLast = { done: 0, skipped: 0, blocked: 0, failedPages: numPages, pages: 0, noAppearance: 0, special: 0, comment: 0, overlap: 0, content: 0 };\n'
        '          warn(`pkFlattenAnnotations: "${ex}".`);\n'
        '        }\n'
        '      }\n'
        '      let xfaData = null;\n',
    ),
]
V2_MAIN = [
    (
        MAIN_SAVE,
        MAIN_SAVE +
        '      pageRotations: this.pageRotations || null, /* ' + V2MARK + ' */\n'
        '      pkFlatten: this.pkFlatten || null, /* ' + MARK + ' */\n',
    ),
]

# ---------------------------------------------------------------------------------------------
# v3: v2 + 글자 고치기·가리고 쓰기 (pk_edit.js)
# ---------------------------------------------------------------------------------------------
with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "pk_edit.js"), encoding="utf-8") as f:
    EDIT_SRC = f.read().replace("\r\n", "\n")
if VERSION not in EDIT_SRC or HELPERS_ANCHOR in EDIT_SRC:
    raise SystemExit("pk_edit.js: the version mark is missing, or it contains the anchor text")


def swap(s, old, new):
    if s.count(old) != 1:
        raise SystemExit("v3: expected exactly one occurrence of:\n" + old)
    return s.replace(old, new)


HELPERS3 = swap(HELPERS, "/* " + V2MARK + ":", "/* " + V3MARK + ":")
# 글자 고치기가 새로 쓴 쪽 내용은 q/Q 짝이 맞으므로, 박아 넣기는 자기가 연 q 하나만 닫으면 된다
HELPERS3 = swap(HELPERS3,
                "        unclosed = await pkUnclosedSaves(page, xref);\n",
                "        unclosed = pkEditedPages.has(pageIndex) ? 1 : await pkUnclosedSaves(page, xref);\n")
# 같은 저장에서 글자 고치기가 쪽의 자원 사전을 새로 만들었으면(글꼴을 더한 경우) 그것을 바탕으로 삼는다
HELPERS3 = swap(HELPERS3,
                "      const baseResources = page.resources;\n",
                "      const pkChangedResources = pageChanged ? changedDict.getRaw(\"Resources\") : null;\n"
                "      const baseResources = pkChangedResources instanceof Dict ? pkChangedResources : page.resources;\n")
V3_HEAD = swap(V2_WORKER[2][1],
               'handler.on("PkFlattenResult", function () {',
               'handler.on("PkTextLines", function ({ pageIndex }) { /* ' + MARK + ': 한 쪽의 고칠 수 있는 줄들 */\n'
               '      return pkTextLines(pdfManager, handler, pageIndex);\n'
               '    });\n'
               '    handler.on("PkEditPlan", function ({ edits }) { /* ' + MARK + ': 글꼴 조각이 필요한 글자들 */\n'
               '      return pkEditPlan(pdfManager, handler, edits);\n'
               '    });\n'
               '    handler.on("PkEditResult", function () { /* ' + MARK + ': 방금 저장에서 고친 결과 (한 번 읽으면 지운다) */\n'
               '      const last = pkEditLast;\n'
               '      pkEditLast = null;\n'
               '      return last;\n'
               '    });\n'
               '    handler.on("PkFlattenResult", function () {')
V3_HEAD = swap(V3_HEAD,
               '      pkFlatten = null /* ' + MARK + ' */\n',
               '      pkFlatten = null, /* ' + MARK + ' */\n'
               '      pkEdits = null /* ' + MARK + ' */\n')
V3_HEAD = swap(V3_HEAD,
               '      pkFlattenLast = null;\n'
               '      if (pkFlatten && !isPureXfa && annotationStorage instanceof Map) {\n',
               '      pkFlattenLast = null;\n'
               '      pkEditLast = null;\n'
               '      pkEditedPages.clear();\n'
               '      if (pkFlatten && !isPureXfa && annotationStorage instanceof Map) {\n')
V3_AFTER = swap(V2_WORKER[3][1],
                '      /* ' + MARK + ': 서명·주석 박아 넣기 */\n',
                '      /* ' + MARK + ': 글자 고치기·가리고 쓰기 (박아 넣기보다 먼저: 박아 넣기는 고친 쪽 내용 뒤에 덧붙인다) */\n'
                '      if (pkEdits && !isPureXfa) {\n'
                '        try {\n'
                '          pkEditLast = await pkApplyEdits({\n'
                '            pdfManager,\n'
                '            xref,\n'
                '            changes,\n'
                '            handler,\n'
                '            acroForm,\n'
                '            options: pkEdits\n'
                '          });\n'
                '        } catch (ex) {\n'
                '          pkEditLast = { done: 0, failed: 1, errors: [String(ex)], pages: [] };\n'
                '          warn(`pkApplyEdits: "${ex}".`);\n'
                '        }\n'
                '      }\n'
                '      /* ' + MARK + ': 서명·주석 박아 넣기 */\n')
V3_WORKER = [
    V2_WORKER[0],
    (HELPERS_ANCHOR, HELPERS3 + EDIT_SRC + HELPERS_ANCHOR),
    (SAVE_HEAD, V3_HEAD),
    (SAVE_AFTER_PROMISES, V3_AFTER),
]
V3_MAIN = [
    (
        MAIN_SAVE,
        MAIN_SAVE +
        '      pageRotations: this.pageRotations || null, /* ' + V3MARK + ' */\n'
        '      pkFlatten: this.pkFlatten || null, /* ' + MARK + ' */\n'
        '      pkEdits: this.pkEdits || null, /* ' + MARK + ' */\n',
    ),
]

# ---------------------------------------------------------------------------------------------
# v4: v3 + 서명한 쪽은 그림으로
# ---------------------------------------------------------------------------------------------
FLATTEN_START = "async function pkFlattenAnnotations({"
HELPERS_HEAD4 = swap(HELPERS[:HELPERS.index(FLATTEN_START)], "/* " + V2MARK + ":", "/* " + VERSION + ":")
FLATTEN4 = r'''/* 서명한 쪽은 그림으로.
   서명 도구로 넣은 서명은 선 그림(벡터)이라, 쪽 내용으로 박아도 그 선 그림(폼 XObject)만 다른 프로그램에서 깨끗하게 떼어 낼 수 있다.
   그래서 서명을 박는 쪽은, 화면 쪽에서 그 쪽을 그려 보낸 그림(options.raster)이 있으면 쪽 전체를 그 그림 한 장으로 바꾼다:
     · 그림을 쪽 내용의 맨 앞에 그리고, 원래 내용은 쪽 밖의 자르기 영역 안에 가둔다 (보이지 않지만 글자 찾기·선택은 그대로 된다)
     · 서명의 모양 객체는 쪽에 등록하지 않고, 이번 저장에서 만든 것이면 파일에 쓰지도 않는다
     · 원래 파일 바이트에 이미 들어 있던 서명 모양 객체(글자 고치기·쪽 편집을 거친 경우)는 저장 결과에서 빈 객체로 덮어쓴다
   그림이 오지 않았으면 예전처럼 선 그림을 박고, 어느 쪽인지(sigPages) 알려 준다 → 화면 쪽은 그 결과로 쪽을 그려 다시 저장시킨다.
   서명인지는 주석 사전과 모양 사전의 /PkSig true 로 안다 (서명을 만들 때 붙인다: StampAnnotation 의 두 곳). */
function pkFlattenEmpty(failedPages) {
  return {
    done: 0,
    skipped: 0,
    blocked: 0,
    failedPages,
    pages: 0,
    noAppearance: 0,
    special: 0,
    comment: 0,
    overlap: 0,
    content: 0,
    sigDone: 0,
    sigKept: 0,
    sigPages: [],
    sigRects: [],
    rastered: [],
    wiped: 0,
    wipeFailed: 0
  };
}
// 화면 쪽이 그려 보낸 쪽 전체 그림 { w, h, ppu, gray, filter, data } 이 이 쪽의 것이 맞는지 보고, 놓을 자리(cm)를 정한다.
//   w·h: 화소 수 / ppu: 쪽 좌표 1 에 몇 화소로 그렸는지 / data: 이미 압축한 그림 데이터(FlateDecode 는 8비트 회색 또는 RGB, DCTDecode 는 JPEG)
//   rects: 그 그림을 그릴 때 이 쪽에 박혀 있던 것들의 자리. 지금 박으려는 것(placed)과 같아야 한다 — 그림을 그린 뒤에
//          서명·그림을 더 넣었거나 옮겼으면, 그림에 없는 것이 쪽에서 사라지거나 옛 자리에 남게 되므로 그 그림을 쓰지 않는다.
//   맞지 않으면 null (그러면 그 쪽은 그림으로 바꾸지 않는다)
function pkRasterFor(options, pageIndex, page, placed) {
  const info = options?.raster?.[pageIndex];
  if (!info || typeof info !== "object") {
    return null;
  }
  const drawn = Array.isArray(info.rects) ? info.rects.filter(r => isNumberArray(r, 4)) : null;
  if (!drawn || drawn.length !== placed.length || !placed.every(rect => rect && drawn.some(r => pkSameRect(r, rect)))) {
    return null;
  }
  const {
    w,
    h,
    ppu,
    data
  } = info;
  const filter = info.filter === "DCTDecode" || info.filter === "FlateDecode" ? info.filter : null;
  if (!filter || !Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1 || w > 32767 || h > 32767) {
    return null;
  }
  if (!(typeof ppu === "number" && Number.isFinite(ppu) && ppu > 0) || !(data instanceof Uint8Array) || data.length === 0) {
    return null;
  }
  const view = page.view;
  if (!isNumberArray(view, 4)) {
    return null;
  }
  const viewWidth = view[2] - view[0],
    viewHeight = view[3] - view[1];
  // 그림은 쪽의 보이는 영역(view)을 그린 것이어야 한다 (화소 수는 올림이라 한 화소까지 남을 수 있다)
  if (!(viewWidth > 0) || !(viewHeight > 0) || Math.abs(w - viewWidth * ppu) > 1.01 || Math.abs(h - viewHeight * ppu) > 1.01) {
    return null;
  }
  const width = w / ppu,
    height = h / ppu;
  return {
    w,
    h,
    gray: !!info.gray && filter === "FlateDecode",
    filter,
    data,
    // 왼쪽 위를 맞춘다. 가장자리에 딱 맞춘 그림을 한 화소 늘려 그리는 뷰어가 있어 0.001 씩 안으로 들인다
    cm: [width - 0.002, 0, 0, height - 0.002, view[0] + 0.001, view[3] - height + 0.001]
  };
}
// 주석의 모양 사전(/AP)이 가리키는 모양 객체들 (상태별 모양 포함)
async function pkAppearanceRefs(dict, resolve) {
  const out = [];
  let ap = null;
  try {
    ap = await resolve(dict.getRaw("AP"));
  } catch {
    return out;
  }
  if (!(ap instanceof Dict)) {
    return out;
  }
  for (const key of ["N", "R", "D"]) {
    const raw = ap.getRaw(key);
    if (raw instanceof Ref) {
      out.push(raw);
    }
    let value = null;
    try {
      value = await resolve(raw);
    } catch {
      continue;
    }
    if (value instanceof Dict) {
      for (const [, sub] of value.getRawEntries()) {
        if (sub instanceof Ref) {
          out.push(sub);
        }
      }
    }
  }
  return out;
}
// 모양(폼)의 /Resources /XObject 가 바로 가리키는 객체들 (그림 도장의 그림)
function pkFormXObjectRefs(stream) {
  const out = [];
  const resources = stream?.dict instanceof Dict ? stream.dict.getRaw("Resources") : null;
  const xobjects = resources instanceof Dict ? resources.getRaw("XObject") : null;
  if (xobjects instanceof Dict) {
    for (const [, raw] of xobjects.getRawEntries()) {
      if (raw instanceof Ref) {
        out.push(raw);
      }
    }
  }
  return out;
}
// 쪽 전체 그림에 들어가 쓰지 않게 된 그림 도장의 그림 객체: 이번 저장에서 만든 것이고, 남은 새 객체 어디에서도 쓰지 않으면 파일에 쓰지 않는다
function pkDropUnusedImages(changes, droppedForms) {
  const candidates = new Map();
  for (const form of droppedForms) {
    for (const ref of pkFormXObjectRefs(form)) {
      if (changes.has(ref)) {
        candidates.set(ref.toString(), ref);
      }
    }
  }
  if (candidates.size === 0) {
    return;
  }
  const used = new Set();
  for (const [, {
    data
  }] of changes.items()) {
    if (data instanceof BaseStream) {
      for (const ref of pkFormXObjectRefs(data)) {
        used.add(ref.toString());
      }
    }
  }
  for (const [key, ref] of candidates) {
    if (used.has(key)) {
      continue;
    }
    const image = changes.get(ref)?.data;
    const smask = image instanceof BaseStream && image.dict instanceof Dict ? image.dict.getRaw("SMask") : null;
    changes.delete(ref);
    if (smask instanceof Ref && changes.has(smask)) {
      changes.delete(smask);
    }
  }
}
async function pkFlattenAnnotations({
  pdfManager,
  xref,
  changes,
  numPages,
  acroForm,
  options
}) {
  // done: 박아 넣은 수 / blocked: 전자서명 문서라 그대로 둔 수 / failedPages: 내용을 읽다 오류가 난 쪽 수
  // skipped: 박아 넣으려 했으나 주석으로 둔 수. 이유별로도 센다 —
  //   noAppearance(모양 정보 없음), special(쪽 내용으로는 같게 그릴 수 없음), comment(댓글이 달림),
  //   overlap(남는 주석·양식 칸 위에 겹쳐 있음), content(쪽 내용이 온전치 않아 덧붙일 수 없음)
  // sigDone: 박은 서명 수 / sigKept: 박지 못해 주석으로 남은 서명 수
  // sigPages: 서명을 박은 쪽들(0부터) / rastered: 그 가운데 쪽 전체를 그림으로 바꾼 쪽들
  // sigRects: sigPages 와 같은 순서로, 그 쪽에 박은 것들의 자리 (화면 쪽이 쪽 그림을 보낼 때 그대로 돌려보낸다: pkRasterFor)
  const result = pkFlattenEmpty(0);
  const wanted = new Set(Array.isArray(options?.subtypes) ? options.subtypes : []);
  if (wanted.size === 0) {
    return result;
  }
  const all = !!options.all; // true: 문서에 이미 있던 주석까지, false: 이번 저장에서 새로 만들었거나 자리·크기를 바꾼 주석만
  // rects 가 있으면 사각형이 그 가운데 하나와 같은 주석만 (쪽 편집 저장처럼 다른 길로 먼저 저장된 서명을 찾아 박을 때)
  const rects = Array.isArray(options.rects) ? options.rects.filter(r => isNumberArray(r, 4)).map(r => Util.normalizeRect(r)) : null;
  const signed = await pkHasDigitalSignature(xref, acroForm);
  const resolve = async obj => {
    if (!(obj instanceof Ref)) {
      return obj;
    }
    const entry = changes.get(obj);
    return entry ? entry.data : xref.fetchAsync(obj);
  };
  const skip = (reason, count = 1) => {
    result[reason] += count;
    result.skipped += count;
  };
  const droppedForms = []; // 쪽 전체 그림에 들어가, 파일에 쓰지 않기로 한 새 모양 객체들
  for (let pageIndex = 0; pageIndex < numPages; pageIndex++) {
    let pending = 0; // 이 쪽에서 박으려는 수 (쪽을 읽다 오류가 나면 이만큼을 못 박은 것으로 센다)
    let pendingSig = 0; // 그 가운데 서명의 수
    try {
      const page = await pdfManager.getPage(pageIndex);
      if (!(page.ref instanceof Ref)) {
        continue;
      }
      const changedDict = changes.get(page.ref)?.data;
      const pageChanged = changedDict instanceof Dict;
      if (!all && !pageChanged) {
        continue;
      }
      const basePageDict = pageChanged ? changedDict : page.pageDict;
      const annots = pageChanged ? changedDict.get("Annots") : page.annotations;
      if (!Array.isArray(annots) || annots.length === 0) {
        continue;
      }
      const changedRotate = pageChanged ? changedDict.get("Rotate") : undefined;
      const rotate = typeof changedRotate === "number" ? changedRotate : page.rotate;
      const pageRotated = (rotate % 360 + 360) % 360 !== 0;
      // 1) 쪽의 주석을 순서대로 살펴 박을 것을 고른다
      const entries = [];
      let candidates = 0;
      for (const item of annots) {
        const inChanges = item instanceof Ref && changes.has(item);
        let dict = null;
        try {
          dict = await resolve(item);
        } catch {
          dict = null;
        }
        const entry = {
          item,
          inChanges,
          dict: dict instanceof Dict ? dict : null,
          subtype: "",
          flags: 0,
          rect: null,
          placed: null,
          reason: null,
          sig: false
        };
        entries.push(entry);
        if (!entry.dict) {
          continue;
        }
        const subtype = entry.dict.get("Subtype");
        entry.subtype = subtype instanceof Name ? subtype.name : "";
        const flags = entry.dict.get("F");
        entry.flags = Number.isInteger(flags) ? flags : 0;
        entry.rect = lookupNormalRect(entry.dict.getArray("Rect"), null);
        entry.sig = entry.subtype === "Stamp" && entry.dict.get("PkSig") === true; // 서명 도구로 넣은 서명
        if (!wanted.has(entry.subtype)) {
          continue;
        }
        if (!all && !(inChanges && (await pkIsNewOrMoved(xref, item, entry.dict)))) {
          continue;
        }
        if (rects && !(entry.rect && rects.some(r => pkSameRect(r, entry.rect)))) {
          continue;
        }
        const placed = await pkPlaceAppearance(entry.dict, entry.subtype, resolve, pageRotated);
        if (placed.reason) {
          entry.reason = placed.reason;
        } else {
          entry.placed = placed;
          candidates++;
        }
      }
      // 2) 박지 않고 남는 "보이는" 주석(양식 칸 포함)보다 위에 겹쳐 있던 것은 박지 않는다.
      //    박으면 쪽 내용이 되어 남은 주석 밑으로 깔리므로 가려질 수 있다 (배경이 칠해진 양식 칸 위의 서명 등).
      const covering = [];
      for (const entry of entries) {
        if (entry.placed && covering.some(r => pkRectsOverlap(r, entry.rect))) {
          entry.placed = null;
          entry.reason = "overlap";
          candidates--;
        }
        if (!entry.placed && entry.dict && entry.rect && entry.subtype !== "Popup" && !(entry.flags & 0x22) && (entry.dict.has("AP") || entry.subtype === "Widget")) {
          covering.push(entry.rect);
        }
      }
      let sigCount = 0;
      for (const entry of entries) {
        if (entry.placed && entry.sig) {
          sigCount++;
        }
      }
      if (signed) {
        result.blocked += candidates;
        result.sigKept += sigCount;
        continue;
      }
      for (const entry of entries) {
        if (entry.reason && entry.reason !== "hidden") {
          skip(entry.reason);
          if (entry.sig) {
            result.sigKept++;
          }
        }
      }
      if (candidates === 0) {
        continue;
      }
      pending = candidates;
      pendingSig = sigCount;
      const rawContents = basePageDict.getRaw("Contents");
      let items;
      if (rawContents instanceof Ref) {
        const fetched = await xref.fetchAsync(rawContents);
        items = Array.isArray(fetched) ? fetched.slice() : [rawContents];
      } else if (Array.isArray(rawContents)) {
        items = rawContents.slice();
      } else {
        items = [];
      }
      let unclosed = 0;
      if (items.length > 0) {
        // 글자 고치기가 새로 쓴 쪽 내용은 q/Q 짝이 맞으므로, 자기가 연 q 하나만 닫으면 된다
        unclosed = pkEditedPages.has(pageIndex) ? 1 : await pkUnclosedSaves(page, xref);
        if (unclosed < 0) {
          skip("content", candidates);
          result.sigKept += sigCount;
          pending = 0;
          pendingSig = 0;
          continue;
        }
      }
      // 서명을 박는 쪽이고 그 쪽의 그림이 와 있으면: 쪽 전체를 그림으로 바꾼다
      const placedRects = entries.filter(entry => entry.placed).map(entry => entry.rect);
      const raster = sigCount > 0 ? pkRasterFor(options, pageIndex, page, placedRects) : null;
      // 3) 쪽의 자원 사전을 복제해(물려받은 것 포함) 모양들을 XObject 로 등록한다. 원래 사전은 다른 쪽과 함께 쓰일 수 있어 건드리지 않는다.
      //    (같은 저장에서 글자 고치기가 쪽의 자원 사전을 새로 만들었으면 그것을 바탕으로 삼는다)
      const pkChangedResources = pageChanged ? changedDict.getRaw("Resources") : null;
      const baseResources = pkChangedResources instanceof Dict ? pkChangedResources : page.resources;
      const resources = new Dict(xref);
      if (baseResources instanceof Dict) {
        for (const [key, value] of baseResources.getRawEntries()) {
          resources.set(key, value);
        }
      }
      const baseXObjects = baseResources instanceof Dict ? baseResources.get("XObject") : null;
      const xobjects = new Dict(xref);
      if (baseXObjects instanceof Dict) {
        for (const [key, value] of baseXObjects.getRawEntries()) {
          xobjects.set(key, value);
        }
      }
      resources.set("XObject", xobjects);
      const ops = [];
      const drop = [];
      const popups = new Set();
      const rasterForms = [];
      let counter = 0;
      for (const entry of entries) {
        if (!entry.placed) {
          continue;
        }
        if (raster) {
          rasterForms.push(entry.placed.apRef); // 쪽 전체 그림에 이미 그려져 있다: 모양을 쪽에 등록하지 않는다
        } else {
          let name;
          do {
            name = `PkF${++counter}`;
          } while (xobjects.has(name));
          xobjects.set(name, entry.placed.apRef);
          ops.push(`q ${entry.placed.matrix.map(numberToPDFString).join(" ")} cm /${name} Do Q`);
        }
        if (entry.inChanges) {
          drop.push(entry.item); // 새로 만들어진 주석 객체는 파일에 쓰지 않는다
        }
        const popup = entry.dict.getRaw("Popup");
        if (popup instanceof Ref) {
          popups.add(popup.toString()); // (댓글이 있는 주석은 위에서 걸러졌으므로 여기 오는 것은 빈 팝업이다)
        }
      }
      const kept = [];
      for (const entry of entries) {
        if (entry.placed) {
          continue;
        }
        if (entry.item instanceof Ref && popups.has(entry.item.toString())) {
          if (entry.inChanges) {
            drop.push(entry.item);
          }
          continue;
        }
        kept.push(entry.item);
      }
      // 쪽 전체 그림에 들어간 모양 가운데 이번 저장에서 만든 것은 파일에 쓰지 않는다 (이 쪽에 남는 주석이 같이 쓰는 것은 둔다)
      const dropForms = [];
      if (raster) {
        const shared = new RefSet();
        for (const entry of entries) {
          if (!entry.placed && entry.dict) {
            for (const ref of await pkAppearanceRefs(entry.dict, resolve)) {
              shared.put(ref);
            }
          }
        }
        for (const ref of rasterForms) {
          const made = changes.get(ref)?.data;
          if (made instanceof BaseStream && !shared.has(ref)) {
            dropForms.push([ref, made]);
          }
        }
      }
      const pageDict = basePageDict.clone();
      pageDict.set("Resources", resources);
      const contents = [];
      const puts = [];
      if (raster) {
        let name,
          n = 0;
        do {
          name = `PkR${++n}`;
        } while (xobjects.has(name));
        const imageDict = new Dict(xref);
        imageDict.setIfName("Type", "XObject");
        imageDict.setIfName("Subtype", "Image");
        imageDict.set("Width", raster.w);
        imageDict.set("Height", raster.h);
        imageDict.setIfName("ColorSpace", raster.gray ? "DeviceGray" : "DeviceRGB");
        imageDict.set("BitsPerComponent", 8);
        imageDict.setIfName("Filter", raster.filter);
        const imageRef = xref.getNewTemporaryRef();
        puts.push([imageRef, new Stream(raster.data, 0, raster.data.length, imageDict)]);
        xobjects.set(name, imageRef);
        // 그림을 맨 먼저 그리고, 원래 내용은 쪽 밖에 둔 자르기 영역 안에서 그리게 한다 (아무것도 보이지 않는다)
        let pre = `q %PkRaster\n${raster.cm.map(numberToPDFString).join(" ")} cm /${name} Do\nQ\n`;
        if (items.length > 0) {
          const media = page.mediaBox;
          pre += `q\n${numberToPDFString(Math.min(media[0], media[2]) - 1000)} ${numberToPDFString(Math.min(media[1], media[3]) - 1000)} 1 1 re W n\n`;
        }
        const preRef = xref.getNewTemporaryRef();
        puts.push([preRef, new StringStream(pre, new Dict(xref))]);
        contents.push(preRef, ...items);
        if (items.length > 0) {
          const postRef = xref.getNewTemporaryRef();
          puts.push([postRef, new StringStream(`${"\nQ".repeat(unclosed)}\n`, new Dict(xref))]);
          contents.push(postRef);
        }
      } else {
        if (items.length > 0) {
          // 원래 내용을 q ... Q 로 감싸, 원래 내용이 바꿔 놓은 좌표계·자르기 영역이 우리 그림에 미치지 않게 한다
          const preRef = xref.getNewTemporaryRef();
          puts.push([preRef, new StringStream("q\n", new Dict(xref))]);
          contents.push(preRef, ...items);
        }
        const postRef = xref.getNewTemporaryRef();
        puts.push([postRef, new StringStream(`${"\nQ".repeat(unclosed)}\n${ops.join("\n")}\n`, new Dict(xref))]);
        contents.push(postRef);
      }
      pageDict.set("Contents", contents);
      pageDict.set("Annots", kept);
      // 여기부터는 실패할 일이 없는 대입만 한다 (중간에 끊겨 쪽이 반쯤 바뀐 채로 저장되는 일이 없게)
      for (const [ref, data] of puts) {
        changes.put(ref, {
          data
        });
      }
      changes.put(page.ref, {
        data: pageDict
      });
      for (const ref of drop) {
        changes.delete(ref);
      }
      for (const [ref, made] of dropForms) {
        changes.delete(ref);
        droppedForms.push(made);
      }
      result.done += candidates;
      result.pages++;
      if (sigCount > 0) {
        result.sigDone += sigCount;
        result.sigPages.push(pageIndex);
        result.sigRects.push(placedRects);
        if (raster) {
          result.rastered.push(pageIndex);
        }
      }
      pending = 0;
      pendingSig = 0;
    } catch (ex) {
      result.failedPages++;
      if (pending > 0) {
        skip("content", pending);
      }
      result.sigKept += pendingSig;
      warn(`pkFlattenAnnotations: page ${pageIndex + 1}: "${ex}".`);
    }
  }
  try {
    pkDropUnusedImages(changes, droppedForms);
  } catch (ex) {
    warn(`pkDropUnusedImages: "${ex}".`);
  }
  return result;
}
/* 쓰이지 않게 된 서명의 선 그림을 저장 결과에서 지운다.
   증분 저장은 원래 파일 바이트를 그대로 두고 뒤에 덧붙인다. 그래서 서명의 모양 객체가 원래 바이트에 들어 있으면
   (서명을 넣고 글자를 고쳤거나, 쪽을 지우거나 합친 뒤라 서명이 먼저 주석으로 들어간 경우. 넣었다가 지운 서명도 그렇다)
   쪽을 그림으로 바꿔도 그 선 그림은 파일 안에 남아 꺼낼 수 있다. 저장 뒤에 어디에서도 쓰이지 않는 서명 모양 객체를 찾아,
   저장 결과에서 그 객체가 차지한 자리를 같은 길이의 빈 객체("번호 세대 obj null ... endobj")로 덮어쓴다 (자리가 그대로라 교차 참조표는 그대로 맞는다).
   지우는 것은 모양 사전에 /PkSig true 가 있는 폼(이 프로그램의 서명 도구가 만든 것)뿐이다. */
function pkIsPdfSpace(c) {
  return c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c || c === 0x00;
}
function pkIndexOfBytes(bytes, needle, from) {
  const last = bytes.length - needle.length;
  for (let i = bytes.indexOf(needle[0], from); i >= 0 && i <= last; i = bytes.indexOf(needle[0], i + 1)) {
    let j = 1;
    while (j < needle.length && bytes[i + j] === needle[j]) {
      j++;
    }
    if (j === needle.length) {
      return i;
    }
  }
  return -1;
}
// at 앞에서 가장 가까운 객체 머리 "<번호> <세대> obj" 를 찾는다 (64KB 앞까지) → { num, gen, start } 또는 null
function pkObjectHeaderBefore(bytes, at) {
  const isDigit = c => c >= 0x30 && c <= 0x39;
  const stop = Math.max(0, at - 65536);
  for (let i = at - 3; i >= stop; i--) {
    if (bytes[i] !== 0x6f || bytes[i + 1] !== 0x62 || bytes[i + 2] !== 0x6a) {
      continue; // "obj" 가 아니다
    }
    let p = i - 1;
    if (p < 0 || !pkIsPdfSpace(bytes[p])) {
      continue; // ("endobj" 는 여기서 걸러진다)
    }
    while (p >= 0 && pkIsPdfSpace(bytes[p])) {
      p--;
    }
    const genEnd = p;
    while (p >= 0 && isDigit(bytes[p])) {
      p--;
    }
    if (p === genEnd || genEnd - p > 5 || p < 0 || !pkIsPdfSpace(bytes[p])) {
      continue;
    }
    const gen = parseInt(bytesToString(bytes.subarray(p + 1, genEnd + 1)), 10);
    while (p >= 0 && pkIsPdfSpace(bytes[p])) {
      p--;
    }
    const numEnd = p;
    while (p >= 0 && isDigit(bytes[p])) {
      p--;
    }
    if (p === numEnd || numEnd - p > 10) {
      continue;
    }
    return {
      num: parseInt(bytesToString(bytes.subarray(p + 1, numEnd + 1)), 10),
      gen,
      start: p + 1
    };
  }
  return null;
}
// 원래 파일 바이트에서 "/PkSig" 가 든 객체를 찾아, 서명의 모양(폼 스트림)인 것만 고른다 → Map(객체 번호 → { ref, start })
// (스트림의 사전은 암호화된 문서에서도 평문이고, 스트림은 객체 스트림에 들어가지 않으므로 바이트를 훑어 찾을 수 있다)
async function pkSignatureFormsInBytes(xref, base) {
  const bytes = base.bytes;
  const needle = [0x2f, 0x50, 0x6b, 0x53, 0x69, 0x67];
  const found = new Map();
  let from = 0;
  for (let hits = 0; hits < 20000; hits++) {
    const at = pkIndexOfBytes(bytes, needle, from);
    if (at < 0) {
      break;
    }
    from = at + needle.length;
    const header = pkObjectHeaderBefore(bytes, at);
    if (!header || found.has(header.num)) {
      continue;
    }
    // 지금 쓰이는 객체의 머리여야 한다 (교차 참조표가 가리키는 자리와 같아야 한다)
    const entry = xref.getEntry(header.num);
    if (!entry || !entry.uncompressed || entry.gen !== header.gen) {
      continue;
    }
    let pos = entry.offset + (base.start || 0);
    while (pos < header.start && pkIsPdfSpace(bytes[pos])) {
      pos++;
    }
    if (pos !== header.start) {
      continue;
    }
    const ref = Ref.get(header.num, header.gen);
    let obj = null;
    try {
      obj = await xref.fetchAsync(ref);
    } catch {
      continue;
    }
    if (!(obj instanceof BaseStream) || !(obj.dict instanceof Dict) || obj.dict.get("PkSig") !== true || !isName(obj.dict.get("Subtype"), "Form")) {
      continue;
    }
    found.set(header.num, {
      ref,
      start: header.start
    });
  }
  return found;
}
// 저장 뒤에도 쓰이는 서명 모양들의 객체 번호: 쪽 내용의 자원에서, 또는 쪽에 남는 주석의 모양에서 (그 안에 겹겹이 든 것까지) 닿는 것
async function pkLiveSignatureForms({
  pdfManager,
  xref,
  changes,
  numPages,
  forms
}) {
  const resolve = async obj => {
    if (!(obj instanceof Ref)) {
      return obj;
    }
    const entry = changes.get(obj);
    return entry ? entry.data : xref.fetchAsync(obj);
  };
  const live = new Set();
  const seen = new RefSet();
  const stack = [];
  const push = value => {
    if (value instanceof Ref || value instanceof Dict || value instanceof BaseStream || Array.isArray(value)) {
      stack.push(value);
    }
  };
  for (let pageIndex = 0; pageIndex < numPages; pageIndex++) {
    const page = await pdfManager.getPage(pageIndex);
    const changed = page.ref instanceof Ref ? changes.get(page.ref)?.data : null;
    const pageDict = changed instanceof Dict ? changed : page.pageDict;
    let resources = changed instanceof Dict ? await resolve(changed.getRaw("Resources")) : null;
    if (!(resources instanceof Dict)) {
      resources = page.resources;
    }
    push(resources);
    const annots = await resolve(pageDict.getRaw("Annots"));
    if (Array.isArray(annots)) {
      for (const item of annots) {
        let dict = null;
        try {
          dict = await resolve(item);
        } catch {}
        if (dict instanceof Dict) {
          push(dict.getRaw("AP"));
          push(dict.getRaw("MK"));
        }
      }
    }
  }
  for (let guard = 0; stack.length > 0; guard++) {
    if (guard > 3000000) {
      throw new Error("too many objects");
    }
    let value = stack.pop();
    if (value instanceof Ref) {
      if (seen.has(value)) {
        continue;
      }
      seen.put(value);
      if (forms.has(value.num)) {
        live.add(value.num);
      }
      try {
        value = await resolve(value);
      } catch {
        continue;
      }
    }
    if (value instanceof BaseStream) {
      value = value.dict;
    }
    if (value instanceof Dict) {
      for (const [key, raw] of value.getRawEntries()) {
        if (key !== "Parent" && key !== "P") {
          push(raw);
        }
      }
    } else if (Array.isArray(value)) {
      for (const raw of value) {
        push(raw);
      }
    }
  }
  return live;
}
// 스트림 객체 하나가 원래 바이트에서 차지하는 구간("번호 세대 obj" 부터 "endobj" 끝까지)과, 그 자리에 쓸 같은 길이의 빈 객체
async function pkStreamObjectExtent(xref, base, form) {
  const bytes = base.bytes;
  let raw = await xref.fetchAsync(form.ref);
  for (let depth = 0; raw && depth < 16; depth++) {
    // 압축·암호를 푸는 겹을 벗겨, 파일 바이트의 한 구간인 바탕 스트림을 찾는다
    if (!(raw instanceof DecodeStream) && Number.isInteger(raw.start) && Number.isInteger(raw.end) && raw.bytes instanceof Uint8Array && raw.bytes.buffer === bytes.buffer && raw.bytes.byteOffset === bytes.byteOffset) {
      break;
    }
    raw = raw.stream;
  }
  if (!raw) {
    return null;
  }
  const start = form.start,
    dataStart = raw.start,
    dataEnd = raw.end;
  if (!(dataStart > start && dataStart - start <= 65536 && dataEnd >= dataStart && dataEnd <= bytes.length)) {
    return null;
  }
  const head = bytesToString(bytes.subarray(start, dataStart));
  if (!/^\d+\s+\d+\s+obj\b/.test(head) || !/stream(?:\r\n|\n|\r)$/.test(head)) {
    return null;
  }
  const tail = /^\s*endstream\s*endobj/.exec(bytesToString(bytes.subarray(dataEnd, Math.min(bytes.length, dataEnd + 64))));
  if (!tail) {
    return null;
  }
  const end = dataEnd + tail[0].length;
  const text = `${form.ref.num} ${form.ref.gen} obj\nnull`;
  const pad = end - start - text.length - 7; // 7: "\nendobj"
  if (pad < 0) {
    return null;
  }
  return {
    start,
    end,
    text: `${text}${" ".repeat(pad)}\nendobj`
  };
}
// 돌려주는 것: { list: [{ start, end, text }], failed } — list: 덮어쓸 자리들 / failed: 지워야 하지만 자리를 알아내지 못한 수
async function pkFindDeadSignatureForms({
  pdfManager,
  xref,
  changes,
  numPages,
  acroForm,
  base
}) {
  const out = {
    list: [],
    failed: 0
  };
  if (!(base?.bytes instanceof Uint8Array)) {
    return out;
  }
  let forms = xref.pkSignatureForms; // (원래 바이트는 바뀌지 않으므로 한 번만 훑는다)
  if (!(forms instanceof Map)) {
    forms = xref.pkSignatureForms = await pkSignatureFormsInBytes(xref, base);
  }
  if (forms.size === 0) {
    return out;
  }
  // 전자서명이 든 문서의 원래 바이트는 건드리지 않는다 (그 서명의 검증이 깨진다)
  if (await pkHasDigitalSignature(xref, acroForm)) {
    return out;
  }
  let live;
  try {
    live = await pkLiveSignatureForms({
      pdfManager,
      xref,
      changes,
      numPages,
      forms
    });
  } catch (ex) {
    warn(`pkLiveSignatureForms: "${ex}".`);
    out.failed = forms.size;
    return out;
  }
  for (const [num, form] of forms) {
    if (live.has(num)) {
      continue;
    }
    let extent = null;
    try {
      extent = await pkStreamObjectExtent(xref, base, form);
    } catch (ex) {
      warn(`pkStreamObjectExtent: "${ex}".`);
    }
    if (extent) {
      out.list.push(extent);
    } else {
      out.failed++;
    }
  }
  return out;
}
// 저장 결과(새로 만든 배열)에서 그 자리들을 덮어쓴다
function pkWipeOutput(array, wipe) {
  let count = 0;
  for (const {
    start,
    end,
    text
  } of wipe.list) {
    if (start < 0 || end > array.length || text.length !== end - start) {
      continue;
    }
    for (let i = 0; i < text.length; i++) {
      array[start + i] = text.charCodeAt(i);
    }
    count++;
  }
  if (pkFlattenLast) {
    pkFlattenLast.wiped = count;
    pkFlattenLast.wipeFailed = wipe.failed + (wipe.list.length - count);
  }
  return array;
}
'''
HELPERS4 = HELPERS_HEAD4 + FLATTEN4

V4_HEAD = V3_HEAD
V4_AFTER = swap(V3_AFTER,
                '      /* ' + MARK + ': 서명·주석 박아 넣기 */\n'
                '      if (pkFlatten && !isPureXfa) {\n',
                '      /* ' + MARK + ': 서명·주석 박아 넣기 */\n'
                '      let pkWipe = null;\n'
                '      if (pkFlatten && !isPureXfa) {\n')
V4_AFTER = swap(V4_AFTER,
                '          pkFlattenLast = { done: 0, skipped: 0, blocked: 0, failedPages: numPages, pages: 0, noAppearance: 0, special: 0, comment: 0, overlap: 0, content: 0 };\n',
                '          pkFlattenLast = pkFlattenEmpty(numPages);\n')
V4_AFTER = swap(V4_AFTER,
                '          warn(`pkFlattenAnnotations: "${ex}".`);\n'
                '        }\n'
                '      }\n'
                '      let xfaData = null;\n',
                '          warn(`pkFlattenAnnotations: "${ex}".`);\n'
                '        }\n'
                '        /* 쓰이지 않게 된 서명의 선 그림이 원래 바이트에 들어 있으면, 저장 결과에서 덮어쓸 자리를 알아 둔다 */\n'
                '        try {\n'
                '          pkWipe = await pkFindDeadSignatureForms({\n'
                '            pdfManager,\n'
                '            xref,\n'
                '            changes,\n'
                '            numPages,\n'
                '            acroForm,\n'
                '            base: stream\n'
                '          });\n'
                '          pkFlattenLast.wipeFailed = pkWipe.failed;\n'
                '        } catch (ex) {\n'
                '          pkWipe = null;\n'
                '          pkFlattenLast.wipeFailed = 1;\n'
                '          warn(`pkFindDeadSignatureForms: "${ex}".`);\n'
                '        }\n'
                '      }\n'
                '      let xfaData = null;\n')
SAVE_EMPTY = (
    '      } else if (changes.size === 0) {\n'
    '        return stream.bytes;\n'
    '      }\n'
)
SAVE_TAIL = (
    '        useXrefStream: isDict(xref.topDict, "XRef")\n'
    '      }).finally(() => {\n'
    '        xref.resetNewTemporaryRef();\n'
    '      });\n'
)
STAMP_DICT = '    stamp.setIfDefined("T", stringToAsciiOrUTF16BE(user));\n'
STAMP_FORM = (
    '    appearanceBuffer.push(areContours ? "F" : "S");\n'
    '    const appearance = appearanceBuffer.join("\\n");\n'
    '    const appearanceStreamDict = new Dict(xref);\n'
)
V4_WORKER = [
    V2_WORKER[0],
    (HELPERS_ANCHOR, HELPERS4 + EDIT_SRC + HELPERS_ANCHOR),
    (SAVE_HEAD, V4_HEAD),
    (SAVE_AFTER_PROMISES, V4_AFTER),
    (
        SAVE_EMPTY,
        '      } else if (changes.size === 0) {\n'
        '        /* ' + MARK + ': 바뀐 것이 없어도, 지울 서명 선 그림이 있으면 사본에서 지워 돌려준다 */\n'
        '        return pkWipe?.list.length ? pkWipeOutput(stream.bytes.slice(), pkWipe) : stream.bytes;\n'
        '      }\n',
    ),
    (
        SAVE_TAIL,
        '        useXrefStream: isDict(xref.topDict, "XRef")\n'
        '      }).then(pkSaved => pkWipe?.list.length ? pkWipeOutput(pkSaved, pkWipe) : pkSaved /* ' + MARK + ' */).finally(() => {\n'
        '        xref.resetNewTemporaryRef();\n'
        '      });\n',
    ),
    (
        STAMP_DICT,
        STAMP_DICT +
        '    if (annotation.isSignature) { /* ' + MARK + ': 서명 도구로 넣은 서명 (저장할 때 그 쪽 전체를 그림으로 바꾼다) */\n'
        '      stamp.set("PkSig", true);\n'
        '    }\n',
    ),
    (
        STAMP_FORM,
        STAMP_FORM +
        '    appearanceStreamDict.set("PkSig", true); /* ' + MARK + ': 서명의 선 그림 (쓰이지 않게 되면 저장 결과에서 지운다) */\n',
    ),
]
V4_MAIN = [
    (
        MAIN_SAVE,
        MAIN_SAVE +
        '      pageRotations: this.pageRotations || null, /* ' + VERSION + ' */\n'
        '      pkFlatten: this.pkFlatten || null, /* ' + MARK + ' */\n'
        '      pkEdits: this.pkEdits || null, /* ' + MARK + ' */\n',
    ),
]


def apply(s, pairs, path):
    for old, new in pairs:
        n = s.count(old)
        if n != 1:
            raise SystemExit("anchor count %d (expected 1) in %s:\n%s" % (n, path, old))
        s = s.replace(old, new)
    return s


def revert(s, pairs, path):
    for old, new in reversed(pairs):
        n = s.count(new)
        if n != 1:
            raise SystemExit("cannot revert the old patch (count %d, expected 1) in %s:\n%s" % (n, path, new))
        s = s.replace(new, old)
    return s


# 끼워 넣은 도움 함수 묶음(박아 넣기 + pk_edit.js)을 잘라 낸다: "/* <판 표시>: 서명·주석 박아 넣기" 부터 작업자 클래스 앞까지.
# (pk_edit.js 는 판마다 내용이 달라 예전 문자열로는 되돌릴 수 없으므로, 이 묶음만은 자리로 찾아 잘라 낸다)
def cut_helpers(s, mark, path):
    a, b = s.find("/* " + mark + ": 서명·주석 박아 넣기"), s.find(HELPERS_ANCHOR)
    if a < 0 or b < a or s.count(HELPERS_ANCHOR) != 1:
        raise SystemExit("cannot find the helper block of the patch (%s) in %s" % (mark, path))
    return s[:a] + s[b:]


def is_helpers(pair):
    return pair[0] == HELPERS_ANCHOR


def patch(path, v1, v2, v3, v4):
    with open(path, encoding="utf-8") as f:
        s = f.read()
    if VERSION in s:
        # 같은 판이라도 도움 함수 묶음(pk_edit.js 포함)이 바뀌었으면 다시 넣는다 (개발 중에 고친 것을 반영하기 위해)
        if all(s.count(new) == 1 for _, new in v4):
            print("already patched:", path)
            return
        for pair in v4:
            if is_helpers(pair):
                a = s.find("/* " + VERSION + ": 서명·주석 박아 넣기")
                b = s.find(HELPERS_ANCHOR)
                if a < 0 or b < a:
                    raise SystemExit("the same patch version with different contents, and it cannot be replaced: " + path)
                s = s[:a] + pair[1][:-len(HELPERS_ANCHOR)] + s[b:]
        if not all(s.count(new) == 1 for _, new in v4):
            raise SystemExit("the same patch version with different contents: " + path)
        with open(path, "w", encoding="utf-8", newline="\n") as f:
            f.write(s)
        print("patch refreshed:", path)
        return
    if V3MARK in s:
        if any(is_helpers(pair) for pair in v3):
            s = cut_helpers(s, V3MARK, path)
        s = revert(s, [pair for pair in v3 if not is_helpers(pair)], path)
        print("v3 patch removed:", path)
    elif V2MARK in s:
        s = revert(s, v2, path)
        print("v2 patch removed:", path)
    elif MARK in s:
        s = revert(s, v1, path)
        print("v1 patch removed:", path)
    if MARK in s:
        raise SystemExit("unknown older patch in " + path)
    s = apply(s, v4, path)
    if VERSION not in s:
        raise SystemExit("version mark missing after patching " + path)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(s)
    print("patched:", path)


patch(os.path.join(root, "build", "pdf.worker.mjs"), V1_WORKER, V2_WORKER, V3_WORKER, V4_WORKER)
patch(os.path.join(root, "build", "pdf.mjs"), V1_MAIN, V2_MAIN, V3_MAIN, V4_MAIN)
print("done")
