// A shell inside a container, carried over a WebSocket to the terminal in the page.
import { WebSocketServer } from 'ws';
import { getDocker } from './docker.js';

const wss = new WebSocketServer({ noServer: true });
const ROUTE = /^\/api\/containers\/([a-f0-9]{12,64})\/exec$/;

// bash where the image has it, otherwise sh.
const SHELL = ['/bin/sh', '-c', 'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi'];

async function attach(ws, containerId) {
  const say = (message) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(message));
  let stream = null;
  try {
    const docker = await getDocker();
    if (!docker) throw new Error('Docker is not running.');
    const container = docker.getContainer(containerId);
    const exec = await container.exec({ Cmd: SHELL, AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: true, Env: ['TERM=xterm-256color'] });
    stream = await exec.start({ hijack: true, stdin: true, Tty: true });
    say({ type: 'ready' });

    stream.on('data', (chunk) => ws.readyState === ws.OPEN && ws.send(chunk, { binary: true }));
    stream.on('end', async () => {
      let code = null;
      try {
        code = (await exec.inspect()).ExitCode;
      } catch {
        /* the container may be gone */
      }
      // 126 and 127 mean the shell itself could not be started.
      if (code === 126 || code === 127) say({ type: 'error', message: 'This image has no shell, so there is nothing to open a terminal in.' });
      else say({ type: 'exit', code });
      ws.close();
    });
    stream.on('error', () => ws.close());

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        stream.write(data);
        return;
      }
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'resize' && msg.cols > 0 && msg.rows > 0) exec.resize({ w: Math.min(msg.cols, 500), h: Math.min(msg.rows, 200) }).catch(() => {});
      } catch {
        /* ignore anything that is not a control message */
      }
    });
  } catch (err) {
    const text = err.json?.message || err.message || String(err);
    say({ type: 'error', message: /no such file|not found|executable file/i.test(text) ? 'This image has no shell, so there is nothing to open a terminal in.' : text });
    ws.close();
    return;
  }
  ws.on('close', () => stream?.destroy());
}

/** Wires terminal WebSockets onto the HTTP server. `allow(req)` returns an error string to refuse. */
export function attachTerminal(server, allow) {
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    const match = url.pathname.match(ROUTE);
    const refusal = match ? allow(req) : 'Unknown route.';
    if (refusal) {
      socket.write(`HTTP/1.1 ${match ? '403 Forbidden' : '404 Not Found'}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => attach(ws, match[1]));
  });
}
