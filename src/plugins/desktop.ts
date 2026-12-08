import { planBoard, suns } from './pvz.ts';
import { isPluginOwner } from './owner.ts';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { basename, isAbsolute, join } from 'node:path';
import { statSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { complete } from '../providers.ts';
import { settings, type Fields } from '../storage.ts';
import { type Factory, notice } from './contract.ts';
const require = createRequire(import.meta.url);
const consoles =
  /^(?:cmd|powershell(?:_ise)?|pwsh|conhost|openconsole|wt|windowsterminal|wscript|cscript|mshta|rundll32|regsvr32|bash|sh|wsl|pythonw?|node)\.exe$/i;

export function appPath(request: string, configured: unknown, windir: string) {
  const name = request.trim().toLowerCase();
  const system = ['notepad', 'calc', 'mspaint'];
  if (system.includes(name)) return join(windir, 'System32', name + '.exe');
  const apps = Array.isArray(configured) ? configured : [];
  const app = apps.find(
    (entry) => typeof entry?.name === 'string' && entry.name.trim().toLowerCase() === name,
  );
  if (!app || typeof app.path !== 'string' || !isAbsolute(app.path) || !/\.exe$/i.test(app.path))
    throw Error('应用未列入桌面插件的允许列表');
  if (consoles.test(basename(app.path))) throw Error('应用列表只接受图形应用程序');
  if (!statSync(app.path, { throwIfNoEntry: false })?.isFile()) throw Error('图形应用文件不存在');
  return app.path;
}
function windows() {
  if (process.platform !== 'win32') throw new Error('此插件需要 Windows 桌面');
  const ffi = require('koffi'),
    user = ffi.load('user32.dll'),
    gdi = ffi.load('gdi32.dll'),
    PNG = require('pngjs').PNG;
  const fn = (lib: any, name: string, type: string, args: string[]) =>
    lib.func('__stdcall', name, type, args);
  const kernel = ffi.load('kernel32.dll');
  const windowPid = fn(user, 'GetWindowThreadProcessId', 'uint32', ['void*', 'void*']);
  const openProcess = fn(kernel, 'OpenProcess', 'void*', ['uint32', 'int', 'uint32']);
  const processPath = fn(kernel, 'QueryFullProcessImageNameW', 'int', ['void*', 'uint32', 'void*', 'void*']);
  const closeHandle = fn(kernel, 'CloseHandle', 'int', ['void*']);
  function executable(hwnd: unknown) {
    const pid = Buffer.alloc(4);
    windowPid(hwnd, pid);
    const handle = openProcess(0x1000, 0, pid.readUInt32LE());
    if (!handle) throw Error('无法识别前台应用');
    const buf = Buffer.alloc(2048),
      len = Buffer.alloc(4);
    len.writeUInt32LE(1024);
    try {
      if (!processPath(handle, 0, buf, len)) throw Error('无法读取前台应用名称');
      return basename(buf.toString('utf16le', 0, len.readUInt32LE() * 2));
    } finally {
      closeHandle(handle);
    }
  }
  const foreground = fn(user, 'GetForegroundWindow', 'void*', []);
  const top = fn(user, 'GetTopWindow', 'void*', ['void*']),
    nextWindow = fn(user, 'GetWindow', 'void*', ['void*', 'uint32']);
  const visible = fn(user, 'IsWindowVisible', 'int', ['void*']),
    focus = fn(user, 'SetForegroundWindow', 'int', ['void*']),
    show = fn(user, 'ShowWindow', 'int', ['void*', 'int']);
  const title = fn(user, 'GetWindowTextW', 'int', ['void*', 'void*', 'int']);
  const client = fn(user, 'GetClientRect', 'int', ['void*', 'void*']),
    offset = fn(user, 'ClientToScreen', 'int', ['void*', 'void*']);
  const dc = fn(user, 'GetDC', 'void*', ['void*']),
    release = fn(user, 'ReleaseDC', 'int', ['void*', 'void*']);
  const compatible = fn(gdi, 'CreateCompatibleDC', 'void*', ['void*']),
    bitmap = fn(gdi, 'CreateCompatibleBitmap', 'void*', ['void*', 'int', 'int']);
  const select = fn(gdi, 'SelectObject', 'void*', ['void*', 'void*']),
    del = fn(gdi, 'DeleteObject', 'int', ['void*']),
    delDc = fn(gdi, 'DeleteDC', 'int', ['void*']);
  const stretch = fn(gdi, 'StretchBlt', 'int', [
    'void*',
    'int',
    'int',
    'int',
    'int',
    'void*',
    'int',
    'int',
    'int',
    'int',
    'uint32',
  ]);
  const bits = fn(gdi, 'GetDIBits', 'int', [
    'void*',
    'void*',
    'uint32',
    'uint32',
    'void*',
    'void*',
    'uint32',
  ]);
  const mouse = fn(user, 'mouse_event', 'void', ['uint32', 'uint32', 'uint32', 'uint32', 'uintptr_t']),
    move = fn(user, 'SetCursorPos', 'int', ['int', 'int']);
  const getCursor = fn(user, 'GetCursorPos', 'int', ['void*']),
    key = fn(user, 'keybd_event', 'void', ['uint8', 'uint8', 'uint32', 'uintptr_t']);
  const sendInput = fn(user, 'SendInput', 'uint32', ['uint32', 'void*', 'int']);
  function windowList() {
    const windows: { handle: unknown; label: string }[] = [],
      seen = new Set<string>();
    for (let handle = top(null); handle && seen.size < 512; handle = nextWindow(handle, 2)) {
      const id = String(ffi.address(handle));
      if (seen.has(id)) break;
      seen.add(id);
      if (!visible(handle)) continue;
      const name = Buffer.alloc(1024);
      if (!title(handle, name, 512)) continue;
      const label = name.toString('utf16le').split('\0')[0];
      if (label) windows.push({ handle, label });
    }
    return windows;
  }
  function windowInfo() {
    const hwnd = foreground();
    if (!hwnd) throw Error('没有活动窗口');
    const name = Buffer.alloc(1024),
      box = Buffer.alloc(16),
      xy = Buffer.alloc(8);
    title(hwnd, name, 512);
    if (!client(hwnd, box) || !offset(hwnd, xy)) throw Error('无法读取活动窗口');
    const label = name.toString('utf16le').split('\0')[0];
    const width = box.readInt32LE(8),
      height = box.readInt32LE(12);
    if (width < 8 || height < 8) throw Error('窗口不可见');
    return {
      hwnd,
      id: String(ffi.address(hwnd)),
      label,
      width,
      height,
      left: xy.readInt32LE(),
      top: xy.readInt32LE(4),
    };
  }
  function capture(pvz: boolean, encode = true) {
    const win = windowInfo();
    if (!pvz && consoles.test(executable(win.hwnd))) throw Error('请将图形应用置于前台');
    if (
      pvz &&
      !win.label
        .toLowerCase()
        .includes(String(settings().PVZ_WINDOW_TITLE || 'Plants vs. Zombies').toLowerCase())
    )
      throw Error('请将植物大战僵尸窗口置于前台');
    const scale = Math.min(
      1,
      Math.min(1920, Number(settings().PC_SCREEN_MAX_SIZE) || 1280) / Math.max(win.width, win.height),
    );
    const w = Math.max(1, Math.round(win.width * scale)),
      h = Math.max(1, Math.round(win.height * scale));
    const source = dc(null),
      target = compatible(source),
      bm = bitmap(source, w, h),
      prev = select(target, bm);
    const pixels = Buffer.alloc(w * h * 4),
      hdr = Buffer.alloc(40);
    hdr.writeUInt32LE(40);
    hdr.writeInt32LE(w, 4);
    hdr.writeInt32LE(-h, 8);
    hdr.writeUInt16LE(1, 12);
    hdr.writeUInt16LE(32, 14);
    try {
      if (!stretch(target, 0, 0, w, h, source, win.left, win.top, win.width, win.height, 0xcc0020))
        throw Error('截屏失败');
      select(target, prev);
      if (bits(source, bm, 0, h, pixels, hdr, 0) !== h) throw Error('读取屏幕像素失败');
    } finally {
      select(target, prev);
      del(bm);
      delDc(target);
      release(null, source);
    }
    for (let i = 0; i < pixels.length; i += 4) {
      const blue = pixels[i];
      pixels[i] = pixels[i + 2];
      pixels[i + 2] = blue;
      pixels[i + 3] = 255;
    }
    const encoded = encode ? PNG.sync.write({ data: pixels, width: w, height: h }) : Buffer.alloc(0);
    return { ...win, w, h, scale, pixels, uri: 'data:image/png;base64,' + encoded.toString('base64') };
  }
  function guard(shot: ReturnType<typeof capture>, signal: AbortSignal) {
    signal.throwIfAborted();
    const win = windowInfo(),
      pt = Buffer.alloc(8);
    if (
      win.id !== shot.id ||
      win.left !== shot.left ||
      win.top !== shot.top ||
      win.width !== shot.width ||
      win.height !== shot.height
    )
      throw Error('窗口已切换或移动，任务已暂停');
    if (!getCursor(pt) || (pt.readInt32LE() <= 1 && pt.readInt32LE(4) <= 1))
      throw Error('已触发鼠标左上角急停');
  }
  function act(a: Fields, shot: ReturnType<typeof capture>, signal: AbortSignal, pvz: boolean) {
    guard(shot, signal);
    if (a.action === 'list_windows' && !pvz)
      return windowList()
        .map((w) => w.label)
        .slice(0, 40)
        .join('、');
    if (a.action === 'focus_window' && !pvz) {
      const term = String(a.title || '')
        .trim()
        .toLowerCase();
      const matches = term ? windowList().filter((w) => w.label.toLowerCase().includes(term)) : [];
      const match =
        matches.find((w) => w.label.toLowerCase() === term) ||
        (matches.length === 1 ? matches[0] : undefined);
      if (!match) throw Error('匹配不到唯一窗口，请指定完整标题');
      show(match.handle, 9);
      if (!focus(match.handle)) throw Error('Windows 未允许切换前台窗口');
      return match.label;
    }
    if (a.action === 'click' || (a.action === 'right_click' && !pvz)) {
      const x = Number(a.x),
        y = Number(a.y);
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= shot.w || y >= shot.h)
        throw Error('点击坐标在窗口外');
      move(Math.round(shot.left + x / shot.scale), Math.round(shot.top + y / shot.scale));
      const flag = a.action === 'right_click' ? 8 : 2;
      mouse(flag, 0, 0, 0, 0);
      mouse(flag * 2, 0, 0, 0, 0);
    } else if (a.action === 'type' && !pvz) {
      // KEYEVENTF_UNICODE sends UTF-16 without altering the user's clipboard.
      const text = String(a.text || '').slice(0, 500),
        size = process.arch === 'ia32' ? 28 : 40,
        base = size === 28 ? 4 : 8;
      for (let i = 0; i < text.length; i++) {
        guard(shot, signal);
        const data = Buffer.alloc(size * 2);
        for (let j = 0; j < 2; j++) {
          const p = j * size;
          data.writeUInt32LE(1, p);
          data.writeUInt16LE(text.charCodeAt(i), p + base + 2);
          data.writeUInt32LE(j === 0 ? 4 : 6, p + base + 4);
        }
        if (sendInput(2, data, size) !== 2) throw Error('输入未被前台程序接收');
      }
    } else if (a.action === 'key' && !pvz) {
      const keys: Record<string, number> = {
        enter: 13,
        esc: 27,
        tab: 9,
        space: 32,
        backspace: 8,
        left: 37,
        up: 38,
        right: 39,
        down: 40,
      };
      const vk = keys[String(a.key).toLowerCase()];
      if (!vk) throw Error('按键不受支持');
      key(vk, 0, 0, 0);
      key(vk, 0, 2, 0);
    } else if (a.action === 'scroll' && !pvz)
      mouse(0x800, 0, 0, (Math.sign(Number(a.direction)) * 120) >>> 0, 0);
    else if (a.action !== 'wait') throw Error('未知桌面动作');
  }
  return { capture, act, guard };
}

export function desktop(pvz: boolean): Factory {
  return (ctx) => {
    let driver: ReturnType<typeof windows>,
      task: AbortController | undefined,
      job: Promise<void> | undefined,
      steps = 0,
      summary = '';
    const stop = async () => {
      task?.abort();
      await job;
    };
    async function run(goal: string, session?: string) {
      if (task) throw Error('已有进行中的任务');
      const controller = new AbortController();
      task = controller;
      steps = 0;
      summary = '';
      const s = settings(),
        signal = controller.signal,
        deadline = Date.now() + 1000 * (pvz ? s.PVZ_MAX_GAME_SECONDS || 1800 : 300);
      const max = pvz ? Infinity : Math.max(1, s.PC_AGENT_MAX_STEPS || 12);
      let lastResult = '';
      let screen = '',
        failures = 0,
        collecting = false;
      let sunTimer: NodeJS.Timeout | undefined;
      try {
        if (pvz)
          sunTimer = setInterval(
            () => {
              if (screen !== 'battle' || collecting || signal.aborted) return;
              try {
                const shot = driver.capture(true, false);
                for (const tap of suns(
                  shot.pixels,
                  shot.w,
                  shot.h,
                  s.PVZ_SUN_MIN_AREA,
                  s.PVZ_SUN_MAX_AREA,
                ).slice(0, 4))
                  driver.act(tap, shot, signal, true);
              } catch (error) {
                summary = String(error);
                controller.abort();
              }
            },
            Math.max(500, Number(s.PVZ_TICK_SECONDS || 2) * 1000),
          );
        for (; steps < max && Date.now() < deadline; steps++) {
          const shot = driver.capture(pvz);
          const prompt = pvz
            ? '读取植物大战僵尸游戏局面，返回 JSON 对象，字段 screen 是 battle/seed_select/menu/level_select/paused/win/lose/loading/other；sun 是阳光数；cards 从左到右为 {name,ready,cost} 数组；plants 是 {name,row 1-5,col 1-9} 数组；zombies 是 {name,row 1-5,x 像素坐标} 数组；buttons 是 {name,x,y} 数组。'
            : '根据任务和当前窗口决定下一步。支持 click、right_click、scroll(direction)、type(text)、key(enter/esc/tab/space/backspace/方向键)、list_windows、focus_window(title)、open_app(target)、wait、done。可启动的应用：' +
              [
                'notepad',
                'calc',
                'mspaint',
                ...(Array.isArray(ctx.config.allowed_apps)
                  ? ctx.config.allowed_apps.map((a: Fields) => a?.name).filter(Boolean)
                  : []),
              ].join('、') +
              '。上一步回执：' +
              lastResult;
          const output = await complete(
            [
              {
                role: 'user',
                content: [
                  {
                    type: 'text',
                    text:
                      prompt +
                      '任务：' +
                      goal +
                      '。窗口 ' +
                      shot.label +
                      '，截图 ' +
                      shot.w +
                      '×' +
                      shot.h +
                      (pvz
                        ? '。只返回上面所述游戏局面 JSON。'
                        : '。只返回 JSON {"action":"…","x":0,"y":0,"summary":"…"}。'),
                  },
                  { type: 'image_url', image_url: { url: shot.uri } },
                ],
              },
            ],
            { capability: 'vision', signal },
          );
          signal.throwIfAborted();
          const action = JSON.parse(
            String(output.content || '')
              .trim()
              .replace(/^```(?:json)?\s*|\s*```$/g, ''),
          );
          if (pvz) {
            screen = String(action.screen || 'other');
            if (['win', 'lose'].includes(screen) && !s.PVZ_AUTO_RESTART) {
              summary = '游戏结束：' + screen;
              break;
            }
            if (screen === 'other') {
              if (++failures >= Number(s.PVZ_MAX_READ_FAILS || 4))
                throw Error('连续读盘失败，请检查前台窗口');
            } else failures = 0;
            collecting = true;
            try {
              for (const tap of planBoard(action, shot.w, shot.h, s, goal)) {
                driver.act(tap, shot, signal, true);
                await sleep(Math.max(250, 1000 * Number(s.PVZ_CLICK_DELAY || 0.45)), undefined, { signal });
              }
            } finally {
              collecting = false;
            }
            await sleep(Math.max(500, 1000 * Number(s.PVZ_DECIDE_INTERVAL || 5)), undefined, { signal });
            continue;
          }
          if (action.action === 'done') {
            summary = String(action.summary || '任务结束');
            break;
          }
          if (action.action === 'open_app') {
            driver.guard(shot, signal);
            const target = appPath(
              String(action.target || ''),
              ctx.config.allowed_apps,
              process.env.SystemRoot || 'C:\\Windows',
            );
            const proc = spawn(target, [], {
              shell: false,
              stdio: 'ignore',
              windowsHide: false,
              detached: true,
            });
            await once(proc, 'spawn');
            proc.unref();
            lastResult = '已启动 ' + String(action.target);
          } else lastResult = driver.act(action, shot, signal, pvz) || '';
          await sleep(
            Math.max(250, 1000 * Number(pvz ? s.PVZ_DECIDE_INTERVAL || 5 : s.PC_ACTION_DELAY || 0.5)),
            undefined,
            { signal },
          );
        }
        if (!summary) summary = '已达到时间或步数上限';
      } catch (err) {
        summary = summary || (signal.aborted ? '已按要求急停' : String(err));
      } finally {
        clearInterval(sunTimer);
        task = undefined;
        notice(ctx, summary, session);
      }
    }
    return {
      start() {
        driver = windows();
      },
      stop,
      status: () => ({ working: !!task, steps, summary }),
      async onMessage(text, uid, _bot, session) {
        if (!isPluginOwner(uid)) return;
        const input = text.trim();
        if (input === (pvz ? '/pvz停' : '/电脑停')) {
          await stop();
          return true;
        }
        const match = (pvz ? /^\/pvz(?:\s+(.*))?$/i : /^\/电脑做\s+(.+)$/s).exec(input);
        if (match) {
          if (!task) job = run(match[1] || '打一局植物大战僵尸', session);
          return true;
        }
      },
    };
  };
}
