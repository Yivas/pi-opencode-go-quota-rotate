import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { StorageError, checkCancellation } from "./errors.ts";

// Read installation settings from Windows, not the workspace or the host's PATH.
// Resolve the nvm junction before checking the publisher and starting the child.
const verify = String.raw`
$ErrorActionPreference = 'Stop'
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1"
$node = $env:GO_NODE_CANDIDATE
$program = [Environment]::GetFolderPath('ProgramFiles') + '\nodejs\node.exe'
$homeDir = [Environment]::GetEnvironmentVariable('NVM_HOME','User')
if (!$homeDir) { $homeDir = [Environment]::GetEnvironmentVariable('NVM_HOME','Machine') }
if ($node -ne $program -and (!$homeDir -or [IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($node)) -ne $homeDir)) { exit 1 }
$s = Get-AuthenticodeSignature -LiteralPath $node
if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -notmatch '^CN=OpenJS Foundation,') { exit 1 }
if ([Diagnostics.FileVersionInfo]::GetVersionInfo($node).ProductName -ne 'Node.js') { exit 1 }
[Console]::Write('verified')`;

export async function storageRuntime(signal?: AbortSignal): Promise<{ executable: string; systemRoot: string }> {
  checkCancellation(signal);
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new StorageError("unavailable");
  const root = "C:\\Windows";
  if (basename(process.execPath).toLowerCase() === "node.exe" && !process.versions.bun) {
    return { executable: process.execPath, systemRoot: process.env.SystemRoot ?? root };
  }
  // In a compiled host the environment may veto this fixed location, never select it.
  if (process.env.SystemRoot?.toLowerCase() !== root.toLowerCase()) throw new StorageError("unavailable");
  try {
    const shell = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    if (realpathSync.native(shell).toLowerCase() !== shell.toLowerCase()) throw new StorageError("unavailable");
    const location = process.env.NVM_SYMLINK || join(process.env.ProgramFiles ?? "C:\\Program Files", "nodejs");
    if (!/^[a-z]:\\/i.test(location)) throw new StorageError("unavailable");
    const node = realpathSync.native(join(location, "node.exe"));
    if (!/^[a-z]:\\/i.test(node) || basename(node).toLowerCase() !== "node.exe") throw new StorageError("unavailable");
    const result = await promisify(execFile)(shell, ["-NoProfile", "-NonInteractive", "-Command", verify], {
      cwd: dirname(shell), windowsHide: true, signal, timeout: 5000, maxBuffer: 4096,
      env: { SystemRoot: root, PATH: join(root, "System32"), GO_NODE_CANDIDATE: node },
    });
    if (result.stdout === "verified") return { executable: node, systemRoot: root };
  } catch {
    checkCancellation(signal);
  }
  throw new StorageError("unavailable");
}
