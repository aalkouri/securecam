// A pretend Bambu printer for the tests: the status service (MQTT) and the
// chamber camera (RTSP, pictures from ffmpeg's test pattern), each with or
// without TLS. It accepts one access code and one serial number, hangs up on
// anything else like the real one, and records every command it is sent so a
// test can show that SecureCam only ever asks for the state.
import { spawn, spawnSync } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';

export const CODE = 'a1B2c3D4';
export const SERIAL = '22E8AJ5C1234567';

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';

// A throwaway certificate, made by openssl when there is one. null otherwise,
// and the tests that need TLS are skipped.
export function makeCertificate(dir) {
  const candidates = ['openssl', 'C:/Program Files/Git/usr/bin/openssl.exe', 'C:/Program Files/Git/mingw64/bin/openssl.exe'];
  for (const openssl of candidates) {
    const key = path.join(dir, 'fake-printer.key');
    const cert = path.join(dir, 'fake-printer.crt');
    const made = spawnSync(openssl, [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=fake-printer',
    ], { windowsHide: true });
    if (made.status === 0 && fs.existsSync(cert)) return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
  }
  return null;
}

const listen = (server, port = 0) => new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server.address().port)));

// ---------- status service ----------

function lengthBytes(n) {
  const out = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return Buffer.from(out);
}
const text = (s) => { const b = Buffer.from(s); const h = Buffer.alloc(2); h.writeUInt16BE(b.length); return Buffer.concat([h, b]); };
const packet = (first, body) => Buffer.concat([Buffer.from([first]), lengthBytes(body.length), body]);

export const FULL_STATE = {
  gcode_state: 'RUNNING', mc_percent: 37, mc_remaining_time: 127, layer_num: 371, total_layer_num: 604,
  subtask_name: 'minifigure-thin-female-p2s_Skirt', print_error: 0, nozzle_temper: 220, bed_temper: 60,
  // Things a real printer also reports and SecureCam must not pass on.
  net: { info: [{ ip: 3232252929 }] }, ipcam: { rtsp_url: 'rtsps://192.168.1.60/streaming/live/1' },
};

export async function createFakeStatus({ secure = null, port = 0 } = {}) {
  const state = { commands: [], connections: 0, sockets: new Set() };
  const onSocket = (socket) => {
    state.connections += 1;
    state.sockets.add(socket);
    socket.on('close', () => state.sockets.delete(socket));
    socket.on('error', () => {});
    let buf = Buffer.alloc(0);
    const publish = (print) => socket.write(packet(0x30, Buffer.concat([text(`device/${SERIAL}/report`), Buffer.from(JSON.stringify({ print }))])));
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        let length = 0;
        let used = 0;
        for (let i = 1; i <= 4 && i < buf.length; i += 1) {
          length += (buf[i] & 0x7f) * 128 ** (i - 1);
          used = i;
          if (!(buf[i] & 0x80)) break;
        }
        if (buf.length < 1 + used + length) return;
        const type = buf[0] >> 4;
        const body = buf.subarray(1 + used, 1 + used + length);
        buf = buf.subarray(1 + used + length);
        if (type === 1) { // CONNECT: name, level, flags, keepalive, then id, user, password
          let at = 2 + body.readUInt16BE(0) + 4;
          const fields = [];
          for (let i = 0; i < 3; i += 1) {
            const n = body.readUInt16BE(at);
            fields.push(body.subarray(at + 2, at + 2 + n).toString());
            at += 2 + n;
          }
          if (fields[1] !== 'bblp' || fields[2] !== CODE) return socket.end(Buffer.from([0x20, 2, 0, 5]));
          socket.write(Buffer.from([0x20, 2, 0, 0]));
        } else if (type === 8) { // SUBSCRIBE
          const topic = body.subarray(4, 4 + body.readUInt16BE(2)).toString();
          if (topic !== `device/${SERIAL}/report`) return socket.destroy();
          socket.write(Buffer.from([0x90, 3, body[0], body[1], 0]));
        } else if (type === 3) { // PUBLISH
          const n = body.readUInt16BE(0);
          const topic = body.subarray(2, 2 + n).toString();
          const message = JSON.parse(body.subarray(2 + n).toString());
          state.commands.push({ topic, message });
          if (topic !== `device/${SERIAL}/request`) return socket.destroy();
          if (message.pushing?.command === 'pushall') {
            // A small change first, then everything: some models do just that.
            publish({ nozzle_temper: 219 });
            publish(state.print || FULL_STATE);
          }
        } else if (type === 12) {
          socket.write(Buffer.from([0xd0, 0]));
        }
      }
    });
  };
  const server = secure ? tls.createServer(secure, onSocket) : net.createServer(onSocket);
  state.port = await listen(server, port);
  state.close = () => { for (const s of state.sockets) s.destroy(); server.close(); };
  return state;
}

// ---------- camera ----------

// Resolves { port, close, requests }. `requests` lists the RTSP methods seen.
export async function createFakeCamera({ secure = null, port = 0, dir }) {
  const udp = dgram.createSocket('udp4');
  await new Promise((resolve) => udp.bind(0, '127.0.0.1', resolve));
  const sdpFile = path.join(dir, `fake-printer-${udp.address().port}.sdp`);
  const encoder = spawn(FFMPEG, [
    '-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=15',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '15', '-pix_fmt', 'yuv420p',
    '-bsf:v', 'dump_extra', '-f', 'rtp', '-sdp_file', sdpFile, `rtp://127.0.0.1:${udp.address().port}?pkt_size=1200`,
  ], { stdio: 'ignore', windowsHide: true });
  for (let i = 0; i < 100 && !fs.existsSync(sdpFile); i += 1) await new Promise((r) => setTimeout(r, 100));
  const sdp = `${fs.readFileSync(sdpFile, 'utf8').trim().replace(/^m=video \d+/m, 'm=video 0')}\r\na=control:track0\r\n`;

  const players = new Set();
  udp.on('message', (rtp) => {
    const head = Buffer.from([0x24, 0, rtp.length >> 8, rtp.length & 0xff]);
    for (const socket of players) socket.write(Buffer.concat([head, rtp]));
  });

  const requests = [];
  const sockets = new Set();
  const wanted = `Basic ${Buffer.from(`bblp:${CODE}`).toString('base64')}`;
  const onSocket = (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => { players.delete(socket); sockets.delete(socket); });
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('latin1');
      for (;;) {
        const end = buf.indexOf('\r\n\r\n');
        if (end === -1) return;
        const head = buf.slice(0, end).split('\r\n');
        buf = buf.slice(end + 4);
        const [method, url] = head[0].split(' ');
        const header = (name) => head.find((l) => l.toLowerCase().startsWith(`${name}:`))?.slice(name.length + 1).trim();
        const reply = (status, lines = [], body = '') => socket.write(
          `RTSP/1.0 ${status}\r\nCSeq: ${header('cseq')}\r\n${lines.map((l) => `${l}\r\n`).join('')}`
          + `${body ? `Content-Length: ${Buffer.byteLength(body)}\r\n` : ''}\r\n${body}`,
        );
        requests.push(method);
        if (method === 'OPTIONS') reply('200 OK', ['Public: OPTIONS, DESCRIBE, SETUP, PLAY, TEARDOWN']);
        else if (header('authorization') !== wanted) reply('401 Unauthorized', ['WWW-Authenticate: Basic realm="printer"']);
        else if (method === 'DESCRIBE') reply('200 OK', ['Content-Type: application/sdp', `Content-Base: ${url}/`], sdp);
        else if (method === 'SETUP') reply('200 OK', ['Transport: RTP/AVP/TCP;unicast;interleaved=0-1', 'Session: 12345678']);
        else if (method === 'PLAY') { reply('200 OK', ['Session: 12345678']); players.add(socket); }
        else if (method === 'TEARDOWN') { reply('200 OK'); socket.end(); }
        else reply('200 OK');
      }
    });
  };
  const server = secure ? tls.createServer(secure, onSocket) : net.createServer(onSocket);
  return {
    port: await listen(server, port),
    requests,
    close: () => {
      encoder.kill('SIGKILL');
      for (const s of sockets) s.destroy();
      server.close();
      udp.close();
    },
  };
}
