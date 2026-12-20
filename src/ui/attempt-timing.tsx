import type { AttemptSummary } from '../contracts/index.js';
import { formatDuration, formatTimestamp } from './graph-model.js';
function Timestamp({ value, absent }: { value: number | null; absent: string }) {
  if (value === null || !Number.isFinite(value)) return <>{absent}</>;
  return <time dateTime={new Date(value).toISOString()}>{formatTimestamp(value)}</time>;
}
function executionInterval(attempt: AttemptSummary): string {
  const start = attempt.sentAt, finish = attempt.finishedAt;
  if (start === null || finish === null) return 'Неизвестно';
  if (!Number.isFinite(start) || !Number.isFinite(finish) || finish < start) return 'Неизвестно';
  return formatDuration(start, finish);
}
export function AttemptTiming({ attempt }: { attempt: AttemptSummary }) {
  return <><dl role="group" aria-label="Время попытки">
    <dt title="Время создания записи о попытке">Создана</dt><dd><Timestamp value={attempt.createdAt} absent="Неизвестно" /></dd>
    <dt title="Время отправки назначения исполнителю">Отправлена</dt><dd><Timestamp value={attempt.sentAt} absent="Неизвестно" /></dd>
    <dt title="Время фиксации результата или отмены в Agent Teams">Логически завершена</dt><dd><Timestamp value={attempt.finishedAt} absent="Не завершена" /></dd>
    <dt title="Интервал от отправки назначения до фиксации результата">Время выполнения</dt><dd>{executionInterval(attempt)}</dd>
  </dl><p>Логическое завершение не подтверждает конец треда или освобождение слота.</p></>;
}
