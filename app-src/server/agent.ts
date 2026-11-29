// Помощник в админке: чат с Claude, который живёт на рабочем сервере Влада (AGENT_URL).
// Ответ идёт в фоне: сервер читает поток помощника и пишет текст в agent_msgs, админка опрашивает раз в секунду.
// Помощник ходит в кассу через /api/agent/sigma/* по своему ключу AGENT_SIGMA_KEY — ключи кассы у него не бывают.

import {randomUUID, timingSafeEqual} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import type {Context, Hono} from 'hono';
import {Bad} from './bad';
import {sql} from './db';
import {sigmaOn, sigmaRaw} from './sigma';

const env = process.env;
export const agentOn = !!(env.AGENT_URL && env.AGENT_KEY);
const runs = new Map<string, AbortController>();

type Step = string;
type FileIn = {name: string; b64: string};
type FileRef = {name: string; kind: 'image' | 'audio' | 'file'};
// Файлы чата (присланные и готовые ответы) лежат у нас: /var/lib/liks/agent-files/<сообщение>/<имя>.
const FILES = env.AGENT_FILES_DIR ?? '/var/lib/liks/agent-files';
const safeName = (n: string) => path.basename(n).replace(/[^\p{L}\p{N}._ ()–—-]/gu, '_').slice(0, 120) || 'файл';
const kindOf = (n: string): FileRef['kind'] =>
  /\.(jpe?g|png|webp|gif|heic)$/i.test(n) ? 'image' : /\.(webm|ogg|oga|opus|m4a|mp3|wav|aac|mp4|amr)$/i.test(n) ? 'audio' : 'file';
const TYPES: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  csv: 'text/csv; charset=utf-8', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8',
  webm: 'audio/webm', ogg: 'audio/ogg', m4a: 'audio/mp4', mp4: 'audio/mp4', mp3: 'audio/mpeg', wav: 'audio/wav',
};
async function saveFile(msgId: string, name: string, data: Buffer): Promise<FileRef> {
  const dir = path.join(FILES, msgId);
  await mkdir(dir, {recursive: true});
  const n = safeName(name);
  await writeFile(path.join(dir, n), data);
  return {name: n, kind: kindOf(n)};
}

const same = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** После перезапуска сервера недописанные ответы помечаем, иначе админка будет ждать вечно. */
export async function resetAgentRuns() {
  await sql`update agent_msgs set status = 'error', text = text || ${'\n\n(Ответ прервался: сервер перезапустился. Напишите ещё раз.)'}
    where status = 'running'`;
}

async function runAgent(chatId: string, userMsgId: string, msgId: string, text: string, files: FileIn[], who: string) {
  const ctl = new AbortController();
  runs.set(chatId, ctl);
  const [chat] = await sql<{session_id: string | null}[]>`select session_id from agent_chats where id = ${chatId}`;
  let out = '', steps: Step[] = [], dirty = false, session = chat?.session_id ?? null;
  const made: FileRef[] = [];
  const flush = async (status = 'running', cost: number | null = null) => {
    dirty = false;
    await sql`update agent_msgs set text = ${out}, steps = ${sql.json(steps)}, files = ${sql.json(made)}, status = ${status}, cost = ${cost} where id = ${msgId}`;
  };
  const base = env.AGENT_URL!.replace(/\/$/, '');
  const timer = setInterval(() => void (dirty && flush().catch(() => {})), 700);
  try {
    const r = await fetch(base + '/run', {
      method: 'POST',
      headers: {authorization: 'Bearer ' + env.AGENT_KEY, 'content-type': 'application/json'},
      body: JSON.stringify({chatId, sessionId: session, text, files, who}),
      signal: ctl.signal,
    });
    if (r.status === 409) throw new Bad('Помощник ещё отвечает в этом разговоре.');
    if (!r.ok || !r.body) throw new Bad('Помощник сейчас недоступен, попробуйте через минуту.');
    const dec = new TextDecoder();
    let buf = '', status = 'done', cost: number | null = null, finished = false;
    for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, {stream: true});
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const e = JSON.parse(line) as {type: string; id?: string; delta?: string; line?: string; result?: string; cost?: number; message?: string; session?: string; name?: string; text?: string};
        if (e.type === 'session' && e.id && e.id !== session) {
          session = e.id;
          await sql`update agent_chats set session_id = ${session} where id = ${chatId}`;
        } else if (e.type === 'turn' && out && !out.endsWith('\n\n')) out += '\n\n';
        else if (e.type === 'text' && e.delta) out += e.delta;
        else if (e.type === 'transcript') {
          const said = e.text ? `Голосовое: ${e.text}` : 'Голосовое не получилось разобрать.';
          await sql`update agent_msgs set text = case when text = '' then ${said} else text || ${'\n\n' + said} end where id = ${userMsgId}`;
        } else if (e.type === 'file' && e.name) {
          const f = await fetch(`${base}/out/${chatId}/${encodeURIComponent(e.name)}`, {headers: {authorization: 'Bearer ' + env.AGENT_KEY}});
          if (f.ok) made.push(await saveFile(msgId, e.name, Buffer.from(await f.arrayBuffer())));
        }
        else if (e.type === 'tool' && e.line) steps = [...steps, e.line].slice(-200);
        else if (e.type === 'done') (cost = e.cost ?? null), (finished = true);
        else if (e.type === 'error') {
          finished = true;
          status = 'error';
          out += (out ? '\n\n' : '') + (e.message ?? 'Помощник остановился.');
        }
        if (e.session && e.session !== session) {
          session = e.session;
          await sql`update agent_chats set session_id = ${session} where id = ${chatId}`;
        }
        dirty = true;
      }
    }
    // Поток закончился без итога: помощника перезапустили или оборвалась связь. Не выдаём обрывок за ответ.
    if (!finished) {
      status = 'error';
      out += (out ? '\n\n' : '') + 'Ответ прервался на полпути. Напишите «продолжай» — помощник доделает.';
    }
    await flush(status, cost);
  } catch (e) {
    out += (out ? '\n\n' : '') + (ctl.signal.aborted ? 'Остановлено.' : e instanceof Bad ? e.message : 'Связь с помощником оборвалась. Напишите ещё раз.');
    if (!(e instanceof Bad) && !ctl.signal.aborted) console.error('agent', e);
    await flush('error').catch(() => {});
  } finally {
    clearInterval(timer);
    runs.delete(chatId);
    await sql`update agent_chats set updated_at = now() where id = ${chatId}`.catch(() => {});
  }
}

export function mountAgent(app: Hono, needAdmin: (c: Context) => Promise<{login: string; name: string}>) {
  /* ── касса для помощника ── */
  app.all('/agent/sigma/*', async (c) => {
    const key = c.req.header('x-agent-key') ?? '';
    if (!env.AGENT_SIGMA_KEY || !same(key, env.AGENT_SIGMA_KEY)) throw new Bad('Нет доступа.', 401);
    if (!sigmaOn) throw new Bad('Касса не настроена на сервере.', 503);
    const method = c.req.method.toUpperCase();
    const url = new URL(c.req.url);
    const bare = url.pathname.replace(/^\/api\/agent\/sigma\//, '');
    if (/%2f|%5c|\\/i.test(bare) || bare.includes('..') || bare.startsWith('/')) throw new Bad('Странный путь.', 400);
    const path = bare + url.search;
    // Удалять помощнику можно только документы склада, их строки и строки техкарт. Товары и меню — люди в кабинете.
    const DELETABLE = [/^waybills\/[\w-]+$/, /^waybills\/[\w-]+\/elements\/[\w-]+$/, /^rest\/v5\/companies\/[\w-]+\/tech-spec\/[\w-]+\/items\/[\w-]+$/];
    if (method === 'DELETE' && !DELETABLE.some((re) => re.test(bare))) throw new Bad('Это удаление — только в кабинете SIGMA.', 403);
    if (!['GET', 'POST', 'PUT', 'DELETE'].includes(method)) throw new Bad('Метод не поддерживается.', 405);
    const body = method === 'GET' ? undefined : await c.req.text();
    const r = await sigmaRaw(method, path, body);
    if (method !== 'GET') await sql`insert into agent_sigma_log (method, path, status, body) values (${method}, ${path}, ${r.status}, ${(body ?? '').slice(0, 4000)})`;
    return new Response(r.text, {status: r.status, headers: {'content-type': 'application/json; charset=utf-8'}});
  });

  /* ── чат в админке ── */
  app.get('/admin/agent/chats', async (c) => {
    const a = await needAdmin(c);
    const rows = await sql`select id, title, created_by, updated_at from agent_chats where owner = ${a.login} order by updated_at desc limit 200`;
    return c.json({on: agentOn, chats: rows});
  });

  app.post('/admin/agent/chats', async (c) => {
    const a = await needAdmin(c);
    const id = randomUUID();
    await sql`insert into agent_chats (id, created_by, owner) values (${id}, ${a.name || a.login}, ${a.login})`;
    return c.json({id});
  });

  app.get('/admin/agent/chats/:id', async (c) => {
    const a = await needAdmin(c);
    const id = c.req.param('id');
    const [chat] = await sql`select id, title, created_by, updated_at from agent_chats where id = ${id} and owner = ${a.login}`;
    if (!chat) throw new Bad('Разговор не найден.', 404);
    const msgs = await sql`select id, role, text, steps, files, status, author, created_at from agent_msgs where chat_id = ${id} order by id`;
    return c.json({chat, msgs, running: runs.has(id)});
  });

  app.post('/admin/agent/chats/:id/send', async (c) => {
    const a = await needAdmin(c);
    if (!agentOn) throw new Bad('Помощник ещё не подключён.', 503);
    const id = c.req.param('id');
    const [chat] = await sql<{title: string}[]>`select title from agent_chats where id = ${id} and owner = ${a.login}`;
    if (!chat) throw new Bad('Разговор не найден.', 404);
    if (runs.has(id)) throw new Bad('Помощник ещё отвечает. Дождитесь или нажмите «Остановить».', 409);
    const b = (await c.req.json().catch(() => ({}))) as {text?: unknown; files?: unknown};
    const text = String(b.text ?? '').trim().slice(0, 20000);
    const files = (Array.isArray(b.files) ? b.files : []).slice(0, 10).map((f) => ({
      name: String((f as FileIn).name ?? 'файл').slice(0, 120),
      b64: String((f as FileIn).b64 ?? ''),
    }));
    if (!text && !files.length) throw new Bad('Напишите сообщение.', 400, 'text');
    const who = a.name || a.login;
    const [u] = await sql<{id: string}[]>`insert into agent_msgs (chat_id, role, text, author) values (${id}, 'user', ${text}, ${who}) returning id`;
    const refs: FileRef[] = [];
    for (const f of files) refs.push(await saveFile(u.id, f.name, Buffer.from(f.b64, 'base64')));
    if (refs.length) await sql`update agent_msgs set files = ${sql.json(refs)} where id = ${u.id}`;
    const [m] = await sql<{id: string}[]>`insert into agent_msgs (chat_id, role, status) values (${id}, 'assistant', 'running') returning id`;
    if (!chat.title) await sql`update agent_chats set title = ${(text || (refs.some((r) => r.kind === 'audio') ? 'Голосовое' : files[0]?.name) || 'Файлы').slice(0, 60)} where id = ${id}`;
    await sql`update agent_chats set updated_at = now() where id = ${id}`;
    void runAgent(id, u.id, m.id, text, files, who);
    return c.json({ok: true});
  });

  app.get('/admin/agent/file/:msg/:name', async (c) => {
    const a = await needAdmin(c);
    const msg = c.req.param('msg'), name = safeName(c.req.param('name'));
    if (!/^\d+$/.test(msg)) throw new Bad('Файл не найден.', 404);
    const [own] = await sql`select 1 from agent_msgs m join agent_chats ch on ch.id = m.chat_id where m.id = ${msg} and ch.owner = ${a.login}`;
    if (!own) throw new Bad('Файл не найден.', 404);
    const data = await readFile(path.join(FILES, msg, name)).catch(() => null);
    if (!data) throw new Bad('Файл не найден.', 404);
    const ext = name.split('.').pop()!.toLowerCase();
    const type = TYPES[ext] ?? 'application/octet-stream';
    const inline = /^(image|audio)\//.test(type) || type === 'application/pdf';
    return new Response(new Uint8Array(data), {headers: {
      'content-type': type,
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, max-age=86400',
    }});
  });

  app.post('/admin/agent/chats/:id/stop', async (c) => {
    const a = await needAdmin(c);
    const [own] = await sql`select 1 from agent_chats where id = ${c.req.param('id')} and owner = ${a.login}`;
    if (own) runs.get(c.req.param('id'))?.abort();
    return c.json({ok: true});
  });

  app.post('/admin/agent/chats/:id/delete', async (c) => {
    const a = await needAdmin(c);
    const id = c.req.param('id');
    if (runs.has(id)) throw new Bad('Сначала остановите ответ.', 409);
    await sql`delete from agent_chats where id = ${id} and owner = ${a.login}`;
    return c.json({ok: true});
  });
}
