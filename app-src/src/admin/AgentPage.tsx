// Помощник: чат с Claude о кафе. Ответ пишется на сервере в фоне, страница опрашивает его раз в секунду.
import {useCallback, useEffect, useRef, useState} from 'react';
import {ChatComposer, ChatComposerDrawer, ChatLayout, ChatMessage, ChatMessageBubble, ChatMessageList, ChatSystemMessage} from '@astryxdesign/core/Chat';
import {VStack} from '@astryxdesign/core/VStack';
import {HStack} from '@astryxdesign/core/HStack';
import {Text} from '@astryxdesign/core/Text';
import {Button} from '@astryxdesign/core/Button';
import {Selector} from '@astryxdesign/core/Selector';
import {Skeleton} from '@astryxdesign/core/Skeleton';
import {EmptyState} from '@astryxdesign/core/EmptyState';
import {Markdown} from '@astryxdesign/core/Markdown';
import {Token} from '@astryxdesign/core/Token';
import {AlertDialog} from '@astryxdesign/core/AlertDialog';
import {useToast} from '@astryxdesign/core/Toast';
import {adm, type AdminError} from './api';

type Chat = {id: string; title: string; created_by: string; updated_at: string};
type FileRef = {name: string; kind: 'image' | 'audio' | 'file'};
type Msg = {id: string; role: 'user' | 'assistant'; text: string; steps: string[]; files: (string | FileRef)[]; status: string; author: string; created_at: string};
type Thread = {chat: Chat; msgs: Msg[]; running: boolean};
type Att = {name: string; b64: string; size: number};

const MAX_FILE = 12 * 1024 * 1024;
const toB64 = (b: Blob) =>
  new Promise<string>((ok, bad) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result).split(',')[1] ?? '');
    r.onerror = () => bad(new Error('Не получилось прочитать файл.'));
    r.readAsDataURL(b);
  });
/** Фото с телефона уменьшаем до 2000 px по длинной стороне: читать накладную хватает, а грузится в разы быстрее. */
async function prepare(f: File): Promise<Att> {
  if (f.type.startsWith('image/') && f.size > 1.5 * 1024 * 1024) {
    const bmp = await createImageBitmap(f);
    const k = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    const cv = document.createElement('canvas');
    cv.width = Math.round(bmp.width * k);
    cv.height = Math.round(bmp.height * k);
    cv.getContext('2d')!.drawImage(bmp, 0, 0, cv.width, cv.height);
    const blob = await new Promise<Blob>((ok, bad) => cv.toBlob((b) => (b ? ok(b) : bad(new Error('Не получилось сжать фото.'))), 'image/jpeg', 0.85));
    return {name: f.name.replace(/\.\w+$/, '') + '.jpg', b64: await toB64(blob), size: blob.size};
  }
  if (f.size > MAX_FILE) throw new Error(`«${f.name}» больше 12 МБ.`);
  return {name: f.name, b64: await toB64(f), size: f.size};
}
const fileUrl = (msg: string, name: string) => `${import.meta.env.BASE_URL}api/admin/agent/file/${msg}/${encodeURIComponent(name)}`;
function Files({msg, files}: {msg: string; files: (string | FileRef)[]}) {
  const refs = files.map((f) => (typeof f === 'string' ? {name: f, kind: 'file' as const, old: true} : {...f, old: false}));
  if (!refs.length) return null;
  const images = refs.filter((f) => f.kind === 'image' && !f.old);
  const audio = refs.filter((f) => f.kind === 'audio' && !f.old);
  const other = refs.filter((f) => f.kind === 'file' || f.old);
  return (
    <VStack gap={1}>
      {images.length > 0 && (
        <HStack gap={1} wrap="wrap">
          {images.map((f) => (
            <a key={f.name} href={fileUrl(msg, f.name)} target="_blank" rel="noreferrer" className="adm-att-img">
              <img src={fileUrl(msg, f.name)} alt={f.name} loading="lazy" />
            </a>
          ))}
        </HStack>
      )}
      {audio.map((f) => <audio key={f.name} className="adm-att-audio" controls preload="none" src={fileUrl(msg, f.name)} />)}
      {other.length > 0 && (
        <HStack gap={1} wrap="wrap">
          {other.map((f) =>
            f.old ? <Token key={f.name} label={f.name} /> : (
              <a key={f.name} className="adm-att-file" href={fileUrl(msg, f.name)} target="_blank" rel="noreferrer" download={f.name}>{f.name}</a>
            ),
          )}
        </HStack>
      )}
    </VStack>
  );
}

/** Сколько уже работает: «40 с», «3 мин». */
const since = (s: string) => {
  const sec = Math.max(0, Math.round((Date.now() - new Date(s).getTime()) / 1000));
  return sec < 60 ? `${sec} с` : `${Math.floor(sec / 60)} мин`;
};
const when = (s: string) => new Date(s).toLocaleString('ru-RU', {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'});

export default function AgentPage() {
  const toast = useToast();
  const [chats, setChats] = useState<Chat[] | null>(null);
  const [on, setOn] = useState(true);
  const [err, setErr] = useState('');
  const [cur, setCur] = useState<string | null>(null);
  const [t, setT] = useState<Thread | null>(null);
  const [text, setText] = useState('');
  const [atts, setAtts] = useState<Att[]>([]);
  const [sending, setSending] = useState(false);
  const [del, setDel] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const rec = useRef<MediaRecorder | null>(null);
  const [recSec, setRecSec] = useState<number | null>(null);

  const loadChats = useCallback(() => {
    setErr('');
    return adm<{on: boolean; chats: Chat[]}>('/agent/chats')
      .then((x) => {
        setOn(x.on);
        setChats(x.chats);
        setCur((c) => c ?? x.chats[0]?.id ?? null);
      })
      .catch((e: AdminError) => setErr(e.message));
  }, []);
  useEffect(() => void loadChats(), [loadChats]);

  const loadThread = useCallback((id: string) => adm<Thread>(`/agent/chats/${id}`).then(setT), []);
  useEffect(() => {
    setT(null);
    if (cur) loadThread(cur).catch((e: AdminError) => toast({body: e.message}));
  }, [cur, loadThread, toast]);

  const running = !!t && (t.running || t.msgs.some((m) => m.status === 'running'));
  useEffect(() => {
    if (!running || !cur) return;
    const h = setInterval(() => void loadThread(cur).catch(() => {}), 1000);
    return () => clearInterval(h);
  }, [running, cur, loadThread]);

  const newChat = () =>
    adm<{id: string}>('/agent/chats', {body: {}})
      .then((x) => (setCur(x.id), loadChats()))
      .catch((e: AdminError) => toast({body: e.message}));

  const attach = async (list: FileList | null) => {
    if (!list) return;
    try {
      const add = await Promise.all([...list].slice(0, 10).map(prepare));
      setAtts((a) => [...a, ...add].slice(0, 10));
    } catch (e) {
      toast({body: (e as Error).message});
    }
    if (fileRef.current) fileRef.current.value = '';
  };

  const send = async (value: string, extra: Att[] = []) => {
    const body = value.trim();
    const all = [...atts, ...extra];
    if (!body && !all.length) return;
    let id = cur;
    setSending(true);
    try {
      if (!id) {
        id = (await adm<{id: string}>('/agent/chats', {body: {}})).id;
        setCur(id);
      }
      await adm(`/agent/chats/${id}/send`, {body: {text: body, files: all.map(({name, b64}) => ({name, b64}))}});
      setText('');
      setAtts([]);
      await loadThread(id);
      void loadChats();
    } catch (e) {
      toast({body: (e as AdminError).message});
    } finally {
      setSending(false);
    }
  };
  /** Голосовое: запись с микрофона, по второму нажатию — сразу отправка вместе с набранным текстом. */
  const voice = async () => {
    if (rec.current) return rec.current.stop();
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({audio: true});
    } catch {
      return toast({body: 'Нет доступа к микрофону. Разрешите его в настройках браузера.'});
    }
    const type = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'].find((t) => MediaRecorder.isTypeSupported(t)) ?? '';
    const r = new MediaRecorder(stream, type ? {mimeType: type} : undefined);
    const parts: Blob[] = [];
    const started = Date.now();
    const tick = setInterval(() => setRecSec(Math.round((Date.now() - started) / 1000)), 500);
    r.ondataavailable = (e) => void (e.data.size && parts.push(e.data));
    r.onstop = async () => {
      clearInterval(tick);
      stream.getTracks().forEach((tr) => tr.stop());
      rec.current = null;
      setRecSec(null);
      const blob = new Blob(parts, {type: r.mimeType});
      if (Date.now() - started < 800 || !blob.size) return;
      const ext = r.mimeType.includes('mp4') ? 'm4a' : 'webm';
      void send(text, [{name: `Голосовое.${ext}`, b64: await toB64(blob), size: blob.size}]);
    };
    rec.current = r;
    setRecSec(0);
    r.start();
  };

  // Фото и файлы можно вставить из буфера или перетащить в окно.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (e.clipboardData?.files.length) {
        e.preventDefault();
        void attach(e.clipboardData.files);
      }
    };
    const onDrop = (e: DragEvent) => {
      if (e.dataTransfer?.files.length) {
        e.preventDefault();
        void attach(e.dataTransfer.files);
      }
    };
    const onOver = (e: DragEvent) => e.preventDefault();
    window.addEventListener('paste', onPaste);
    window.addEventListener('drop', onDrop);
    window.addEventListener('dragover', onOver);
    return () => {
      window.removeEventListener('paste', onPaste);
      window.removeEventListener('drop', onDrop);
      window.removeEventListener('dragover', onOver);
    };
  });

  const stop = () => cur && adm(`/agent/chats/${cur}/stop`, {body: {}}).catch(() => {});
  const remove = () => {
    if (!cur) return;
    adm(`/agent/chats/${cur}/delete`, {body: {}})
      .then(() => (setDel(false), setCur(null), setT(null), loadChats()))
      .catch((e: AdminError) => toast({body: e.message}));
  };

  if (err) return <EmptyState title="Помощник не загрузился" description={err} actions={<Button label="Повторить" variant="primary" onClick={() => void loadChats()} />} />;
  if (!chats) return <VStack gap={2}>{[0, 1].map((i) => <Skeleton key={i} height={120} index={i} />)}</VStack>;
  if (!on) return <EmptyState title="Помощник ещё не подключён" description="Влад включает его на сервере. Как только включит, здесь можно будет писать." />;

  const options = chats.map((c) => ({value: c.id, label: `${c.title || 'Новый разговор'} · ${when(c.updated_at)}`}));
  const curChat = chats.find((c) => c.id === cur);
  return (
    <section className="adm-agent">
      <nav className="adm-agent__list" aria-label="Разговоры">
        <Button label="Новый разговор" variant="primary" onClick={newChat} />
        <ul>
          {chats.map((c) => (
            <li key={c.id}>
              <button type="button" className="adm-agent__chat" aria-current={c.id === cur ? 'true' : undefined} onClick={() => setCur(c.id)}>
                <span>{c.title || 'Новый разговор'}</span>
                <small>{when(c.updated_at)}</small>
              </button>
            </li>
          ))}
        </ul>
        {!chats.length && <Text color="secondary">Разговоров пока нет.</Text>}
      </nav>
      <VStack gap={3}>
      <HStack gap={2} wrap="wrap" align="end">
        <span className="adm-agent__picker">
          {chats.length > 0 && <Selector label="Разговор" isLabelHidden options={options} value={cur ?? ''} onChange={(v) => setCur(v)} />}
        </span>
        <span className="adm-agent__new"><Button label="Новый разговор" variant="secondary" onClick={newChat} /></span>
        <span className="adm-agent__title">{curChat ? curChat.title || 'Новый разговор' : 'Новый разговор'}</span>
        {cur && <Button label="Удалить" variant="ghost" onClick={() => setDel(true)} isDisabled={running} />}
      </HStack>

      <input ref={fileRef} type="file" multiple hidden accept="image/*,audio/*,.pdf,.xlsx,.xls,.csv,.docx,.txt" onChange={(e) => void attach(e.target.files)} />
      <ChatLayout
        composer={
          <ChatComposer
            value={text}
            onChange={setText}
            onSubmit={(v) => void send(v)}
            onStop={stop}
            isStopShown={running}
            isDisabled={sending}
            placeholder={recSec !== null ? 'Идёт запись голосового…' : 'Напишите, наговорите или пришлите фото и файлы'}
            headerActions={
              <HStack gap={1}>
                <Button label="Файл или фото" size="sm" variant="ghost" onClick={() => fileRef.current?.click()} isDisabled={recSec !== null} />
                <Button
                  label={recSec !== null ? `Отправить голосовое · ${Math.floor(recSec / 60)}:${String(recSec % 60).padStart(2, '0')}` : 'Голосом'}
                  size="sm" variant={recSec !== null ? 'primary' : 'ghost'} onClick={() => void voice()} isDisabled={sending || running} />
              </HStack>
            }
            drawer={
              atts.length ? (
                <ChatComposerDrawer count={atts.length}>
                  {atts.map((a, i) => (
                    <Token key={i} label={a.name} onRemove={() => setAtts((x) => x.filter((_, j) => j !== i))} />
                  ))}
                </ChatComposerDrawer>
              ) : undefined
            }
          />
        }
        emptyState={
          <EmptyState
            title="С чего начнём?"
            description="Пишите, наговаривайте голосом, присылайте фото накладных и таблицы. Например: «придумай акцию на тихие часы с 15 до 17», «внеси накладную с фото», «сделай Excel с остатками»."
          />
        }>
        {t && t.msgs.length > 0 ? (
          <ChatMessageList isStreaming={running}>
            {t.msgs.map((m) =>
              m.role === 'user' ? (
                <ChatMessage key={m.id} sender="user">
                  <Files msg={m.id} files={m.files} />
                  {m.text && <ChatMessageBubble><span className="adm-pre">{m.text}</span></ChatMessageBubble>}
                </ChatMessage>
              ) : (
                <ChatMessage key={m.id} sender="assistant">
                  {(m.steps.length > 0 || m.status === 'running') && (
                    <ChatSystemMessage>
                      {m.status === 'running'
                        ? `Работает ${since(m.created_at)}${m.steps.length ? ': ' + m.steps[m.steps.length - 1] : ''}`
                        : `Шагов: ${m.steps.length}`}
                    </ChatSystemMessage>
                  )}
                  <ChatMessageBubble variant="ghost">
                    {m.text ? (
                      <Markdown density="compact" isStreaming={m.status === 'running'}>{m.text}</Markdown>
                    ) : (
                      <Text color="secondary">{m.status === 'running' ? `Думает, ${since(m.created_at)}…` : 'Без ответа.'}</Text>
                    )}
                  </ChatMessageBubble>
                  <Files msg={m.id} files={m.files} />
                  {m.status !== 'running' && m.text && (
                    <HStack gap={1}>
                      <Button label="Скопировать" size="sm" variant="ghost" onClick={() => void navigator.clipboard?.writeText(m.text).then(() => toast({body: 'Скопировано'}))} />
                    </HStack>
                  )}
                </ChatMessage>
              ),
            )}
          </ChatMessageList>
        ) : null}
      </ChatLayout>

      <AlertDialog isOpen={del} onOpenChange={setDel} title="Удалить разговор?"
        description="Переписка удалится из админки. То, что помощник уже внёс в кассу, останется."
        actionLabel="Удалить" cancelLabel="Отмена" onAction={remove} />
      </VStack>
    </section>
  );
}
