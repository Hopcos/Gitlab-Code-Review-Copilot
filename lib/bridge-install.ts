// 生成「一键安装桥接程序」的自解压脚本（Windows .cmd）。
// 浏览器插件不能直接写注册表或启动外部程序，只能把脚本下载到本机，由用户双击运行。
// 脚本内嵌 host.mjs 与 install.mjs（存成不压缩的 zip，再 base64），运行时用系统自带的
// certutil 解码、tar.exe 解压，然后调用 Node 执行安装，全程不需要管理员权限。

/** 标准 CRC-32（ZIP 用）。 */
export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i]!;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** 生成只存储、不压缩的 ZIP，Windows 10/11 自带的 tar.exe 可以直接解压。 */
export function storeZip(files: { name: string; data: Uint8Array }[]): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [], central: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name), crc = crc32(f.data);
    const lh = new Uint8Array(30);
    const dv = new DataView(lh.buffer);
    dv.setUint32(0, 0x04034b50, true);
    dv.setUint16(4, 20, true);
    dv.setUint16(6, 0x0800, true); // 文件名为 UTF-8
    dv.setUint32(14, crc, true);
    dv.setUint32(18, f.data.length, true);
    dv.setUint32(22, f.data.length, true);
    dv.setUint16(26, name.length, true);
    parts.push(lh, name, f.data);

    const ch = new Uint8Array(46);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, f.data.length, true);
    cv.setUint32(24, f.data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    central.push(ch, name);
    offset += 30 + name.length + f.data.length;
  }
  const cd = concat(central);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cd.length, true);
  ev.setUint32(16, offset, true);
  return concat([...parts, cd, eocd]);
}

function concat(list: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(list.reduce((n, x) => n + x.length, 0));
  let at = 0;
  for (const x of list) { out.set(x, at); at += x.length; }
  return out;
}

function base64Lines(bytes: Uint8Array): string[] {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return (btoa(bin).match(/.{1,76}/g) ?? []);
}

/**
 * 生成自解压脚本。脚本头部是命令，之后是 zip 的 base64；`more +行数` 从数据部分开始读。
 * extensionId 用于写进注册表允许列表，避免用户还需要手动复制插件 ID。
 */
export function buildInstallerCmd(files: { name: string; data: Uint8Array }[], extensionId: string, version = ''): string {
  if (!/^[a-p]{32}$/.test(extensionId)) throw new Error('插件 ID 格式不正确');
  const data = base64Lines(storeZip(files));
  const ver = /^\d+(\.\d+){1,3}$/.test(version) ? ` --version ${version}` : '';
  const header = [
    '@echo off',
    'setlocal',
    'chcp 65001 >nul',
    'set "BASE=%LOCALAPPDATA%\\code-review-copilot"',
    'set "DIR=%BASE%\\native"',
    'if not exist "%DIR%" mkdir "%DIR%"',
    'set "B64=%TEMP%\\crc-bridge-%RANDOM%-%RANDOM%.b64"',
    'set "ZIP=%TEMP%\\crc-bridge-%RANDOM%-%RANDOM%.zip"',
    'more +__HEADER__ "%~f0" > "%B64%"',
    'certutil -decode -f "%B64%" "%ZIP%" >nul',
    'del "%B64%" >nul 2>nul',
    'if not exist "%ZIP%" (',
    '  echo 安装脚本损坏，请回到插件重新下载。',
    '  pause',
    '  exit /b 1',
    ')',
    '"%SystemRoot%\\System32\\tar.exe" -xf "%ZIP%" -C "%DIR%"',
    'if errorlevel 1 (',
    '  del "%ZIP%" >nul 2>nul',
    '  echo 解压安装文件失败。',
    '  pause',
    '  exit /b 1',
    ')',
    'del "%ZIP%" >nul 2>nul',
    'where node >nul 2>nul',
    'if errorlevel 1 (',
    '  echo 未找到 Node.js。请先安装 Node.js 22 或更高版本，再双击本脚本。',
    '  pause',
    '  exit /b 1',
    ')',
    `node "%DIR%\\install.mjs" --extension ${extensionId}${ver}`,
    'echo.',
    'echo 完成后回到插件的设置页，点击“重新检测”。',
    'pause',
    'exit /b',
  ];
  return header.join('\r\n').replace('__HEADER__', String(header.length)) + '\r\n' + data.join('\r\n') + '\r\n';
}

/** 读取随插件发布的 host.mjs 与 install.mjs，拼成自解压脚本。 */
export async function installerScript(extensionId: string, version = ''): Promise<string> {
  const names = ['host.mjs', 'install.mjs'];
  const files = await Promise.all(names.map(async (name) => {
    const res = await fetch(chrome.runtime.getURL(`native/${name}`));
    if (!res.ok) throw new Error(`读取 ${name} 失败`);
    return { name, data: new Uint8Array(await res.arrayBuffer()) };
  }));
  return buildInstallerCmd(files, extensionId, version);
}

export const INSTALLER_NAME = 'CodeReviewCopilot-桥接程序安装.cmd';

/** 把安装脚本作为文件下载到浏览器默认的下载目录，返回文件名。 */
export async function downloadInstaller(extensionId = chrome.runtime.id, version = chrome.runtime.getManifest().version): Promise<string> {
  const script = await installerScript(extensionId, version);
  const url = URL.createObjectURL(new Blob([script], { type: 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url; a.download = INSTALLER_NAME; a.style.display = 'none';
  document.body.appendChild(a);
  try { a.click(); } finally { a.remove(); setTimeout(() => URL.revokeObjectURL(url), 30_000); }
  return INSTALLER_NAME;
}
