import { execFileSync } from 'node:child_process';

// What stands in front, by Windows: [process id, name, title]. Whatever covers the page is what Roost shows: on GitHub's ARM
// machines that was Windows' own "Microsoft account" window, a still screen, and read as Roost stuck at 1 fps.
const IN_FRONT = `Add-Type 'using System; using System.Text; using System.Runtime.InteropServices; public class F { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p); [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n); }'
$h = [F]::GetForegroundWindow(); $p = 0; [void][F]::GetWindowThreadProcessId($h, [ref]$p); $t = New-Object Text.StringBuilder 200; [void][F]::GetWindowText($h, $t, 200); "$p|$((Get-Process -Id $p).ProcessName)|$t"`;
export const inFront = () => { try { return execFileSync('powershell', ['-NoProfile', '-EncodedCommand', Buffer.from(IN_FRONT, 'utf16le').toString('base64')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('|'); } catch { return ['', 'unknown', '']; } };

/** Until Chrome is in front: on a build machine whatever else is there is closed, elsewhere only said. */
export async function clearTheFront() {
  for (let i = 0; i < 4; i++) {
    const [pid, name, title] = inFront();
    if (/^chrome$/i.test(name)) return true;
    console.log(`in front of the page: ${name} "${title}"`);
    if (process.env.CI && Number(pid)) { try { process.kill(Number(pid)); } catch (e) { console.log(`(not closed: ${e.message})`); } }
    await new Promise(r => setTimeout(r, 1500));
  }
  return false;
}
