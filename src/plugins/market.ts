import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { readdir, lstat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, parse, resolve } from 'node:path';
import { engineDir, root, readJson, safeId, type Fields } from '../storage.ts';

const packs: Record<string, string[]> = {
  voice_pack: ['models'],
  mc_pack: ['mc_mod'],
  tools_pack: ['tools'],
  vl_pack: ['hf_cache'],
};
const descriptions: Record<string,string> = {
  voice_pack: '挂载 models。桌面识别可使用 models/sherpa-onnx-sense-voice；本地语音合成可在插件里选择兼容的 ONNX 模型和 tokens.txt。旧 VoxCPM 权重需配套 HTTP 服务。',
  mc_pack: '挂载 mc_mod 目录中的 FeiyuAPI 资源；请在游戏服务端安装对应版本的模组。原版连接使用项目自带的 Mineflayer 依赖。',
  tools_pack: '挂载 tools。桌面聊天自动发现 tools/ffmpeg 里的 FFmpeg 和 FFprobe，用于视频抽帧与语音转码。',
  vl_pack: '挂载 hf_cache。开启本地视觉后，选择 Transformers.js 支持的 ONNX 图像描述模型；旧 PyTorch 权重可通过另行运行的本机视觉服务使用。',
};
const repo = () => resolve(process.env.FAT_FISH_MARKET_DIR || join(parse(root).root, 'plugins'));
const list = (p: string) =>
  existsSync(p)
    ? readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory() && !/^[._]/.test(d.name))
    : [];
function parts(pack: string, path: string) {
  return (Object.hasOwn(packs,pack) ? packs[pack] : []).filter(
    (p) => existsSync(join(path, p)) && lstatSync(join(path, p)).isDirectory(),
  );
}
// Links in an installed pack can point at a larger filesystem. Only count package contents.
async function directoryBytes(root: string) {
  let bytes=0;
  const dirs=[root];
  for (let i=0;i<dirs.length;i++) {
    const entries=await readdir(dirs[i],{withFileTypes:true});
    for (const entry of entries) {
      const path=join(dirs[i],entry.name);
      if (entry.isDirectory()) dirs.push(path);
      else if (entry.isFile()) bytes+=(await lstat(path)).size;
    }
  }
  return bytes;
}
export async function marketList(dir: string) {
  const base = repo(),
    items: Fields[] = [];
  for (const entry of list(join(base, 'plugins'))) {
    const m = readJson<Fields>(join(base, 'plugins', entry.name, 'manifest.json'), {});
    const source=join(base,'plugins',entry.name);
    if (m.name !== entry.name || !existsSync(join(source,'plugin.ts'))) continue;
    items.push({
      kind: 'plugin',
      name: m.name,
      title: m.title,
      description: m.description,
      version: m.version,
      size_mb: Number(((await directoryBytes(source))/1048576).toFixed(3)),
      installed: existsSync(join(dir, m.name)),
    });
  }
  for (const name of Object.keys(packs)) {
    const found = parts(name, join(base, name));
    if (found.length)
      items.push({
        kind: 'pack',
        name,
        title: name,
        description: descriptions[name],
        size_gb: Number(((await Promise.all(found.map(p=>directoryBytes(join(base,name,p))))).reduce((a,b)=>a+b,0)/1073741824).toFixed(5)),
        installed: found.every((p) => existsSync(join(engineDir,p)) && realpathSync(join(engineDir,p))===realpathSync(join(base,name,p))),
      });
  }
  return { ok: true, repo: base, repo_exists: existsSync(base), lib_dir: dir, items };
}
function install(dir: string, name: string, source: string) {
  safeId(name);
  const targets = parts(name, source);
  if (targets.length) {
    const created: string[] = [];
    try {
      mkdirSync(engineDir,{recursive:true});
      for (const target of targets) {
        const dest = join(engineDir, target);
        if (lstatSync(dest,{throwIfNoEntry:false})) {
          if (existsSync(dest) && realpathSync(dest)===realpathSync(join(source,target))) continue;
          throw Error('资源位置已被其他目录占用 '+dest);
        }
        symlinkSync(join(source, target), dest, 'junction');
        created.push(dest);
      }
    } catch (err) {
      for (const dest of created.reverse()) unlinkSync(dest);
      throw err;
    }
    return { ok: true, hint: descriptions[name] };
  }
  const meta = readJson<Fields>(join(source, 'manifest.json'), {});
  if (meta.name !== name || !existsSync(join(source, 'plugin.ts')))
    throw new Error('插件需包含有效 manifest.json 和 plugin.ts');
  const dest = join(dir, name);
  if (existsSync(dest)) throw new Error('已安装: ' + name);
  mkdirSync(dir, { recursive: true });
  const tmp = mkdtempSync(join(dir, '.install-'));
  try {
    cpSync(source, tmp, {
      recursive: true,
      filter: (f) => {
        if (lstatSync(f).isSymbolicLink()) throw new Error('包中含外部链接');
        return true;
      },
    });
    renameSync(tmp, dest);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return { ok: true, hint: '插件已安装到插件库' };
}
export function marketAction(dir: string, action: string, name: string) {
  safeId(name);
  if (action === 'install')
    return install(dir, name, join(repo(), ...(Object.hasOwn(packs, name) ? [name] : ['plugins', name])));
  if (action !== 'uninstall') throw new Error('未知动作');
  if (Object.hasOwn(packs, name)) {
    const links = packs[name]
      .map((p) => join(engineDir, p))
      .filter((p) => lstatSync(p, { throwIfNoEntry: false }));
    if (links.some((p) => !lstatSync(p).isSymbolicLink())) throw new Error('真实资源目录不能从市场移除');
    for (const p of links) unlinkSync(p);
  } else {
    const path = join(dir, name);
    if (readJson<Fields>(join(path, 'manifest.json'), {}).name !== name) throw new Error('未安装: ' + name);
    rmSync(path, { recursive: true });
  }
  return { ok: true, hint: '已移除' };
}
async function fixedDrives() {
  if (process.platform!=='win32') return [repo()];
  const { stdout }=await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    '[IO.DriveInfo]::GetDrives() | Where-Object {$_.DriveType -eq "Fixed" -and $_.IsReady} | ForEach-Object {$_.RootDirectory.FullName}'],
    {windowsHide:true,timeout:15000});
  return stdout.split(/\r?\n/).map(p=>p.trim()).filter(p=>/^[A-Z]:\\$/i.test(p));
}
export async function seekPackages(dir: string) {
  const drives = process.env.FAT_FISH_SEEK_ROOTS?.split(process.platform==='win32'?';':':') ?? await fixedDrives();
  const found: { plugins: string[]; packs: string[] } = { plugins: [], packs: [] },
    installed: string[] = [],
    skipped: string[] = [],
    failed: string[] = [];
  const queue = drives.map((p) => ({ path: resolve(p), depth: 0 }));
  const deadline = Date.now() + 30000;
  const ignored =
    /^(?:[.$_]|Windows$|System Volume Information$|Program Files|ProgramData$|node_modules$|venv$|AppData$|proc$|sys$|dev$)/i;
  for (let i = 0; i < queue.length && Date.now() < deadline; i++) {
    const { path, depth } = queue[i];
    if (path === resolve(root) || path === resolve(dir) || path === resolve(engineDir)) continue;
    let entries;
    try {
      entries = await readdir(path, { withFileTypes: true });
    } catch {
      continue;
    }
    const names = new Set(entries.map((f) => f.name));
    try {
      const pack = Object.keys(packs).find((p) => p === parse(path).base && parts(p, path).length);
      if (pack) {
        found.packs.push(path);
        install(dir, pack, path);
        installed.push(pack);
        continue;
      }
      if (names.has('plugin.ts') && names.has('manifest.json')) {
        const meta = readJson<Fields>(join(path, 'manifest.json'), {});
        safeId(meta.name);
        found.plugins.push(path);
        if (existsSync(join(dir, meta.name))) skipped.push(meta.name);
        else {
          install(dir, meta.name, path);
          installed.push(meta.name);
        }
        continue;
      }
      if (depth < 5)
        for (const entry of entries)
          if (entry.isDirectory() && !ignored.test(entry.name))
            queue.push({ path: join(path, entry.name), depth: depth + 1 });
    } catch (err) {
      failed.push(path + ': ' + err);
    }
  }
  return { ok: !failed.length, timeout: Date.now() >= deadline, drives, found, installed, skipped, failed };
}
