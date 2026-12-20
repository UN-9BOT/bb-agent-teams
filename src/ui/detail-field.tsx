import { useEffect, useRef, useState } from 'react';
import type { Artifact, Check, PanelClient, TaskResult } from '../contracts/index.js';
import { safeHttpsHref } from './graph-model.js';
import { emptyPage, textChunk, useDetailRead, type DetailRequest, type Item, type SnapshotOwner } from './detail-read.js';
export type { DetailRequest } from './detail-read.js';
export function EvidenceText({ value }: { value: string }) {
  const href = safeHttpsHref(value);
  return href ? <a href={href} target="_blank" rel="noopener noreferrer">{value}</a> : <span>{value}</span>;
}
function ArtifactValue({ value }: { value: Artifact | null | undefined }) {
  return value ? <p>{value.kind} · <EvidenceText value={value.value} /> · {value.resource}{value.path ? ' · ' + value.path : ''}</p> : <p>Артефакт не указан.</p>;
}
function CodeDialog({ value, label, evidence, onClose }: { value: string; label: string; evidence: boolean; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!dialog.current) return;
    if (typeof dialog.current.showModal === 'function') dialog.current.showModal();
    else dialog.current.setAttribute('open', '');
  }, []);
  const close = () => { dialog.current?.close?.(); onClose(); };
  return <dialog ref={dialog} className="at-code-dialog" aria-label={label}
    onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}
    onCancel={event => { event.preventDefault(); close(); }}>
    <header><strong>{label}</strong><button type="button" aria-label="Закрыть" onClick={close} autoFocus>×</button></header>
    <pre><code>{evidence ? <EvidenceText value={value} /> : value}</code></pre>
  </dialog>;
}
function CodePreview({ value, label, evidence = false }: { value: string; label: string; evidence?: boolean }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => { setOpen(false); trigger.current?.focus(); };
  return <>
    <pre className="at-code-block"><code>{evidence ? <EvidenceText value={value} /> : value}</code></pre>
    <button ref={trigger} type="button" onClick={() => setOpen(true)}>Развернуть {evidence ? 'доказательство' : 'команду проверки'}</button>
    {open && <CodeDialog value={value} label={label} evidence={evidence} onClose={close} />}
  </>;
}
function CheckValue({ value }: { value: Check }) {
  return <li className="at-check"><CodePreview value={value.command} label="Команда проверки" />
    <span> · {value.status}</span>{value.detail && <p className="at-safe-text">{value.detail}</p>}
  </li>;
}
function ResultMeta({ value }: { value: Pick<TaskResult, 'outcome' | 'verdict' | 'artifact'> }) { return <div><p>Исход попытки: {value.outcome}; вердикт: {value.verdict ?? 'не указан'}</p><ArtifactValue value={value.artifact} /></div>; }
function DetailValue({ item }: { item: Item }) {
  switch (item.field) {
    case 'resultEvidence': return <li title={item.value.startsWith('stdout:') ? 'stdout — текст, который команда вывела в стандартный поток вывода.' : 'Сведения или ссылка, приложенные исполнителем к отчёту.'}><CodePreview value={item.value} label="Доказательство" evidence /></li>;
    case 'resultChecks': return <CheckValue value={item.value} />;
    case 'resultFindings': return <li>{item.value.severity} · {item.value.location} · {item.value.reason} · {item.value.expectedCheck}</li>;
    case 'waitReasonRelatedIds': return <li>{item.value}</li>;
    case 'resultArtifact': return <ArtifactValue value={item.value} />;
    case 'resultMeta': return <ResultMeta value={item.value} />;
    default: return null;
  }
}
function DetailValues({ items }: { items: Item[] }) {
  const text = items.flatMap(textChunk);
  const snapshot = items.find(item => item.field === 'snapshot');
  if (text.length) return <div>{snapshot?.field === 'snapshot' && <p>Роль в назначении: {snapshot.value.member.role}</p>}<p className="at-safe-text">{text.map(item => item.text).join('')}</p></div>;
  const values = items.map((item, index) => <DetailValue key={index} item={item} />);
  return items.some(item => 'index' in item) ? <ul>{values}</ul> : <div>{values}</div>;
}
type Read = ReturnType<typeof useDetailRead>;
function FieldStatus({ loading, error, stale, label }: { loading: boolean; error: string | null; stale: boolean; label: string }) {
  return <>{loading && <p role="status">Загрузка: {label}</p>}{error && <p role="alert">{error}</p>}{stale && <p role="status">Данные предыдущей версии; перезагрузите поле.</p>}</>;
}
function FieldProgress({ page }: { page: Read['page'] }) {
  const last = page.items.flatMap(textChunk).at(-1);
  return <p>Показано {last ? last.offsetBytes + new TextEncoder().encode(last.text).length : page.items.length} / {last ? last.totalBytes : page.total}{last ? ' байт' : ''}{page.cursor ? ' · данные неполные' : ''}</p>;
}
function FieldContent({ page, stale, label, loading, load }: { page: Read['page']; stale: boolean; label: string; loading: boolean; load: Read['load'] }) {
  return <>{page.loaded && <><FieldProgress page={page} /><DetailValues items={page.items} />{page.items.length === 0 && <p>Нет данных.</p>}</>}{!stale && page.cursor && <button type="button" disabled={loading} onClick={() => void load(page.cursor ?? undefined)}>Загрузить ещё: {label}</button>}</>;
}
function emptyGroupField(page: Read['page']) {
  return page.loaded && page.cursor === null && page.items.every(item => item.field === 'resultArtifact' && item.value === null);
}
function fieldState(read: Read) {
  const visible = read.page.owner === read.owner ? read.page : emptyPage();
  const stale = visible.loaded && visible.binding !== read.binding;
  const loading = read.pending === read.binding, error = read.failure?.binding === read.binding ? read.failure.message : null;
  const interrupted = read.pending !== null && !loading;
  return { visible, stale, loading, error, interrupted };
}
export function DetailField({ client, request, label, refresh, loadLabel, snapshotOwner, autoLoad = false }: { client: PanelClient; request: DetailRequest; label: string; refresh(): void; loadLabel?: string; snapshotOwner?: SnapshotOwner; autoLoad?: boolean }) {
  const read = useDetailRead(client, request, refresh, snapshotOwner, autoLoad);
  const { visible, stale, loading, error, interrupted } = fieldState(read);
  const showLoad = !autoLoad || stale || interrupted || error !== null;
  if (!showLoad && emptyGroupField(visible)) return null;
  return <section aria-label={label}><h5 title={request.field === 'resultEvidence' ? 'Сведения, которые исполнитель приложил к результату: вывод, ссылки или пути к материалам.' : undefined}>{label}</h5>
    {showLoad && <button type="button" disabled={loading} onClick={() => void read.load()}>{loadLabel ?? 'Загрузить: ' + label}</button>}
    <FieldStatus loading={loading} error={error} stale={stale} label={label} />
    <FieldContent page={visible} stale={stale} label={label} loading={loading} load={read.load} />
  </section>;
}
