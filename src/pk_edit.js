/* PDFVIEWER-PATCH v4: 글자 고치기·가리고 쓰기.
   쪽 내용(content stream)을 읽어 글자 하나하나의 자리를 알아낸다. 고칠 글자는 원래 자리에서 빼되 그 자리만큼 건너뛰게 해서
   뒤따르는 내용의 자리는 그대로 두고, 새 글자는 쪽 내용 끝에 같은 글꼴·크기·색으로 그려 넣는다.
   원래 글꼴에 없는 글자는 호스트가 잘라 준 글꼴 조각(TrueType)을 문서에 넣어 그린다.
   (이 파일은 patch_pdfjs.py 가 pdf.worker.mjs 의 "class WorkerMessageHandler" 앞에 그대로 끼워 넣는다.) */
let pkEditLast = null;
const pkEditedPages = new Set(); // 이번 저장에서 쪽 내용을 새로 쓴 쪽 (우리가 쓴 내용은 q/Q 짝이 맞는다)
const PK_EDIT_MARK = "q %PkEdit\n";
// 서명을 넣어 저장하면서 쪽 전체를 그림으로 바꾼 쪽의 표시 (박아 넣기가 쪽 내용 맨 앞에 써 둔다).
// 그런 쪽은 보이는 것이 그림이고 원래 글자는 보이지 않게 남아 있을 뿐이라, 글자를 고쳐도 화면이 바뀌지 않는다 → 고치지 않는다.
const PK_RASTER_MARK = [0x25, 0x50, 0x6b, 0x52, 0x61, 0x73, 0x74, 0x65, 0x72]; // "%PkRaster"
function pkIsRasterPage(bytes) {
  const last = bytes.length - PK_RASTER_MARK.length;
  for (let i = bytes.indexOf(PK_RASTER_MARK[0]); i >= 0 && i <= last; i = bytes.indexOf(PK_RASTER_MARK[0], i + 1)) {
    let j = 1;
    while (j < PK_RASTER_MARK.length && bytes[i + j] === PK_RASTER_MARK[j]) {
      j++;
    }
    if (j === PK_RASTER_MARK.length) {
      return true;
    }
  }
  return false;
}
const PK_WS = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) {
  PK_WS[c] = 1;
}
const PK_DELIM = new Uint8Array(256);
for (const ch of "()<>[]{}/%") {
  PK_DELIM[ch.charCodeAt(0)] = 1;
}
const PK_KNOWN_OPS = new Set(["b", "B", "b*", "B*", "BDC", "BI", "BMC", "BT", "BX", "c", "cm", "CS", "cs", "d", "d0", "d1", "Do", "DP", "EI", "EMC", "ET", "EX", "f", "F", "f*", "G", "g", "gs", "h", "i", "ID", "j", "J", "K", "k", "l", "m", "M", "MP", "n", "q", "Q", "re", "RG", "rg", "ri", "s", "S", "SC", "sc", "SCN", "scn", "sh", "T*", "Tc", "Td", "TD", "Tf", "Tj", "TJ", "TL", "Tm", "Tr", "Ts", "Tw", "Tz", "v", "w", "W", "W*", "y", "'", '"']);

// ---------------------------------------------------------------------------------------------
// 작은 도구들
// ---------------------------------------------------------------------------------------------
// m1 을 먼저, m2 를 나중에 적용하는 변환
function pkMatMul(m1, m2) {
  return [m1[0] * m2[0] + m1[1] * m2[2], m1[0] * m2[1] + m1[1] * m2[3], m1[2] * m2[0] + m1[3] * m2[2], m1[2] * m2[1] + m1[3] * m2[3], m1[4] * m2[0] + m1[5] * m2[2] + m2[4], m1[4] * m2[1] + m1[5] * m2[3] + m2[5]];
}
function pkMatApply(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}
function pkLatin1(bytes, start = 0, end = bytes.length) {
  let s = "";
  for (let i = start; i < end; i += 8192) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(end, i + 8192)));
  }
  return s;
}
function pkBytes(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    out[i] = str.charCodeAt(i) & 0xff;
  }
  return out;
}
function pkHex(bytes) {
  let s = "<";
  for (const b of bytes) {
    s += (b < 16 ? "0" : "") + b.toString(16);
  }
  return s + ">";
}
function pkNum(v) {
  if (!Number.isFinite(v)) {
    throw new Error("number");
  }
  const r = Math.round(v * 10000) / 10000;
  return numberToPDFString(Object.is(r, -0) ? 0 : r);
}

// ---------------------------------------------------------------------------------------------
// 1. 쪽 내용을 연산자 단위로 나눈다 (바이트 자리와 함께)
// ---------------------------------------------------------------------------------------------
function pkLex(bytes) {
  const n = bytes.length;
  let i = 0;
  const isReg = c => !PK_WS[c] && !PK_DELIM[c];
  const hexVal = c => c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1;
  function skip() {
    for (;;) {
      while (i < n && PK_WS[bytes[i]]) {
        i++;
      }
      if (i < n && bytes[i] === 0x25) {
        while (i < n && bytes[i] !== 10 && bytes[i] !== 13) {
          i++;
        }
        continue;
      }
      return;
    }
  }
  function literal() {
    const start = i++;
    const out = [];
    let depth = 1;
    while (i < n) {
      let c = bytes[i++];
      if (c === 0x5c) {
        if (i >= n) {
          break;
        }
        c = bytes[i++];
        switch (c) {
          case 0x6e:
            out.push(10);
            break;
          case 0x72:
            out.push(13);
            break;
          case 0x74:
            out.push(9);
            break;
          case 0x62:
            out.push(8);
            break;
          case 0x66:
            out.push(12);
            break;
          case 0x0d:
            if (bytes[i] === 0x0a) {
              i++;
            }
            break;
          case 0x0a:
            break;
          default:
            if (c >= 0x30 && c <= 0x37) {
              let v = c - 0x30;
              for (let k = 0; k < 2 && i < n && bytes[i] >= 0x30 && bytes[i] <= 0x37; k++) {
                v = (v << 3) + bytes[i++] - 0x30;
              }
              out.push(v & 0xff);
            } else {
              out.push(c);
            }
        }
      } else if (c === 0x28) {
        depth++;
        out.push(c);
      } else if (c === 0x29) {
        if (--depth === 0) {
          return {
            t: "s",
            v: Uint8Array.from(out),
            start,
            end: i
          };
        }
        out.push(c);
      } else {
        out.push(c); // (줄바꿈 바이트도 그대로 둔다: PDF.js 가 그렇게 읽고, 화면에 보이는 것이 그 결과다)
      }
    }
    throw new Error("string");
  }
  function hexString() {
    const start = i++;
    const out = [];
    let hi = -1;
    while (i < n) {
      const c = bytes[i++];
      if (c === 0x3e) {
        if (hi >= 0) {
          out.push(hi * 16);
        }
        return {
          t: "s",
          v: Uint8Array.from(out),
          start,
          end: i
        };
      }
      const v = hexVal(c);
      if (v < 0) {
        if (PK_WS[c]) {
          continue;
        }
        throw new Error("hex string");
      }
      if (hi < 0) {
        hi = v;
      } else {
        out.push(hi * 16 + v);
        hi = -1;
      }
    }
    throw new Error("hex string");
  }
  function token() {
    const start = i,
      c = bytes[i];
    if (c === 0x28) {
      return literal();
    }
    if (c === 0x3c) {
      if (bytes[i + 1] !== 0x3c) {
        return hexString();
      }
      i += 2;
      const map = new Map(),
        entries = [];
      for (;;) {
        skip();
        if (i >= n) {
          throw new Error("dict");
        }
        if (bytes[i] === 0x3e && bytes[i + 1] === 0x3e) {
          i += 2;
          return {
            t: "d",
            v: map,
            entries,
            start,
            end: i
          };
        }
        const key = token();
        if (key.t !== "N") {
          throw new Error("dict key");
        }
        skip();
        if (i >= n) {
          throw new Error("dict");
        }
        const value = token();
        if (value.t === "op") {
          throw new Error("dict value");
        }
        entries.push({
          key,
          value
        });
        map.set(key.v, value);
      }
    }
    if (c === 0x5b) {
      i++;
      const items = [];
      for (;;) {
        skip();
        if (i >= n) {
          throw new Error("array");
        }
        if (bytes[i] === 0x5d) {
          i++;
          return {
            t: "a",
            v: items,
            start,
            end: i
          };
        }
        items.push(token());
      }
    }
    if (c === 0x2f) {
      i++;
      let name = "";
      while (i < n && isReg(bytes[i])) {
        if (bytes[i] === 0x23 && hexVal(bytes[i + 1]) >= 0 && hexVal(bytes[i + 2]) >= 0) {
          name += String.fromCharCode(hexVal(bytes[i + 1]) * 16 + hexVal(bytes[i + 2]));
          i += 3;
        } else {
          name += String.fromCharCode(bytes[i++]);
        }
      }
      return {
        t: "N",
        v: name,
        start,
        end: i
      };
    }
    if (PK_DELIM[c]) {
      throw new Error("delimiter");
    }
    let j = i;
    while (j < n && isReg(bytes[j])) {
      j++;
    }
    const s = pkLatin1(bytes, i, j);
    i = j;
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(s)) {
      return {
        t: "n",
        v: parseFloat(s),
        start,
        end: j
      };
    }
    // "12Tf" 처럼 숫자에 연산자가 붙어 있는 경우: PDF.js 처럼 숫자까지만 읽고, 나머지는 다음 토큰으로 둔다
    const glued = /^([+-]?(?:\d+\.?\d*|\.\d+))([^-+].*)$/.exec(s);
    if (glued) {
      i = start + glued[1].length;
      return {
        t: "n",
        v: parseFloat(glued[1]),
        start,
        end: i
      };
    }
    if (/^[+-.\d]/.test(s)) {
      throw new Error("number"); // 숫자처럼 시작하지만 숫자가 아닌 것: 프로그램마다 다르게 읽으므로 이 쪽은 건드리지 않는다
    }
    if (s === "true" || s === "false" || s === "null") {
      return {
        t: "k",
        v: s,
        start,
        end: j
      };
    }
    return {
      t: "op",
      v: s,
      start,
      end: j
    };
  }
  function plausible(pos) {
    const save = i;
    i = pos;
    try {
      for (let k = 0; k < 24; k++) {
        skip();
        if (i >= n) {
          return true;
        }
        const t = token();
        if (t.t === "op") {
          return PK_KNOWN_OPS.has(t.v);
        }
      }
      return false;
    } catch {
      return false;
    } finally {
      i = save;
    }
  }
  // 쪽 내용 안에 박힌 그림(BI ... ID 자료 EI): 자료의 끝을 찾아 건너뛴다
  function inlineImage() {
    let length = -1;
    for (;;) {
      skip();
      if (i >= n) {
        throw new Error("inline image");
      }
      const t = token();
      if (t.t === "op") {
        if (t.v === "ID") {
          break;
        }
        throw new Error("inline image");
      }
      if (t.t === "N" && (t.v === "L" || t.v === "Length")) {
        skip();
        const v = token();
        if (v.t === "n") {
          length = v.v;
        }
      }
    }
    if (i < n && PK_WS[bytes[i]]) {
      i += bytes[i] === 13 && bytes[i + 1] === 10 ? 2 : 1;
    }
    const dataStart = i;
    if (length >= 0 && dataStart + length <= n) {
      let j = dataStart + length;
      while (j < n && PK_WS[bytes[j]]) {
        j++;
      }
      if (bytes[j] === 0x45 && bytes[j + 1] === 0x49) {
        i = j + 2;
        return;
      }
    }
    for (let j = dataStart; j + 1 < n; j++) {
      if (bytes[j] === 0x45 && bytes[j + 1] === 0x49 && (j === dataStart || PK_WS[bytes[j - 1]]) && (j + 2 >= n || PK_WS[bytes[j + 2]] || PK_DELIM[bytes[j + 2]]) && plausible(j + 2)) {
        i = j + 2;
        return;
      }
    }
    throw new Error("inline image");
  }
  const ops = [];
  let args = [];
  for (;;) {
    skip();
    if (i >= n) {
      break;
    }
    const t = token();
    if (t.t !== "op") {
      args.push(t);
      continue;
    }
    if (t.v === "BI") {
      inlineImage();
      ops.push({
        name: "BI",
        start: t.start,
        opStart: t.start,
        end: i,
        args: []
      });
      args = [];
      continue;
    }
    ops.push({
      name: t.v,
      start: args.length ? args[0].start : t.start,
      opStart: t.start,
      end: t.end,
      args
    });
    args = [];
  }
  return ops;
}

// ---------------------------------------------------------------------------------------------
// 2. 쪽 내용 읽기와 글자 해석
// ---------------------------------------------------------------------------------------------
async function pkPageBytes(resolve, pageDict) {
  const first = await resolve(pageDict.getRaw("Contents"));
  const list = [];
  if (first instanceof BaseStream) {
    list.push(first);
  } else if (Array.isArray(first)) {
    for (const item of first) {
      const s = await resolve(item);
      if (s instanceof BaseStream) {
        list.push(s);
      }
    }
  }
  const parts = [];
  let total = 0;
  for (const s of list) {
    let b = null;
    if (s.isAsync) {
      b = await s.asyncGetBytes();
    }
    if (!b) {
      s.reset();
      b = s.getBytes();
    }
    parts.push(b);
    total += b.length + 1;
  }
  const out = new Uint8Array(total);
  let p = 0;
  for (const b of parts) {
    out.set(b, p);
    p += b.length;
    out[p++] = 10; // 내용 조각 사이는 낱말 경계다
  }
  return out;
}
function pkContentsDescriptor(raw, fetched) {
  const one = r => r instanceof Ref ? [r.num, r.gen] : null;
  if (raw === undefined || raw === null) {
    return []; // 내용이 없는 쪽
  }
  if (raw instanceof Ref && !Array.isArray(fetched)) {
    return [one(raw)];
  }
  const arr = Array.isArray(fetched) ? fetched : Array.isArray(raw) ? raw : null;
  if (!arr) {
    return null;
  }
  const out = arr.map(one);
  return out.includes(null) ? null : out;
}
// 글자 그리기 연산 하나하나에 대해, 글자마다의 자리(쪽 좌표)·너비·유니코드와 그때의 글꼴·색 상태를 구한다
async function pkTextModel(bytes, ops, env) {
  const {
    evaluator,
    resources,
    task
  } = env;
  const extG = resources instanceof Dict ? resources.get("ExtGState") : null;
  const props = resources instanceof Dict ? resources.get("Properties") : null;
  const fontRes = resources instanceof Dict ? resources.get("Font") : null;
  const fontCache = new Map();
  async function loadFont(name, ref = null) {
    const raw = ref || (fontRes instanceof Dict ? fontRes.getRaw(name) : null);
    const key = raw instanceof Ref ? raw.toString() : `n:${name}`;
    let entry = fontCache.get(key);
    if (!entry) {
      let font = null,
        translated = null;
      try {
        translated = await evaluator.loadFont(name, raw instanceof Ref ? raw : null, resources, task);
        font = translated?.font || null;
      } catch (ex) {
        warn(`pkTextModel: font "${name}": "${ex}".`);
      }
      entry = {
        font: font && !(font instanceof ErrorFont) ? font : null,
        key
      };
      if (entry.font && !pkFontHasFile.has(entry.font)) {
        // 문서에 글꼴 파일이 들어 있는가 (PDF.js 가 그 파일을 읽지 못한 경우를 "글꼴 파일 없음"과 구별하려고 적어 둔다)
        let hasFile = true; // 알 수 없으면 조심하는 쪽으로: 들어 있다고 친다
        try {
          const dict = translated?.dict;
          if (dict instanceof Dict) {
            const kids = dict.get("DescendantFonts");
            const base = Array.isArray(kids) && kids.length ? dict.xref.fetchIfRef(kids[0]) : dict;
            const fd = base instanceof Dict ? base.get("FontDescriptor") : null;
            hasFile = fd instanceof Dict && (fd.has("FontFile") || fd.has("FontFile2") || fd.has("FontFile3"));
          }
        } catch {
          hasFile = true;
        }
        pkFontHasFile.set(entry.font, hasFile);
      }
      fontCache.set(key, entry);
    }
    return entry;
  }
  let st = {
    ctm: [1, 0, 0, 1, 0, 0],
    tc: 0,
    tw: 0,
    tz: 1,
    tl: 0,
    ts: 0,
    tr: 0,
    fn: null,
    fo: null,
    fk: null,
    fs: 0,
    fill: null,
    fillCs: null,
    stroke: null,
    strokeCs: null,
    lw: null,
    gsn: []
  };
  const stack = [];
  let tm = [1, 0, 0, 1, 0, 0],
    tlm = tm,
    inText = false,
    underflow = false,
    unreliable = false,
    compat = 0,
    // BX ... EX (모르는 연산을 허용하는 구간) 깊이
    lost = false; // 지금 글자 자리를 모른다 (글꼴을 읽지 못한 글자가 그려진 뒤)
  const marked = [];
  const shows = [];
  const raw = op => pkLatin1(bytes, op.start, op.end);
  function show(op, idx, kind, arg) {
    const font = st.fo;
    let actual = null;
    for (let m = marked.length - 1; m >= 0; m--) {
      if (marked[m].actual) {
        actual = marked[m];
        break;
      }
    }
    const rec = {
      op: idx,
      kind,
      font,
      fk: st.fk,
      fn: st.fn,
      fs: st.fs,
      tc: st.tc,
      tw: st.tw,
      th: st.tz,
      ts: st.ts,
      tr: st.tr,
      fill: st.fill,
      stroke: st.stroke,
      lw: st.lw,
      gsn: st.gsn,
      actual,
      L: null,
      items: [],
      ok: false,
      odd: false,
      vertical: !!font?.vertical,
      cs: Math.sqrt(Math.abs(st.ctm[0] * st.ctm[3] - st.ctm[1] * st.ctm[2])) || 1 // 좌표계의 배율 (선 굵기를 쪽 좌표로 옮길 때 쓴다)
    };
    shows.push(rec);
    if (!arg || lost) {
      return;
    }
    if (!font || !(Math.abs(st.fs) > 1e-9) || !(Math.abs(st.tz) > 1e-9)) {
      // 글꼴을 모르면 이 글자들이 얼마나 나아가는지 알 수 없다 → 자리를 다시 잡는 연산이 나올 때까지 뒤따르는 글자의 자리도 모른다
      lost = true;
      return;
    }
    const fm0 = (font.fontMatrix || FONT_IDENTITY_MATRIX)[0];
    // 글자 정보(ToUnicode)가 없는 글꼴: PDF.js 는 글자 번호를 그대로 유니코드로 친다 → 무슨 글자인지 모르는 것이다
    const identity = font.toUnicode instanceof IdentityToUnicodeMap;
    const M0 = pkMatMul(tm, st.ctm);
    rec.L = [M0[0], M0[1], M0[2], M0[3]];
    const list = arg.t === "a" ? arg.v : [arg];
    for (const it of list) {
      if (it.t === "n") {
        const d = -it.v / 1000 * st.fs;
        tm = pkMatMul(rec.vertical ? [1, 0, 0, 1, 0, d] : [1, 0, 0, 1, d * st.tz, 0], tm);
        rec.items.push({
          num: it.v
        });
        continue;
      }
      if (it.t !== "s") {
        rec.odd = true;
        continue;
      }
      const str = pkLatin1(it.v);
      const glyphs = font.charsToGlyphs(str);
      const pos = font.getCharPositions(str);
      const out = [];
      for (let g = 0; g < glyphs.length; g++) {
        const glyph = glyphs[g];
        const M = pkMatMul(tm, st.ctm);
        const [ox, oy] = pkMatApply(M, 0, st.ts);
        let w,
          dx = 0,
          dy = 0;
        const extra = st.tc + (glyph.isSpace ? st.tw : 0);
        if (rec.vertical) {
          w = (glyph.vmetric ? glyph.vmetric[0] : -glyph.width) * fm0;
          dy = w * st.fs + extra;
        } else {
          w = glyph.width * fm0;
          dx = (w * st.fs + extra) * st.tz;
        }
        const code = glyph.originalCharCode;
        let u = glyph.unicode;
        const known = !identity && font.toUnicode.has(code) && typeof u === "string" && u.length > 0 && u.codePointAt(0) >= 0x20 && u !== "�";
        if (!known) {
          u = "�";
        }
        out.push({
          b0: pos[g][0],
          b1: pos[g][1],
          u,
          known,
          w,
          sp: !!glyph.isSpace,
          ox,
          oy,
          ax: dx * M[0] + dy * M[2],
          ay: dx * M[1] + dy * M[3],
          code
        });
        tm = pkMatMul([1, 0, 0, 1, dx, dy], tm);
      }
      rec.items.push({
        tok: it,
        glyphs: out
      });
    }
    rec.ok = true;
  }
  for (let idx = 0; idx < ops.length; idx++) {
    const op = ops[idx],
      a = op.args;
    const N = k => {
      const t = a[a.length - k];
      return t && t.t === "n" ? t.v : NaN;
    };
    const nextLine = (tx, ty) => {
      tlm = pkMatMul([1, 0, 0, 1, tx, ty], tlm);
      tm = tlm;
      lost = false;
    };
    // 숫자 하나를 받는 연산. 숫자가 없으면 읽는 프로그램마다 다르게 다룬다(건너뛰거나 앞의 값을 끌어다 쓴다) → 이 쪽은 고치지 않는다
    const one = fallback => {
      const v = N(1);
      if (Number.isFinite(v)) {
        return v;
      }
      unreliable = true;
      return fallback;
    };
    // 글자를 그리는 연산의 글자열: 꼴이 맞지 않으면 이 쪽은 고치지 않는다
    const shown = want => {
      const t = a.at(-1);
      if (t?.t === want) {
        return t;
      }
      unreliable = true;
      return null;
    };
    switch (op.name) {
      case "q":
        stack.push(st);
        st = {
          ...st
        };
        break;
      case "Q":
        if (stack.length) {
          st = stack.pop();
        } else {
          underflow = true;
        }
        break;
      case "cm":
        {
          const m = [N(6), N(5), N(4), N(3), N(2), N(1)];
          if (m.every(Number.isFinite)) {
            st.ctm = pkMatMul(m, st.ctm);
          } else {
            unreliable = true;
          }
          break;
        }
      case "BT":
        tm = tlm = [1, 0, 0, 1, 0, 0];
        inText = true;
        lost = false;
        break;
      case "ET":
        inText = false;
        break;
      case "Tf":
        {
          const nameTok = a[a.length - 2];
          st.fs = N(1);
          st.fn = nameTok?.t === "N" ? nameTok.v : null;
          const f = st.fn !== null ? await loadFont(st.fn) : null;
          st.fo = f?.font || null;
          st.fk = f?.key || null;
          if (!Number.isFinite(st.fs) || st.fn === null) {
            st.fs = 0;
            unreliable = true;
          }
          break;
        }
      case "Tc":
        st.tc = one(0);
        break;
      case "Tw":
        st.tw = one(0);
        break;
      case "Tz":
        st.tz = one(100) / 100;
        break;
      case "TL":
        st.tl = one(0);
        break;
      case "Ts":
        st.ts = one(0);
        break;
      case "Tr":
        st.tr = one(0);
        break;
      case "Td":
      case "TD":
        {
          const tx = N(2),
            ty = N(1);
          if (!Number.isFinite(tx) || !Number.isFinite(ty)) {
            unreliable = true;
            break;
          }
          if (op.name === "TD") {
            st.tl = -ty;
          }
          nextLine(tx, ty);
          break;
        }
      case "Tm":
        {
          const m = [N(6), N(5), N(4), N(3), N(2), N(1)];
          if (m.every(Number.isFinite)) {
            tm = tlm = m;
            lost = false;
          } else {
            unreliable = true;
          }
          break;
        }
      case "T*":
        nextLine(0, -st.tl);
        break;
      case "Tj":
        show(op, idx, "Tj", shown("s"));
        break;
      case "TJ":
        show(op, idx, "TJ", shown("a"));
        break;
      case "'":
        nextLine(0, -st.tl);
        show(op, idx, "'", shown("s"));
        break;
      case '"':
        if (Number.isFinite(N(3)) && Number.isFinite(N(2))) {
          st.tw = N(3);
          st.tc = N(2);
        } else {
          unreliable = true;
        }
        nextLine(0, -st.tl);
        show(op, idx, '"', shown("s"));
        break;
      case "g":
      case "rg":
      case "k":
        // (색 공간도 함께 바뀐다: 뒤에 sc/scn 만 따로 나오면 이 색 공간의 값이다)
        st.fill = raw(op);
        st.fillCs = op.name === "g" ? "/DeviceGray cs" : op.name === "rg" ? "/DeviceRGB cs" : "/DeviceCMYK cs";
        break;
      case "cs":
        st.fillCs = raw(op);
        st.fill = st.fillCs;
        break;
      case "sc":
      case "scn":
        st.fill = (st.fillCs ? st.fillCs + " " : "") + raw(op);
        break;
      case "G":
      case "RG":
      case "K":
        st.stroke = raw(op);
        st.strokeCs = op.name === "G" ? "/DeviceGray CS" : op.name === "RG" ? "/DeviceRGB CS" : "/DeviceCMYK CS";
        break;
      case "CS":
        st.strokeCs = raw(op);
        st.stroke = st.strokeCs;
        break;
      case "SC":
      case "SCN":
        st.stroke = (st.strokeCs ? st.strokeCs + " " : "") + raw(op);
        break;
      case "w":
        st.lw = Number.isFinite(N(1)) ? N(1) : st.lw;
        break;
      case "gs":
        {
          const t = a.at(-1);
          if (t?.t !== "N") {
            break;
          }
          let d = null;
          try {
            d = extG instanceof Dict ? extG.get(t.v) : null;
          } catch {}
          if (d instanceof Dict) {
            const f = d.get("Font");
            if (Array.isArray(f) && f.length >= 2) {
              const entry = f[0] instanceof Ref ? await loadFont(t.v, f[0]) : null;
              st.fo = entry?.font || null;
              st.fk = entry?.key || null;
              st.fn = null; // 쪽 자원의 이름으로는 가리킬 수 없는 글꼴
              st.fs = typeof f[1] === "number" ? f[1] : 0;
            }
            if (typeof d.get("LW") === "number") {
              st.lw = d.get("LW");
            }
            if (!d.has("SMask") || isName(d.get("SMask"), "None")) {
              st.gsn = st.gsn.filter(x => x !== t.v).concat(t.v);
            }
          }
          break;
        }
      case "BMC":
        marked.push({
          op: idx,
          actual: false,
          inline: false
        });
        break;
      case "BDC":
        {
          const p = a.at(-1);
          let actual = false;
          if (p?.t === "d") {
            actual = p.v.has("ActualText");
          } else if (p?.t === "N" && props instanceof Dict) {
            try {
              const d = props.get(p.v);
              actual = d instanceof Dict && d.has("ActualText");
            } catch {}
          }
          marked.push({
            op: idx,
            actual,
            inline: p?.t === "d"
          });
          break;
        }
      case "EMC":
        marked.pop();
        break;
      case "BX":
        compat++;
        break;
      case "EX":
        compat = Math.max(0, compat - 1);
        break;
      default:
        // 모르는 연산: 무엇을 하는지 알 수 없으므로(읽는 프로그램마다 다를 수 있다) 이 쪽은 고치지 않는다
        if (!PK_KNOWN_OPS.has(op.name) && compat === 0) {
          unreliable = true;
        }
    }
  }
  return {
    shows,
    depthEnd: stack.length,
    underflow,
    unreliable,
    inTextEnd: inText,
    markedEnd: marked.length
  };
}
function pkPageProblem(model) {
  // 우리 그림을 덧붙이려면 원래 내용을 q ... Q 로 감싸야 한다. 짝이 안 맞거나 글자 묶음이 열린 채 끝나면 감쌀 수 없다
  if (model.underflow || model.inTextEnd || model.markedEnd > 0 || model.unreliable) {
    return "structure";
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// 3. 글자를 줄로 묶는다 (화면에서 고칠 단위)
// ---------------------------------------------------------------------------------------------
function pkShowGeom(sh) {
  if (sh.geom === undefined) {
    const sx = Math.hypot(sh.L[0], sh.L[1]),
      sy = Math.hypot(sh.L[2], sh.L[3]);
    if (!(sx > 1e-9) || !(sy > 1e-9)) {
      sh.geom = null;
    } else {
      const dir = Math.sign(sh.fs * sh.th) || 1;
      sh.geom = {
        sx,
        sy,
        size: Math.abs(sh.fs) * sy,
        ux: sh.L[0] / sx * dir,
        uy: sh.L[1] / sx * dir,
        nx: sh.L[2] / sy * Math.sign(sh.fs),
        ny: sh.L[3] / sy * Math.sign(sh.fs)
      };
    }
  }
  return sh.geom;
}
function pkBuildLines(model) {
  const lines = [];
  let cur = null;
  for (let s = 0; s < model.shows.length; s++) {
    const sh = model.shows[s];
    if (!sh.ok || !sh.L || sh.vertical || sh.font.isType3Font || sh.tr === 3 || sh.tr === 7) {
      cur = sh.ok ? cur : null;
      continue;
    }
    const geom = pkShowGeom(sh);
    if (!geom) {
      continue;
    }
    for (let k = 0; k < sh.items.length; k++) {
      const glyphs = sh.items[k].glyphs;
      if (!glyphs) {
        continue;
      }
      for (let g = 0; g < glyphs.length; g++) {
        const gl = glyphs[g];
        const atom = {
          s,
          k,
          g,
          text: gl.u,
          known: gl.known,
          ox: gl.ox,
          oy: gl.oy,
          ex: gl.ox + gl.ax,
          ey: gl.oy + gl.ay
        };
        let joined = false;
        if (cur) {
          const dot = cur.ux * geom.ux + cur.uy * geom.uy;
          const rx = atom.ox - cur.ex,
            ry = atom.oy - cur.ey;
          const along = rx * cur.ux + ry * cur.uy;
          const perp = Math.abs(rx * cur.uy - ry * cur.ux);
          const ratio = geom.size / cur.size;
          // 여기서는 바로 붙어 있는 글자만 잇는다. 벌어진 조각들은 아래에서 자리(가까운 순서)로 잇는다
          if (dot > 0.995 && ratio > 0.8 && ratio < 1.25 && perp < 0.25 * cur.size && along > -0.6 * cur.size && along <= 0.22 * cur.size) {
            cur.atoms.push(atom);
            joined = true;
          }
        }
        if (!joined) {
          cur = {
            atoms: [atom],
            ux: geom.ux,
            uy: geom.uy,
            nx: geom.nx,
            ny: geom.ny,
            size: geom.size
          };
          lines.push(cur);
        }
        cur.ex = atom.ex;
        cur.ey = atom.ey;
      }
    }
  }
  // 쪽 내용의 순서로는 떨어져 있어도, 같은 밑줄 위에서 바로 이어지는 조각은 한 줄로 합친다
  // (고친 글자는 쪽 내용의 끝에 그려지므로, 한 번 고친 줄은 내용 순서로는 여러 조각이다)
  for (const a of lines) {
    if (a.dead) {
      continue;
    }
    for (let guard = 0; guard < 200; guard++) {
      let best = null,
        bestGap = Infinity;
      for (const b of lines) {
        if (b === a || b.dead) {
          continue;
        }
        const ratio = b.size / a.size;
        if (a.ux * b.ux + a.uy * b.uy <= 0.995 || ratio <= 0.8 || ratio >= 1.25) {
          continue;
        }
        const first = b.atoms[0];
        const rx = first.ox - a.ex,
          ry = first.oy - a.ey;
        const along = rx * a.ux + ry * a.uy;
        const perp = Math.abs(rx * a.uy - ry * a.ux);
        // 글자 한 자 너비를 넘게 벌어진 조각은 잇지 않는다 (표의 옆 칸, 여러 단으로 짠 글의 옆 단일 수 있다)
        if (perp < 0.25 * a.size && along > -0.3 * a.size && along < 1.0 * a.size && Math.abs(along) < bestGap) {
          best = b;
          bestGap = Math.abs(along);
        }
      }
      if (!best) {
        break;
      }
      const first = best.atoms[0],
        last = a.atoms.at(-1);
      if (bestGap > 0.22 * a.size && (first.ox - a.ex) * a.ux + (first.oy - a.ey) * a.uy > 0 && !/\s$/.test(last.text) && !/^\s/.test(first.text)) {
        a.atoms.push({
          virt: true,
          text: " ",
          known: true,
          ox: a.ex,
          oy: a.ey,
          ex: first.ox,
          ey: first.oy
        });
      }
      a.atoms.push(...best.atoms);
      a.ex = best.ex;
      a.ey = best.ey;
      best.dead = true;
    }
  }
  const out = [];
  for (const line of lines) {
    if (line.dead) {
      continue;
    }
    line.text = line.atoms.map(a => a.text).join("");
    if (!line.text.trim()) {
      continue;
    }
    const first = line.atoms[0];
    line.id = `${first.s}.${first.k}.${first.g}.${line.atoms.length}`;
    out.push(line);
  }
  return out;
}
function pkRgbOf(fill) {
  if (!fill) {
    return [0, 0, 0];
  }
  const parts = fill.trim().split(/\s+/);
  const opName = parts.at(-1);
  const nums = [];
  for (let i = parts.length - 2; i >= 0; i--) {
    const v = parseFloat(parts[i]);
    if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(parts[i])) {
      break;
    }
    nums.unshift(Math.min(1, Math.max(0, v)));
  }
  if ((opName === "g" || nums.length === 1) && nums.length >= 1) {
    return [nums[0], nums[0], nums[0]];
  }
  if (nums.length === 3) {
    return nums;
  }
  if (nums.length === 4) {
    return [(1 - nums[0]) * (1 - nums[3]), (1 - nums[1]) * (1 - nums[3]), (1 - nums[2]) * (1 - nums[3])];
  }
  return [0, 0, 0];
}
function pkFontStyle(font) {
  const name = String(font?.name || "");
  return {
    name,
    serif: !!font?.isSerifFont || /batang|myeongjo|myungjo|mincho|ming|song|serif|times|roman|garamond|georgia|바탕|명조|궁서/i.test(name) && !/sans/i.test(name),
    bold: !!font?.bold || !!font?.black || /bold|black|heavy|extrab|semib|demi/i.test(name),
    italic: !!font?.italic || /italic|oblique/i.test(name),
    mono: !!font?.isMonospace
  };
}
function pkLineInfo(line, model) {
  const firstReal = line.atoms.find(a => !a.virt);
  const sh = model.shows[firstReal.s];
  const font = sh.font;
  const asc = Math.min(1.1, Math.max(0.5, Math.abs(font.ascent) || 0.8));
  const desc = -Math.min(0.5, Math.max(0.05, Math.abs(font.descent) || 0.2));
  let unknown = 0,
    real = 0,
    actualByName = false;
  for (const a of line.atoms) {
    if (a.virt) {
      continue;
    }
    real++;
    if (!a.known) {
      unknown++;
    }
    const act = model.shows[a.s].actual;
    if (act && !act.inline) {
      actualByName = true;
    }
  }
  let why = null;
  if (unknown > real * 0.3) {
    why = "unicode"; // 글자 정보(유니코드)가 없는 글꼴: 무슨 글자인지 알 수 없다
  } else if (actualByName) {
    why = "actual";
  }
  const first = line.atoms[0];
  return {
    id: line.id,
    text: line.text,
    p0: [first.ox, first.oy],
    p1: [line.ex, line.ey],
    n: [line.nx, line.ny],
    size: line.size,
    asc,
    desc,
    rgb: pkRgbOf(sh.fill),
    style: pkFontStyle(font),
    editable: !why,
    why
  };
}

// ---------------------------------------------------------------------------------------------
// 4. 글자를 글꼴의 글자 번호로 바꾸기 (원래 글꼴 / 넣어 주는 글꼴)
// ---------------------------------------------------------------------------------------------
// 전각으로 짜는 글자(한글·한자·가나 등)인가
function pkWideChar(cp) {
  return cp >= 0x1100 && cp <= 0x115f || cp >= 0x2e80 && cp <= 0x303e || cp >= 0x3041 && cp <= 0x33ff || cp >= 0x3400 && cp <= 0x4dbf || cp >= 0x4e00 && cp <= 0x9fff || cp >= 0xac00 && cp <= 0xd7a3 || cp >= 0xf900 && cp <= 0xfaff || cp >= 0xff01 && cp <= 0xff60 || cp >= 0xffe0 && cp <= 0xffe6 || cp >= 0x20000 && cp <= 0x3fffd;
}
// 글꼴 파일(hmtx)에 적힌 글자의 실제 너비 (글꼴 크기 1일 때). 알 수 없으면 null
const pkHmtx = new WeakMap();
function pkGlyphAdvance(font, glyphId) {
  let t = pkHmtx.get(font);
  if (t === undefined) {
    t = null;
    try {
      const data = font.data instanceof Uint8Array ? font.data : font.data ? new Uint8Array(font.data) : null;
      if (data && data.length > 12) {
        const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
        let hmtx = -1,
          hmtxLength = 0,
          count = 0,
          unitsPerEm = 0;
        const numTables = view.getUint16(4);
        for (let i = 0, p = 12; i < numTables && p + 16 <= data.length; i++, p += 16) {
          const tag = String.fromCharCode(data[p], data[p + 1], data[p + 2], data[p + 3]);
          const offset = view.getUint32(p + 8),
            length = view.getUint32(p + 12);
          if (tag === "hmtx") {
            hmtx = offset;
            hmtxLength = length;
          } else if (tag === "hhea" && length >= 36) {
            count = view.getUint16(offset + 34);
          } else if (tag === "head" && length >= 20) {
            unitsPerEm = view.getUint16(offset + 18);
          }
        }
        if (hmtx >= 0 && count > 0 && unitsPerEm > 0 && count * 4 <= hmtxLength && hmtx + hmtxLength <= data.length) {
          t = {
            view,
            hmtx,
            count,
            unitsPerEm
          };
        }
      }
    } catch {
      t = null;
    }
    pkHmtx.set(font, t);
  }
  if (!t || !Number.isInteger(glyphId) || glyphId < 0) {
    return null;
  }
  return t.view.getUint16(t.hmtx + Math.min(glyphId, t.count - 1) * 4) / t.unitsPerEm;
}
const pkFontHasFile = new WeakMap(); // 글꼴 → 문서에 그 글꼴의 파일이 들어 있는가 (pkTextModel 이 글꼴을 읽을 때 적는다)
const pkEncoders = new WeakMap();
function pkEncoder(font) {
  let enc = pkEncoders.get(font);
  if (enc) {
    return enc;
  }
  const rev = new Map(); // 유니코드 → 글자 번호
  try {
    if (font.toUnicode instanceof IdentityToUnicodeMap) {
      throw new Error("no character information"); // 글자 번호만 있고 무슨 글자인지는 모르는 글꼴
    }
    font.toUnicode.forEach(charCode => {
      const s = font.toUnicode.get(charCode);
      if (typeof s !== "string" || !s) {
        return;
      }
      const cp = s.codePointAt(0);
      if (String.fromCodePoint(cp).length !== s.length) {
        return; // 글자 하나가 여러 글자로 풀리는 것(합자)은 쓰지 않는다
      }
      if (!rev.has(cp)) {
        rev.set(cp, charCode);
      }
    });
  } catch {}
  const cache = new Map();
  enc = {
    // 돌려주는 값: { bytes, w(글꼴 크기 1일 때 너비), sp } 또는 null(이 글꼴로는 못 쓴다)
    encode(cp, observed) {
      if (cache.has(cp)) {
        return cache.get(cp);
      }
      let out = null;
      try {
        const charCode = rev.get(cp);
        if (charCode !== undefined && !font.isType3Font && !font.vertical) {
          let bytes;
          if (font.cMap) {
            const len = font.cMap.getCharCodeLength(charCode);
            bytes = new Uint8Array(len);
            for (let i = 0, v = charCode; i < len; i++, v = Math.floor(v / 256)) {
              bytes[len - 1 - i] = v & 0xff;
            }
          } else if (charCode <= 0xff) {
            bytes = Uint8Array.of(charCode);
          }
          const glyphs = bytes ? font.charsToGlyphs(pkLatin1(bytes)) : null;
          if (glyphs && glyphs.length === 1 && glyphs[0].originalCharCode === charCode) {
            const glyph = glyphs[0];
            const blank = cp === 0x20 || cp === 0xa0 || cp === 0x3000;
            const declared = glyph.width * (font.fontMatrix || FONT_IDENTITY_MATRIX)[0]; // 문서가 말하는 너비 (읽는 프로그램이 나아가는 거리)
            let available = !!observed?.has(charCode); // 이 쪽에서 이미 쓰인 글자: 글꼴에 있고 너비도 맞는 것이다
            if (!available) {
              // 너비를 믿을 수 있어야 한다. 쓰이지 않은 글자의 너비를 0으로 적거나 아예 빼 둔 문서가 많고,
              // 그런 글자를 쓰면 한 자리에 겹쳐 찍히거나 사이가 벌어진다 (빠진 너비를 어떻게 채우는지도 프로그램마다 다르다)
              let widthCode = charCode;
              if (font.cMap?.contains(charCode)) {
                widthCode = font.cMap.lookup(charCode);
                if (typeof widthCode === "string") {
                  widthCode = convertCidString(charCode, widthCode);
                }
              }
              const explicit = typeof font.widths?.[widthCode] === "number" && font.widths[widthCode] > 0;
              if (font.missingFile) {
                // 글꼴 파일이 문서에 없다: 너비가 적혀 있는 글자, 또는 (한글·한자 글꼴에서) 기본 너비가 전각인 전각 글자.
                // 글꼴 파일이 들어 있는데 PDF.js 가 읽지 못한 것이면 쓰지 않는다: 여기서는 대신 쓰는 글꼴로 보이지만,
                // 그 파일을 읽는 다른 프로그램에서는 조각에 없는 글자가 빈 네모로 나온다
                available = pkFontHasFile.get(font) === false && (explicit || !!font.composite && pkWideChar(cp) && Math.abs(declared - 1) < 0.01);
              } else if (glyph.isInFont) {
                const renderer = font.renderer;
                const {
                  glyphId
                } = lookupCmap(renderer.cmap, glyph.fontChar);
                // 겹글자 글꼴은 기본 너비(DW)와 같은 글자의 너비를 적지 않는다 → 글꼴 파일에 적힌 실제 너비와 맞으면 믿는다
                const real = pkGlyphAdvance(font, glyphId);
                const widthOk = explicit || !!font.composite && declared > 0 && real !== null && Math.abs(real - declared) <= 0.02 + 0.02 * declared;
                if (widthOk && blank) {
                  available = true;
                } else if (widthOk) {
                  // 글꼴 조각에 그 글자의 그림이 실제로 들어 있는지 본다: 번호만 있고 그림이 빈 경우가 있고, 글꼴에 없는 번호가
                  // "글자 없음"(.notdef) 그림에 이어져 있는 경우도 있다 → 실제로 윤곽을 만들어 보아, 그릴 것이 있어야 쓴다
                  const code = renderer.glyphs[glyphId];
                  if (glyphId !== 0 && code?.length > 0 && code[0] !== 14) {
                    const path = renderer.compileGlyph(code, glyphId);
                    available = path?.length > 1; // (윤곽을 닫는 명령 하나만 있으면 빈 그림이다)
                  }
                }
              }
            }
            if (available) {
              out = {
                bytes,
                w: declared,
                sp: !!glyph.isSpace
              };
            }
          }
        }
      } catch {
        out = null;
      }
      if (out) {
        cache.set(cp, out); // (쓸 수 없다는 결과는 쪽마다 달라질 수 있어 기억하지 않는다)
      }
      return out;
    }
  };
  pkEncoders.set(font, enc);
  return enc;
}
// 쪽에서 실제로 쓰인 (글꼴, 글자 번호): 이미 그려진 글자는 그 글꼴에 있는 것이 분명하다
function pkObserved(model) {
  const map = new Map();
  for (const sh of model.shows) {
    if (!sh.ok) {
      continue;
    }
    let set = map.get(sh.font);
    if (!set) {
      map.set(sh.font, set = new Set());
    }
    for (const item of sh.items) {
      if (item.glyphs) {
        for (const gl of item.glyphs) {
          set.add(gl.code);
        }
      }
    }
  }
  return map;
}
// 새 글자들을 조판한다. 글자마다 쓸 글꼴을 고른다: 그 자리의 글꼴 → 같은 줄의 다른 글꼴 → 넣어 주는 글꼴.
// 돌려주는 값: 글자별 { sh(따를 모양), bytes, w, sp, sub(넣어 주는 글꼴 번호, 없으면 -1), gap(그릴 글자 없이 띄우기만) }
function pkTypeset(text, ctx, others, observed, sub, need) {
  const out = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    let spec = null;
    if (ctx.font) {
      const e = pkEncoder(ctx.font).encode(cp, observed.get(ctx.font));
      if (e) {
        spec = {
          sh: ctx,
          bytes: e.bytes,
          w: e.w,
          sp: e.sp,
          sub: -1
        };
      }
    }
    if (!spec) {
      for (const o of others) {
        if (o.font === ctx.font) {
          continue;
        }
        const e = pkEncoder(o.font).encode(cp, observed.get(o.font));
        if (e) {
          spec = {
            sh: o,
            bytes: e.bytes,
            w: e.w,
            sp: e.sp,
            sub: -1
          };
          break;
        }
      }
    }
    if (!spec && (cp === 0x20 || cp === 0xa0)) {
      spec = {
        sh: ctx,
        gap: true,
        w: 0.28,
        sp: false,
        sub: -1
      };
    }
    if (!spec) {
      const hit = sub?.map?.[cp];
      if (hit) {
        spec = {
          sh: ctx,
          bytes: Uint8Array.of(hit[1] >> 8 & 0xff, hit[1] & 0xff),
          w: hit[2] / 1000,
          sp: false,
          sub: hit[0],
          cp
        };
      } else {
        need.add(ch);
        spec = {
          sh: ctx,
          gap: true,
          w: 0.5,
          sp: false,
          sub: -1,
          missing: true
        };
      }
    }
    out.push(spec);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// 5. 쪽 내용 고쳐 쓰기
// ---------------------------------------------------------------------------------------------
// 글자 그리기 연산 하나를, 뺄 글자를 "그만큼 건너뛰기"로 바꿔 다시 쓴다 (이 연산이 끝난 뒤의 글자 자리는 원래와 같다)
function pkRewriteShow(bytes, op, sh, removed) {
  if (sh.odd) {
    throw new Error("odd text operator");
  }
  const parts = [];
  let pending = 0,
    chunk = [];
  const flushChunk = () => {
    if (chunk.length) {
      parts.push(pkHex(chunk));
      chunk = [];
    }
  };
  const flushNum = () => {
    if (Math.abs(pending) > 1e-6) {
      parts.push(pkNum(pending));
    }
    pending = 0;
  };
  for (let k = 0; k < sh.items.length; k++) {
    const item = sh.items[k];
    if (item.glyphs === undefined) {
      flushChunk();
      pending += item.num;
      continue;
    }
    flushChunk(); // 글자열 하나하나는 따로 둔다 (이어 붙이면 여러 바이트 글자의 경계가 달라질 수 있다)
    for (let g = 0; g < item.glyphs.length; g++) {
      const gl = item.glyphs[g];
      if (removed.has(`${k}.${g}`)) {
        flushChunk();
        pending -= (gl.w * sh.fs + sh.tc + (gl.sp ? sh.tw : 0)) * 1000 / sh.fs;
      } else {
        flushNum();
        for (let b = gl.b0; b < gl.b1; b++) {
          chunk.push(item.tok.v[b]);
        }
      }
    }
  }
  flushChunk();
  flushNum();
  let head = "";
  const a = op.args;
  if (sh.kind === "'") {
    head = "T* ";
  } else if (sh.kind === '"') {
    head = `${pkLatin1(bytes, a.at(-3).start, a.at(-3).end)} Tw ${pkLatin1(bytes, a.at(-2).start, a.at(-2).end)} Tc T* `;
  }
  // 앞뒤에 빈칸을 둔다: 원래 내용에서 앞뒤 토큰이 빈칸 없이 붙어 있었을 수 있다 ("0 -14 Td(abc)'" 같은 꼴)
  return ` ${head}${parts.length ? `[${parts.join(" ")}] TJ` : ""} `;
}
// 글자들을 주어진 자리(쪽 좌표)에 그리는 내용을 만든다. glyphs: { sh, bytes, w, x, y, font(자원 이름), skew, bold }
function pkEmitGlyphs(glyphs) {
  let out = "";
  let i = 0;
  while (i < glyphs.length) {
    const first = glyphs[i];
    const sh = first.sh;
    const geom = pkShowGeom(sh);
    let j = i + 1;
    while (j < glyphs.length && glyphs[j].sh === sh && glyphs[j].font === first.font) {
      j++;
    }
    let L = sh.L;
    if (first.skew) {
      L = pkMatMul([1, 0, 0.2126, 1, 0, 0], [L[0], L[1], L[2], L[3], 0, 0]).slice(0, 4);
    }
    const e = first.x - L[2] * sh.ts,
      f = first.y - L[3] * sh.ts;
    const items = [];
    for (let k = i; k < j; k++) {
      const gl = glyphs[k];
      items.push(pkHex(gl.bytes));
      if (k + 1 < j) {
        const next = glyphs[k + 1];
        const dist = ((next.x - gl.x) * geom.ux + (next.y - gl.y) * geom.uy) / geom.sx * Math.sign(sh.fs * sh.th || 1);
        const adj = -(dist - gl.w * sh.fs * sh.th) / (sh.fs * sh.th) * 1000;
        if (Math.abs(adj) > 0.01) {
          items.push(pkNum(adj));
        }
      }
    }
    let tr = sh.tr;
    let pre = "";
    for (const name of sh.gsn) {
      pre += `/${escapePDFName(name)} gs\n`;
    }
    pre += `${sh.fill || "0 g"}\n`;
    if (first.bold && tr === 0) {
      // 굵은 글꼴이 없을 때: 같은 색으로 테두리를 덧그려 굵게 보이게 한다 (색을 그대로 옮길 수 있는 경우만)
      const m = /^\s*([-+.\d\s]+?)\s*(g|rg|k)\s*$/.exec(sh.fill || "0 g");
      if (m) {
        pre += `${m[1]} ${m[2].toUpperCase()}\n${pkNum(geom.size * 0.03)} w\n`;
        tr = 2;
      }
    } else if (tr === 1 || tr === 2 || tr === 5 || tr === 6) {
      // 선 굵기는 원래 글자가 그려지던 좌표계의 값이다 → 쪽 좌표로 옮긴다 (정해 둔 적이 없으면 1)
      pre += `${sh.stroke || "0 G"}\n${pkNum((sh.lw === null || sh.lw === undefined ? 1 : sh.lw) * (sh.cs || 1))} w\n`;
    }
    out += `q\n${pre}BT\n/${escapePDFName(first.font)} ${pkNum(sh.fs)} Tf\n0 Tc 0 Tw ${pkNum(sh.th * 100)} Tz ${pkNum(sh.ts)} Ts ${pkNum(tr)} Tr\n` + `${[L[0], L[1], L[2], L[3], e, f].map(v => numberToPDFString(Math.round(v * 1e6) / 1e6)).join(" ")} Tm\n[${items.join(" ")}] TJ\nET\nQ\n`;
    i = j;
  }
  return out;
}
// 넣어 주는 글꼴(호스트가 잘라 준 TrueType 조각)을 문서의 글꼴 객체로 만든다
function pkMakeFont(xref, puts, f) {
  const data = Uint8Array.fromBase64 ? Uint8Array.fromBase64(f.ttf) : pkBytes(atob(f.ttf));
  const fileDict = new Dict(xref);
  fileDict.set("Length1", data.length);
  const fileRef = xref.getNewTemporaryRef();
  puts.push([fileRef, new Stream(data, 0, data.length, fileDict)]);
  const name = Name.get(f.psName);
  const fd = new Dict(xref);
  fd.set("Type", Name.get("FontDescriptor"));
  fd.set("FontName", name);
  fd.set("Flags", f.flags);
  fd.set("FontBBox", f.bbox);
  fd.set("ItalicAngle", f.italicAngle);
  fd.set("Ascent", f.ascent);
  fd.set("Descent", f.descent);
  fd.set("CapHeight", f.capHeight);
  fd.set("StemV", f.stemV);
  fd.set("FontFile2", fileRef);
  const fdRef = xref.getNewTemporaryRef();
  puts.push([fdRef, fd]);
  const info = new Dict(xref);
  info.set("Registry", "Adobe");
  info.set("Ordering", "Identity");
  info.set("Supplement", 0);
  const cid = new Dict(xref);
  cid.set("Type", Name.get("Font"));
  cid.set("Subtype", Name.get("CIDFontType2"));
  cid.set("BaseFont", name);
  cid.set("CIDSystemInfo", info);
  cid.set("FontDescriptor", fdRef);
  cid.set("DW", 1000);
  const widths = [];
  const sorted = f.glyphs.slice().sort((a, b) => a[1] - b[1]);
  for (const [, gid, w] of sorted) {
    widths.push(gid, [w]);
  }
  cid.set("W", widths);
  cid.set("CIDToGIDMap", Name.get("Identity"));
  const cidRef = xref.getNewTemporaryRef();
  puts.push([cidRef, cid]);
  const hex4 = v => v.toString(16).padStart(4, "0");
  const lines = [];
  for (const [cp, gid] of sorted) {
    if (!gid) {
      continue;
    }
    let u = "";
    for (const unit of String.fromCodePoint(cp).split("")) {
      u += hex4(unit.charCodeAt(0));
    }
    lines.push(`<${hex4(gid)}> <${u}>`);
  }
  let cmap = "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n" + "/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <ffff>\nendcodespacerange\n";
  for (let i = 0; i < lines.length; i += 100) {
    const block = lines.slice(i, i + 100);
    cmap += `${block.length} beginbfchar\n${block.join("\n")}\nendbfchar\n`;
  }
  cmap += "endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n";
  const cmapRef = xref.getNewTemporaryRef();
  puts.push([cmapRef, new StringStream(cmap, new Dict(xref))]);
  const font = new Dict(xref);
  font.set("Type", Name.get("Font"));
  font.set("Subtype", Name.get("Type0"));
  font.set("BaseFont", name);
  font.set("Encoding", Name.get("Identity-H"));
  font.set("DescendantFonts", [cidRef]);
  font.set("ToUnicode", cmapRef);
  const fontRef = xref.getNewTemporaryRef();
  puts.push([fontRef, font]);
  return fontRef;
}
// 줄의 옛 글자들(atoms)과 새 글자열을 견준다. 돌려주는 값은 줄의 차례대로 늘어놓은 조각들이다:
//   { keep: 글자 번호 }            그대로 둘 글자
//   { at, old: [글자 번호들], text }  at 자리에서 옛 글자들을 빼고 text 를 넣는다 (어느 한쪽은 비어 있을 수 있다)
// 바꿀 조각끼리는 붙어 있지 않다(사이에 그대로 둘 글자가 있다). 가장 많은 글자를 그대로 둘 수 있게 맞춘다:
// 한 줄에서 여러 군데를 고쳐도 그 사이의 글자는 원래 글꼴·색 그대로 남는다.
function pkDiffAtoms(atoms, newText) {
  const n = atoms.length;
  let pre = 0,
    pos = 0;
  while (pre < n && newText.startsWith(atoms[pre].text, pos)) {
    pos += atoms[pre].text.length;
    pre++;
  }
  let suf = 0,
    end = newText.length;
  while (suf < n - pre) {
    const t = atoms[n - 1 - suf].text;
    if (end - t.length < pos || !newText.endsWith(t, end)) {
      break;
    }
    end -= t.length;
    suf++;
  }
  const N = n - pre - suf,
    T = newText.slice(pos, end),
    M = T.length;
  const build = whole => {
    const segs = [];
    for (let i = 0; i < pre; i++) {
      segs.push({
        keep: i
      });
    }
    let region = null;
    const change = at => {
      if (!region) {
        region = {
          at,
          old: [],
          text: ""
        };
        segs.push(region);
      }
      return region;
    };
    if (!whole && N && M && N * M <= 4e6) {
      // L[i * W + j]: 옛 글자 i번째부터와 새 글자열 j번째부터를 맞출 때 그대로 둘 수 있는 글자 수의 최댓값
      const W = M + 1;
      const L = new Uint16Array((N + 1) * W);
      for (let i = N - 1; i >= 0; i--) {
        const t = atoms[pre + i].text,
          len = t.length;
        for (let j = M - 1; j >= 0; j--) {
          let best = Math.max(L[(i + 1) * W + j], L[i * W + j + 1]);
          if (j + len <= M && T.startsWith(t, j)) {
            best = Math.max(best, L[(i + 1) * W + j + len] + 1);
          }
          L[i * W + j] = best;
        }
      }
      let i = 0,
        j = 0;
      while (i < N || j < M) {
        const t = i < N ? atoms[pre + i].text : "";
        if (i < N && j + t.length <= M && T.startsWith(t, j) && L[i * W + j] === L[(i + 1) * W + j + t.length] + 1) {
          segs.push({
            keep: pre + i
          });
          region = null;
          i++;
          j += t.length;
        } else if (i < N && (j >= M || L[i * W + j] === L[(i + 1) * W + j])) {
          change(pre + i).old.push(pre + i);
          i++;
        } else {
          change(pre + i).text += T[j];
          j++;
        }
      }
    } else if (N || M) {
      const r = change(pre);
      for (let i = 0; i < N; i++) {
        r.old.push(pre + i);
      }
      r.text = T;
    }
    for (let i = n - suf; i < n; i++) {
      segs.push({
        keep: i
      });
    }
    return segs;
  };
  let segs = build(false);
  // 글자 하나(대리 쌍)가 두 조각으로 갈리면 통째로 바꾸는 쪽으로 물러난다
  if (segs.some(s => s.old && typeof s.text.isWellFormed === "function" && !s.text.isWellFormed()) && newText.isWellFormed()) {
    segs = build(true);
  }
  return segs;
}
// 한 쪽을 고칠 준비: 지금의 쪽 내용을 읽고 해석해 둔다
async function pkOpenPage(ctx, pageIndex) {
  let state = ctx.pages.get(pageIndex);
  if (state) {
    return state;
  }
  const page = await ctx.pdfManager.getPage(pageIndex);
  if (!(page.ref instanceof Ref)) {
    throw new Error("page");
  }
  const changed = ctx.changes?.get(page.ref)?.data;
  const baseDict = changed instanceof Dict ? changed : page.pageDict;
  await page.loadResources(RESOURCES_KEYS_TEXT_CONTENT);
  state = {
    pageIndex,
    page,
    baseDict,
    resources: page.resources instanceof Dict ? page.resources : new Dict(ctx.xref),
    fontDict: null,
    // 글꼴을 더했으면 새 /Font 사전
    evaluator: page._createPartialEvaluator(ctx.handler),
    bytes: await pkPageBytes(ctx.resolve, baseDict),
    dirty: false,
    puts: [],
    subFonts: new Map(),
    counter: 0
  };
  ctx.pages.set(pageIndex, state);
  return state;
}
async function pkAnalyze(ctx, state) {
  const ops = pkLex(state.bytes);
  const model = await pkTextModel(state.bytes, ops, {
    evaluator: state.evaluator,
    resources: state.resources,
    task: ctx.task
  });
  const problem = pkIsRasterPage(state.bytes) ? "raster" : pkPageProblem(model);
  return {
    ops,
    model,
    problem,
    lines: problem ? [] : pkBuildLines(model)
  };
}
// 고친 결과를 쪽 내용 바이트로 만든다: patches(연산 바꿔 쓰기)를 적용하고, 원래 내용을 q...Q 로 감싼 뒤 tail 을 덧붙인다
function pkCompose(state, analysis, patches, tail) {
  const {
    bytes
  } = state;
  let body = "";
  let pos = 0;
  for (const p of patches.sort((a, b) => a.start - b.start)) {
    if (p.start < pos) {
      throw new Error("overlap");
    }
    body += pkLatin1(bytes, pos, p.start) + p.text;
    pos = p.end;
  }
  body += pkLatin1(bytes, pos);
  // 이미 우리가 감싸 둔 내용이면 다시 감싸지 않는다
  if (body.startsWith(PK_EDIT_MARK) && analysis.model.depthEnd === 0) {
    return pkBytes(`${body}\n${tail}`);
  }
  return pkBytes(`${PK_EDIT_MARK}${body}\n${"Q\n".repeat(analysis.model.depthEnd + 1)}${tail}`);
}
// 넣어 주는 글꼴의 자원 이름을 구한다 (처음 쓰일 때 글꼴 객체를 만든다)
function pkSubFontName(ctx, state, sub, index) {
  const key = `${sub.key}:${index}`;
  let name = state.subFonts.get(key);
  if (!name) {
    if (!state.fontDict) {
      state.fontDict = new Dict(ctx.xref);
      const base = state.resources.get("Font");
      if (base instanceof Dict) {
        for (const [k, v] of base.getRawEntries()) {
          state.fontDict.set(k, v);
        }
      }
    }
    do {
      name = `PkT${++state.counter}`;
    } while (state.fontDict.has(name));
    state.fontDict.set(name, pkMakeFont(ctx.xref, state.puts, sub.fonts[index]));
    state.subFonts.set(key, name);
  }
  return name;
}
// 조판된 새 글자(specs)에 자리를 매겨 그릴 글자 목록으로 만든다. (x, y)에서 시작해 줄 방향으로 나아간다. 돌려주는 값: 나아간 거리
function pkPlace(ctx, state, specs, x, y, sub, out) {
  let adv = 0;
  for (const spec of specs) {
    const sh = spec.sh;
    const geom = pkShowGeom(sh);
    const step = spec.gap ? spec.w * Math.abs(sh.fs) * geom.sx * Math.abs(sh.th) : Math.abs((spec.w * sh.fs + sh.tc + (spec.sp ? sh.tw : 0)) * sh.th) * geom.sx;
    if (!spec.gap) {
      let font = sh.fn,
        skew = false,
        bold = false;
      // (시험과 진단용: 문서의 글꼴로 쓴 글자 수 / 넣어 준 글꼴로 쓴 글자 수)
      ctx.stats[spec.sub >= 0 ? "sub" : "own"]++;
      if (spec.sub >= 0) {
        font = pkSubFontName(ctx, state, sub, spec.sub);
        const style = pkFontStyle(sh.font);
        const f = sub.fonts[spec.sub];
        skew = style.italic && !f.italic;
        bold = style.bold && !f.bold;
      } else if (font === null) {
        throw new Error("font without a resource name");
      }
      out.push({
        sh,
        bytes: spec.bytes,
        w: spec.w,
        x: x + adv * geom.ux,
        y: y + adv * geom.uy,
        font,
        skew,
        bold
      });
    }
    adv += step;
  }
  return adv;
}
// 글자 고치기: 줄(lineId)의 글자열을 newText 로 바꾼다
async function pkEditText(ctx, edit, plan) {
  const state = await pkOpenPage(ctx, edit.page);
  const analysis = await pkAnalyze(ctx, state);
  if (analysis.problem) {
    throw new Error(analysis.problem);
  }
  const line = analysis.lines.find(l => l.id === edit.line);
  if (!line || line.text !== edit.oldText) {
    throw new Error("stale");
  }
  const info = pkLineInfo(line, analysis.model);
  if (!info.editable) {
    throw new Error(info.why);
  }
  const {
    model,
    ops
  } = analysis;
  const atoms = line.atoms;
  const newText = String(edit.text ?? "").replace(/[\r\n\t]/g, " ");
  const segs = pkDiffAtoms(atoms, newText);
  const regions = segs.filter(s => s.old);
  if (!regions.length) {
    return false; // 바뀐 것이 없다
  }
  if (regions.some(r => r.text.includes("�"))) {
    throw new Error("unicode"); // 무슨 글자인지 모르는 글자는 새로 쓸 수 없다 (그대로 두거나 지울 수만 있다)
  }
  const observed = pkObserved(model);
  const lineShows = [];
  for (const a of atoms) {
    if (!a.virt && !lineShows.includes(model.shows[a.s])) {
      lineShows.push(model.shows[a.s]);
    }
  }
  const realFrom = (i, step) => {
    for (; i >= 0 && i < atoms.length; i += step) {
      if (!atoms[i].virt) {
        return atoms[i];
      }
    }
    return null;
  };
  // 바꿀 조각마다 새 글자를 조판한다. 따를 모양(글꼴·크기·색): 바뀌는 첫 글자 → (끼워 넣기만 하면) 바로 앞 글자 → 바로 뒤 글자
  for (let index = 0; index < regions.length; index++) {
    const r = regions[index];
    const firstOld = r.old.map(i => atoms[i]).find(a => !a.virt);
    const ctxAtom = firstOld || realFrom(r.at - 1, -1) || realFrom(r.at + r.old.length, 1);
    r.show = model.shows[ctxAtom.s];
    r.key = `${edit.key}/${index}`;
    r.sub = ctx.subs?.[r.key] || null;
    const need = new Set();
    r.specs = pkTypeset(r.text, r.show, lineShows.filter(s => s !== r.show), observed, r.sub, need);
    if (need.size) {
      if (!plan) {
        throw new Error(`glyph:${[...need].join("")}`);
      }
      plan.push({
        key: r.key,
        chars: [...need].join(""),
        style: pkFontStyle(r.show.font)
      });
    }
  }
  if (plan) {
    return true;
  }
  const glyphs = [];
  const removed = new Map(); // 연산 번호 → 뺄 글자("k.g")들
  const remove = a => {
    if (a.virt) {
      return;
    }
    let set = removed.get(a.s);
    if (!set) {
      removed.set(a.s, set = new Set());
    }
    set.add(`${a.k}.${a.g}`);
  };
  // 줄의 차례대로 나아가며 고친다. delta: 앞에서 고친 것 때문에 뒤따르는 글자들이 줄 방향으로 밀린 거리 (같은 줄 안에서만 민다)
  let delta = 0;
  for (let si = 0; si < segs.length; si++) {
    const seg = segs[si];
    if (!seg.old) {
      const a = atoms[seg.keep];
      if (a.virt || Math.abs(delta) <= 0.02) {
        continue; // 제자리에 그대로 둔다
      }
      // 그대로 둘 글자이지만 자리가 밀린다: 원래 자리에서 빼고, 옮긴 자리에 같은 글꼴로 다시 그린다
      remove(a);
      const sh = model.shows[a.s];
      if (sh.fn === null) {
        throw new Error("font without a resource name");
      }
      const item = sh.items[a.k];
      const gl = item.glyphs[a.g];
      glyphs.push({
        sh,
        bytes: item.tok.v.subarray(gl.b0, gl.b1),
        w: gl.w,
        x: a.ox + delta * line.ux,
        y: a.oy + delta * line.uy,
        font: sh.fn,
        skew: false,
        bold: false
      });
      continue;
    }
    const olds = seg.old.map(i => atoms[i]);
    const next = si + 1 < segs.length ? atoms[segs[si + 1].keep] : null;
    const prev = si > 0 ? atoms[segs[si - 1].keep] : null;
    // 시작 자리: 바뀌는 첫 글자의 자리. 끼워 넣기만 하는 경우에는 뒤 글자의 자리(없으면 앞 글자의 끝)
    let x, y;
    if (olds.length) {
      x = olds[0].ox;
      y = olds[0].oy;
    } else if (next) {
      x = next.ox;
      y = next.oy;
    } else {
      x = prev.ex;
      y = prev.ey;
    }
    const adv = pkPlace(ctx, state, seg.specs, x + delta * line.ux, y + delta * line.uy, seg.sub, glyphs);
    olds.forEach(remove);
    if (next) {
      // 새 글자의 너비가 옛것과 다르면 뒤에 남는 글자들을 그만큼 옮긴다
      delta += adv - ((next.ox - x) * line.ux + (next.oy - y) * line.uy);
    }
  }
  const patches = [];
  const stripped = new Set();
  for (const [s, set] of removed) {
    const sh = model.shows[s];
    const op = ops[sh.op];
    patches.push({
      start: op.start,
      end: op.end,
      text: pkRewriteShow(state.bytes, op, sh, set)
    });
    // 글자를 바꾼 묶음에 "대신 읽을 글자"(ActualText)가 달려 있으면 그 표시는 뗀다 (옛 글자를 가리키므로)
    if (sh.actual?.inline && !stripped.has(sh.actual.op)) {
      stripped.add(sh.actual.op);
      const dictTok = ops[sh.actual.op].args.at(-1);
      const entry = dictTok.entries.find(e => e.key.v === "ActualText");
      patches.push({
        start: entry.key.start,
        end: entry.value.end,
        text: " "
      });
    }
  }
  state.bytes = pkCompose(state, analysis, patches, pkEmitGlyphs(glyphs));
  state.dirty = true;
  return true;
}
// 가리고 쓰기: 네모 안의 글자를 빼고, 네모를 바탕색으로 칠하고, (있으면) 그 위에 글자를 쓴다
async function pkEditCover(ctx, edit, plan) {
  const state = await pkOpenPage(ctx, edit.page);
  const analysis = await pkAnalyze(ctx, state);
  if (analysis.problem) {
    throw new Error(analysis.problem);
  }
  const {
    model,
    ops
  } = analysis;
  const r = Util.normalizeRect(edit.rect);
  const text = String(edit.text ?? "").replace(/[\r\n\t]/g, " ");
  // 글자를 쓸 모양: 덮이는 줄이 있으면 그 줄의 글꼴을 먼저 쓴다
  const hintLine = edit.line ? analysis.lines.find(l => l.id === edit.line) : null;
  const hintShow = hintLine ? model.shows[hintLine.atoms.find(a => !a.virt).s] : null;
  const angle = (Number(edit.angle) || 0) * Math.PI / 180;
  const size = Math.max(1, Number(edit.size) || 10);
  const color = Array.isArray(edit.color) && edit.color.length === 3 ? edit.color : [0, 0, 0];
  const ctxShow = {
    op: -1,
    font: hintShow?.font || null,
    fk: hintShow?.fk || null,
    fn: hintShow?.fn ?? null,
    fs: 1,
    tc: 0,
    tw: 0,
    th: 1,
    ts: 0,
    tr: 0,
    fill: `${color.map(pkNum).join(" ")} rg`,
    stroke: null,
    lw: null,
    cs: 1,
    gsn: [],
    L: [size * Math.cos(angle), size * Math.sin(angle), -size * Math.sin(angle), size * Math.cos(angle)]
  };
  if (hintShow && hintShow.fn === null) {
    ctxShow.font = null;
  }
  const observed = pkObserved(model);
  const need = new Set();
  const sub = ctx.subs?.[edit.key] || null;
  const specs = text ? pkTypeset(text, ctxShow, [], observed, sub, need) : [];
  if (plan) {
    if (need.size) {
      plan.push({
        key: edit.key,
        chars: [...need].join(""),
        style: hintShow ? pkFontStyle(hintShow.font) : {
          name: "",
          serif: false,
          bold: false,
          italic: false,
          mono: false
        }
      });
    }
    return true;
  }
  if (need.size) {
    throw new Error(`glyph:${[...need].join("")}`);
  }
  const removed = new Map();
  for (let s = 0; s < model.shows.length; s++) {
    const sh = model.shows[s];
    if (!sh.ok || !sh.L) {
      continue;
    }
    for (let k = 0; k < sh.items.length; k++) {
      const glyphs = sh.items[k].glyphs;
      if (!glyphs) {
        continue;
      }
      for (let g = 0; g < glyphs.length; g++) {
        const gl = glyphs[g];
        const cx = gl.ox + gl.ax / 2 + 0.3 * sh.fs * sh.L[2],
          cy = gl.oy + gl.ay / 2 + 0.3 * sh.fs * sh.L[3];
        if (cx >= r[0] && cx <= r[2] && cy >= r[1] && cy <= r[3]) {
          let set = removed.get(s);
          if (!set) {
            removed.set(s, set = new Set());
          }
          set.add(`${k}.${g}`);
        }
      }
    }
  }
  const patches = [];
  const stripped = new Set();
  for (const [s, set] of removed) {
    const sh = model.shows[s];
    const op = ops[sh.op];
    if (sh.odd) {
      continue; // 다시 쓸 수 없는 꼴의 연산: 글자는 남지만 네모에 가려진다
    }
    patches.push({
      start: op.start,
      end: op.end,
      text: pkRewriteShow(state.bytes, op, sh, set)
    });
    if (sh.actual?.inline && !stripped.has(sh.actual.op)) {
      stripped.add(sh.actual.op);
      const dictTok = ops[sh.actual.op].args.at(-1);
      const entry = dictTok.entries.find(e => e.key.v === "ActualText");
      patches.push({
        start: entry.key.start,
        end: entry.value.end,
        text: " "
      });
    }
  }
  const bg = Array.isArray(edit.rgb) && edit.rgb.length === 3 ? edit.rgb : [1, 1, 1];
  let tail = `q\n${bg.map(pkNum).join(" ")} rg\n${pkNum(r[0])} ${pkNum(r[1])} ${pkNum(r[2] - r[0])} ${pkNum(r[3] - r[1])} re\nf\nQ\n`;
  if (specs.length) {
    const origin = Array.isArray(edit.origin) && edit.origin.length === 2 ? edit.origin : [r[0], r[1]];
    const glyphs = [];
    pkPlace(ctx, state, specs, origin[0], origin[1], sub, glyphs);
    tail += pkEmitGlyphs(glyphs);
  }
  state.bytes = pkCompose(state, analysis, patches, tail);
  state.dirty = true;
  return true;
}
// 되돌리기·다시 실행: 쪽 내용을 전에 쓰던 객체로 되돌려 가리킨다
async function pkEditRestore(ctx, edit) {
  const page = await ctx.pdfManager.getPage(edit.page);
  if (!(page.ref instanceof Ref) || !Array.isArray(edit.contents)) {
    throw new Error("restore");
  }
  const changed = ctx.changes.get(page.ref)?.data;
  const pageDict = (changed instanceof Dict ? changed : page.pageDict).clone();
  const refs = edit.contents.map(pair => {
    if (!Array.isArray(pair) || !Number.isInteger(pair[0]) || !Number.isInteger(pair[1])) {
      throw new Error("restore");
    }
    return Ref.get(pair[0], pair[1]);
  });
  for (const ref of refs) {
    if (!((await ctx.resolve(ref)) instanceof BaseStream)) {
      throw new Error("restore");
    }
  }
  if (!refs.length) {
    pageDict.delete("Contents"); // 내용이 없던 쪽(빈 쪽)으로 되돌린다
  } else {
    pageDict.set("Contents", refs.length === 1 ? refs[0] : refs);
  }
  ctx.changes.put(page.ref, {
    data: pageDict
  });
  return true;
}
function pkEditContext({
  pdfManager,
  xref,
  changes,
  handler,
  subs
}) {
  return {
    pdfManager,
    xref,
    changes,
    handler,
    subs: subs || null,
    stats: {
      own: 0,
      sub: 0
    },
    task: new WorkerTask("PkEdit"),
    pages: new Map(),
    resolve: async obj => {
      if (!(obj instanceof Ref)) {
        return obj;
      }
      const entry = changes?.get(obj);
      return entry ? entry.data : xref.fetchAsync(obj);
    }
  };
}
// 저장 처리 안에서: 고칠 것들을 차례로 적용해 바뀐 쪽을 changes 에 넣는다
async function pkApplyEdits({
  pdfManager,
  xref,
  changes,
  handler,
  acroForm,
  options
}) {
  const result = {
    done: 0,
    failed: 0,
    errors: [],
    pages: []
  };
  const list = Array.isArray(options?.list) ? options.list : [];
  if (!list.length) {
    return result;
  }
  if (await pkHasDigitalSignature(xref, acroForm)) {
    result.failed = list.length;
    result.errors.push("signed");
    return result;
  }
  const ctx = pkEditContext({
    pdfManager,
    xref,
    changes,
    handler,
    subs: options.fonts
  });
  for (const edit of list) {
    try {
      let ok = false;
      if (edit.type === "text") {
        ok = await pkEditText(ctx, edit, null);
      } else if (edit.type === "cover") {
        ok = await pkEditCover(ctx, edit, null);
      } else if (edit.type === "restore") {
        ok = await pkEditRestore(ctx, edit);
      } else {
        throw new Error("type");
      }
      result.done += ok ? 1 : 0;
    } catch (ex) {
      result.failed++;
      result.errors.push(String(ex?.message || ex));
      warn(`pkApplyEdits: "${ex}".`);
      // 이 쪽에 반쯤 해 둔 것은 버린다
      const state = ctx.pages.get(edit.page);
      if (state && !state.committed) {
        ctx.pages.delete(edit.page);
      }
    }
    // 한 건이 끝날 때마다 쪽을 확정해 둔다 (다음 건이 실패해도 앞의 것은 남는다)
    const state = ctx.pages.get(edit.page);
    if (state?.dirty) {
      const contentRef = state.contentRef ||= xref.getNewTemporaryRef();
      const pageDict = state.baseDict.clone();
      pageDict.set("Contents", contentRef);
      if (state.fontDict) {
        const resources = new Dict(xref);
        for (const [k, v] of state.resources.getRawEntries()) {
          resources.set(k, v);
        }
        resources.set("Font", state.fontDict);
        pageDict.set("Resources", resources);
      }
      for (const [ref, data] of state.puts) {
        changes.put(ref, {
          data
        });
      }
      state.puts = [];
      changes.put(contentRef, {
        data: new Stream(state.bytes, 0, state.bytes.length, new Dict(xref))
      });
      changes.put(state.page.ref, {
        data: pageDict
      });
      state.committed = true;
      state.dirty = false;
      pkEditedPages.add(edit.page);
      if (!result.pages.includes(edit.page)) {
        result.pages.push(edit.page);
      }
    }
  }
  result.own = ctx.stats.own;
  result.sub = ctx.stats.sub;
  return result;
}
// 화면 쪽에서 묻는 것들 ------------------------------------------------------------------------
// 한 쪽의 고칠 수 있는 줄들 (자리는 쪽 좌표)
async function pkTextLines(pdfManager, handler, pageIndex) {
  const xref = await pdfManager.ensureDoc("xref");
  const ctx = pkEditContext({
    pdfManager,
    xref,
    changes: null,
    handler
  });
  let signed = false;
  try {
    signed = await pkHasDigitalSignature(xref, await pdfManager.ensureCatalog("acroForm"));
  } catch {}
  try {
    const state = await pkOpenPage(ctx, pageIndex);
    const analysis = await pkAnalyze(ctx, state);
    const raw = state.baseDict.getRaw("Contents");
    return {
      ok: !analysis.problem && !signed,
      why: signed ? "signed" : analysis.problem,
      contents: pkContentsDescriptor(raw, raw instanceof Ref ? await xref.fetchAsync(raw) : raw),
      lines: analysis.lines.map(l => pkLineInfo(l, analysis.model))
    };
  } catch (ex) {
    warn(`pkTextLines: page ${pageIndex + 1}: "${ex}".`);
    return {
      ok: false,
      why: "parse",
      contents: null,
      lines: []
    };
  }
}
// 고치기 전에: 원래 글꼴로 쓸 수 없어 글꼴 조각이 필요한 글자들을 알아낸다 (아무것도 바꾸지 않는다)
async function pkEditPlan(pdfManager, handler, edits) {
  const xref = await pdfManager.ensureDoc("xref");
  const need = [],
    errors = [];
  // 전자서명이 든 문서는 고치지 않는다 (저장 처리를 시작하기 전에 여기서 걸러 둔다)
  let signed = false;
  try {
    signed = await pkHasDigitalSignature(xref, await pdfManager.ensureCatalog("acroForm"));
  } catch {}
  if (signed) {
    return {
      need,
      errors: ["signed"]
    };
  }
  for (const edit of Array.isArray(edits) ? edits : []) {
    const ctx = pkEditContext({
      pdfManager,
      xref,
      changes: null,
      handler
    });
    try {
      if (edit.type === "text") {
        await pkEditText(ctx, edit, need);
      } else if (edit.type === "cover") {
        await pkEditCover(ctx, edit, need);
      }
    } catch (ex) {
      errors.push(String(ex?.message || ex));
    }
  }
  return {
    need,
    errors
  };
}
