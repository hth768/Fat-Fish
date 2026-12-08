import { createInterface, type Interface } from 'node:readline';
import type { Factory } from '../../src/plugins/contract.ts';
export const createPlugin: Factory = (ctx) => {
  let io: Interface,
    closed = false;
  return {
    start() {
      io = createInterface({ input: process.stdin, output: process.stdout });
      io.on('line', (line) => {
        if (line.trim())
          void ctx
            .chat(line.trim(), 'console')
            .then((answer) => {
              if (!closed) process.stdout.write(answer + '\n');
            })
            .catch((error) => ctx.publish({ type: 'error', text: String(error) }));
      });
    },
    stop() {
      closed = true;
      io?.close();
    },
  };
};
