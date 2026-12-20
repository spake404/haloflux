using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class WheelBridge
{
    const int WH_MOUSE_LL = 14, WM_MOUSEWHEEL = 0x020A, VK_CONTROL = 0x11;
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
    static readonly BlockingCollection<Mouse> Queue = new BlockingCollection<Mouse>(256);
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

    static IntPtr OnMouse(int code, IntPtr message, IntPtr data)
    {
        if (code >= 0 && message == (IntPtr)WM_MOUSEWHEEL && (GetAsyncKeyState(VK_CONTROL) & 0x8000) == 0)
        {
            Mouse mouse = (Mouse)Marshal.PtrToStructure(data, typeof(Mouse));
            if (IsDesktop(mouse.Pt)) Queue.TryAdd(mouse);
        }
        return CallNextHookEx(IntPtr.Zero, code, message, data);
    }

    static void Quit()
    {
        PostThreadMessage(mainThread, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
    }

    static void WriteEvents()
    {
        try
        {
            foreach (Mouse mouse in Queue.GetConsumingEnumerable())
            {
                int dy = -unchecked((short)(mouse.MouseData >> 16));
                Console.Out.WriteLine(string.Format(CultureInfo.InvariantCulture,
                    "{{\"dy\":{0},\"x\":{1},\"y\":{2}}}", dy, mouse.Pt.X, mouse.Pt.Y));
                Console.Out.Flush();
            }
        }
        catch (System.IO.IOException) { Quit(); }
    }

    static void WatchParent(int pid)
    {
        try
        {
            using (Process parent = Process.GetProcessById(pid))
                while (!parent.WaitForExit(1000)) { }
        }
        catch (ArgumentException) { } // Parent already gone.
        catch (System.ComponentModel.Win32Exception) { }
        Quit();
    }

    static int Main(string[] args)
    {
        mainThread = GetCurrentThreadId();
        IntPtr hook = SetWindowsHookEx(WH_MOUSE_LL, Callback, GetModuleHandle(null), 0);
        if (hook == IntPtr.Zero) return 1;
        try
        {
            new Thread(WriteEvents) { IsBackground = true }.Start();
            int pid;
            if (args.Length > 0 && int.TryParse(args[0], out pid))
                new Thread(() => WatchParent(pid)) { IsBackground = true }.Start();
            Message msg;
            while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
            {
                TranslateMessage(ref msg);
                DispatchMessage(ref msg);
            }
            return 0;
        }
        finally { UnhookWindowsHookEx(hook); }
    }
}
