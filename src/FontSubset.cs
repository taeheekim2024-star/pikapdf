// 글자 고치기: 문서의 글꼴에 없는 글자를 그릴 "글꼴 조각"을 만든다.
//  - 이 PC에 설치된 TrueType 글꼴(.ttf/.ttc)에서 필요한 글자만 잘라, 글자 번호를 새로 매긴 작은 글꼴 파일로 돌려준다.
//  - 문서의 글꼴과 이름이 같은 글꼴이 설치되어 있으면 그것을, 없으면 모양(바탕/돋움, 굵게)에 맞는 기본 글꼴을 쓴다.
//  - 글꼴의 사용 허가 표시(OS/2 fsType)가 문서에 넣는 것을 금지하면 쓰지 않는다.
// 이 파일은 글꼴 파일을 읽기만 한다 (창도, WPF 도 쓰지 않는다).
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;

namespace PdfViewerApp
{
    static class FontSubset
    {
        sealed class Face
        {
            public string File;
            public uint Offset;                       // 글꼴 파일 안에서 이 글꼴의 표 목록이 시작하는 자리 (.ttc 는 여러 글꼴이 한 파일에 있다)
            public List<string> Families = new List<string>();
            public string FullName = "", PsName = "";
            public bool Bold, Italic, Glyf;
            public ushort FsType;
            public Loaded Cache;
            public bool Bad;                          // 읽다가 탈이 난 글꼴 파일 (다시 쓰지 않는다)
        }

        // 한 글꼴에서 읽어 둔 표들 (글자 그림 표 glyf 는 크므로 필요한 조각만 그때그때 읽는다)
        sealed class Loaded
        {
            public Face Face;
            public Dictionary<string, uint[]> Dir = new Dictionary<string, uint[]>();   // 표 이름 → { 자리, 길이 }
            public byte[] Cmap, Loca, Hmtx, Head, Hhea, Maxp, Os2, Post;
            public int NumGlyphs, UnitsPerEm, NumHMetrics, LocFormat;
            int cmapOff = -1, cmapFormat;

            public bool PickCmap()
            {
                if (Cmap == null || Cmap.Length < 4) return false;
                int n = U16(Cmap, 2), best = -1, bestRank = -1;
                for (int i = 0; i < n; i++)
                {
                    int p = 4 + i * 8;
                    if (p + 8 > Cmap.Length) break;
                    int plat = U16(Cmap, p), enc = U16(Cmap, p + 2);
                    long off = U32(Cmap, p + 4);
                    if (off + 4 > Cmap.Length) continue;
                    int fmt = U16(Cmap, (int)off);
                    int rank = -1;
                    if (fmt == 12 && (plat == 3 && enc == 10 || plat == 0)) rank = 4;
                    else if (fmt == 4 && plat == 3 && enc == 1) rank = 3;
                    else if (fmt == 4 && plat == 0) rank = 2;
                    if (rank > bestRank) { bestRank = rank; best = (int)off; cmapFormat = fmt; }
                }
                cmapOff = best;
                return best >= 0;
            }

            public int GlyphOf(int cp)
            {
                if (cmapOff < 0) return 0;
                byte[] c = Cmap;
                int o = cmapOff;
                if (cmapFormat == 12)
                {
                    long groups = U32(c, o + 12);
                    long lo = 0, hi = groups - 1;
                    while (lo <= hi)
                    {
                        long mid = (lo + hi) / 2;
                        int g = o + 16 + (int)mid * 12;
                        if (g + 12 > c.Length) return 0;
                        long start = U32(c, g), end = U32(c, g + 4);
                        if (cp < start) hi = mid - 1;
                        else if (cp > end) lo = mid + 1;
                        else { long gid = U32(c, g + 8) + (cp - start); return gid < NumGlyphs ? (int)gid : 0; }
                    }
                    return 0;
                }
                if (cp > 0xFFFF) return 0;
                int segX2 = U16(c, o + 6);
                int endCodes = o + 14, startCodes = endCodes + segX2 + 2, deltas = startCodes + segX2, ranges = deltas + segX2;
                if (ranges + segX2 > c.Length) return 0;
                int l = 0, h = segX2 / 2 - 1;
                while (l <= h)
                {
                    int m = (l + h) / 2;
                    int end = U16(c, endCodes + m * 2);
                    if (cp > end) { l = m + 1; continue; }
                    int start = U16(c, startCodes + m * 2);
                    if (cp < start) { h = m - 1; continue; }
                    int delta = U16(c, deltas + m * 2), ro = U16(c, ranges + m * 2);
                    int gid;
                    if (ro == 0) gid = (cp + delta) & 0xFFFF;
                    else
                    {
                        int p = ranges + m * 2 + ro + (cp - start) * 2;
                        if (p + 2 > c.Length) return 0;
                        gid = U16(c, p);
                        if (gid != 0) gid = (gid + delta) & 0xFFFF;
                    }
                    return gid < NumGlyphs ? gid : 0;
                }
                return 0;
            }

            public void GlyphRange(int gid, out long start, out long end)
            {
                if (LocFormat == 0) { start = U16(Loca, gid * 2) * 2L; end = U16(Loca, gid * 2 + 2) * 2L; }
                else { start = U32(Loca, gid * 4); end = U32(Loca, gid * 4 + 4); }
            }

            public int Advance(int gid)
            {
                int i = gid < NumHMetrics ? gid : NumHMetrics - 1;
                return i < 0 ? UnitsPerEm : U16(Hmtx, i * 4);
            }

            public int Lsb(int gid)
            {
                if (gid < NumHMetrics) return I16(Hmtx, gid * 4 + 2);
                int p = NumHMetrics * 4 + (gid - NumHMetrics) * 2;
                return p + 2 <= Hmtx.Length ? I16(Hmtx, p) : 0;
            }
        }

        static readonly object gate = new object();
        static List<Face> faces;

        static int U16(byte[] b, int o) { return (b[o] << 8) | b[o + 1]; }
        static int I16(byte[] b, int o) { return (short)((b[o] << 8) | b[o + 1]); }
        static long U32(byte[] b, int o) { return ((long)b[o] << 24) | ((long)b[o + 1] << 16) | ((long)b[o + 2] << 8) | b[o + 3]; }

        static byte[] ReadAt(FileStream fs, long offset, long length)
        {
            if (offset < 0 || length < 0 || offset + length > fs.Length || length > 64L * 1024 * 1024) throw new InvalidDataException("font table out of range");
            var buf = new byte[length];
            fs.Position = offset;
            int got = 0;
            while (got < buf.Length)
            {
                int r = fs.Read(buf, got, buf.Length - got);
                if (r <= 0) throw new EndOfStreamException();
                got += r;
            }
            return buf;
        }

        static Dictionary<string, uint[]> ReadDir(FileStream fs, uint offset, out bool trueType)
        {
            byte[] head = ReadAt(fs, offset, 12);
            long ver = U32(head, 0);
            trueType = ver == 0x00010000 || ver == 0x74727565;      // 'true'
            int n = U16(head, 4);
            byte[] recs = ReadAt(fs, offset + 12, n * 16L);
            var dir = new Dictionary<string, uint[]>();
            for (int i = 0; i < n; i++)
            {
                string tag = Encoding.ASCII.GetString(recs, i * 16, 4);
                dir[tag] = new uint[] { (uint)U32(recs, i * 16 + 8), (uint)U32(recs, i * 16 + 12) };
            }
            return dir;
        }

        // 설치된 글꼴 목록 (이름과 굵기·기울임, 사용 허가만 읽어 둔다)
        static void EnsureScanned()
        {
            if (faces != null) return;
            var list = new List<Face>();
            var dirs = new List<string>();
            dirs.Add(Environment.GetFolderPath(Environment.SpecialFolder.Fonts));
            dirs.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Microsoft\\Windows\\Fonts"));
            foreach (string dir in dirs)
            {
                string[] files;
                try { files = Directory.Exists(dir) ? Directory.GetFiles(dir) : new string[0]; } catch { continue; }
                foreach (string file in files)
                {
                    string ext = Path.GetExtension(file).ToLowerInvariant();
                    if (ext != ".ttf" && ext != ".ttc" && ext != ".otf") continue;
                    try { ScanFile(file, list); } catch { }
                }
            }
            faces = list;
        }

        static void ScanFile(string file, List<Face> list)
        {
            using (var fs = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            {
                var offsets = new List<uint>();
                byte[] h = ReadAt(fs, 0, 12);
                if (h[0] == (byte)'t' && h[1] == (byte)'t' && h[2] == (byte)'c' && h[3] == (byte)'f')
                {
                    int n = (int)Math.Min(64, U32(h, 8));
                    byte[] offs = ReadAt(fs, 12, n * 4L);
                    for (int i = 0; i < n; i++) offsets.Add((uint)U32(offs, i * 4));
                }
                else offsets.Add(0);
                foreach (uint off in offsets)
                {
                    bool tt;
                    var dir = ReadDir(fs, off, out tt);
                    var face = new Face { File = file, Offset = off };
                    face.Glyf = dir.ContainsKey("glyf") && dir.ContainsKey("loca");
                    if (!face.Glyf || !dir.ContainsKey("name") || !dir.ContainsKey("cmap")) continue;
                    if (dir.ContainsKey("OS/2") && dir["OS/2"][1] >= 64)
                    {
                        byte[] os2 = ReadAt(fs, dir["OS/2"][0], 64);
                        face.FsType = (ushort)U16(os2, 8);
                        int weight = U16(os2, 4), sel = U16(os2, 62);
                        face.Bold = (sel & 0x20) != 0 || weight >= 600;
                        face.Italic = (sel & 0x01) != 0;
                    }
                    ReadNames(ReadAt(fs, dir["name"][0], dir["name"][1]), face);
                    if (face.Families.Count == 0) continue;
                    list.Add(face);
                }
            }
        }

        static void ReadNames(byte[] t, Face face)
        {
            if (t.Length < 6) return;
            int count = U16(t, 2), strings = U16(t, 4);
            for (int i = 0; i < count; i++)
            {
                int p = 6 + i * 12;
                if (p + 12 > t.Length) break;
                int plat = U16(t, p), enc = U16(t, p + 2), id = U16(t, p + 6), len = U16(t, p + 8), off = U16(t, p + 10);
                if (id != 1 && id != 4 && id != 6 && id != 16) continue;
                if (strings + off + len > t.Length) continue;
                string s;
                if (plat == 3 || plat == 0) s = Encoding.BigEndianUnicode.GetString(t, strings + off, len);
                else if (plat == 1 && enc == 0) s = Encoding.ASCII.GetString(t, strings + off, len);
                else continue;
                s = s.Trim('\0', ' ');
                if (s.Length == 0) continue;
                if (id == 1 || id == 16) { if (!face.Families.Contains(s)) face.Families.Add(s); }
                else if (id == 4) { if (face.FullName.Length == 0 || plat == 3) face.FullName = s; }
                else if (id == 6) { if (face.PsName.Length == 0 || plat == 3) face.PsName = s; }
            }
        }

        static string Norm(string s)
        {
            var sb = new StringBuilder();
            foreach (char c in s ?? "") if (char.IsLetterOrDigit(c)) sb.Append(char.ToLowerInvariant(c));
            return sb.ToString();
        }

        static readonly string[] styleWords = { "regular", "bolditalic", "boldoblique", "bold", "italic", "oblique", "semibold", "demibold", "extrabold", "medium", "light", "heavy", "black", "psmt", "mt", "ps" };

        static string StripStyle(string n)
        {
            bool again = true;
            while (again)
            {
                again = false;
                foreach (string w in styleWords)
                {
                    if (n.Length > w.Length + 2 && n.EndsWith(w, StringComparison.Ordinal)) { n = n.Substring(0, n.Length - w.Length); again = true; }
                }
            }
            return n;
        }

        static bool Allowed(Face f)
        {
            // 0x0002: 넣는 것 금지, 0x0100: 잘라 넣는 것 금지, 0x0200: 비트맵만 허용
            return f.Glyf && (f.FsType & 0x0002) == 0 && (f.FsType & 0x0300) == 0;
        }

        static Face Best(List<Face> found, bool bold, bool italic)
        {
            Face best = null;
            int bestScore = -1;
            foreach (Face f in found)
            {
                if (!Allowed(f)) continue;
                int score = (f.Bold == bold ? 2 : 0) + (f.Italic == italic ? 1 : 0);
                if (score > bestScore) { bestScore = score; best = f; }
            }
            return best;
        }

        static Face ByFamily(string family, bool bold, bool italic)
        {
            string key = Norm(family);
            var found = new List<Face>();
            foreach (Face f in faces)
            {
                foreach (string fam in f.Families) if (Norm(fam) == key) { found.Add(f); break; }
            }
            return Best(found, bold, italic);
        }

        // 문서의 글꼴 이름과 같은 글꼴을 찾는다 ("ABCDEF+MalgunGothic-Bold" 같은 꼴)
        static Face ByPdfName(string pdfName, bool bold, bool italic)
        {
            if (string.IsNullOrEmpty(pdfName)) return null;
            int plus = pdfName.IndexOf('+');
            if (plus == 6) pdfName = pdfName.Substring(7);
            string q = Norm(pdfName);
            if (q.Length < 3) return null;
            foreach (Face f in faces) if (Allowed(f) && Norm(f.PsName) == q) return f;
            foreach (Face f in faces) if (Allowed(f) && Norm(f.FullName) == q) return f;
            string fam = StripStyle(q);
            var found = new List<Face>();
            foreach (Face f in faces)
            {
                bool hit = StripStyle(Norm(f.PsName)) == fam;
                if (!hit) foreach (string s in f.Families) if (Norm(s) == fam) { hit = true; break; }
                if (hit) found.Add(f);
            }
            return Best(found, bold, italic);
        }

        static List<Face> Candidates(string pdfName, bool serif, bool bold, bool italic)
        {
            var chain = new List<Face>();
            Action<Face> add = delegate (Face f) { if (f != null && !chain.Contains(f)) chain.Add(f); };
            add(ByPdfName(pdfName, bold, italic));
            string[] first = serif
                ? new[] { "HCR Batang", "함초롬바탕", "Batang", "바탕", "Times New Roman" }
                : new[] { "Malgun Gothic", "맑은 고딕", "Gulim", "굴림", "Arial" };
            string[] rest = { "Malgun Gothic", "Batang", "Gulim", "Arial", "Times New Roman", "Segoe UI Symbol", "Segoe UI", "Microsoft YaHei", "Yu Gothic", "MS Gothic", "SimSun" };
            foreach (string fam in first) add(ByFamily(fam, bold, italic));
            foreach (string fam in rest) add(ByFamily(fam, bold, italic));
            return chain;
        }

        static Loaded Load(Face face)
        {
            if (face.Cache != null) return face.Cache;
            var lf = new Loaded { Face = face };
            using (var fs = new FileStream(face.File, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            {
                bool tt;
                lf.Dir = ReadDir(fs, face.Offset, out tt);
                Func<string, byte[]> table = delegate (string tag)
                {
                    uint[] e;
                    return lf.Dir.TryGetValue(tag, out e) ? ReadAt(fs, e[0], e[1]) : null;
                };
                lf.Cmap = table("cmap"); lf.Loca = table("loca"); lf.Hmtx = table("hmtx"); lf.Head = table("head");
                lf.Hhea = table("hhea"); lf.Maxp = table("maxp"); lf.Os2 = table("OS/2"); lf.Post = table("post");
            }
            if (lf.Cmap == null || lf.Loca == null || lf.Hmtx == null || lf.Head == null || lf.Hhea == null || lf.Maxp == null || lf.Head.Length < 54 || lf.Hhea.Length < 36 || lf.Maxp.Length < 6)
                throw new InvalidDataException("font tables missing: " + face.File);
            lf.NumGlyphs = U16(lf.Maxp, 4);
            lf.UnitsPerEm = Math.Max(16, U16(lf.Head, 18));
            lf.LocFormat = U16(lf.Head, 50);
            lf.NumHMetrics = U16(lf.Hhea, 34);
            if (!lf.PickCmap()) throw new InvalidDataException("no usable cmap: " + face.File);
            if (lf.Loca.Length < (lf.NumGlyphs + 1) * (lf.LocFormat == 0 ? 2 : 4)) throw new InvalidDataException("loca too short: " + face.File);
            face.Cache = lf;
            return lf;
        }

        // 필요한 글자 그림만 담은 TrueType 글꼴을 만든다. 글자 번호는 0(빈 글자)부터 새로 매긴다.
        static byte[] BuildSubset(Loaded lf, List<int> gids, out Dictionary<int, int> newId)
        {
            newId = new Dictionary<int, int>();
            var order = new List<int>();
            Action<int> take = null;
            using (var fs = new FileStream(lf.Face.File, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            {
                uint glyfOff = lf.Dir["glyf"][0], glyfLen = lf.Dir["glyf"][1];
                var data = new Dictionary<int, byte[]>();
                Func<int, byte[]> read = delegate (int gid)
                {
                    byte[] d;
                    if (data.TryGetValue(gid, out d)) return d;
                    long s, e;
                    lf.GlyphRange(gid, out s, out e);
                    d = e > s && e <= glyfLen ? ReadAt(fs, glyfOff + s, e - s) : new byte[0];
                    data[gid] = d;
                    return d;
                };
                var map = newId;
                take = delegate (int gid)
                {
                    if (gid < 0 || gid >= lf.NumGlyphs || map.ContainsKey(gid)) return;
                    map[gid] = order.Count;
                    order.Add(gid);
                    if (order.Count > 60000) throw new InvalidDataException("too many glyphs");
                    byte[] d = read(gid);
                    if (d.Length >= 10 && I16(d, 0) < 0)
                    {
                        // 다른 글자 그림을 가져다 쓰는 글자(합성): 그 조각들도 넣는다
                        int p = 10;
                        while (p + 4 <= d.Length)
                        {
                            int flags = U16(d, p);
                            take(U16(d, p + 2));
                            p += 4 + ((flags & 0x0001) != 0 ? 4 : 2);
                            if ((flags & 0x0008) != 0) p += 2;
                            else if ((flags & 0x0040) != 0) p += 4;
                            else if ((flags & 0x0080) != 0) p += 8;
                            if ((flags & 0x0020) == 0) break;
                        }
                    }
                };
                take(0);
                foreach (int g in gids) take(g);

                var glyf = new MemoryStream();
                var loca = new MemoryStream();
                var hmtx = new MemoryStream();
                for (int i = 0; i < order.Count; i++)
                {
                    int gid = order[i];
                    W32(loca, (uint)glyf.Length);
                    byte[] d = (byte[])read(gid).Clone();
                    if (d.Length >= 10 && I16(d, 0) < 0)
                    {
                        int p = 10;
                        while (p + 4 <= d.Length)
                        {
                            int flags = U16(d, p);
                            int ni = newId[U16(d, p + 2)];
                            d[p + 2] = (byte)(ni >> 8); d[p + 3] = (byte)ni;
                            p += 4 + ((flags & 0x0001) != 0 ? 4 : 2);
                            if ((flags & 0x0008) != 0) p += 2;
                            else if ((flags & 0x0040) != 0) p += 4;
                            else if ((flags & 0x0080) != 0) p += 8;
                            if ((flags & 0x0020) == 0) break;
                        }
                    }
                    glyf.Write(d, 0, d.Length);
                    while (glyf.Length % 4 != 0) glyf.WriteByte(0);
                    W16(hmtx, lf.Advance(gid));
                    W16(hmtx, lf.Lsb(gid) & 0xFFFF);
                }
                W32(loca, (uint)glyf.Length);

                byte[] head = (byte[])lf.Head.Clone();
                head[8] = head[9] = head[10] = head[11] = 0;        // checkSumAdjustment (끝에서 다시 계산)
                head[50] = 0; head[51] = 1;                         // loca 는 32비트 형식으로 쓴다
                byte[] hhea = (byte[])lf.Hhea.Clone();
                hhea[34] = (byte)(order.Count >> 8); hhea[35] = (byte)order.Count;
                byte[] maxp = (byte[])lf.Maxp.Clone();
                maxp[4] = (byte)(order.Count >> 8); maxp[5] = (byte)order.Count;

                var tables = new SortedDictionary<string, byte[]>(StringComparer.Ordinal);
                tables["glyf"] = glyf.ToArray(); tables["loca"] = loca.ToArray(); tables["hmtx"] = hmtx.ToArray();
                tables["head"] = head; tables["hhea"] = hhea; tables["maxp"] = maxp;
                foreach (string tag in new[] { "cvt ", "fpgm", "prep" })
                {
                    uint[] e;
                    if (lf.Dir.TryGetValue(tag, out e) && e[1] > 0 && e[1] < 4 * 1024 * 1024) tables[tag] = ReadAt(fs, e[0], e[1]);
                }
                return WriteFont(tables);
            }
        }

        static void W16(Stream s, int v) { s.WriteByte((byte)(v >> 8)); s.WriteByte((byte)v); }
        static void W32(Stream s, uint v) { s.WriteByte((byte)(v >> 24)); s.WriteByte((byte)(v >> 16)); s.WriteByte((byte)(v >> 8)); s.WriteByte((byte)v); }

        static uint Checksum(byte[] d, int start, int length)
        {
            uint sum = 0;
            int end = start + length;
            for (int i = start; i < end; i += 4)
            {
                uint v = 0;
                for (int k = 0; k < 4; k++) v = (v << 8) | (i + k < end ? d[i + k] : (byte)0);
                sum += v;
            }
            return sum;
        }

        static byte[] WriteFont(SortedDictionary<string, byte[]> tables)
        {
            int n = tables.Count;
            int pow = 1, log = 0;
            while (pow * 2 <= n) { pow *= 2; log++; }
            var ms = new MemoryStream();
            W32(ms, 0x00010000);
            W16(ms, n); W16(ms, pow * 16); W16(ms, log); W16(ms, n * 16 - pow * 16);
            long offset = 12 + n * 16;
            var bodies = new List<byte[]>();
            foreach (var kv in tables)
            {
                byte[] d = kv.Value;
                byte[] tag = Encoding.ASCII.GetBytes(kv.Key);
                ms.Write(tag, 0, 4);
                W32(ms, Checksum(d, 0, d.Length));
                W32(ms, (uint)offset);
                W32(ms, (uint)d.Length);
                offset += (d.Length + 3) & ~3;
                bodies.Add(d);
            }
            long headPos = -1;
            int idx = 0;
            foreach (var kv in tables)
            {
                if (kv.Key == "head") headPos = ms.Length;
                byte[] d = bodies[idx++];
                ms.Write(d, 0, d.Length);
                while (ms.Length % 4 != 0) ms.WriteByte(0);
            }
            byte[] font = ms.ToArray();
            if (headPos >= 0)
            {
                uint adj = 0xB1B0AFBA - Checksum(font, 0, font.Length);
                font[headPos + 8] = (byte)(adj >> 24); font[headPos + 9] = (byte)(adj >> 16); font[headPos + 10] = (byte)(adj >> 8); font[headPos + 11] = (byte)adj;
            }
            return font;
        }

        static string JsonStr(string s)
        {
            var sb = new StringBuilder("\"");
            foreach (char c in s ?? "")
            {
                if (c == '"' || c == '\\') sb.Append('\\').Append(c);
                else if (c < 0x20 || c > 0x7E) sb.Append("\\u").Append(((int)c).ToString("x4"));
                else sb.Append(c);
            }
            return sb.Append('"').ToString();
        }

        static string Num(double v) { return Math.Round(v, 2).ToString("0.##", CultureInfo.InvariantCulture); }

        // 요청: { "chars": "넣을 글자들", "style": { "name": 문서 글꼴 이름, "serif": bool, "bold": bool, "italic": bool } }
        // 응답: { "ok": true, "missing": "어느 글꼴에도 없는 글자", "fonts": [ { psName, 치수들, glyphs: [[유니코드, 새 번호, 너비]...], ttf: base64 } ],
        //         "map": { "유니코드": [글꼴 번호, 새 글자 번호, 너비(1000분율)] } }
        public static string Handle(string json)
        {
            // 요청은 이 프로그램의 화면 스크립트만 보내지만, 크기와 개수는 여기서도 묶어 둔다
            if (json == null || json.Length > 65536) return "{\"ok\":false,\"error\":\"request too large\"}";
            var req = MiniJson.Parse(json) as Dictionary<string, object>;
            string chars = req != null && req.ContainsKey("chars") ? req["chars"] as string : null;
            if (string.IsNullOrEmpty(chars)) return "{\"ok\":false,\"error\":\"no characters\"}";
            var style = req.ContainsKey("style") ? req["style"] as Dictionary<string, object> : null;
            string name = style != null && style.ContainsKey("name") ? style["name"] as string : null;
            if (name != null && name.Length > 128) name = name.Substring(0, 128);
            Func<string, bool> flag = delegate (string k) { return style != null && style.ContainsKey(k) && style[k] is bool && (bool)style[k]; };
            bool serif = flag("serif"), bold = flag("bold"), italic = flag("italic");

            var cps = new List<int>();
            var seen = new HashSet<int>();
            for (int i = 0; i < chars.Length; i++)
            {
                int cp;
                if (char.IsHighSurrogate(chars[i]) && i + 1 < chars.Length && char.IsLowSurrogate(chars[i + 1])) { cp = char.ConvertToUtf32(chars[i], chars[i + 1]); i++; }
                else if (char.IsSurrogate(chars[i])) continue;      // 짝이 없는 대리 문자
                else cp = chars[i];
                if (cp >= 0x20 && seen.Add(cp)) cps.Add(cp);
            }
            if (cps.Count == 0) return "{\"ok\":false,\"error\":\"no characters\"}";
            if (cps.Count > 2000) return "{\"ok\":false,\"error\":\"too many characters\"}";

            lock (gate)
            {
                EnsureScanned();
                // 글꼴 파일이 깨져 있어 조각을 만들다 탈이 나면, 그 글꼴을 빼고 다시 한다
                for (int attempt = 0; ; attempt++)
                {
                    Face culprit = null;
                    try { return Build(Candidates(name, serif, bold, italic), cps, serif, ref culprit); }
                    catch (Exception ex)
                    {
                        if (culprit == null || attempt >= 5) throw;
                        culprit.Bad = true;
                        Program.Log("fontsubset: skipping " + culprit.File + ": " + ex.Message);
                    }
                }
            }
        }

        static string Build(List<Face> chain, List<int> cps, bool serif, ref Face culprit)
        {
            {
                var used = new List<Loaded>();
                var perFont = new List<List<int[]>>();       // 글꼴마다 { 유니코드, 원래 글자 번호 }
                var missing = new StringBuilder();
                foreach (int cp in cps)
                {
                    bool placed = false;
                    foreach (Face face in chain)
                    {
                        if (face.Bad) continue;
                        Loaded lf;
                        int gid;
                        try { lf = Load(face); gid = lf.GlyphOf(cp); }
                        catch (Exception ex) { face.Bad = true; Program.Log("fontsubset: " + face.File + ": " + ex.Message); continue; }
                        if (gid <= 0) continue;
                        int at = used.IndexOf(lf);
                        if (at < 0) { at = used.Count; used.Add(lf); perFont.Add(new List<int[]>()); }
                        perFont[at].Add(new[] { cp, gid });
                        placed = true;
                        break;
                    }
                    if (!placed) missing.Append(char.ConvertFromUtf32(cp));
                }

                var sb = new StringBuilder("{\"ok\":true,\"missing\":").Append(JsonStr(missing.ToString())).Append(",\"fonts\":[");
                var map = new StringBuilder();
                for (int f = 0; f < used.Count; f++)
                {
                    Loaded lf = used[f];
                    culprit = lf.Face;
                    var gids = new List<int>();
                    foreach (int[] pair in perFont[f]) if (!gids.Contains(pair[1])) gids.Add(pair[1]);
                    Dictionary<int, int> newId;
                    byte[] ttf = BuildSubset(lf, gids, out newId);
                    double k = 1000.0 / lf.UnitsPerEm;
                    int hash = 17;
                    foreach (int g in gids) hash = unchecked(hash * 31 + g);
                    var tag = new StringBuilder();
                    uint hv = unchecked((uint)hash);
                    for (int i = 0; i < 6; i++) { tag.Append((char)('A' + hv % 26)); hv = hv / 26 + 7919u * (uint)(i + 1); }
                    var ps = new StringBuilder();
                    foreach (char c in lf.Face.PsName.Length > 0 ? lf.Face.PsName : lf.Face.Families[0]) if (c < 0x7F && (char.IsLetterOrDigit(c) || c == '-')) ps.Append(c);
                    if (ps.Length == 0) ps.Append("PkFont");
                    double ascent = I16(lf.Hhea, 4) * k, descent = I16(lf.Hhea, 6) * k;
                    double cap = lf.Os2 != null && lf.Os2.Length >= 90 && U16(lf.Os2, 0) >= 2 ? I16(lf.Os2, 88) * k : ascent * 0.7;
                    double angle = lf.Post != null && lf.Post.Length >= 8 ? I16(lf.Post, 4) + U16(lf.Post, 6) / 65536.0 : 0;
                    if (f > 0) sb.Append(',');
                    sb.Append("{\"psName\":").Append(JsonStr(tag + "+" + ps))
                      .Append(",\"family\":").Append(JsonStr(lf.Face.Families[0]))
                      .Append(",\"bold\":").Append(lf.Face.Bold ? "true" : "false")
                      .Append(",\"italic\":").Append(lf.Face.Italic ? "true" : "false")
                      .Append(",\"flags\":").Append(4 | (serif ? 2 : 0) | (lf.Face.Italic ? 64 : 0))
                      .Append(",\"bbox\":[").Append(Num(I16(lf.Head, 36) * k)).Append(',').Append(Num(I16(lf.Head, 38) * k)).Append(',')
                      .Append(Num(I16(lf.Head, 40) * k)).Append(',').Append(Num(I16(lf.Head, 42) * k)).Append(']')
                      .Append(",\"italicAngle\":").Append(Num(angle))
                      .Append(",\"ascent\":").Append(Num(ascent)).Append(",\"descent\":").Append(Num(descent))
                      .Append(",\"capHeight\":").Append(Num(cap))
                      .Append(",\"stemV\":").Append(lf.Face.Bold ? 140 : 80)
                      .Append(",\"glyphs\":[");
                    bool firstGlyph = true;
                    foreach (int[] pair in perFont[f])
                    {
                        int w = (int)Math.Round(lf.Advance(pair[1]) * k);
                        if (!firstGlyph) sb.Append(',');
                        firstGlyph = false;
                        sb.Append('[').Append(pair[0]).Append(',').Append(newId[pair[1]]).Append(',').Append(w).Append(']');
                        if (map.Length > 0) map.Append(',');
                        map.Append('"').Append(pair[0]).Append("\":[").Append(f).Append(',').Append(newId[pair[1]]).Append(',').Append(w).Append(']');
                    }
                    sb.Append("],\"ttf\":\"").Append(Convert.ToBase64String(ttf)).Append("\"}");
                }
                culprit = null;
                sb.Append("],\"map\":{").Append(map).Append("}}");
                return sb.ToString();
            }
        }
    }

    // 요청을 읽는 데 쓰는 아주 작은 JSON 읽기 (객체 → Dictionary, 배열 → List, 문자열, 수(double), bool, null)
    static class MiniJson
    {
        public static object Parse(string s)
        {
            int i = 0;
            object v = Value(s ?? "", ref i, 0);
            return v;
        }

        static void Ws(string s, ref int i) { while (i < s.Length && char.IsWhiteSpace(s[i])) i++; }

        static object Value(string s, ref int i, int depth)
        {
            if (depth > 16) throw new FormatException("json");      // 너무 깊이 겹친 자료는 읽지 않는다
            Ws(s, ref i);
            if (i >= s.Length) throw new FormatException("json");
            char c = s[i];
            if (c == '{')
            {
                var d = new Dictionary<string, object>();
                i++;
                Ws(s, ref i);
                if (i < s.Length && s[i] == '}') { i++; return d; }
                while (true)
                {
                    Ws(s, ref i);
                    string key = Str(s, ref i);
                    Ws(s, ref i);
                    if (i >= s.Length || s[i] != ':') throw new FormatException("json");
                    i++;
                    d[key] = Value(s, ref i, depth + 1);
                    Ws(s, ref i);
                    if (i < s.Length && s[i] == ',') { i++; continue; }
                    if (i < s.Length && s[i] == '}') { i++; return d; }
                    throw new FormatException("json");
                }
            }
            if (c == '[')
            {
                var l = new List<object>();
                i++;
                Ws(s, ref i);
                if (i < s.Length && s[i] == ']') { i++; return l; }
                while (true)
                {
                    l.Add(Value(s, ref i, depth + 1));
                    Ws(s, ref i);
                    if (i < s.Length && s[i] == ',') { i++; continue; }
                    if (i < s.Length && s[i] == ']') { i++; return l; }
                    throw new FormatException("json");
                }
            }
            if (c == '"') return Str(s, ref i);
            if (string.CompareOrdinal(s, i, "true", 0, 4) == 0) { i += 4; return true; }
            if (string.CompareOrdinal(s, i, "false", 0, 5) == 0) { i += 5; return false; }
            if (string.CompareOrdinal(s, i, "null", 0, 4) == 0) { i += 4; return null; }
            int start = i;
            while (i < s.Length && (char.IsDigit(s[i]) || s[i] == '-' || s[i] == '+' || s[i] == '.' || s[i] == 'e' || s[i] == 'E')) i++;
            return double.Parse(s.Substring(start, i - start), CultureInfo.InvariantCulture);
        }

        static string Str(string s, ref int i)
        {
            if (i >= s.Length || s[i] != '"') throw new FormatException("json");
            i++;
            var sb = new StringBuilder();
            while (i < s.Length)
            {
                char c = s[i++];
                if (c == '"') return sb.ToString();
                if (c != '\\') { sb.Append(c); continue; }
                if (i >= s.Length) break;
                c = s[i++];
                switch (c)
                {
                    case 'n': sb.Append('\n'); break;
                    case 'r': sb.Append('\r'); break;
                    case 't': sb.Append('\t'); break;
                    case 'b': sb.Append('\b'); break;
                    case 'f': sb.Append('\f'); break;
                    case 'u':
                        if (i + 4 > s.Length) throw new FormatException("json");
                        sb.Append((char)int.Parse(s.Substring(i, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture));
                        i += 4;
                        break;
                    default: sb.Append(c); break;
                }
            }
            throw new FormatException("json");
        }
    }
}
