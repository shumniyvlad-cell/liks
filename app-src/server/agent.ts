// Помощник в админке: чат с Claude, который живёт на рабочем сервере Влада (AGENT_URL).
// Ответ идёт в фоне: сервер читает поток помощника и пишет текст в agent_msgs, админка опрашивает раз в секунду.
// Помощник ходит в кассу через /api/agent/sigma/* по своему ключу AGENT_SIGMA_KEY — ключи кассы у него не бывают.

import {randomUUID, timingSafeEqual} from 'node:crypto';
import type {Context, Hono} from 'hono';
import {Bad} from './bad';
import {sql} from './db';
import {sigmaOn, sigmaRaw} from './sigma';

const env = process.env;
export const agentOn = !!(env.AGENT_URL && env.AGENT_KEY);
const runs = new Map<string, AbortController>();

type Step = string;
type FileIn = {name: string; b64: string};

const same = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** После перезапуска сервера недописанные ответы помечаем, иначе админка будет ждать вечно. */
export async function resetAgentRuns() {
  await sql`update agent_msgs set status = 'error', text = text || ${'\n\n(Ответ прервался: сервер перезапустился. Напишите ещё раз.)'}
    where status = 'running'`;
}

async function runAgent(chatId: string, msgId: string, text: string, files: FileIn[]) {
  const ctl = new AbortController();
  runs.set(chatId, ctl);
  const [chat] = await sql<{session_id: string | null}[]>`select session_id from agent_chats where id = ${chatId}`;
  let out = '', steps: Step[] = [], dirty = false, session = chat?.session_id ?? null;
  const flush = async (status = 'running', cost: number | null = null) => {
    dirty = false;
    await sql`update agent_msgs set text = ${out}, steps = ${sql.json(steps)}, status = ${status}, cost = ${cost} where id = ${msgId}`;
  };
  const timer = setInterval(() => void (dirty && flush().catch(() => {})), 700);
  try {
    const r = await fetch(env.AGENT_URL!.replace(/\/$/, '') + '/run', {
      method: 'POST',
      headers: {authorization: 'Bearer ' + env.AGENT_KEY, 'content-type': 'application/json'},
      body: JSON.stringify({chatId, sessionId: session, text, files}),
      signal: ctl.signal,
    });
    if (r.status === 409) throw new Bad('Помощник ещё отвечает в этом разговоре.');
    if (!r.ok || !r.body) throw new Bad('Помощник сейчас недоступен, попробуйте через минуту.');
    const dec = new TextDecoder();
    let buf = '', status = 'done', cost: number | null = null;
    for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, {stream: true});
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const e = JSON.parse(line) as {type: string; id?: string; delta?: string; line?: string; result?: string; cost?: number; message?: string; session?: string};
        if (e.type === 'session' && e.id && e.id !== session) {
          session = e.id;
          await sql`update agent_chats set session_id = ${session} where id = ${chatId}`;
        } else if (e.type === 'turn' && out && !out.endsWith('\n\n')) out += '\n\n';
        else if (e.type === 'text' && e.delta) out += e.delta;
        else if (e.type === 'tool' && e.line) steps = [...steps, e.line].slice(-200);
        else if (e.type === 'done') cost = e.cost ?? null;
        else if (e.type === 'error') {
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
    await needAdmin(c);
    const rows = await sql`select id, title, created_by, updated_at from agent_chats order by updated_at desc limit 100`;
    return c.json({on: agentOn, chats: rows});
  });

  app.post('/admin/agent/chats', async (c) => {
    const a = await needAdmin(c);
    const id = randomUUID();
    await sql`insert into agent_chats (id, created_by) values (${id}, ${a.name || a.login})`;
    return c.json({id});
  });

  app.get('/admin/agent/chats/:id', async (c) => {
    await needAdmin(c);
    const id = c.req.param('id');
    const [chat] = await sql`select id, title, created_by, updated_at from agent_chats where id = ${id}`;
    if (!chat) throw new Bad('Разговор не найден.', 404);
    const msgs = await sql`select id, role, text, steps, files, status, author, created_at from agent_msgs where chat_id = ${id} order by id`;
    return c.json({chat, msgs, running: runs.has(id)});
  });

  app.post('/admin/agent/chats/:id/send', async (c) => {
    const a = await needAdmin(c);
    if (!agentOn) throw new Bad('Помощник ещё не подключён.', 503);
    const id = c.req.param('id');
    const [chat] = await sql<{title: string}[]>`select title from agent_chats where id = ${id}`;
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
    const prompt = (text || 'Посмотри файлы.') + (who ? `\n\n(пишет: ${who})` : '');
    await sql`insert into agent_msgs (chat_id, role, text, files, author) values (${id}, 'user', ${text}, ${sql.json(files.map((f) => f.name))}, ${who})`;
    const [m] = await sql<{id: string}[]>`insert into agent_msgs (chat_id, role, status) values (${id}, 'assistant', 'running') returning id`;
    if (!chat.title) await sql`update agent_chats set title = ${(text || files[0]?.name || 'Файлы').slice(0, 60)} where id = ${id}`;
    await sql`update agent_chats set updated_at = now() where id = ${id}`;
    void runAgent(id, m.id, prompt, files);
    return c.json({ok: true});
  });

  app.post('/admin/agent/chats/:id/stop', async (c) => {
    await needAdmin(c);
    runs.get(c.req.param('id'))?.abort();
    return c.json({ok: true});
  });

  app.post('/admin/agent/chats/:id/delete', async (c) => {
    await needAdmin(c);
    const id = c.req.param('id');
    if (runs.has(id)) throw new Bad('Сначала остановите ответ.', 409);
    await sql`delete from agent_chats where id = ${id}`;
    return c.json({ok: true});
  });
}
