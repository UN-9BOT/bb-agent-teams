import type { PanelClient, PanelVersion, TaskDetailField, TaskSummary } from '../contracts/index.js';
import { DetailField } from './detail-field.js';
import { StatusBadge, taskStatusTone } from './workflow-presentation.js';
const resultFields: { field: TaskDetailField; label: string }[] = [
  { field: 'resultSummary', label: 'Сводка результата задачи' }, { field: 'resultArtifact', label: 'Артефакт результата задачи' },
  { field: 'resultEvidence', label: 'Доказательства задачи' }, { field: 'resultChecks', label: 'Проверки задачи' }, { field: 'resultFindings', label: 'Замечания задачи' },
];
const waitFields: { field: TaskDetailField; label: string }[] = [
  { field: 'waitReasonMessage', label: 'Полная причина ожидания' }, { field: 'waitReasonRelatedIds', label: 'Связанные ID ожидания' },
];
type TaskOutcomeProps = { client: PanelClient; task: TaskSummary; teamId: string; version: PanelVersion; refresh(): void };

function TaskFields({ client, task, teamId, version, refresh, fields }: TaskOutcomeProps & { fields: typeof resultFields }) {
  return <section>
    {fields.map(({ field, label }) => <DetailField key={field} client={client}
      request={{ teamId, version, resource: 'taskDetail', taskId: task.id, field }} label={label} refresh={refresh} autoLoad />)}
  </section>;
}

export function TaskOutcome(props: TaskOutcomeProps) {
  const { task } = props;
  return <>
    {task.resultOutcome !== null && <>
      <p>Исход задачи: <StatusBadge tone={taskStatusTone(task.resultOutcome)} label={{ succeeded: 'Успешно', failed: 'Ошибка', blocked: 'Заблокировано' }[task.resultOutcome]} />{task.reviewVerdict && <> · Вердикт: {task.reviewVerdict}</>}</p>
      <TaskFields {...props} fields={resultFields} />
    </>}
    {task.waitReasonCode !== null && <TaskFields {...props} fields={waitFields} />}
  </>;
}
