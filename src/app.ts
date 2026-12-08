import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { dataDir, settings } from './storage.ts';
import { makeServer } from './server.ts';

const { values } = parseArgs({
  options: {
    port: { type: 'string' },
    'with-core': { type: 'boolean' },
    'no-window': { type: 'boolean' },
    browser: { type: 'boolean' },
  },
});
const port = Number(values.port ?? settings().app?.port ?? 8900);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('端口无效');
const app = makeServer();
app.server.on('error', (err) => {
  console.error('启动失败：' + err.message);
  process.exitCode = 1;
});
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  await app.close();
}
process.once('SIGINT', close);
process.once('SIGTERM', close);
app.server.listen(port, '127.0.0.1', () => {
  const addr = app.server.address();
  if (!addr || typeof addr === 'string') return;
  const url = 'http://127.0.0.1:' + addr.port;
  console.log('肥鱼娘控制台 ' + url);
  if (values['with-core']) void app.runtime.core('start').catch((e) => console.error(String(e)));
  if (values['no-window']) return;
  const edge =
    process.platform === 'win32' &&
    !values.browser &&
    [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
      .filter((p): p is string => !!p)
      .map((p) => join(p, 'Microsoft/Edge/Application/msedge.exe'))
      .find(existsSync);
  const command =
    edge || (process.platform === 'win32' ? 'rundll32' : process.platform === 'darwin' ? 'open' : 'xdg-open');
  const args = edge
    ? [
        '--user-data-dir=' + join(dataDir, 'edge-profile'),
        '--app=' + url,
        '--no-first-run',
        '--disable-background-mode',
      ]
    : process.platform === 'win32'
      ? ['url.dll,FileProtocolHandler', url]
      : [url];
  const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
  child.on('error', (e) => console.error('请在浏览器打开 ' + url + '（' + e.message + '）'));
  if (edge) child.once('exit', close);
  child.unref();
});
