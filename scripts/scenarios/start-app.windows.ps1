param([string]$Node, [string]$Entry, [string]$Surface, [string]$ScenarioHome, [string]$BindAddress, [string]$Port)
$ErrorActionPreference = 'Stop'

# e2e terminates only its direct child on Windows. Closing our job also ends Vite, the server and their children.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class ScenarioProcessJob {
    [DllImport("kernel32", SetLastError=true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr info, uint size);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    public static void Attach() {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception();
        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION starts with BasicLimitInformation.
        int size = IntPtr.Size == 8 ? 144 : 112;
        IntPtr info = Marshal.AllocHGlobal(size);
        try {
            Marshal.Copy(new byte[size], 0, info, size);
            Marshal.WriteInt32(info, 16, 0x2000); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (!SetInformationJobObject(job, 9, info, (uint)size) ||
                !AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle))
                throw new Win32Exception();
        } finally { Marshal.FreeHGlobal(info); }
        // The OS closes this sole job handle when this wrapper exits.
    }
}
'@
[ScenarioProcessJob]::Attach()
& $Node $Entry $Surface $ScenarioHome $BindAddress $Port
exit $LASTEXITCODE
