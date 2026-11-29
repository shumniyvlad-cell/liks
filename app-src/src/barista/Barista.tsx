// Экран бариста: заказы с сайта за последние 18 часов, звук на новый заказ, кнопки статуса.
// Вход — ссылка с ключом (#k=…), ключ остаётся в этом браузере. Гость видит статус, который ставит бариста.
import {useCallback, useEffect, useRef, useState} from 'react';
import {VStack} from '@astryxdesign/core/VStack';
import {HStack} from '@astryxdesign/core/HStack';
import {Heading} from '@astryxdesign/core/Heading';
import {Text} from '@astryxdesign/core/Text';
import {Button} from '@astryxdesign/core/Button';
import {Banner} from '@astryxdesign/core/Banner';
import {EmptyState} from '@astryxdesign/core/EmptyState';
import {TextInput} from '@astryxdesign/core/TextInput';
import {AlertDialog} from '@astryxdesign/core/AlertDialog';

type Status = 'new' | 'cooking' | 'ready' | 'done' | 'cancelled';
type Order = {
  id: string; no: number; created_at: string; mode: string; how: string; pay: string; paid: boolean; status: Status;
  items: string[]; details: {table?: string; plate?: string; region?: string; address?: string; flat?: string; when?: string; extras?: string; comment?: string};
  total: number; name: string; phone: string; dishes?: string[];
};

const KEY = 'liks:staff-key';
const read = () => {
  try {
    return localStorage.getItem(KEY) ?? '';
  } catch {
    return '';
  }
};
const save = (k: string) => {
  try {
    localStorage.setItem(KEY, k);
  } catch {
    // без памяти браузера ключ живёт до перезагрузки
  }
};
const MODE: Record<string, string> = {hall: 'В зале', togo: 'С собой', car: 'К машине', delivery: 'Доставка'};
const NEXT: Partial<Record<Status, {to: Status; label: string}>> = {
  new: {to: 'cooking', label: 'Принял, готовим'},
  cooking: {to: 'ready', label: 'Готово'},
  ready: {to: 'done', label: 'Выдан и оплачен'},
};
const STATUS: Record<Status, string> = {new: 'Новый', cooking: 'Готовим', ready: 'Готов, ждёт гостя', done: 'Выдан', cancelled: 'Отменён'};
const rub = (n: number) => new Intl.NumberFormat('ru-RU').format(n) + ' ₽';
const time = (s: string) => new Date(s).toLocaleTimeString('ru-RU', {hour: '2-digit', minute: '2-digit'});

/** Короткий звонок без файлов: два тона через WebAudio. Браузер разрешает звук только после нажатия. */
function ring(ctx: AudioContext | null) {
  if (!ctx) return;
  const t = ctx.currentTime;
  [880, 1320].forEach((f, i) => {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, t + i * 0.22);
    g.gain.exponentialRampToValueAtTime(0.4, t + i * 0.22 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.22 + 0.2);
    o.connect(g).connect(ctx.destination);
    o.start(t + i * 0.22);
    o.stop(t + i * 0.22 + 0.21);
  });
}

export default function Barista() {
  const [key, setKey] = useState(() => {
    const m = /[#&]k=([\w-]+)/.exec(location.hash);
    if (m) {
      save(m[1]);
      history.replaceState(null, '', location.pathname);
      return m[1];
    }
    return read();
  });
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [cancel, setCancel] = useState<Order | null>(null);
  const [sound, setSound] = useState(false);
  const [draft, setDraft] = useState('');
  const audio = useRef<AudioContext | null>(null);
  const seen = useRef<Set<string> | null>(null);

  const load = useCallback(async () => {
    if (!key) return;
    try {
      const r = await fetch('/api/staff/orders', {headers: {'x-staff-key': key}, cache: 'no-store'});
      if (r.status === 401) {
        setErr('Ключ не подошёл. Попросите у Влада новую ссылку.');
        return;
      }
      if (!r.ok) throw new Error();
      const j = (await r.json()) as {orders: Order[]};
      setErr('');
      const fresh = j.orders.filter((o) => o.status === 'new');
      if (seen.current) {
        const added = fresh.filter((o) => !seen.current!.has(o.id));
        if (added.length) {
          ring(audio.current);
          navigator.vibrate?.([200, 100, 200]);
        }
      }
      seen.current = new Set(j.orders.map((o) => o.id));
      document.title = fresh.length ? `(${fresh.length}) Новый заказ — Ликс` : 'Заказы — Ликс';
      setOrders(j.orders);
    } catch {
      setErr('Нет связи с сервером. Проверьте интернет, экран обновится сам.');
    }
  }, [key]);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [load]);

  const move = async (o: Order, to: Status) => {
    setBusy(o.id);
    try {
      const r = await fetch(`/api/staff/orders/${o.id}`, {method: 'POST', headers: {'x-staff-key': key, 'content-type': 'application/json'}, body: JSON.stringify({status: to})});
      const j = (await r.json().catch(() => ({}))) as {error?: string};
      if (!r.ok) setErr(j.error ?? 'Не получилось, нажмите ещё раз.');
      await load();
    } finally {
      setBusy(null);
    }
  };

  const enableSound = () => {
    audio.current ??= new AudioContext();
    void audio.current.resume().then(() => (ring(audio.current), setSound(true)));
  };

  if (!key)
    return (
      <main className="bar">
        <VStack gap={4}>
          <Heading level={1}>Заказы Ликса</Heading>
          <Text color="secondary">Откройте ссылку с ключом, которую прислал Влад, или вставьте ключ сюда.</Text>
          <TextInput label="Ключ бариста" value={draft} onChange={setDraft} />
          <Button label="Войти" variant="primary" onClick={() => (save(draft.trim()), setKey(draft.trim()))} isDisabled={!draft.trim()} />
        </VStack>
      </main>
    );

  const active = (orders ?? []).filter((o) => o.status !== 'done' && o.status !== 'cancelled');
  const closed = (orders ?? []).filter((o) => o.status === 'done' || o.status === 'cancelled');
  return (
    <main className="bar">
      <VStack gap={4}>
        <HStack justify="between" align="center" wrap="wrap" gap={2}>
          <Heading level={1}>Заказы с сайта</Heading>
          {!sound ? <Button label="Включить звук" variant="primary" onClick={enableSound} /> : <Text color="secondary">Звук включён</Text>}
        </HStack>
        {!sound && <Banner status="warning" title="Нажмите «Включить звук»" description="Иначе новый заказ придёт без сигнала: браузер не даёт играть звук без нажатия." />}
        {err && <Banner status="error" title={err} />}
        {orders && !active.length && <EmptyState title="Новых заказов нет" description="Экран обновляется сам каждые 5 секунд. Новый заказ появится здесь со звуком." />}
        <ul className="bar__list">
          {active.map((o) => (
            <li key={o.id} className="bar__card" data-status={o.status}>
              <HStack justify="between" align="start" gap={2}>
                <VStack gap={0}>
                  <span className="bar__no">№{o.no}</span>
                  <Text color="secondary">{time(o.created_at)} · {STATUS[o.status]}</Text>
                </VStack>
                <VStack gap={0} align="end">
                  <b className="bar__sum">{rub(o.total)}</b>
                  <Text color="secondary">{o.paid ? 'Оплачен' : 'Оплата на кассе'}</Text>
                </VStack>
              </HStack>
              <p className="bar__mode">
                {MODE[o.mode] ?? o.mode}
                {o.mode === 'hall' && o.details.table ? `, столик ${o.details.table}` : ''}
                {o.mode === 'car' && o.details.plate ? `, машина ${o.details.plate} ${o.details.region ?? ''}` : ''}
                {o.mode === 'delivery' && o.details.address ? `, ${o.details.address}${o.details.flat ? ', кв. ' + o.details.flat : ''}` : ''}
                {o.details.when && o.details.when !== 'asap' ? `, к ${o.details.when}` : ''}
              </p>
              <ul className="bar__items">{(o.dishes?.length ? o.dishes : o.items).map((x, i) => <li key={i}>{x}</li>)}</ul>
              {o.details.extras && <Text color="secondary">{o.details.extras}</Text>}
              {o.details.comment && <p className="bar__comment">«{o.details.comment}»</p>}
              <Text color="secondary">{o.name || 'Гость'}, <a href={`tel:${o.phone}`}>{o.phone}</a></Text>
              <HStack gap={2} wrap="wrap">
                {NEXT[o.status] && <Button label={NEXT[o.status]!.label} variant="primary" size="lg" isLoading={busy === o.id} onClick={() => void move(o, NEXT[o.status]!.to)} />}
                <Button label="Отменить" variant="ghost" onClick={() => setCancel(o)} isDisabled={busy === o.id} />
              </HStack>
            </li>
          ))}
        </ul>
        {closed.length > 0 && (
          <details className="bar__closed">
            <summary>Завершённые сегодня: {closed.length}</summary>
            <ul>{closed.map((o) => <li key={o.id}>№{o.no}, {time(o.created_at)}, {rub(o.total)} — {STATUS[o.status]}</li>)}</ul>
          </details>
        )}
      </VStack>
      <AlertDialog isOpen={!!cancel} onOpenChange={(v) => !v && setCancel(null)} title={`Отменить заказ №${cancel?.no}?`}
        description="Гость увидит, что заказ отменён. Баллы и подарки, которые он списал, вернутся." actionLabel="Отменить заказ" cancelLabel="Не отменять"
        onAction={() => (cancel && void move(cancel, 'cancelled'), setCancel(null))} />
    </main>
  );
}
