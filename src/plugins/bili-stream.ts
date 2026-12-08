import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { root, settings, type Fields } from '../storage.ts';
import type { PluginContext } from './contract.ts';
import { bili, hosts } from './bilibili.ts';
const exec = promisify(execFile);
const require = createRequire(import.meta.url);
export function streamArgs(cfg: Fields, target: string) {
  const size = String(cfg.BILIBILI_STREAM_RESOLUTION || '1280x720');
  if (!/^\d{2,4}x\d{2,4}$/.test(size)) throw Error('推流分辨率无效');
  const fps = String(Math.max(5, Math.min(60, Number(cfg.BILIBILI_STREAM_FPS) || 15)));
  const source = cfg.BILIBILI_VIDEO_SOURCE || 'window';
  const video =
    source === 'image'
      ? [
          '-re',
          '-loop',
          '1',
          '-framerate',
          fps,
          '-i',
          cfg.BILIBILI_STREAM_IMAGE || join(root, 'webui/icon.png'),
        ]
      : [
          '-f',
          'gdigrab',
          '-framerate',
          fps,
          '-i',
          source === 'desktop' ? 'desktop' : 'title=' + String(cfg.BILIBILI_WINDOW_TITLE || 'Minecraft'),
        ];
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    ...video,
    '-f',
    's16le',
    '-ar',
    '44100',
    '-ac',
    '1',
    '-i',
    'pipe:0',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-pix_fmt',
    'yuv420p',
    '-s',
    size,
    '-r',
    fps,
    '-g',
    String(Number(fps) * 2),
    '-b:v',
    String(Number(cfg.BILIBILI_STREAM_VIDEO_KBPS) || 1500) + 'k',
    '-c:a',
    'aac',
    '-b:a',
    '96k',
    '-f',
    'flv',
    target,
  ];
}
function cable(cfg: Fields) {
  if (process.platform !== 'win32') throw Error('直播姬虚拟声卡输出需要 Windows');
  const ffi = require('koffi'),
    lib = ffi.load('winmm.dll');
  const fn = (name: string, type: string, args: string[]) => lib.func('__stdcall', name, type, args);
  const count = fn('waveOutGetNumDevs', 'uint32', []),
    caps = fn('waveOutGetDevCapsW', 'uint32', ['uintptr_t', 'void*', 'uint32']);
  const open = fn('waveOutOpen', 'uint32', [
    '_Out_ void**',
    'uint32',
    'void*',
    'uintptr_t',
    'uintptr_t',
    'uint32',
  ]);
  const prepare = fn('waveOutPrepareHeader', 'uint32', ['void*', 'void*', 'uint32']),
    unprepare = fn('waveOutUnprepareHeader', 'uint32', ['void*', 'void*', 'uint32']),
    write = fn('waveOutWrite', 'uint32', ['void*', 'void*', 'uint32']);
  const reset = fn('waveOutReset', 'uint32', ['void*']),
    close = fn('waveOutClose', 'uint32', ['void*']);
  let index = -1;
  for (let i = 0; i < count(); i++) {
    const b = Buffer.alloc(84);
    if (
      !caps(i, b, b.length) &&
      b
        .subarray(8, 72)
        .toString('utf16le')
        .toLowerCase()
        .includes(String(cfg.BILIBILI_CABLE_DEVICE || 'CABLE Input').toLowerCase())
    ) {
      index = i;
      break;
    }
  }
  if (index < 0) throw Error('找不到配置的直播姬虚拟声卡');
  const fmt = Buffer.alloc(18);
  fmt.writeUInt16LE(1);
  fmt.writeUInt16LE(1, 2);
  fmt.writeUInt32LE(44100, 4);
  fmt.writeUInt32LE(88200, 8);
  fmt.writeUInt16LE(2, 12);
  fmt.writeUInt16LE(16, 14);
  const ptr = [null];
  if (open(ptr, index, fmt, 0, 0, 0) !== 0) throw Error('虚拟声卡打开失败');
  const handle = ptr[0],
    x64 = process.arch !== 'ia32';
  let playing = Promise.resolve(),
    stopped = false;
  return {
    play(pcm: Buffer) {
      playing = playing
        .catch(() => {})
        .then(async () => {
          if (stopped || !pcm.length) return;
          const hdr = Buffer.alloc(x64 ? 48 : 32),
            address = ffi.address(pcm);
          if (x64) hdr.writeBigUInt64LE(address);
          else hdr.writeUInt32LE(Number(address));
          hdr.writeUInt32LE(pcm.length, x64 ? 8 : 4);
          if (prepare(handle, hdr, hdr.length)) throw Error('无法准备音频缓冲');
          try {
            if (write(handle, hdr, hdr.length)) throw Error('无法播放到虚拟声卡');
            while (!(hdr.readUInt32LE(x64 ? 24 : 16) & 1)) await sleep(20);
            void pcm.length; // 保持指针引用直到驱动完成。
          } finally {
            unprepare(handle, hdr, hdr.length);
          }
        });
      return playing;
    },
    async close() {
      stopped = true;
      reset(handle);
      try {
        await playing;
      } finally {
        close(handle);
      }
    },
  };
}
type LiveApi = (path: string, params: Fields, post: boolean) => Promise<Fields>;
export class BiliStream {
  private proc?: ChildProcessWithoutNullStreams;
  private timer?: NodeJS.Timeout;
  private audio: Buffer = Buffer.alloc(0);
  private output?: ReturnType<typeof cable>;
  private room = 0;
  private owned = false;
  private active = false;
  constructor(
    private ctx: PluginContext,
    private api: LiveApi = (path, params, post) => bili(hosts.live, path, params, undefined, post),
  ) {}
  status() {
    return {
      live: this.active,
      pushing: !!this.proc || !!this.output,
      audio_queue_seconds: this.audio.length / 88200,
    };
  }
  async start(room: number) {
    if (this.active) return;
    const s = settings();
    this.room = room;
    if (s.BILIBILI_PUSH_MODE === 'hime') {
      this.output = cable(s);
      this.active = true;
      return;
    }
    if (!s.BILIBILI_SESSDATA || !s.BILIBILI_CSRF) throw Error('开播需要 B 站登录 Cookie');
    let area = s.BILIBILI_AREA_ID;
    if (!area) {
      const r = await this.api('/room/v1/Area/getList', {}, false).catch(() => []);
      const areas = (Array.isArray(r) ? r : r.data || []).flatMap((g: Fields) => g.list || []);
      area = areas.find((a: Fields) => String(a.name).includes('聊天'))?.id || areas[0]?.id || 373;
    }
    const params = {
      room_id: room,
      platform: 'pc_link',
      area_v2: area,
      csrf: s.BILIBILI_CSRF,
      csrf_token: s.BILIBILI_CSRF,
    };
    if (s.BILIBILI_STREAM_TITLE)
      await this.api('/room/v1/Room/update', { ...params, title: s.BILIBILI_STREAM_TITLE }, true);
    const data = await this.api('/room/v1/Room/startLive', params, true);
    this.owned = true;
    try {
      const target = String(data.rtmp?.addr || '') + String(data.rtmp?.code || '');
      if (!/^rtmps?:\/\//i.test(target)) throw Error('开播响应缺少 RTMP 地址');
      const proc = spawn(s.BILIBILI_FFMPEG_PATH || s.FFMPEG_PATH || 'ffmpeg', streamArgs(s, target), {
        stdio: 'pipe',
        windowsHide: true,
      });
      this.proc = proc;
      proc.stdout.resume();
      proc.stderr.resume();
      proc.stdin.on('error', () => {});
      proc.once('exit', () => {
        if (this.proc !== proc) return;
        clearInterval(this.timer);
        this.proc = undefined;
        this.active = false;
        if (this.owned) void this.stop().catch((e) => this.ctx.publish({ type: 'error', text: String(e) }));
      });
      await once(proc, 'spawn');
      this.active = true;
      const len = 3528;
      this.timer = setInterval(() => {
        if (proc.stdin.destroyed || proc.stdin.writableLength > len * 8) return;
        const buf = Buffer.alloc(len);
        this.audio.copy(buf, 0, 0, len);
        this.audio = this.audio.subarray(len);
        proc.stdin.write(buf);
      }, 40);
    } catch (error) {
      await this.stop();
      throw error;
    }
  }
  async speak(text: string) {
    const result = (await this.ctx.call('vox_tts', 'tts', { text, play: false })) as Fields;
    const cfg = settings(),
      { stdout } = await exec(
        cfg.FFMPEG_PATH || 'ffmpeg',
        [
          '-nostdin',
          '-loglevel',
          'error',
          '-f',
          'wav',
          '-i',
          result.path,
          '-ac',
          '1',
          '-ar',
          '44100',
          '-f',
          's16le',
          'pipe:1',
        ],
        { encoding: 'buffer', timeout: 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      );
    if (this.output) await this.output.play(stdout);
    else if (this.active) this.audio = Buffer.concat([this.audio, stdout]).subarray(0, 88200 * 120);
  }
  async stop() {
    this.active = false;
    clearInterval(this.timer);
    const p = this.proc;
    this.proc = undefined;
    const owned = this.owned;
    this.owned = false;
    if (p?.pid && p.exitCode === null && p.signalCode === null) {
      const closed = once(p, 'close');
      p.stdin.destroy();
      p.kill();
      await closed;
    }
    if (this.output) {
      await this.output.close();
      this.output = undefined;
    }
    this.audio = Buffer.alloc(0);
    if (owned)
      await this.api(
        '/room/v1/Room/stopLive',
        {
          room_id: this.room,
          platform: 'pc_link',
          csrf: settings().BILIBILI_CSRF,
          csrf_token: settings().BILIBILI_CSRF,
        },
        true,
      );
  }
}
