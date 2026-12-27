// Helpers of the setup trial, compiled on the trial machine with the C# 5 compiler of Windows PowerShell 5.1.
//   Trial.Job      runs a program in the background; its output can be read while it runs
//   Trial.Runner   runs a program with a time limit and returns its output
//   Trial.Terminal runs a program in a pseudo terminal (ConPTY), waits for each expected prompt and types the answer
//   Trial.Askpass  answers the questions of ssh when it is started as SSH_ASKPASS (only in the checks that say so)
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32.SafeHandles;

namespace Trial {
  public class Result {
    public int Code = -1;
    public string Text = "";
    public bool TimedOut;
    public int Steps;
    public double Seconds;
  }

  static class Processes {
    // Children that a program started are stopped with it.
    public static void KillTree(int id) {
      var kill = new ProcessStartInfo(Environment.GetFolderPath(Environment.SpecialFolder.System) + "\\taskkill.exe", "/T /F /PID " + id);
      kill.UseShellExecute = false; kill.CreateNoWindow = true; kill.RedirectStandardOutput = true; kill.RedirectStandardError = true;
      using (var process = Process.Start(kill)) { process.StandardOutput.ReadToEnd(); process.WaitForExit(10000); }
    }
  }

  // A program that runs while the caller looks at its output.
  public class Job {
    readonly Process process = new Process(); readonly StringBuilder text = new StringBuilder(); readonly CountdownEvent ends = new CountdownEvent(2); readonly Stopwatch clock = Stopwatch.StartNew();
    double seconds = -1;

    // environment: NAME, value, NAME, value ... ; only this program sees it.
    public static Job Start(string file, string arguments, string directory, string[] environment) {
      var job = new Job(); var start = new ProcessStartInfo(file, arguments);
      start.UseShellExecute = false; start.CreateNoWindow = true; start.WorkingDirectory = directory;
      start.RedirectStandardInput = true; start.RedirectStandardOutput = true; start.RedirectStandardError = true;
      start.StandardOutputEncoding = Encoding.UTF8; start.StandardErrorEncoding = Encoding.UTF8;
      for (int i = 0; i + 1 < environment.Length; i += 2) start.EnvironmentVariables[environment[i]] = environment[i + 1];
      DataReceivedEventHandler add = (s, e) => { if (e.Data == null) { job.ends.Signal(); return; } lock (job.text) job.text.Append(e.Data).Append('\n'); };
      job.process.StartInfo = start; job.process.OutputDataReceived += add; job.process.ErrorDataReceived += add;
      job.process.EnableRaisingEvents = true; job.process.Exited += (s, e) => job.seconds = job.clock.Elapsed.TotalSeconds;
      job.process.Start(); job.process.StandardInput.Close(); job.process.BeginOutputReadLine(); job.process.BeginErrorReadLine();
      return job;
    }

    public int Id { get { return process.Id; } }
    public string Text { get { lock (text) return text.ToString(); } }

    // False: the text did not come in time, or the program ended without it.
    public bool WaitFor(string pattern, int limitSeconds) {
      var wait = Stopwatch.StartNew(); var expected = new Regex(pattern);
      while (true) {
        bool isOver = process.HasExited && ends.IsSet;
        if (expected.IsMatch(Text)) return true;
        if (isOver || wait.Elapsed.TotalSeconds > limitSeconds) return false;
        Thread.Sleep(50);
      }
    }

    public Result Finish(int limitSeconds) {
      var result = new Result();
      using (process) {
        if (!process.WaitForExit(limitSeconds * 1000)) { result.TimedOut = true; Processes.KillTree(process.Id); process.WaitForExit(10000); }
        // The last lines can arrive after the exit. Not endless: a grandchild may still hold the pipe.
        ends.Wait(5000);
        result.Code = process.HasExited ? process.ExitCode : -1;
      }
      result.Seconds = seconds < 0 ? clock.Elapsed.TotalSeconds : seconds;
      result.Text = Text;
      return result;
    }
  }

  public static class Runner {
    public static Result Run(string file, string arguments, string directory, int limitSeconds, string[] environment) {
      return Job.Start(file, arguments, directory, environment).Finish(limitSeconds);
    }
  }

  public static class Terminal {
    [StructLayout(LayoutKind.Sequential)] struct Size { public short X, Y; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct StartupInfo {
      public int Cb; public string Reserved, Desktop, Title; public int X, Y, XSize, YSize, XChars, YChars, Fill, Flags; public short Show, Reserved2; public IntPtr Reserved3, In, Out, Error;
    }
    [StructLayout(LayoutKind.Sequential)] struct StartupInfoEx { public StartupInfo Info; public IntPtr Attributes; }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr Process, Thread; public int ProcessId, ThreadId; }
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CreatePipe(out SafeFileHandle read, out SafeFileHandle write, IntPtr security, int size);
    [DllImport("kernel32.dll")] static extern int CreatePseudoConsole(Size size, SafeFileHandle input, SafeFileHandle output, uint flags, out IntPtr console);
    [DllImport("kernel32.dll")] static extern void ClosePseudoConsole(IntPtr console);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessW(string app, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string directory, ref StartupInfoEx startup, out ProcessInfo info);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr handle, out int code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    const int UseStdHandles = 0x100; const uint ExtendedStartup = 0x80000; const int PseudoConsoleAttribute = 0x20016; const short Columns = 400, Rows = 100; const uint TimedOutWait = 0x102;

    // What a person would read: cursor jumps become line breaks or spaces, colours and titles disappear.
    static string Plain(string raw) {
      string text = Regex.Replace(raw, "\x1b\\][^\x07\x1b]*(?:\x07|\x1b\\\\)", "");
      text = Regex.Replace(text, "\x1b\\[(\\d*)C", m => new string(' ', m.Groups[1].Value == "" ? 1 : Math.Min((int)Columns, int.Parse(m.Groups[1].Value))));
      text = Regex.Replace(text, "\x1b\\[[\\d;]*H", "\n");
      text = Regex.Replace(text, "\x1b\\[[0-?]*[ -/]*[@-~]", "");
      text = Regex.Replace(text, "\x1b[()][A-Z0-9]|\x1b[=>78M]", "");
      // A sequence that is still on its way
      return Regex.Replace(text, "\x1b[^\x1b]{0,40}\\z", "").Replace("\r", "");
    }

    static void Check(bool ok, string what) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), what); }

    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
    // An answer that is the key Ctrl+C. Every other answer ends with Enter.
    public const string CtrlC = "\x03";

    // waitMilliseconds: from the prompt to the first key.
    // Types answer[i] only after expect[i] (a regular expression) has appeared behind the previous match. Nothing is typed for a prompt that does not come.
    public static Result Run(string commandLine, string directory, int limitSeconds, string[] expect, string[] answer, int waitMilliseconds) {
      var result = new Result(); var clock = Stopwatch.StartNew(); var raw = new StringBuilder();
      SafeFileHandle inputRead, inputWrite, outputRead, outputWrite; IntPtr console, size = IntPtr.Zero;
      Check(CreatePipe(out inputRead, out inputWrite, IntPtr.Zero, 0), "CreatePipe"); Check(CreatePipe(out outputRead, out outputWrite, IntPtr.Zero, 0), "CreatePipe");
      int made = CreatePseudoConsole(new Size { X = Columns, Y = Rows }, inputRead, outputWrite, 0, out console);
      if (made != 0) throw new Win32Exception(made, "CreatePseudoConsole");
      InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
      var startup = new StartupInfoEx(); startup.Attributes = Marshal.AllocHGlobal(size);
      Check(InitializeProcThreadAttributeList(startup.Attributes, 1, 0, ref size), "InitializeProcThreadAttributeList");
      Check(UpdateProcThreadAttribute(startup.Attributes, 0, (IntPtr)PseudoConsoleAttribute, console, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero), "UpdateProcThreadAttribute");
      startup.Info.Cb = Marshal.SizeOf(typeof(StartupInfoEx));
      // Empty standard handles: otherwise the program would get the redirected ones of this process instead of the pseudo terminal.
      startup.Info.Flags = UseStdHandles;
      ProcessInfo info;
      // A program started from a process that ignores Ctrl+C would ignore it too.
      SetConsoleCtrlHandler(IntPtr.Zero, false);
      Check(CreateProcessW(null, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, false, ExtendedStartup, IntPtr.Zero, directory, ref startup, out info), "CreateProcess");
      inputRead.Close(); outputWrite.Close();

      var reader = new Thread(() => {
        var decoder = Encoding.UTF8.GetDecoder(); var bytes = new byte[4096]; var chars = new char[4096];
        using (var stream = new FileStream(outputRead, FileAccess.Read)) {
          try { for (int n; (n = stream.Read(bytes, 0, bytes.Length)) > 0;) { int count = decoder.GetChars(bytes, 0, n, chars, 0); lock (raw) raw.Append(chars, 0, count); } } catch (IOException) { }
        }
      });
      reader.IsBackground = true; reader.Start();
      Func<string> screen = () => { lock (raw) return Plain(raw.ToString()); };

      using (var keyboard = new FileStream(inputWrite, FileAccess.Write)) {
        int from = 0;
        while (WaitForSingleObject(info.Process, 50) == TimedOutWait) {
          if (clock.Elapsed.TotalSeconds > limitSeconds) { result.TimedOut = true; Processes.KillTree(info.ProcessId); WaitForSingleObject(info.Process, 10000); break; }
          if (result.Steps >= expect.Length) continue;
          string text = screen();
          Match found = new Regex(expect[result.Steps]).Match(text, Math.Min(from, text.Length));
          if (!found.Success) continue;
          from = found.Index + found.Length;
          // A person does not answer in the same millisecond; the program must have started to read the keyboard.
          Thread.Sleep(waitMilliseconds);
          foreach (char key in answer[result.Steps].StartsWith(CtrlC) ? answer[result.Steps] : answer[result.Steps] + "\r") { var bytes = Encoding.UTF8.GetBytes(new[] { key }); keyboard.Write(bytes, 0, bytes.Length); keyboard.Flush(); Thread.Sleep(15); }
          result.Steps++;
        }
        GetExitCodeProcess(info.Process, out result.Code);
        Thread.Sleep(200);
        ClosePseudoConsole(console);
        reader.Join(5000);
      }
      CloseHandle(info.Thread); CloseHandle(info.Process); DeleteProcThreadAttributeList(startup.Attributes); Marshal.FreeHGlobal(startup.Attributes);
      result.Text = screen(); result.Seconds = clock.Elapsed.TotalSeconds;
      return result;
    }
  }

  public static class Askpass {
    public static int Main(string[] args) {
      string question = string.Join(" ", args), expected = Environment.GetEnvironmentVariable("TRIAL_FINGERPRINT"), log = Environment.GetEnvironmentVariable("TRIAL_QUESTIONS");
      bool isHost = question.Contains("authenticity"), isKnown = !string.IsNullOrEmpty(expected) && question.Contains(expected), isPassword = Regex.IsMatch(question, "password", RegexOptions.IgnoreCase);
      File.AppendAllText(log, (isHost ? (isKnown ? "host-key" : "host-key-MISMATCH") : isPassword ? "password" : "other") + "\r\n");
      if (!isHost && !isPassword) return 1;
      Console.Out.Write((isHost ? (isKnown ? "yes" : "no") : Environment.GetEnvironmentVariable("TRIAL_PASSWORD")) + "\n");
      return 0;
    }
  }
}
