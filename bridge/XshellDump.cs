// XshellDump.cs - 把 Xshell「到文本编辑器」导出的临时文件收进 spool 目录。
//
// Xshell 侧配置(选项 → 高级 → 文本编辑器):
//   编辑器路径(E)   = <UserProfile>\xsh_dump\XshellDump.exe  (即 C:\Users\<你>\xsh_dump\XshellDump.exe)
//   命令行选项(O)   = %FILEPATH
//   取消勾选「将记事本用作文本编辑器(U)」
//
// Xshell 每次「右键 → 到文本编辑器(X) → 全部(A)」都会用 %FILEPATH 展开后的路径调用本程序。
// 本程序只做一件事: 立刻把那个临时文件读走(趁 Xshell 还没删), 统一转成 UTF-8 落到 spool,
// 再写一份 meta。之后由 VM 上的 xsh-mcp.ts 通过 MCP 工具 dump 分页读给 DSH。
//
// 产物(都在 <UserProfile>\xsh_dump\, 即 C:\Users\<你>\xsh_dump\):
//   latest.txt        归一化后的 UTF-8 文本(CRLF 已统一成 LF)
//   latest.raw        源文件原样字节(便于回头核对编码判定)
//   latest.meta.json  时间/源路径/源字节数/编码判定/行数/首末行
//   log.txt           每次调用的日志(含 argv), 排障用
//
// 编译: csc /target:winexe /out:XshellDump.exe XshellDump.cs
// (winexe = 无控制台窗口, Xshell 调用时不会闪黑框)
//
// 设计约束: 任何异常都吞掉并记日志, 绝不弹框、绝不阻塞 Xshell。

using System;
using System.IO;
using System.Text;

static class XshellDump
{
    // spool 目录跟随当前用户: <UserProfile>\xsh_dump (与 xsh-mcp.ts 的 XSH_DUMP_DIR 默认值一致)
    static readonly string SpoolDir = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "xsh_dump");
    static readonly string LogPath = Path.Combine(SpoolDir, "log.txt");

    static int Main(string[] args)
    {
        try
        {
            Directory.CreateDirectory(SpoolDir);
            Log("argv(" + args.Length + "): " + string.Join(" | ", args));

            string path = PickExisting(args);
            if (path == null)
            {
                Log("argv 里没有存在的文件, 放弃(可能 Xshell 没传 %FILEPATH)");
                return 0;
            }

            // 必须在 Xshell 清掉临时文件之前整份读走
            byte[] raw = File.ReadAllBytes(path);

            string enc;
            string text = Decode(raw, out enc);
            // 终端缓冲区导出的换行是 CRLF; 统一成 LF, 让下游按行处理
            text = text.Replace("\r\n", "\n").Replace("\r", "\n");

            WriteAtomic(Path.Combine(SpoolDir, "latest.raw"), raw);
            WriteAtomic(Path.Combine(SpoolDir, "latest.txt"), new UTF8Encoding(false).GetBytes(text));

            string[] lines = text.Length == 0 ? new string[0] : text.Split('\n');
            string first = lines.Length > 0 ? Head(lines[0], 200) : "";
            string last = "";
            for (int i = lines.Length - 1; i >= 0; i--)
            {
                if (lines[i].Trim().Length > 0) { last = Head(lines[i], 200); break; }
            }

            StringBuilder m = new StringBuilder();
            m.Append("{");
            m.Append("\"ts\":").Append(J(DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss")));
            // seq: 高精度序号(100ns ticks)。读端靠它判断"这次导出是不是真的落盘了" ——
            // Windows 的文件 mtime 精度只有 ~15ms, 连续两次导出可能撞在同一个值上。
            m.Append(",\"seq\":").Append(DateTime.UtcNow.Ticks);
            m.Append(",\"src\":").Append(J(path));
            m.Append(",\"srcBytes\":").Append(raw.Length);
            m.Append(",\"encoding\":").Append(J(enc));
            m.Append(",\"chars\":").Append(text.Length);
            m.Append(",\"lines\":").Append(lines.Length);
            m.Append(",\"firstLine\":").Append(J(first));
            m.Append(",\"lastLine\":").Append(J(last));
            m.Append("}");
            WriteAtomic(Path.Combine(SpoolDir, "latest.meta.json"), new UTF8Encoding(false).GetBytes(m.ToString()));

            Log("ok enc=" + enc + " srcBytes=" + raw.Length + " chars=" + text.Length + " lines=" + lines.Length);
        }
        catch (Exception ex)
        {
            Log("EX " + ex.ToString());
        }
        return 0;
    }

    /// <summary>argv 里挑出第一个真实存在的文件; 路径被拆成多段时用空格拼回来再试一次。</summary>
    static string PickExisting(string[] args)
    {
        for (int i = 0; i < args.Length; i++)
        {
            string p = Clean(args[i]);
            if (p.Length > 0 && File.Exists(p)) return p;
        }
        if (args.Length > 1)
        {
            string j = Clean(string.Join(" ", args));
            if (File.Exists(j)) return j;
        }
        return null;
    }

    static string Clean(string s)
    {
        s = (s ?? "").Trim();
        if (s.Length >= 2 && s[0] == '"' && s[s.Length - 1] == '"') s = s.Substring(1, s.Length - 2);
        return s;
    }

    /// <summary>BOM 优先; 否则按"严格 UTF-8 能解出来就是 UTF-8"判定, 失败退 GB18030。</summary>
    static string Decode(byte[] b, out string enc)
    {
        if (b.Length >= 3 && b[0] == 0xEF && b[1] == 0xBB && b[2] == 0xBF)
        { enc = "utf8-bom"; return new UTF8Encoding(false).GetString(b, 3, b.Length - 3); }
        if (b.Length >= 2 && b[0] == 0xFF && b[1] == 0xFE)
        { enc = "utf16le"; return Encoding.Unicode.GetString(b, 2, b.Length - 2); }
        if (b.Length >= 2 && b[0] == 0xFE && b[1] == 0xFF)
        { enc = "utf16be"; return Encoding.BigEndianUnicode.GetString(b, 2, b.Length - 2); }

        try { enc = "utf8"; return new UTF8Encoding(false, true).GetString(b); }
        catch (DecoderFallbackException) { }

        // Xshell 写出的临时文件用的是本机 ANSI 代码页(实测中文机器上是 936/GBK, 里面是正常中文)。
        // 用 Encoding.Default 而不是写死 936: 换到别的语言/代码页的机器上同样正确。
        // 注意 .NET Framework 的 Encoding.Default 就是 ANSI 代码页; 若将来改用 .NET Core 编译,
        // 这里要显式取 Encoding.GetEncoding(GetACP())。
        Encoding ansi = Encoding.Default;
        enc = "ansi-" + ansi.CodePage;
        return ansi.GetString(b);
    }

    /// <summary>同目录写临时文件再 Replace —— 读端永远看到完整文件(不会读到写了一半的)。</summary>
    static void WriteAtomic(string path, byte[] data)
    {
        string tmp = path + ".tmp";
        File.WriteAllBytes(tmp, data);
        if (File.Exists(path)) File.Replace(tmp, path, null, true);
        else File.Move(tmp, path);
    }

    static string Head(string s, int n)
    {
        s = s.Trim();
        return s.Length <= n ? s : s.Substring(0, n) + "…";
    }

    static string J(string s)
    {
        StringBuilder b = new StringBuilder("\"");
        foreach (char c in s)
        {
            if (c == '"' || c == '\\') b.Append('\\').Append(c);
            else if (c == '\n') b.Append("\\n");
            else if (c == '\r') b.Append("\\r");
            else if (c == '\t') b.Append("\\t");
            else if (c < ' ') b.Append("\\u").Append(((int)c).ToString("x4"));
            else b.Append(c);
        }
        return b.Append('"').ToString();
    }

    static void Log(string s)
    {
        try
        {
            File.AppendAllText(LogPath,
                DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " " + s + Environment.NewLine,
                new UTF8Encoding(false));
        }
        catch (Exception) { }
    }
}
