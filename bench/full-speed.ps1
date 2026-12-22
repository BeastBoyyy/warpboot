# Windows slows down programs whose window nobody sees ("power throttling"); in our runs that cost a factor of 3.5.
# This opts the named processes out for as long as they live. native/ does it for itself.
#   powershell -File bench/full-speed.ps1 chrome-headless-shell node
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class Throttle {
  [StructLayout(LayoutKind.Sequential)] public struct State { public uint Version, ControlMask, StateMask; }
  [DllImport("kernel32.dll")] public static extern bool SetProcessInformation(IntPtr process, int kind, ref State s, int size);
}
'@
foreach ($p in Get-Process -Name $args -ErrorAction SilentlyContinue) {
  $s = New-Object Throttle+State; $s.Version = 1; $s.ControlMask = 1; $s.StateMask = 0
  [void][Throttle]::SetProcessInformation($p.Handle, 4, [ref]$s, 12)
}
