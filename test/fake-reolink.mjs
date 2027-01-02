// A stand-in for a Reolink camera's HTTP API, for tests and for trying the Card
// panel without hardware:  node test/fake-reolink.mjs 8098 [clip.mp4] [small.mp4]
// Username "admin", password "test-only". It follows the documented replies;
// it does not prove how a particular camera's firmware behaves.
import fs from 'node:fs';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

export const PASSWORD = 'test-only';

export function createFakeCamera({ mp4 = Buffer.from('\0\0\0\x08ftypfake'), small = mp4, pageSize = 40, clips = [], breaks = 0 } = {}) {
  const state = {
    logins: 0, token: null, commands: [], formatted: false, zoom: 4, mp4, small, clips, breaks,
    rec: {
      enable: 1,
      overwrite: 1,
      schedule: { channel: 0, table: { MD: '1'.repeat(168), AI_PEOPLE: '1'.repeat(168), AI_VEHICLE: '0'.repeat(168), TIMING: '0'.repeat(168) } },
    },
  };
  const stampOf = (t) => [t.year, t.mon, t.day, t.hour, t.min, t.sec].map((n) => String(n).padStart(4, '0')).join('');
  const fail = (cmd, rspCode) => [{ cmd, code: 1, error: { rspCode, detail: 'failed' } }];

  function reply(cmd, { param, action }) {
    const ok = (value, extra = {}) => [{ cmd, code: 0, value, ...extra }];
    switch (cmd) {
      case 'GetTime': return ok({ Time: state.clock });
      case 'Search': {
        const s = param.Search;
        if (s.onlyStatus) {
          const table = [...'0'.repeat(31)];
          for (const c of state.clips) if (c.StartTime.mon === s.StartTime.mon) table[c.StartTime.day - 1] = '1';
          return ok({ SearchResult: { Status: [{ year: s.StartTime.year, mon: s.StartTime.mon, table: table.join('') }] } });
        }
        const File = state.clips
          .filter((c) => c.type === s.streamType && stampOf(c.EndTime) >= stampOf(s.StartTime) && stampOf(c.StartTime) <= stampOf(s.EndTime))
          .slice(0, pageSize);
        return ok({ SearchResult: { channel: 0, File } });
      }
      case 'GetHddInfo': return ok({ HddInfo: [{ id: 0, capacity: 121942, size: 90000, format: 1, mount: 1 }] });
      case 'Format': state.formatted = true; state.clips = []; return ok({ rspCode: 200 });
      case 'GetMdState': return ok({ state: 1 });
      case 'GetAiState': return ok({ people: { alarm_state: 1, support: 1 }, vehicle: { alarm_state: 0, support: 1 } });
      case 'GetZoomFocus': return ok({ ZoomFocus: { channel: 0, zoom: { pos: state.zoom }, focus: { pos: 100 } } },
        action ? { range: { ZoomFocus: { zoom: { pos: { min: 0, max: 28 } } } } } : {});
      case 'StartZoomFocus': state.zoom = param.ZoomFocus.pos; return ok({ rspCode: 200 });
      case 'GetRecV20': return ok({ Rec: structuredClone(state.rec) });
      case 'SetRecV20': state.rec = param.Rec; return ok({ rspCode: 200 });
      default: return fail(cmd, -9);
    }
  }

  const server = http.createServer(async (req, res) => {
    const query = new URL(req.url, 'http://camera').searchParams;
    const cmd = query.get('cmd');
    let body = '';
    for await (const chunk of req) body += chunk;
    state.commands.push(cmd);
    const json = (value) => res.end(JSON.stringify(value));
    if (cmd === 'Login') {
      state.logins += 1;
      const { userName, password } = JSON.parse(body)[0].param.User;
      if (userName !== 'admin' || password !== PASSWORD) return json(fail(cmd, -7));
      state.token = `tok${state.logins}`;
      return json([{ cmd, code: 0, value: { Token: { leaseTime: 3600, name: state.token } } }]);
    }
    if (!state.token || query.get('token') !== state.token) return json(fail(cmd, -6));
    if (cmd === 'Snap') return res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    if (cmd === 'Download') {
      if (!state.clips.some((c) => c.name === query.get('source'))) return json(fail(cmd, -4));
      const file = query.get('source').includes('RecS') ? state.small : state.mp4;
      res.setHeader('Content-Length', file.length);
      if (state.breaks > 0) { // cut the line partway
        state.breaks -= 1;
        return res.write(file.subarray(0, 4), () => res.destroy());
      }
      return res.end(file);
    }
    return json(reply(cmd, JSON.parse(body)[0]));
  });
  return { server, state };
}

export function fakeClip(date, hour, min, seconds = 20) {
  const [year, mon, day] = date.split('-').map(Number);
  const time = (sec) => ({ year, mon, day, hour, min, sec });
  const p = (n) => String(n).padStart(2, '0');
  return {
    name: `Mp4Record/${date}/RecM01_${date.replace(/-/g, '')}_${p(hour)}${p(min)}00_0.mp4`,
    type: 'main', size: '4200000', StartTime: time(0), EndTime: time(seconds),
  };
}

// The small copy a camera keeps of a recording, starting two seconds earlier.
export function smallCopy(clip) {
  return {
    ...clip, type: 'sub', size: '260000', name: clip.name.replace('RecM', 'RecS'),
    StartTime: { ...clip.StartTime, min: clip.StartTime.min - 1, sec: 58 },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const now = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const today = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
  const { server } = createFakeCamera({
    mp4: process.argv[3] ? fs.readFileSync(process.argv[3]) : undefined,
    small: process.argv[4] ? fs.readFileSync(process.argv[4]) : undefined,
    // The clips at 40 minutes past have no small copy.
    clips: [1, 3, 7, 8, 9].flatMap((h) => [fakeClip(today, h, 5), smallCopy(fakeClip(today, h, 5)), fakeClip(today, h, 40, 45)]),
  });
  server.listen(Number(process.argv[2] || 8098), '127.0.0.1', () => console.log('Simulated camera ready'));
}
