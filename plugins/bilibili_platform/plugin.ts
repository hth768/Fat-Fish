import { BiliStream } from '../../src/plugins/bili-stream.ts';
import { BiliCaptions } from '../../src/plugins/bili-captions.ts';
import { isPluginOwner } from '../../src/plugins/owner.ts';
import { inflateSync, brotliDecompressSync } from 'node:zlib';
import { once } from 'node:events';
import WebSocket from 'ws';
import { bili, hosts, signed } from '../../src/plugins/bilibili.ts';
import { type Factory, notice } from '../../src/plugins/contract.ts';
import { settings, type Fields } from '../../src/storage.ts';

export function packet(op: number, body: Buffer) {
  const buf = Buffer.alloc(16 + body.length);
  buf.writeUInt32BE(buf.length);
  buf.writeUInt16BE(16, 4);
  buf.writeUInt16BE(1, 6);
  buf.writeUInt32BE(op, 8);
  buf.writeUInt32BE(1, 12);
  body.copy(buf, 16);
  return buf;
}
export function frames(buf: Buffer, depth = 0): { op: number; body: Buffer }[] {
  if (depth > 2) throw Error('弹幕包嵌套过深');
  const result: { op: number; body: Buffer }[] = [];
  for (let i = 0; i + 16 <= buf.length;) {
    const len = buf.readUInt32BE(i),
      head = buf.readUInt16BE(i + 4),
      v = buf.readUInt16BE(i + 6),
      op = buf.readUInt32BE(i + 8);
    if (head < 16 || len < head || i + len > buf.length) throw Error('弹幕包长度无效');
    const body = buf.subarray(i + head, i + len);
    i += len;
    if (v === 2 || v === 3)
      result.push(
        ...frames(
          (v === 2 ? inflateSync : brotliDecompressSync)(body, { maxOutputLength: 4 * 1024 * 1024 }),
          depth + 1,
        ),
      );
    else result.push({ op, body });
  }
  return result;
}
export const createPlugin: Factory = (ctx) => {
  const stream = new BiliStream(ctx),
    captions = new BiliCaptions();
  let lastSpeech = 0,
    lastAudience = 0,
    lastGift = 0,
    liveStatus = 0,
    idleTimer: NodeJS.Timeout | undefined,
    chatting = false;
  let ws: WebSocket | undefined,
    room = 0,
    connected = false,
    last = 0,
    online = 0,
    beat: NodeJS.Timeout | undefined,
    retry: NodeJS.Timeout | undefined;
  let controller = new AbortController(),
    listening = false,
    generation = 0;
  async function speak(answer: string, epoch: number) {
    if (!answer || !listening || epoch !== generation || !stream.status().live) return;
    lastSpeech = Date.now();
    notice(ctx, answer);
    captions.push(answer);
    await stream.speak(answer);
  }
  async function idle() {
    const s = settings(),
      now = Date.now();
    if (chatting || !connected || !stream.status().live || s.BILIBILI_HOST_CHAT === false) return;
    const epoch = generation;
    chatting = true;
    try {
      const init = await bili(hosts.live, '/room/v1/Room/room_init', { id: room }, controller.signal);
      liveStatus = Number(init.live_status);
      if (
        liveStatus !== 1 ||
        now - lastAudience < 1000 * (s.BILIBILI_HOST_CHAT_IDLE ?? 180) ||
        now - lastSpeech < 1000 * (s.BILIBILI_HOST_CHAT_INTERVAL ?? 300)
      )
        return;
      lastSpeech = now;
      await speak(await ctx.chat('直播间正安静，选一个新话题和观众聊一两句。', 'bili:__event__'), epoch);
    } finally {
      chatting = false;
    }
  }
  async function message(obj: Fields, epoch: number) {
    const s = settings(),
      cmd = String(obj.cmd || '').split(':')[0];
    if (cmd === 'LIVE') liveStatus = 1;
    if (cmd === 'PREPARING') liveStatus = 0;
    if (cmd === 'SEND_GIFT' || cmd === 'GUARD_BUY') {
      const data = obj.data || {},
        sender = String(data.uname || data.username || ''),
        gift = String(data.giftName || data.gift_name || '');
      ctx.publish({
        type: 'world',
        domain: 'bilibili',
        event: cmd === 'GUARD_BUY' ? 'guard' : 'gift',
        from: sender,
        gift,
        count: data.num || 1,
      });
      lastAudience = Date.now();
      if (
        s.BILIBILI_MODE === 'streamer' &&
        stream.status().live &&
        (cmd === 'GUARD_BUY' || s.BILIBILI_HOST_THANK_GIFT !== false) &&
        lastAudience - lastGift > 2000
      ) {
        lastGift = lastAudience;
        await speak(
          await ctx.chat(
            '直播间观众 ' + sender + ' 送出了 ' + gift + ' × ' + (data.num || 1) + '，请简短感谢。',
            'bili:__event__',
          ),
          epoch,
        );
      }
      return;
    }
    if (cmd !== 'DANMU_MSG') return;
    const info = obj.info || [],
      text = String(info[1] || ''),
      sender = info[2] || [],
      mode = s.BILIBILI_MODE || 'viewer';
    if (!text || (sender[0] && String(sender[0]) === String(s.BILIBILI_UID))) return;
    lastAudience = Date.now();
    ctx.publish({ type: 'world', domain: 'bilibili', event: 'danmaku', text, from: sender[1] });
    const always =
      mode === 'streamer' ? (s.BILIBILI_HOST_REPLY_ALL ?? true) : (s.BILIBILI_REPLY_ALL ?? false);
    if (
      !always &&
      !(s.BILIBILI_TRIGGER_WORDS || ['肥鱼娘', '小鱼']).some((word: string) => text.includes(word))
    )
      return;
    if (Date.now() - last < 1000 * (s.BILIBILI_REPLY_COOLDOWN ?? 8)) return;
    last = Date.now();
    const answer = await ctx.chat(text, 'bili:' + String(sender[0]));
    if (!listening || epoch !== generation) return;
    if (mode === 'streamer') {
      await speak(answer, epoch);
    }
    if ((mode !== 'streamer' || s.BILIBILI_HOST_ECHO_DANMAKU) && s.BILIBILI_SESSDATA && s.BILIBILI_CSRF) {
      await bili(
        hosts.live,
        '/msg/send',
        {
          roomid: room,
          msg: [...answer].slice(0, s.BILIBILI_DANMAKU_MAX_CHARS || 20).join(''),
          fontsize: 25,
          color: s.BILIBILI_DANMAKU_COLOR || 16777215,
          mode: 1,
          rnd: Math.floor(Date.now() / 1000),
          csrf: s.BILIBILI_CSRF,
          csrf_token: s.BILIBILI_CSRF,
        },
        controller.signal,
        true,
      );
    }
  }
  function schedule() {
    if (!listening) return;
    clearTimeout(retry);
    retry = setTimeout(
      () =>
        void connect().catch((error) => {
          if (listening) {
            ctx.publish({ type: 'error', text: String(error) });
            schedule();
          }
        }),
      5000,
    );
  }
  async function connect() {
    const s = settings(),
      signal = controller.signal,
      epoch = ++generation;
    if (!s.BILIBILI_ROOM_ID) throw Error('请设置 BILIBILI_ROOM_ID');
    const init = await bili(hosts.live, '/room/v1/Room/room_init', { id: s.BILIBILI_ROOM_ID }, signal);
    room = Number(init.room_id);
    liveStatus = Number(init.live_status);
    let server;
    try {
      server = await bili(hosts.live, '/xlive/web-room/v1/index/getDanmuInfo', { id: room, type: 0 }, signal);
    } catch {
      try {
        server = await signed(
          hosts.live,
          '/xlive/web-room/v1/index/getDanmuInfo',
          { id: room, type: 0 },
          signal,
        );
      } catch {
        server = await bili(
          hosts.live,
          '/room/v1/Danmu/getConf',
          { room_id: room, platform: 'pc', player: 'web' },
          signal,
        );
      }
    }
    const endpoint = (server.host_list || server.host_server_list)?.[0];
    if (!endpoint?.host || !server.token) throw Error('缺少弹幕服务器信息');
    ws = new WebSocket('wss://' + endpoint.host + ':' + (endpoint.wss_port || 443) + '/sub', {
      handshakeTimeout: 10000,
      maxPayload: 4 * 1024 * 1024,
    });
    const socket = ws;
    socket.on('message', (raw: Buffer) => {
      try {
        for (const frame of frames(raw)) {
          if (frame.op === 8) {
            connected = JSON.parse(frame.body.toString()).code === 0;
            if (!connected) socket.close();
          }
          if (frame.op === 3 && frame.body.length >= 4) online = frame.body.readUInt32BE();
          if (frame.op === 5)
            void message(JSON.parse(frame.body.toString()), epoch).catch((err) =>
              ctx.publish({ type: 'error', text: String(err) }),
            );
        }
      } catch (err) {
        ctx.publish({ type: 'error', text: String(err) });
      }
    });
    socket.on('error', (error) => ctx.publish({ type: 'error', text: 'B站 WS: ' + error.message }));
    socket.on('close', () => {
      if (epoch !== generation) return;
      connected = false;
      clearInterval(beat);
      schedule();
    });
    await once(socket, 'open', { signal });
    socket.send(
      packet(
        7,
        Buffer.from(
          JSON.stringify({
            uid: Number(s.BILIBILI_UID) || 0,
            roomid: room,
            protover: 3,
            platform: 'web',
            type: 2,
            key: server.token,
          }),
        ),
      ),
    );
    beat = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) socket.send(packet(2, Buffer.from('[object Object]')));
    }, 30000);
  }
  async function startListening() {
    if (listening) return;
    listening = true;
    controller = new AbortController();
    try {
      await connect();
      const s = settings();
      if (s.BILIBILI_MODE === 'streamer') {
        await stream.start(room);
        lastSpeech = lastAudience = Date.now();
        if (s.BILIBILI_CAPTIONS !== false) {
          try {
            await captions.start(Number(s.BILIBILI_CAPTIONS_PORT ?? 8768));
          } catch (error) {
            ctx.publish({ type: 'error', text: '直播字幕启动失败：' + String(error) });
          }
        }
        idleTimer = setInterval(() => {
          void idle().catch((e) => {
            if (listening) ctx.publish({ type: 'error', text: String(e) });
          });
        }, 15000);
      }
    } catch (err) {
      await stop();
      throw err;
    }
  }
  async function stop() {
    listening = false;
    generation++;
    controller.abort();
    clearInterval(beat);
    clearTimeout(retry);
    ws?.terminate();
    connected = false;
    clearInterval(idleTimer);
    await Promise.all([stream.stop(), captions.stop()]);
  }
  return {
    async start() {
      if (settings().BILIBILI_MODE !== 'streamer' || settings().BILIBILI_AUTO_START) await startListening();
    },
    stop,
    async onMessage(text, uid) {
      if (!isPluginOwner(uid)) return;
      if (text.trim() === '/直播 开播') {
        await startListening();
        return true;
      }
      if (text.trim() === '/直播 关播') {
        await stop();
        return true;
      }
    },
    status: () => ({
      connected,
      room_id: room,
      online,
      listening,
      live_status: liveStatus,
      captions_port: captions.port(),
      ...stream.status(),
    }),
    async invoke(action) {
      if (action === 'start') await startListening();
      else if (action === 'stop') await stop();
      else throw Error('未知直播操作');
      return { ok: true };
    },
  };
};
