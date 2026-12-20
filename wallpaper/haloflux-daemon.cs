using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using Json = System.Collections.Generic.Dictionary<string, object>;

// Keep the wire format in sync with magpie-telemetry.mjs. All collector access
// (including serialization of mutable buckets) is protected by the same lock.
sealed class Telemetry
{
    class Totals
    {
        public int requests;
        public double input, output, cacheRead, cacheWrite, reasoning, total;
        public void Add(double i, double o, double read, double write, double reason)
        {
            requests++;
            input += i; output += o; cacheRead += read; cacheWrite += write;
            reasoning += reason; total += i + o + read + write;
        }
    }
    class Model
    {
        public string name;
        public int requests, errCount;
        public double input, output, cacheRead, total, lastStatus;
        public double[] hours = new double[24];
    }
    class Agent { public string name, lastAt; public int requests; public double total; }
    class Minute { public double tokens, msSum; public int requests, errCount; }
    class Day : Totals
    {
        public DateTime date = DateTime.Today;
        public int okCount, errCount, ttftCount, tokRateCount;
        public double ttftSum, tokRateSum, lastTokPerSec;
        public Dictionary<string, Model> models = new Dictionary<string, Model>();
        public Dictionary<string, Agent> agents = new Dictionary<string, Agent>();
    }
    readonly Dictionary<long, Minute> minutes = new Dictionary<long, Minute>();
    readonly Dictionary<long, Dictionary<string, double>> rolling = new Dictionary<long, Dictionary<string, double>>();
    readonly Queue<object> recent = new Queue<object>();
    readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
    readonly string path;
    public Telemetry()
    {
        path = Environment.GetEnvironmentVariable("MAGPIE_USAGE_PATH");
        if (string.IsNullOrEmpty(path)) path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            ".config", "magpie", "usage.jsonl");
    }
    static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
    Day day = new Day();
    Totals allTime = new Totals();
    long seq, offset;
    bool fileExists;
    string updatedAt;
    readonly MemoryStream partial = new MemoryStream();

    static string Iso(DateTime utc) { return utc.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture); }
    static long MinuteKey(DateTime utc) { return (long)Math.Floor((utc - Epoch).TotalMinutes); }
    static object Value(Json row, string key) { object v; row.TryGetValue(key, out v); return v; }
    static string Label(object v, string fallback)
    {
        if (v == null || v.Equals(false) || v.Equals(0) || v.Equals("")) return fallback;
        return v.Equals(true) ? "true" : Convert.ToString(v, CultureInfo.InvariantCulture);
    }
    public static double Number(object v)
    {
        if (v is bool) return (bool)v ? 1 : 0;
        double n;
        return double.TryParse(Convert.ToString(v, CultureInfo.InvariantCulture), NumberStyles.Float,
            CultureInfo.InvariantCulture, out n) && !double.IsNaN(n) ? n : 0;
    }
    static double Positive(Json row, string key)
    {
        double n = Number(Value(row, key));
        return n > 0 && !double.IsInfinity(n) ? n : 0;
    }
    // JS toFixed(1) rounds the actual binary number, even when multiplication
    // by 10 would round it up to an apparent tie (e.g. 2.55).
    static double Fixed(double n)
    {
        if (n == 0 || n >= 1e15) return n;
        double scaled = n * 10, whole = Math.Floor(scaled);
        if (scaled - whole != 0.5) return Math.Round(scaled) / 10;
        long bits = BitConverter.DoubleToInt64Bits(n);
        long mantissa = (bits & ((1L << 52) - 1)) | (1L << 52);
        int shift = 1075 - (int)(bits >> 52);
        return (whole + (mantissa * 20 >= ((long)(whole * 2 + 1) << shift) ? 1 : 0)) / 10;
    }
    static double Average(double sum, int count) { return count == 0 ? 0 : Math.Floor(sum / count + 0.5); }

    void Ingest(string line, bool initial)
    {
        if (string.IsNullOrWhiteSpace(line)) return;
        Json row;
        try { row = json.DeserializeObject(line.Trim().TrimStart('\ufeff')) as Json; }
        catch (ArgumentException) { return; }
        catch (InvalidOperationException) { return; }
        if (row == null) return;
        object t = Value(row, "t");
        DateTime utc = DateTime.UtcNow;
        if (t is string && (string)t != "")
        {
            if (!DateTime.TryParse((string)t, CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeLocal | DateTimeStyles.AdjustToUniversal, out utc)) return;
        }
        else if (Number(t) != 0)
        {
            try { utc = Epoch.AddMilliseconds(Math.Truncate(Number(t))); }
            catch (ArgumentOutOfRangeException) { return; }
        }
        DateTime local = utc.ToLocalTime();
        string iso = Iso(utc);
        double input = Positive(row, "in"), output = Positive(row, "out");
        double cacheRead = Positive(row, "cache_read"), cacheWrite = Positive(row, "cache_write");
        double reasoning = Positive(row, "reasoning"), total = input + output + cacheRead + cacheWrite;
        double ms = Positive(row, "ms"), ttftMs = Positive(row, "ttft_ms"), flowMs = Positive(row, "flow_ms");
        double duration = flowMs > 50 ? flowMs : ms;
        double tokPerSec = duration > 50 ? Fixed(output / duration * 1000) : 0;
        double status = Number(Value(row, "status"));
        string model = Label(Value(row, "served"), Label(Value(row, "model"), "unknown"));
        string agent = Label(Value(row, "agent"), "unknown"), provider = Label(Value(row, "provider"), "unknown");
        allTime.Add(input, output, cacheRead, cacheWrite, reasoning);
        if (local.Date == day.date)
        {
            day.Add(input, output, cacheRead, cacheWrite, reasoning);
            if (status >= 200 && status < 300) day.okCount++;
            if (status >= 400) day.errCount++;
            if (ttftMs > 0) { day.ttftSum += ttftMs; day.ttftCount++; }
            if (tokPerSec > 0) { day.tokRateSum += tokPerSec; day.tokRateCount++; day.lastTokPerSec = tokPerSec; }
            Model m;
            if (!day.models.TryGetValue(model, out m)) day.models[model] = m = new Model { name = model };
            m.requests++; m.input += input; m.output += output; m.cacheRead += cacheRead;
            m.total += total; m.lastStatus = status; m.hours[local.Hour] += total;
            if (status >= 400) m.errCount++;
            Agent a;
            if (!day.agents.TryGetValue(agent, out a)) day.agents[agent] = a = new Agent { name = agent };
            a.requests++; a.total += total; a.lastAt = iso;
        }
        long minute = MinuteKey(utc), now = MinuteKey(DateTime.UtcNow), hour = minute / 60;
        if (hour >= now / 60 - 48)
        {
            Dictionary<string, double> bucket;
            if (!rolling.TryGetValue(hour, out bucket)) rolling[hour] = bucket = new Dictionary<string, double>();
            double prev;
            bucket.TryGetValue(model, out prev);
            bucket[model] = prev + total;
        }
        if (minute >= now - 370)
        {
            Minute b;
            if (!minutes.TryGetValue(minute, out b)) minutes[minute] = b = new Minute();
            b.tokens += total; b.requests++; b.msSum += ms;
            if (status >= 400) b.errCount++;
        }
        recent.Enqueue(new { t = iso, timeStr = local.ToString("HH:mm:ss", CultureInfo.InvariantCulture),
            model, agent, provider, @in = input, @out = output, cacheRead, cacheWrite, reasoning, total,
            ms, ttftMs, flowMs, tokPerSec, status, upBytes = Positive(row, "up_bytes"), downBytes = Positive(row, "down_bytes") });
        if (recent.Count > 16) recent.Dequeue();
        if (!initial) seq++;
        updatedAt = Iso(DateTime.UtcNow);
    }

    [StructLayout(LayoutKind.Sequential)]
    struct FileInfoNative
    {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [DllImport("kernel32.dll")]
    static extern bool GetFileInformationByHandle(Microsoft.Win32.SafeHandles.SafeFileHandle file, out FileInfoNative info);
    FileInfoNative identity;
    bool identified;
    void Tail(bool initial)
    {
        if (day.date != DateTime.Today) day = new Day();
        fileExists = File.Exists(path);
        if (!fileExists) return;
        using (var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        {
            FileInfoNative info;
            bool replaced = false;
            if (GetFileInformationByHandle(file.SafeFileHandle, out info))
            {
                replaced = identified && (identity.Volume != info.Volume || identity.IndexHigh != info.IndexHigh || identity.IndexLow != info.IndexLow);
                identity = info; identified = true;
            }
            long size = file.Length;
            if (replaced || size < offset)
            {
                offset = 0; partial.SetLength(0); initial = true;
                day = new Day(); allTime = new Totals(); minutes.Clear(); rolling.Clear(); recent.Clear();
            }
            if (size == offset) return;
            file.Position = offset;
            var buffer = new byte[Math.Min(65536, size - offset)];
            while (offset < size)
            {
                int count = file.Read(buffer, 0, (int)Math.Min(buffer.Length, size - offset));
                if (count == 0) break;
                int start = 0;
                for (int i = 0; i < count; i++)
                {
                    if (buffer[i] != 10) continue;
                    partial.Write(buffer, start, i - start);
                    string line = Encoding.UTF8.GetString(partial.GetBuffer(), 0, (int)partial.Length);
                    partial.SetLength(0);
                    Ingest(line, initial);
                    start = i + 1;
                }
                partial.Write(buffer, start, count - start);
                offset += count;
            }
        }
    }
    public void Sync(bool initial)
    {
        lock (this)
        {
            try { Tail(initial); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }
    static double Range(double n, int min, int max, int fallback)
    {
        return Math.Max(min, Math.Min(max, n == 0 ? fallback : n));
    }
    double[] Hours(Model model, long now, double count)
    {
        if (count == 24) return model.hours;
        var hours = new List<double>();
        for (double i = count - 1; i >= 0; i--)
        {
            Dictionary<string, double> bucket;
            double value = 0;
            if (i == Math.Truncate(i) && rolling.TryGetValue(now - (long)i, out bucket))
                bucket.TryGetValue(model.name, out value);
            hours.Add(value);
        }
        return hours.ToArray();
    }
    object Snapshot(double traffic, double matrix)
    {
        if (day.date != DateTime.Today) day = new Day();
        double trafficMinutes = Range(traffic, 10, 360, 30), matrixHours = Range(matrix, 4, 24, 24);
        var ranked = day.models.Values.OrderByDescending(m => m.total).Take(8).ToArray();
        var models = ranked.Take(6).Select(m => {
            var item = new Json {
                {"name", m.name}, {"requests", m.requests}, {"input", m.input}, {"output", m.output},
                {"cacheRead", m.cacheRead}, {"total", m.total}, {"lastStatus", m.lastStatus},
                {"share", Fixed(m.total / Math.Max(day.total, 1) * 100)} };
            if (m.errCount > 0) item.Add("errCount", m.errCount);
            return item;
        });
        var agents = day.agents.Values.OrderByDescending(a => a.total).Take(6);
        long now = MinuteKey(DateTime.UtcNow), hour = now / 60;
        var minuteSeries = new List<object>();
        var rateHistory = new List<double>();
        double cols = Math.Min(30, trafficMinutes), step = trafficMinutes / cols, first = now - trafficMinutes + 1;
        for (int c = 0; c < cols; c++)
        {
            long start = (long)Math.Floor(first + c * step);
            long end = Math.Max(start, (long)Math.Floor(first + (c + 1) * step) - 1);
            double tokens = 0, ms = 0;
            int requests = 0, errCount = 0;
            for (long k = start; k <= end; k++)
            {
                Minute b;
                if (!minutes.TryGetValue(k, out b)) continue;
                tokens += b.tokens; requests += b.requests; ms += b.msSum; errCount += b.errCount;
            }
            rateHistory.Add(tokens);
            minuteSeries.Add(new { tokens, requests, avgMs = Average(ms, requests), errCount });
        }
        foreach (long k in minutes.Keys.Where(k => k < now - 380).ToArray()) minutes.Remove(k);
        foreach (long k in rolling.Keys.Where(k => k < hour - 48).ToArray()) rolling.Remove(k);
        string matrixRangeLabel = "00:00 \u2192 23:00";
        double matrixNowIndex = DateTime.Now.Hour;
        if (matrixHours < 24)
        {
            matrixRangeLabel = string.Format(CultureInfo.InvariantCulture, "{0:00}:00 \u2192 {1:00}:00",
                Epoch.AddHours(hour - matrixHours + 1).ToLocalTime().Hour, Epoch.AddHours(hour).ToLocalTime().Hour);
            matrixNowIndex = matrixHours - 1;
        }
        var modelMatrix = ranked.Select(m => new { m.name, m.requests, m.total, m.errCount, hours = Hours(m, hour, matrixHours) });
        var today = new {
            day.requests, day.okCount, day.errCount, day.input, day.output, day.cacheRead, day.cacheWrite, day.reasoning, day.total,
            avgTtftMs = Average(day.ttftSum, day.ttftCount),
            avgTokPerSec = day.tokRateCount == 0 ? 0 : Fixed(day.tokRateSum / day.tokRateCount), day.lastTokPerSec,
            cacheHitRatio = day.input + day.cacheRead == 0 ? 0 : Fixed(day.cacheRead / (day.input + day.cacheRead) * 100)
        };
        return new { ok = true, fileExists, dayKey = day.date.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture),
            seq, updatedAt, today, allTime, models, agents, modelMatrix, matrixHours, matrixRangeLabel, matrixNowIndex,
            trafficMinutes, recent, latest = recent.LastOrDefault(), rateHistory, minuteSeries };
    }
    object clientPerf;
    public string Response(bool health, double traffic, double matrix, object sample)
    {
        lock (this)
        {
            if (sample != null) clientPerf = sample;
            return json.Serialize(health ? new { ok = true, fileExists, seq, clientPerf } : Snapshot(traffic, matrix));
        }
    }
}

internal static class HaloFluxDaemon
{
    const int WH_MOUSE_LL = 14, WM_MOUSEMOVE = 0x0200, WM_MOUSEWHEEL = 0x020A, VK_CONTROL = 0x11;
    const uint GA_ROOT = 2, WM_QUIT = 0x0012;
    [StructLayout(LayoutKind.Sequential)]
    struct Point { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)]
    struct Mouse { public Point Pt; public uint MouseData, Flags, Time; public UIntPtr ExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    struct Message
    {
        public IntPtr Window;
        public uint Id;
        public UIntPtr WParam;
        public IntPtr LParam;
        public uint Time;
        public Point Pt;
        public uint Private;
    }

    delegate IntPtr MouseProc(int code, IntPtr message, IntPtr data);
    [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, MouseProc callback, IntPtr module, uint thread);
    [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point pt);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int size);
    [DllImport("user32.dll")] static extern int GetMessage(out Message msg, IntPtr window, uint min, uint max);
    [DllImport("user32.dll")] static extern bool TranslateMessage(ref Message msg);
    [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref Message msg);
    [DllImport("user32.dll")] static extern bool PostThreadMessage(uint thread, uint message, IntPtr w, IntPtr l);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string name);

    static readonly MouseProc Callback = OnMouse;
    static readonly BlockingCollection<Wheel> Queue = new BlockingCollection<Wheel>(256);
    static readonly StringBuilder Name = new StringBuilder(128);
    static uint mainThread;

    static string ClassName(IntPtr window)
    {
        return GetClassName(window, Name, Name.Capacity) > 0 ? Name.ToString() : "";
    }

    static bool IsDesktop(Point pt)
    {
        IntPtr window = WindowFromPoint(pt);
        string root = ClassName(GetAncestor(window, GA_ROOT));
        if (root != "Progman" && root != "WorkerW") return false;
        switch (ClassName(window))
        {
            case "SysListView32": case "SHELLDLL_DefView": case "WorkerW": case "Progman":
            case "CefBrowserWindow": case "Chrome_WidgetWin_0": case "Chrome_WidgetWin_1":
            case "Chrome_RenderWidgetHostHWND": case "Intermediate D3D Window":
                return true;
            default: return false;
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)]
    struct MonitorInfo { public int Size; public Rect Monitor, Work; public uint Flags; }
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(Point pt, uint flags);
    [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);
    // Framework 4.x lacks Environment.TickCount64.
    [DllImport("kernel32.dll")] static extern long GetTickCount64();
    [DllImport("kernel32.dll")] static extern IntPtr CreateWaitableTimerEx(IntPtr attr, string name, uint flags, uint access);
    [DllImport("kernel32.dll")] static extern bool SetWaitableTimer(IntPtr timer, ref long due, int period, IntPtr callback, IntPtr arg, bool resume);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);

    static volatile int latestMouseX, latestMouseY;
    static long pointerStreamUntilTick;
    // Keep the flag latched when nobody wants input. Only the first move
    // after arming wakes the sender. No polling timer runs while stationary.
    static int mouseMoved = 1;
    static readonly AutoResetEvent PointerReady = new AutoResetEvent(false);

    static void Takeover(Wheel wheel)
    {
        Interlocked.Exchange(ref pointerStreamUntilTick, GetTickCount64() + 31500);
        Queue.TryAdd(wheel);
    }

    static IntPtr OnMouse(int code, IntPtr message, IntPtr data)
    {
        if (code >= 0 && message == (IntPtr)WM_MOUSEMOVE)
        {
            latestMouseX = Marshal.ReadInt32(data, 0);
            latestMouseY = Marshal.ReadInt32(data, 4);
            if (Interlocked.Exchange(ref mouseMoved, 1) == 0) PointerReady.Set();
        }
        else if (code >= 0 && message == (IntPtr)WM_MOUSEWHEEL && (GetAsyncKeyState(VK_CONTROL) & 0x8000) == 0)
        {
            Mouse mouse = (Mouse)Marshal.PtrToStructure(data, typeof(Mouse));
            if (IsDesktop(mouse.Pt)) Takeover(new Wheel { dy = -unchecked((short)(mouse.MouseData >> 16)), x = mouse.Pt.X, y = mouse.Pt.Y });
        }
        return CallNextHookEx(IntPtr.Zero, code, message, data);
    }

    static void Quit()
    {
        PostThreadMessage(mainThread, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
    }

    struct Wheel { public double dy; public int x, y; }
    static readonly Telemetry Stats = new Telemetry();
    sealed class Subscriber
    {
        public string Mode;
        public Timer Ping;
        public bool WantsPointer(long now)
        {
            return Mode == "manual" || (Mode == "hybrid" && now < Interlocked.Read(ref pointerStreamUntilTick));
        }
    }
    static readonly ConcurrentDictionary<TcpClient, Subscriber> Streams = new ConcurrentDictionary<TcpClient, Subscriber>();
    static volatile bool pointerArmed;
    static readonly object InterestLock = new object();
    static void RefreshInterest()
    {
        lock (InterestLock)
        {
            long now = GetTickCount64();
            bool active = Streams.Any(entry => entry.Value.WantsPointer(now));
            if (active == pointerArmed) return;
            pointerArmed = active;
            Interlocked.Exchange(ref mouseMoved, active ? 0 : 1);
        }
    }

    static void StreamPointers()
    {
        // High-resolution one-shot deadlines avoid the 15.6 ms system
        // timer quantum without changing timer resolution for other apps.
        IntPtr timer = CreateWaitableTimerEx(IntPtr.Zero, null, 2, 0x00100002);
        var clock = System.Diagnostics.Stopwatch.StartNew();
        long next = 0;
        var info = new MonitorInfo { Size = Marshal.SizeOf(typeof(MonitorInfo)) };
        while (PointerReady.WaitOne())
        {
            long due = clock.Elapsed.Ticks - next;
            if (due < 0)
            {
                if (timer != IntPtr.Zero && SetWaitableTimer(timer, ref due, 0, IntPtr.Zero, IntPtr.Zero, false))
                    WaitForSingleObject(timer, 100);
                else Thread.Sleep((int)((-due + 9999) / 10000));
            }
            lock (InterestLock)
            {
                if (!pointerArmed || Interlocked.Exchange(ref mouseMoved, 0) == 0) continue;
            }
            long ticks = clock.Elapsed.Ticks;
            next = (ticks - next > 80000 ? ticks : next) + 80000;
            long now = GetTickCount64();
            string frame = null;
            foreach (var entry in Streams)
            {
                if (!entry.Value.WantsPointer(now)) continue;
                if (frame == null)
                {
                    var pt = new Point { X = latestMouseX, Y = latestMouseY };
                    if (!GetMonitorInfo(MonitorFromPoint(pt, 2), ref info)) break;
                    Rect r = info.Monitor;
                    double u = (pt.X - r.Left) / (double)Math.Max(1, r.Right - r.Left);
                    double v = (pt.Y - r.Top) / (double)Math.Max(1, r.Bottom - r.Top);
                    frame = string.Format(CultureInfo.InvariantCulture, "data: {{\"u\":{0:0.####},\"v\":{1:0.####}}}\n\n", u, v);
                }
                Send(entry.Key, frame);
            }
            if (frame == null) RefreshInterest();
        }
    }
    static readonly Regex Allowed = new Regex(@"^https?://(127\.0\.0\.1|localhost)(:[0-9]+)?$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    static void Write(TcpClient client, string text)
    {
        byte[] data = Encoding.UTF8.GetBytes(text);
        client.GetStream().Write(data, 0, data.Length);
    }
    static void Drop(TcpClient client)
    {
        Subscriber subscriber;
        if (Streams.TryRemove(client, out subscriber))
        {
            subscriber.Ping.Dispose();
            RefreshInterest();
        }
        client.Close();
    }
    static void Send(TcpClient client, string frame)
    {
        lock (client)
        {
            try { Write(client, frame); }
            catch (IOException) { Drop(client); }
            catch (InvalidOperationException) { Drop(client); }
        }
    }
    static void Broadcast()
    {
        var json = new JavaScriptSerializer();
        foreach (Wheel wheel in Queue.GetConsumingEnumerable())
        {
            string frame = "data: " + json.Serialize(wheel) + "\n\n";
            foreach (var entry in Streams) Send(entry.Key, frame);
            RefreshInterest();
        }
    }
    static void Reply(TcpClient client, int status, string headers, string body = "")
    {
        string type = body.Length == 0 ? "" : "Content-Type: application/json; charset=utf-8\r\n";
        Write(client, "HTTP/1.1 " + status + " " + ((HttpStatusCode)status) + "\r\n" + headers + type +
            "Connection: close\r\nContent-Length: " + Encoding.UTF8.GetByteCount(body) + "\r\n\r\n" + body);
    }
    static string ReadLine(Stream input, ref int budget)
    {
        var line = new StringBuilder();
        while (--budget >= 0)
        {
            int b = input.ReadByte();
            if (b < 0) throw new EndOfStreamException();
            if (b == 10) return line.ToString().TrimEnd('\r');
            if (b == 13 || b == 9 || b >= 32) line.Append((char)b);
            else throw new IOException();
        }
        throw new IOException();
    }
    static int TestWheel(TcpClient client, Stream input, string length, string encoding)
    {
        IPAddress address = ((IPEndPoint)client.Client.RemoteEndPoint).Address;
        if (!address.Equals(IPAddress.Loopback) && !address.Equals(IPAddress.IPv6Loopback)) return 403;
        bool chunked = string.Equals(encoding, "chunked", StringComparison.OrdinalIgnoreCase);
        var bytes = new byte[128];
        int size = 0, budget = 4096;
        do
        {
            int count;
            if (chunked) length = ReadLine(input, ref budget).Split(';')[0];
            if (!int.TryParse(length, chunked ? NumberStyles.HexNumber : NumberStyles.None,
                CultureInfo.InvariantCulture, out count) || count < 0) return 400;
            if (count > bytes.Length - size) return 413;
            if (count == 0) break;
            while (count > 0)
            {
                int read = input.Read(bytes, size, count);
                if (read == 0) return 400;
                size += read; count -= read;
            }
            if (chunked && ReadLine(input, ref budget) != "") return 400;
        } while (chunked);
        // JavaScriptSerializer also accepts non-JSON syntax. Require a numeric JSON field.
        string body = Encoding.UTF8.GetString(bytes, 0, size);
        Json row;
        try { row = new JavaScriptSerializer().DeserializeObject(body) as Json; }
        catch (ArgumentException) { return 400; }
        catch (InvalidOperationException) { return 400; }
        object value;
        if (row == null || !row.TryGetValue("dy", out value) || value is string || value is bool ||
            !Regex.IsMatch(body, @"""dy""\s*:\s*-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?\s*[,}]")) return 400;
        double dy = Telemetry.Number(value);
        if (dy == 0 || Math.Abs(dy) > 480) return 400;
        Takeover(new Wheel { dy = dy });
        return 204;
    }
    static string QueryString(Uri target, string name)
    {
        foreach (string pair in target.Query.TrimStart('?').Split('&'))
        {
            string[] parts = pair.Split(new[] { '=' }, 2);
            if (WebUtility.UrlDecode(parts[0]) == name)
                return parts.Length == 2 ? WebUtility.UrlDecode(parts[1]) : null;
        }
        return null;
    }
    static double Query(Uri target, string name)
    {
        double n = Telemetry.Number(QueryString(target, name));
        return double.IsInfinity(n) ? 0 : n;
    }
    static void Handle(object state)
    {
        var client = (TcpClient)state;
        bool streaming = false;
        try
        {
            client.ReceiveTimeout = 5000; client.SendTimeout = 1000; client.NoDelay = true;
            var input = new BufferedStream(client.GetStream(), 4096);
            int budget = 16384;
            string[] request = ReadLine(input, ref budget).Split(' ');
            string origin = null, length = null, encoding = null;
            string line;
            while ((line = ReadLine(input, ref budget)) != "")
            {
                int colon = line.IndexOf(':');
                if (colon <= 0 || line.IndexOf('\r') >= 0) return;
                string value = line.Substring(colon + 1).Trim();
                switch (line.Substring(0, colon).ToLowerInvariant())
                {
                    case "origin": if (origin == null) origin = value; break;
                    case "content-length": length = value; break;
                    case "transfer-encoding": encoding = value; break;
                }
            }
            string headers = "Vary: Origin\r\n";
            if (!string.IsNullOrEmpty(origin) && origin != "null" && origin != "file://" && !Allowed.IsMatch(origin))
            {
                Reply(client, 403, headers); return;
            }
            Uri target;
            if (request.Length != 3 || !Uri.TryCreate(new Uri("http://127.0.0.1/"), request[1], out target))
            {
                Reply(client, 400, headers); return;
            }
            string path = target.AbsolutePath, method = request[0];
            bool wheel = path == "/api/halo/wheel";
            bool stream = wheel && method == "GET";
            if (stream || !string.IsNullOrEmpty(origin)) headers += "Access-Control-Allow-Origin: " + (stream ? "*" : origin) + "\r\n";
            headers += "Access-Control-Allow-Methods: GET, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type\r\n";
            if (stream)
            {
                Write(client, "HTTP/1.1 200 OK\r\n" + headers + "Content-Type: text/event-stream\r\n" +
                    "Cache-Control: no-cache\r\nConnection: keep-alive\r\n\r\n: connected\n\n");
                Streams[client] = new Subscriber {
                    Mode = QueryString(target, "mode"),
                    Ping = new Timer(_ => Send(client, ": ping\n\n"), null, 25000, 25000)
                };
                RefreshInterest();
                streaming = true;
                // SSE is one-way. Release the socket and heartbeat on disconnect.
                client.GetStream().BeginRead(new byte[1], 0, 1, ar => {
                    try { ((NetworkStream)ar.AsyncState).EndRead(ar); }
                    catch (IOException) { }
                    catch (ObjectDisposedException) { }
                    finally { Drop(client); }
                }, client.GetStream());
                return;
            }
            headers += "Cache-Control: no-store\r\n";
            if (method == "OPTIONS") Reply(client, 204, headers);
            else if (wheel && method == "POST") Reply(client, TestWheel(client, input, length, encoding), headers);
            else if (path == "/health" || path == "/api/magpie/stats")
            {
                object sample = null;
                if (path == "/api/magpie/stats" && QueryString(target, "raf") != null)
                    sample = new {
                        raf = Query(target, "raf"), p95 = Query(target, "p95"), max = Query(target, "max"),
                        tfps = Query(target, "tfps"), mhz = Query(target, "mhz"), at = DateTime.UtcNow.ToString("o")
                    };
                Reply(client, 200, headers, Stats.Response(path == "/health", Query(target, "trafficMin"), Query(target, "matrixHours"), sample));
            }
            else Reply(client, 404, headers, "{\"ok\":false,\"error\":\"not_found\"}");
        }
        catch (IOException) { streaming = false; }
        catch (SocketException) { streaming = false; }
        catch (InvalidOperationException) { streaming = false; }
        finally { if (!streaming) Drop(client); }
    }
    static void Accept(TcpListener listener)
    {
        try
        {
            while (true) ThreadPool.QueueUserWorkItem(Handle, listener.AcceptTcpClient());
        }
        catch (SocketException) { Quit(); }
        catch (InvalidOperationException) { Quit(); }
    }
    delegate bool CtrlHandler(uint signal);
    static readonly CtrlHandler OnClose = delegate { Quit(); return true; };
    [DllImport("kernel32.dll")] static extern bool SetConsoleCtrlHandler(CtrlHandler callback, bool add);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("psapi.dll")] static extern bool EmptyWorkingSet(IntPtr process);

    static int Main()
    {
        try { SetProcessDPIAware(); } catch (EntryPointNotFoundException) { }
        int port;
        string configured = Environment.GetEnvironmentVariable("HALOFLUX_MAGPIE_PORT");
        if (string.IsNullOrEmpty(configured)) port = 17425;
        else if (!int.TryParse(configured, out port) || port < 0 || port > 65535) return 1;
        var listener = new TcpListener(IPAddress.Loopback, port);
        try { listener.Start(); }
        catch (SocketException ex) { return ex.SocketErrorCode == SocketError.AddressAlreadyInUse ? 0 : 1; }
        mainThread = GetCurrentThreadId();
        Stats.Sync(true);
        // Replay touches many pages only at startup. Release those once, before
        // installing the latency-sensitive hook. Never trim in the polling loop.
        GC.Collect();
        EmptyWorkingSet(GetCurrentProcess());
        IntPtr hook = SetWindowsHookEx(WH_MOUSE_LL, Callback, GetModuleHandle(null), 0);
        SetConsoleCtrlHandler(OnClose, true);
        try
        {
            using (var timer = new Timer(_ => Stats.Sync(false), null, 1000, 1000))
            {
                new Thread(StreamPointers) { IsBackground = true }.Start();
                new Thread(Broadcast) { IsBackground = true }.Start();
                new Thread(() => Accept(listener)) { IsBackground = true }.Start();
                Message msg;
                while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
                {
                    TranslateMessage(ref msg);
                    DispatchMessage(ref msg);
                }
            }
            return 0;
        }
        finally
        {
            if (hook != IntPtr.Zero) UnhookWindowsHookEx(hook);
            SetConsoleCtrlHandler(OnClose, false);
            listener.Stop();
            foreach (var client in Streams.Keys) Drop(client);
        }
    }
}
