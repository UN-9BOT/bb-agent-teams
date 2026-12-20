import type { AttemptSummary, PanelClient, PanelVersion } from '../contracts/index.js';
import { DetailField } from './detail-field.js';
const resultFields = [
  { field: 'resultMeta', label: 'Метаданные результата попытки' }, { field: 'resultSummary', label: 'Сводка результата попытки' },
  { field: 'resultEvidence', label: 'Доказательства попытки' }, { field: 'resultChecks', label: 'Проверки попытки' }, { field: 'resultFindings', label: 'Замечания попытки' },
] as const;
export function AttemptOutcome({ client, attempt, teamId, version, refresh }: { client: PanelClient; attempt: AttemptSummary; teamId: string; version: PanelVersion; refresh(): void }) {
  const base = { teamId, version, resource: 'attemptDetail' as const, attemptId: attempt.id };
  return <>
    <p className="at-attempt-help">Снимок — отправленное исполнителю задание. Результат, доказательства и проверки — данные отчёта этой попытки.</p>
    {attempt.hasSnapshot ? <DetailField client={client} request={{ ...base, field: 'snapshot' }} label="Снимок назначения" loadLabel="Загрузить снимок попытки" snapshotOwner={{ taskId: attempt.taskId, memberId: attempt.memberId }} refresh={refresh} /> : <p>Снимок назначения недоступен.</p>}
    {attempt.hasResult && resultFields.map(({ field, label }) => <DetailField key={field} client={client} request={{ ...base, field }} label={label} refresh={refresh} />)}
    {attempt.hasError && <DetailField client={client} request={{ ...base, field: 'error' }} label="Ошибка попытки" refresh={refresh} />}
  </>;
}
