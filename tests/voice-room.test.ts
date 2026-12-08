import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { AddressInfo } from 'node:net';
import vm from 'node:vm';
import WebSocket from 'ws';
import ts from 'typescript';
import type { Fields } from '../src/storage.ts';

const read = (file: string) => readFileSync(new URL('../webui/' + file, import.meta.url), 'utf8');
const compile = (file: string) =>
  ts.transpile(read(file), { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None });
test('voice detector ignores short noise, segments sustained speech and discards muted playback', () => {
  const events: Fields[] = [];
  let capture: Fields;
  const scope = {
    AudioWorkletProcessor: class {
      port = { onmessage: undefined, postMessage: (event: Fields) => events.push(event) };
    },
    sampleRate: 16000,
    registerProcessor: (_name: string, processor: new () => Fields) => {
      capture = new processor();
    },
  };
  vm.runInNewContext(compile('voice-capture.ts'), scope);
  const frames = (n: number, amplitude: number) => {
    for (let i = 0; i < n; i++) capture.process([[new Float32Array(128).fill(amplitude)]]);
  };
  frames(40, 0);
  frames(8, 0.3);
  frames(100, 0);
  assert.deepEqual(
    events.map((e) => e.type),
    ['speech', 'quiet'],
  );
  frames(70, 0.3);
  frames(120, 0);
  const segment = events.find((e) => e.type === 'segment')!;
  assert.equal(segment.rate, 16000);
  assert.ok(segment.pcm.length > 16000);
  frames(90, 0.8);
  frames(120, 0);
  assert.equal(events.filter((e) => e.type === 'segment').length, 1);
  capture!.port.onmessage({ data: { mute: false } });
  frames(70, 0.3);
  frames(120, 0);
  assert.equal(events.filter((e) => e.type === 'segment').length, 2);
});
const edge =
  process.env.FAT_FISH_TEST_CHROMIUM ||
  (process.platform === 'win32'
    ? join(
        process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)',
        'Microsoft/Edge/Application/msedge.exe',
      )
    : '');
async function waitUntil(read: () => unknown | Promise<unknown>, description: string, timeout = 15000) {
  const until = Date.now() + timeout;
  let last;
  do {
    try {
      last = await read();
      if (last) return;
    } catch (e) {
      last = e;
    }
    await delay(60);
  } while (Date.now() < until);
  throw Error(description + ' (' + String(last) + ')');
}
function fakeMic() {
  const rate = 44100,
    seconds = 4,
    wav = Buffer.alloc(44 + 2 * rate * seconds);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  for (let i = rate; i < rate * 2; i++)
    wav.writeInt16LE(Math.round(12000 * Math.sin((i * 2 * Math.PI * 440) / rate)), 44 + i * 2);
  return wav;
}
test(
  'browser voice room uses session-scoped controls, sends synthetic speech, mutes for readback and releases the device',
  { skip: !edge || !existsSync(edge), timeout: 65000 },
  async () => {
    const temp = mkdtempSync(join(tmpdir(), 'fat-fish-browser-voice-'));
    const wave = join(temp, 'fake.wav');
    writeFileSync(wave, fakeMic());
    const js = compile('app.ts'),
      worklet = compile('voice-capture.ts'),
      index = read('index.html');
    const submissions: Fields[] = [];
    let events: ServerResponse | undefined,
      session = '',
      serial = 0;
    const server = createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://localhost');
      if (url.pathname === '/api/events') {
        session = url.searchParams.get('session') || '';
        events = res;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': ready\n\n');
        return;
      }
      if (url.pathname === '/api/chat') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        submissions.push(JSON.parse(Buffer.concat(chunks).toString()));
      }
      if (
        url.pathname === '/' ||
        url.pathname === '/static/app.js' ||
        url.pathname === '/static/voice-capture.js'
      ) {
        res.writeHead(200, { 'Content-Type': url.pathname === '/' ? 'text/html' : 'text/javascript' });
        res.end(url.pathname === '/' ? index : url.pathname.includes('capture') ? worklet : js);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, items: [], events: [], bots: [] }));
    });
    const send = (ev: Fields) => events!.write('data: ' + JSON.stringify({ ...ev, id: ++serial }) + '\n\n');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const home = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/';
    const child = spawn(
      edge,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--disable-extensions',
        '--disable-background-networking',
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
        '--use-file-for-fake-audio-capture=' + wave,
        '--mute-audio',
        '--autoplay-policy=no-user-gesture-required',
        '--remote-debugging-port=0',
        '--user-data-dir=' + temp,
        home,
      ],
      { windowsHide: true, stdio: 'ignore' },
    );
    const ended = once(child, 'exit');
    let ws: WebSocket | undefined;
    try {
      const portFile = join(temp, 'DevToolsActivePort');
      await waitUntil(() => existsSync(portFile), 'DevTools did not start');
      const port = readFileSync(portFile, 'utf8').split(/\r?\n/)[0];
      const pages = (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()) as Fields[];
      const page =
        pages.find((p) => p.type === 'page' && p.url.startsWith(home)) ||
        pages.find((p) => p.type === 'page')!;
      ws = new WebSocket(page.webSocketDebuggerUrl);
      await once(ws, 'open');
      const calls = new Map<number, (data: Fields) => void>();
      let sequence = 0;
      ws.on('message', (msg) => {
        const data = JSON.parse(msg.toString());
        if (data.id) {
          calls.get(data.id)?.(data);
          calls.delete(data.id);
        }
      });
      const rpc = (method: string, params: Fields = {}) =>
        new Promise<Fields>((resolve) => {
          const id = ++sequence;
          calls.set(id, resolve);
          ws!.send(JSON.stringify({ id, method, params }));
        });
      const evaluate = async (expression: string) => {
        const result = (
          await rpc('Runtime.evaluate', {
            expression,
            returnByValue: true,
            awaitPromise: true,
            userGesture: true,
          })
        ).result;
        if (result.exceptionDetails)
          throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
        return result.result?.value;
      };
      await rpc('Page.bringToFront');
      await waitUntil(() => session, 'SSE subscription');
      await evaluate("document.querySelector('[data-page=chat]').click()");
      await evaluate(
        'window.roomTracks=[]; window.micCalls=0; window.utterances=[]; const mic=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); navigator.mediaDevices.getUserMedia=async(...args)=>{window.micCalls++;const s=await mic(...args);window.roomTracks.push(...s.getTracks());return s};speechSynthesis.speak=u=>window.utterances.push(u);speechSynthesis.cancel=()=>{}',
      );
      send({ type: 'voice_room', action: 'start' });
      send({ type: 'voice_room', action: 'start', session: 'other' });
      await delay(200);
      assert.equal(await evaluate('window.micCalls'), 0);
      send({ type: 'voice_room', action: 'start', session });
      try {
        await waitUntil(() => submissions.length, 'synthetic recording');
      } catch (error) {
        throw Error(
          String(error) +
            ' ' +
            JSON.stringify(
              await evaluate(
                "[document.hasFocus(),document.hidden,micCalls,document.querySelector('#voiceRoomStatus').textContent,document.querySelector('#toast').textContent]",
              ),
            ),
        );
      }
      assert.equal(submissions[0].session, session);
      assert.equal(submissions[0].bot_id, 'feiyu');
      const audio = Buffer.from(submissions[0].audio.split(',')[1], 'base64');
      assert.equal(audio.toString('ascii', 0, 4), 'RIFF');
      assert.equal(audio.readUInt32LE(24), 16000);
      send({ type: 'message', role: 'assistant', text: '本会话回复', session });
      send({ type: 'message', role: 'assistant', text: '其他会话', session: 'other' });
      send({ type: 'status', state: 'idle', session });
      await waitUntil(
        () => evaluate('window.utterances.length===1 && !roomTracks[0].enabled'),
        'muted for playback',
      );
      assert.equal(await evaluate('window.utterances[0].text'), '本会话回复');
      await evaluate('window.utterances[0].onend()');
      await waitUntil(() => evaluate('roomTracks[0].enabled'), 'capture resumes after readback');
      send({ type: 'voice_room', action: 'status', session });
      send({ type: 'voice_room', action: 'stop', session });
      await waitUntil(() => evaluate("roomTracks[0].readyState==='ended'"), 'stop releases microphone');
      await evaluate("document.querySelector('#voiceRoomButton').click()");
      await waitUntil(() => evaluate('roomTracks.length===2'), 'restart');
      await evaluate("document.querySelector('[data-page=memory]').click()");
      await waitUntil(
        () => evaluate("roomTracks[1].readyState==='ended'"),
        'leaving chat releases microphone',
      );
      send({ type: 'voice_room', action: 'start', session });
      await delay(100);
      assert.equal(await evaluate('micCalls'), 2);
      await evaluate(
        "document.querySelector('[data-page=chat]').click();navigator.mediaDevices.getUserMedia=async()=>{throw new DOMException('denied','NotAllowedError')}",
      );
      send({ type: 'voice_room', action: 'start', session });
      await waitUntil(
        () =>
          evaluate(
            "document.querySelector('#voiceRoomStatus').textContent.includes('denied') && document.querySelector('#voiceRoomButton').getAttribute('aria-pressed')==='false'",
          ),
        'denied microphone reports failure',
      );
      await evaluate('navigator.mediaDevices.getUserMedia=()=>new Promise(r=>window.allowMicrophone=r)');
      send({ type: 'voice_room', action: 'start', session });
      await waitUntil(
        () => evaluate("typeof window.allowMicrophone==='function'"),
        'pending permission request',
      );
      send({ type: 'voice_room', action: 'stop', session });
      await waitUntil(
        () => evaluate("document.querySelector('#voiceRoomButton').getAttribute('aria-pressed')==='false'"),
        'stop during permission request',
      );
      await evaluate(
        'mic({audio:true}).then(s=>{window.lateTrack=s.getAudioTracks()[0];window.allowMicrophone(s)})',
      );
      await waitUntil(
        () => evaluate("lateTrack.readyState==='ended'"),
        'late permission cannot reopen recording',
      );
      void rpc('Browser.close');
    } finally {
      ws?.close();
      if (child.exitCode === null) child.kill();
      await ended;
      events?.end();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
    }
  },
);
