import { useState } from 'react';
import { isDecisionOptionSelected } from '../domain/decision-answer-policy.js';
import type { Artifact, CommandInputs, CommandName, Dependency, Member, MemberDraft, MemberProfile, MemberSummary, Outbox, OutboxSummary, PanelClient, PanelPageResult, PanelTextChunk, Task, TaskPatch, TaskSummary } from '../contracts/index.js';
import type { PanelSnapshotView } from './state/index.js';
import { errorCodeOf } from './state/types.js';
import { usePanelInspectorReads } from './Inspector.js';
import { canLoadVersionedCursor, readVersionedPanelPage } from './panel-page-reader.js';
import type { PanelSelection } from './TaskGraph.js';

export type CommandError = { code: string; message: string; details?: unknown };
export type CommandResult = { ok: true; value: unknown } | { ok: false; error: CommandError };
export type ExecuteCommand = <K extends CommandName>(type: K, input: CommandInputs[K]) => Promise<CommandResult>;
export type ConfirmAction = (message: string, action: () => void) => void;

function isConflict(result: CommandResult) {
  return !result.ok && result.error.code === 'conflict';
}

const OUTBOX_STATUS_LABELS: Record<Outbox['status'], string> = {
  pending: 'Ожидает отправки', sending: 'Отправляется', delivered: 'Доставлено',
  delivery_unknown: 'Результат доставки неизвестен', cancelled: 'Отменено',
};

function newRequestKey() {
  return globalThis.crypto?.randomUUID?.() ?? 'ui-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
}

function mutation(snapshot: PanelSnapshotView, expectedPlanVersion = snapshot.version.planVersion) {
  return { requestKey: newRequestKey(), expectedPlanVersion, teamId: snapshot.team.id };
}

function planVersionCandidate(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  return (value as { planVersion?: unknown }).planVersion;
}

function safePlanVersion(value: unknown): number | undefined {
  if (typeof value !== 'number') return undefined;
  return Number.isSafeInteger(value) ? value : undefined;
}

function planVersionFromValue(value: unknown): number | undefined {
  return safePlanVersion(planVersionCandidate(value));
}

function draftMember(member?: MemberProfile, environmentId = ''): MemberDraft {
  if (!member) return { name: '', role: '', instructions: '', provider: '', model: '', reasoning: 'medium', environmentId, permissionMode: 'write' };
  return { name: member.name, role: member.role, instructions: member.instructions, provider: member.provider, model: member.model, reasoning: member.reasoning, environmentId: member.environmentId, permissionMode: member.permissionMode };
}

function splitList(value: string) {
  return value.split(/[\n,]/).map(item => item.trim()).filter(Boolean);
}

function parseArtifacts(value: string): Artifact[] {
  return value.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
    const parts = line.split('|').map(part => part.trim());
    const [kind, artifactValue, resource, path] = parts;
    if ((parts.length !== 3 && parts.length !== 4) || (kind !== 'sha' && kind !== 'immutable') || !artifactValue || !resource) {
      throw new Error('Артефакт задаётся как sha|значение|ресурс[|путь] или immutable|значение|ресурс[|путь]; лишние сегменты запрещены. Три поля — legacy без пути и неполное доказательство.');
    }
    return { kind, value: artifactValue, resource, ...(parts.length === 4 ? { path } : {}) };
  });
}

function FormError({ error }: { error: CommandError | string | null }) {
  if (!error) return null;
  const message = typeof error === 'string' ? error : error.message;
  const details = typeof error === 'string' ? null : error.details;
  return <div className="at-error" role="alert"><p>{message}</p>{details !== undefined && <pre>{JSON.stringify(details, null, 2)}</pre>}</div>;
}

function MemberUpdateForm({ snapshot, member, draft, edit, basePlanVersion, resetDraft, onSaved, canManage, busy, execute, profileStale }: { snapshot: PanelSnapshotView; member: MemberProfile; draft: MemberDraft; edit<K extends keyof MemberDraft>(field: K, value: MemberDraft[K]): void; basePlanVersion: number; resetDraft(): void; onSaved(value: unknown): void; canManage: boolean; busy: boolean; execute: ExecuteCommand; profileStale: boolean }) {
  const [key, setKey] = useState(newRequestKey);
  const [error, setError] = useState<CommandError | string | null>(null);
  const change = <K extends keyof MemberDraft>(field: K, value: MemberDraft[K]) => { edit(field, value); setKey(newRequestKey()); setError(null); };
  const save = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const result = await execute('member.update', { ...mutation(snapshot, basePlanVersion), requestKey: key, memberId: member.id, patch: draft });
    if (result.ok) { onSaved(result.value); setError(null); } else { setError(result.error); if (isConflict(result)) setKey(newRequestKey()); }
  };
  return <form aria-label="Изменить участника" onSubmit={event => void save(event)}>
    <div className="at-form-grid">
      <label>Имя<input required value={draft.name} onChange={event => change('name', event.target.value)} /></label>
      <label>Роль<input required value={draft.role} onChange={event => change('role', event.target.value)} /></label>
      <label>Инструкции<textarea required value={draft.instructions} onChange={event => change('instructions', event.target.value)} /></label>
      <label>Провайдер<input required value={draft.provider} onChange={event => change('provider', event.target.value)} /></label>
      <label>Модель<input required value={draft.model} onChange={event => change('model', event.target.value)} /></label>
      <label>Reasoning<input required value={draft.reasoning} onChange={event => change('reasoning', event.target.value)} /></label>
      <label>Окружение<input required value={draft.environmentId} onChange={event => change('environmentId', event.target.value)} /></label>
      <label>Права<select value={draft.permissionMode} onChange={event => change('permissionMode', event.target.value as MemberDraft['permissionMode'])}><option value="read">Только чтение</option><option value="write">Запись</option></select></label>
    </div>
    {snapshot.version.planVersion !== basePlanVersion && <p role="status">Черновик основан на версии {basePlanVersion}, а сервер показывает версию {snapshot.version.planVersion}. Перезагрузите данные перед повтором.</p>}
    {profileStale && <p role="status">Профиль основан на предыдущей версии; перезагрузите его, чтобы пересобрать черновик.</p>}
    <FormError error={error} /><button type="submit" disabled={!canManage || busy}>Сохранить участника</button>
    <button type="button" disabled={busy} onClick={resetDraft}>Перезагрузить данные</button>
  </form>;
}

function MemberSessionAction({ snapshot, member, draft, basePlanVersion, onSaved, canManage, busy, execute, confirm, profileStale }: { snapshot: PanelSnapshotView; member: MemberProfile; draft: MemberDraft; basePlanVersion: number; onSaved(value: unknown): void; canManage: boolean; busy: boolean; execute: ExecuteCommand; confirm: ConfirmAction; profileStale: boolean }) {
  const [key, setKey] = useState(newRequestKey);
  const [error, setError] = useState<CommandError | string | null>(null);
  const replace = () => confirm('Создать новый постоянный тред для ' + member.name + '? История старого треда останется доступна.', () => {
    void (async () => {
      const result = await execute('member.replaceSession', { ...mutation(snapshot, basePlanVersion), requestKey: key, memberId: member.id, confirmed: true, patch: draft });
      if (result.ok) { onSaved(result.value); setKey(newRequestKey()); setError(null); } else { setError(result.error); if (isConflict(result)) setKey(newRequestKey()); }
    })();
  });
  return <div><button type="button" disabled={!canManage || busy} onClick={replace}>Заменить тред</button><FormError error={error} /></div>;
}

function MemberRetirement({ snapshot, member, canManage, busy, execute, confirm }: { snapshot: PanelSnapshotView; member: MemberProfile; canManage: boolean; busy: boolean; execute: ExecuteCommand; confirm: ConfirmAction }) {
  const [replacementMemberId, setReplacementMemberId] = useState('');
  const [key, setKey] = useState(newRequestKey);
  const [error, setError] = useState<CommandError | string | null>(null);
  const retire = () => confirm('Вывести ' + member.name + ' из состава? История и попытки сохранятся.', () => {
    void (async () => {
      const result = await execute('member.retire', { requestKey: key, expectedPlanVersion: snapshot.version.planVersion, teamId: snapshot.team.id, memberId: member.id, ...(replacementMemberId ? { replacementMemberId } : {}) });
      if (result.ok) { setKey(newRequestKey()); setError(null); } else { setError(result.error); if (isConflict(result)) setKey(newRequestKey()); }
    })();
  });
  return <div><label>Переназначить задачи на<select value={replacementMemberId} onChange={event => { setReplacementMemberId(event.target.value); setKey(newRequestKey()); }}><option value="">Не переназначать</option>{snapshot.members.filter(value => value.id !== member.id && value.status !== 'retired').map(value => <option key={value.id} value={value.id}>{value.name}</option>)}</select></label>
    <button type="button" className="at-danger" disabled={!canManage || busy} onClick={retire}>Вывести из состава</button><FormError error={error} />
  </div>;
}

function MemberEditorForm({ snapshot, member, canManage, busy, execute, confirm, profileStale, reloadProfile }: { snapshot: PanelSnapshotView; member: MemberProfile; canManage: boolean; busy: boolean; execute: ExecuteCommand; confirm: ConfirmAction; profileStale: boolean; reloadProfile(): Promise<void> }) {
  const [draft, setDraft] = useState(() => draftMember(member));
  const [basePlanVersion, setBasePlanVersion] = useState(snapshot.version.planVersion);
  const edit = <K extends keyof MemberDraft>(field: K, value: MemberDraft[K]) => setDraft(current => ({ ...current, [field]: value }));
  const resetDraft = () => { void reloadProfile(); };
  const acceptSavedVersion = (value: unknown) => { const version = planVersionFromValue(value); if (version !== undefined) setBasePlanVersion(version); };
  if (member.status === 'retired') return <section aria-label="Настройки участника"><h4>Настройки участника</h4><p>Участник выведен из состава; история и треды сохранены.</p></section>;
  return <section aria-label="Настройки участника"><h4>Настройки участника</h4>
    <MemberUpdateForm key={'update:' + basePlanVersion} snapshot={snapshot} member={member} draft={draft} edit={edit} basePlanVersion={basePlanVersion} resetDraft={resetDraft} onSaved={acceptSavedVersion} canManage={canManage} busy={busy} execute={execute} profileStale={profileStale} />
    <MemberSessionAction key={'session:' + basePlanVersion} snapshot={snapshot} member={member} draft={draft} basePlanVersion={basePlanVersion} onSaved={acceptSavedVersion} canManage={canManage} busy={busy} execute={execute} confirm={confirm} profileStale={profileStale} />
    <MemberRetirement snapshot={snapshot} member={member} canManage={canManage} busy={busy} execute={execute} confirm={confirm} />
  </section>;
}

type MemberEditorRead = NonNullable<ReturnType<typeof usePanelInspectorReads>>['member'];

function MemberProfileStatus({ current }: { current: MemberEditorRead | undefined }) {
  if (!current) return <p role="status">Профиль участника ещё не загружен.</p>;
  return current.profileError ? <p role="alert">{current.profileError}</p> : null;
}

function MemberProfileLoadButton({ current, reloadProfile }: { current: MemberEditorRead | undefined; reloadProfile(): Promise<void> }) {
  return <button type="button" disabled={!current || current.profileLoading} onClick={() => void reloadProfile()}>{current?.profileLoading ? 'Загружаем профиль…' : 'Загрузить профиль для редактирования'}</button>;
}

function MemberProfileLoader({ current, reloadProfile }: { current: MemberEditorRead | undefined; reloadProfile(): Promise<void> }) {
  return <section aria-label="Настройки участника"><h4>Настройки участника</h4>
    <MemberProfileStatus current={current} />
    <MemberProfileLoadButton current={current} reloadProfile={reloadProfile} />
  </section>;
}

function MemberEditor({ snapshot, member, canManage, busy, execute, confirm }: { snapshot: PanelSnapshotView; member: MemberSummary; canManage: boolean; busy: boolean; execute: ExecuteCommand; confirm: ConfirmAction }) {
  const reads = usePanelInspectorReads()?.member;
  const current = reads?.summary.id === member.id ? reads : undefined;
  const [profileRevision, setProfileRevision] = useState(0);
  const reloadProfile = async () => {
    if (!current) return;
    await current.loadProfile();
    setProfileRevision(value => value + 1);
  };
  if (!current?.profile) return <MemberProfileLoader current={current} reloadProfile={reloadProfile} />;
  return <MemberEditorForm key={snapshot.team.id + ':' + member.id + ':' + profileRevision} snapshot={snapshot} member={current.profile} canManage={canManage} busy={busy} execute={execute} confirm={confirm} profileStale={current.profileStale} reloadProfile={reloadProfile} />;
}

function parseTaskDependencies(value: string): Dependency[] {
  return splitList(value).map(token => token.startsWith('gate:') ? { kind: 'gate', id: token.slice(5) } : { kind: 'task', id: token });
}

type TaskEditValues = { name: string; description: string; acceptance: string; memberId: string; priority: string; dependencies: string; resource: string; artifacts: string };
type TaskEditBaseline = { task: TaskSummary; description: string; acceptance: string[]; dependencies: Dependency[]; inputArtifacts: Artifact[]; writeResource: string | null };
type TaskEditCompleteness = { description: boolean; acceptance: boolean; dependencies: boolean; artifacts: boolean };

function sameItems<T>(left: T[], right: T[], same: (a: T, b: T) => boolean) {
  return left.length === right.length && left.every((value, index) => same(value, right[index]!));
}

function sameDependency(left: Dependency, right: Dependency) {
  return left.kind === right.kind && left.id === right.id;
}

function sameArtifact(left: Artifact, right: Artifact) {
  return left.kind === right.kind && left.value === right.value && left.resource === right.resource && left.path === right.path;
}

const TASK_PRIORITY_RANGE = { min: -100_000, max: 100_000 } as const;

function parseTaskPriority(value: string) {
  const priority = Number(value);
  if (value.trim() === '' || !Number.isInteger(priority) || priority < TASK_PRIORITY_RANGE.min || priority > TASK_PRIORITY_RANGE.max) {
    throw new Error('Приоритет должен быть целым числом от ' + TASK_PRIORITY_RANGE.min + ' до ' + TASK_PRIORITY_RANGE.max + '.');
  }
  return priority;
}

function taskIdentityChanges(baseline: TaskEditBaseline, values: TaskEditValues): Omit<TaskPatch, 'taskId' | 'inputArtifacts' | 'dependencies' | 'writeResource'> {
  const task = baseline.task;
  const patch: Omit<TaskPatch, 'taskId' | 'inputArtifacts' | 'dependencies' | 'writeResource'> = {};
  const name = values.name.trim();
  const acceptance = splitList(values.acceptance);
  const memberId = values.memberId || null;
  const priority = parseTaskPriority(values.priority);
  if (name !== task.name) patch.name = name;
  if (values.description !== baseline.description) patch.description = values.description;
  if (!sameItems(acceptance, baseline.acceptance, (left, right) => left === right)) patch.acceptance = acceptance;
  if (memberId !== task.memberId) patch.memberId = memberId;
  if (priority !== task.priority) patch.priority = priority;
  return patch;
}

function taskStructureChanges(baseline: TaskEditBaseline, values: TaskEditValues): Pick<TaskPatch, 'dependencies' | 'writeResource'> {
  const patch: Pick<TaskPatch, 'dependencies' | 'writeResource'> = {};
  const dependencies = parseTaskDependencies(values.dependencies);
  const writeResource = values.resource === '' ? null : values.resource;
  if (!sameItems(dependencies, baseline.dependencies, sameDependency)) patch.dependencies = dependencies;
  if (writeResource !== baseline.writeResource) patch.writeResource = writeResource;
  return patch;
}

function taskFieldChanges(baseline: TaskEditBaseline, values: TaskEditValues): Omit<TaskPatch, 'taskId' | 'inputArtifacts'> {
  return { ...taskIdentityChanges(baseline, values), ...taskStructureChanges(baseline, values) };
}

function taskArtifactChanges(baseline: TaskEditBaseline, values: TaskEditValues, controlledReview: boolean): Pick<TaskPatch, 'inputArtifacts'> | {} {
  if (controlledReview) return {};
  const inputArtifacts = parseArtifacts(values.artifacts);
  return sameItems(inputArtifacts, baseline.inputArtifacts, sameArtifact) ? {} : { inputArtifacts };
}

function taskChanges(baseline: TaskEditBaseline, values: TaskEditValues, controlledReview: boolean): TaskPatch {
  return { taskId: baseline.task.id, ...taskFieldChanges(baseline, values), ...taskArtifactChanges(baseline, values, controlledReview) };
}

function TaskEditFields({ values, members, controlledReview = false, complete, change }: {
  values: TaskEditValues; members: MemberSummary[]; controlledReview?: boolean; complete: TaskEditCompleteness;
  change<K extends keyof TaskEditValues>(field: K, value: TaskEditValues[K]): void;
}) {
  return <div className="at-form-grid">
    <label>Название<input required value={values.name} onChange={event => change('name', event.target.value)} /></label>
    <label>Описание<textarea disabled={!complete.description} value={values.description} onChange={event => change('description', event.target.value)} /></label>
    {!complete.description && <p role="status">Загрузите все страницы описания перед его изменением.</p>}
    <label>Критерии приёмки<textarea disabled={!complete.acceptance} value={values.acceptance} onChange={event => change('acceptance', event.target.value)} /></label>
    {!complete.acceptance && <p role="status">Загрузите все страницы критериев перед их изменением.</p>}
    <label>Участник<select value={values.memberId} onChange={event => change('memberId', event.target.value)}><option value="">Не назначен</option>{members.map(value => <option key={value.id} value={value.id}>{value.name} · {value.role}</option>)}</select></label>
    <label>Приоритет<input type="number" min={TASK_PRIORITY_RANGE.min} max={TASK_PRIORITY_RANGE.max} step="1" value={values.priority} onChange={event => change('priority', event.target.value)} /></label>
    <label>Зависимости (ID или gate:ID)<input disabled={!complete.dependencies} value={values.dependencies} onChange={event => change('dependencies', event.target.value)} /></label>
    {!complete.dependencies && <p role="status">Загрузите все страницы зависимостей перед их изменением.</p>}
    <label>Ресурс записи<input aria-label="Ресурс записи" value={values.resource} onChange={event => change('resource', event.target.value)} /></label>
    <label>Артефакты (kind|value|resource|path)<textarea disabled={controlledReview || !complete.artifacts} value={values.artifacts} onChange={event => change('artifacts', event.target.value)} /></label>
    {!complete.artifacts && <p role="status">Загрузите все страницы артефактов перед изменением списка.</p>}
    <p>Три поля — legacy без пути и неполное доказательство для подтверждаемого ревью.</p>
    {controlledReview && <p>Входные данные ревью задаются подтверждённым отчётом и здесь не редактируются.</p>}
  </div>;
}

function serializeArtifact(artifact: Artifact) {
  const fields = [artifact.kind, artifact.value, artifact.resource];
  if (artifact.path !== undefined) fields.push(artifact.path);
  return fields.join('|');
}

function initialTaskEditValues(baseline: TaskEditBaseline): TaskEditValues {
  return {
    name: baseline.task.name, description: baseline.description, acceptance: baseline.acceptance.join('\n'),
    memberId: baseline.task.memberId ?? '', priority: String(baseline.task.priority),
    dependencies: baseline.dependencies.map(value => value.kind === 'gate' ? 'gate:' + value.id : value.id).join(', '),
    resource: baseline.writeResource ?? '', artifacts: baseline.inputArtifacts.map(serializeArtifact).join('\n'),
  };
}

function useTaskEditDraft(baselineValue: TaskEditBaseline, planVersion: number, editingInitially: boolean) {
  const [values, setValues] = useState<TaskEditValues>(() => initialTaskEditValues(baselineValue));
  const [baseline, setBaseline] = useState<TaskEditBaseline>(baselineValue);
  const [basePlanVersion, setBasePlanVersion] = useState(planVersion);
  const [key, setKey] = useState(newRequestKey);
  const [error, setError] = useState<CommandError | string | null>(null);
  const [editing, setEditing] = useState(editingInitially);
  const reset = (keepEditing: boolean) => {
    setBaseline(baselineValue); setValues(initialTaskEditValues(baselineValue));
    setBasePlanVersion(planVersion); setKey(newRequestKey()); setError(null); setEditing(keepEditing);
  };
  const change = <K extends keyof TaskEditValues>(field: K, value: TaskEditValues[K]) => {
    setValues(current => ({ ...current, [field]: value })); setKey(newRequestKey()); setError(null);
  };
  return { values, baseline, basePlanVersion, key, error, editing, setKey, setError, setEditing, change,
    startEditing: () => reset(true), cancelEditing: () => reset(false) };
}

function applyTaskEditResult(result: CommandResult, setError: (error: CommandError | string | null) => void, setEditing: (editing: boolean) => void, rotateKey: () => void) {
  if (result.ok) { setError(null); setEditing(false); }
  else { setError(result.error); if (isConflict(result)) rotateKey(); }
}

function taskEditErrorMessage(cause: unknown) {
  return cause instanceof Error ? cause.message : 'Не удалось подготовить задачу.';
}

async function saveTaskEdit(event: React.FormEvent<HTMLFormElement>, snapshot: PanelSnapshotView, baseline: TaskEditBaseline, values: TaskEditValues, controlledReview: boolean, key: string, basePlanVersion: number,
  execute: ExecuteCommand, setError: (error: CommandError | string | null) => void, setEditing: (editing: boolean) => void, rotateKey: () => void) {
  event.preventDefault();
  try {
    const changes = taskChanges(baseline, values, controlledReview);
    if (Object.keys(changes).length === 1) { setError('Нет изменённых полей для сохранения.'); return; }
    const result = await execute('plan.apply', { ...mutation(snapshot, basePlanVersion), requestKey: key, add: [], update: [changes] });
    applyTaskEditResult(result, setError, setEditing, rotateKey);
  } catch (cause) { setError(taskEditErrorMessage(cause)); }
}

type TaskEditDraftState = ReturnType<typeof useTaskEditDraft>;

function TaskEditPlanVersionNotice({ snapshot, draft, busy, reloadData }: { snapshot: PanelSnapshotView; draft: TaskEditDraftState; busy: boolean; reloadData(): Promise<void> }) {
  if (snapshot.version.planVersion === draft.basePlanVersion) return null;
  return <p role="status">Черновик основан на версии {draft.basePlanVersion}, сервер показывает версию {snapshot.version.planVersion}. <button type="button" disabled={busy} onClick={() => void reloadData()}>Перезагрузить черновик</button></p>;
}

function TaskEditCurrentDetailNotice({ snapshot, draft, detailStale, busy, reloadData }: { snapshot: PanelSnapshotView; draft: TaskEditDraftState; detailStale: boolean; busy: boolean; reloadData(): Promise<void> }) {
  if (!detailStale || snapshot.version.planVersion !== draft.basePlanVersion) return null;
  return <p role="status">Детали устарели; обновите их перед началом нового редактирования. <button type="button" disabled={busy} onClick={() => void reloadData()}>Перезагрузить детали</button></p>;
}

function TaskEditStartControl({ draft, detailStale, canManage, busy }: { draft: TaskEditDraftState; detailStale: boolean; canManage: boolean; busy: boolean }) {
  return <button type="button" disabled={!canManage || busy || detailStale} onClick={draft.startEditing}>Изменить задачу</button>;
}

function TaskEditStaleDetailControl({ busy, reloadData }: { busy: boolean; reloadData(): Promise<void> }) {
  return <p role="status">Детали основаны на предыдущей версии; перезагрузите их перед началом редактирования. <button type="button" disabled={busy} onClick={() => void reloadData()}>Обновить детали</button></p>;
}

function TaskEditActiveForm({ snapshot, task, members, complete, detailStale, controlledReview, canManage, busy, execute, reloadData, draft }: {
  snapshot: PanelSnapshotView; task: TaskSummary; members: MemberSummary[]; complete: TaskEditCompleteness; detailStale: boolean; controlledReview: boolean;
  canManage: boolean; busy: boolean; execute: ExecuteCommand; reloadData(): Promise<void>; draft: TaskEditDraftState;
}) {
  const save = (event: React.FormEvent<HTMLFormElement>) => void saveTaskEdit(event, snapshot, draft.baseline, draft.values, controlledReview, draft.key, draft.basePlanVersion, execute, draft.setError, draft.setEditing, () => draft.setKey(newRequestKey()));
  return <form aria-label="Форма изменения задачи" onSubmit={save}>
    <TaskEditFields values={draft.values} members={members} controlledReview={controlledReview} complete={complete} change={draft.change} />
    <TaskEditPlanVersionNotice snapshot={snapshot} draft={draft} busy={busy} reloadData={reloadData} />
    <TaskEditCurrentDetailNotice snapshot={snapshot} draft={draft} detailStale={detailStale} busy={busy} reloadData={reloadData} />
    <FormError error={draft.error} />
    <div className="at-form-actions"><button type="submit" disabled={!canManage || busy}>Сохранить правки</button><button type="button" disabled={busy} onClick={draft.cancelEditing}>Отмена</button></div>
  </form>;
}

function TaskEditorForm({ snapshot, task, members, baseline, complete, detailStale, editingInitially, canManage, busy, execute, reloadData }: {
  snapshot: PanelSnapshotView; task: TaskSummary; members: MemberSummary[]; baseline: TaskEditBaseline; complete: TaskEditCompleteness; detailStale: boolean; editingInitially: boolean;
  canManage: boolean; busy: boolean; execute: ExecuteCommand; reloadData(): Promise<void>;
}) {
  const draft = useTaskEditDraft(baseline, snapshot.version.planVersion, editingInitially);
  const controlledReview = task.kind === 'review' && task.gateId !== null;
  return <section aria-label="Изменить ожидающую задачу"><h4>План задачи</h4>
    {!draft.editing && <TaskEditStartControl draft={draft} detailStale={detailStale} canManage={canManage} busy={busy} />}
    {draft.editing && <TaskEditActiveForm snapshot={snapshot} task={task} members={members} complete={complete} detailStale={detailStale} controlledReview={controlledReview} canManage={canManage} busy={busy} execute={execute} reloadData={reloadData} draft={draft} />}
    {!draft.editing && detailStale && <TaskEditStaleDetailControl busy={busy} reloadData={reloadData} />}
  </section>;
}

function editableBeforeAttempt(task: TaskSummary) {
  const editableStatus = ['pending', 'ready', 'blocked', 'waiting_decision'].includes(task.status);
  return editableStatus && task.currentAttemptId === null && task.attemptCount === 0;
}

type TaskEditorRead = NonNullable<NonNullable<ReturnType<typeof usePanelInspectorReads>>['task']>;

function useTaskEditorContext(task: TaskSummary) {
  const reads = usePanelInspectorReads()?.task;
  const current = reads?.summary.id === task.id ? reads : undefined;
  const [editorRevision, setEditorRevision] = useState(0);
  const reloadData = async () => {
    if (!current) return;
    await current.loadDetails();
    setEditorRevision(value => value + 1);
  };
  return { current, editorRevision, reloadData };
}

function TaskEditorLocked({ task }: { task: TaskSummary }) {
  return <p>Изменять можно ожидающие, готовые или заблокированные задачи без истории попыток; текущий статус: {task.status}.</p>;
}

function TaskEditorLoadPanel({ current, canManage, busy }: { current: TaskEditorRead | undefined; canManage: boolean; busy: boolean }) {
  return <section aria-label="Изменить ожидающую задачу"><h4>План задачи</h4>
    {current?.detailError && <p role="alert">{current.detailError}</p>}
    {current?.detailLoading && <p role="status">Загружаем данные задачи…</p>}
    {current?.detailError && <button type="button" disabled={!canManage || busy} onClick={() => void current.loadDetails()}>Повторить загрузку данных</button>}
    <label>Ресурс записи<input aria-label="Ресурс записи" disabled value="" placeholder="Ожидает typed writeResource detail" /></label>
  </section>;
}

function TaskEditorReady({ snapshot, task, members, current, editorRevision, canManage, busy, execute, reloadData }: {
  snapshot: PanelSnapshotView; task: TaskSummary; members: MemberSummary[]; current: TaskEditorRead; editorRevision: number; canManage: boolean; busy: boolean; execute: ExecuteCommand; reloadData(): Promise<void>;
}) {
  const baseline: TaskEditBaseline = { task, description: current.fields.description, acceptance: current.fields.acceptance, dependencies: current.fields.dependencies, inputArtifacts: current.fields.artifacts, writeResource: current.fields.writeResource };
  const complete: TaskEditCompleteness = { description: current.fields.descriptionCursor === null, acceptance: current.fields.acceptanceCursor === null, dependencies: current.fields.dependenciesCursor === null, artifacts: current.fields.artifactsCursor === null };
  return <TaskEditorForm key={snapshot.team.id + ':' + task.id + ':' + editorRevision} snapshot={snapshot} task={task} members={members} baseline={baseline} complete={complete} detailStale={current.detailStale} editingInitially={editorRevision > 0} canManage={canManage} busy={busy} execute={execute} reloadData={reloadData} />;
}

function TaskEditorData({ snapshot, task, members, current, editorRevision, canManage, busy, execute, reloadData }: {
  snapshot: PanelSnapshotView; task: TaskSummary; members: MemberSummary[]; current: TaskEditorRead | undefined; editorRevision: number; canManage: boolean; busy: boolean; execute: ExecuteCommand; reloadData(): Promise<void>;
}) {
  if (!current?.detail) return <TaskEditorLoadPanel current={current} canManage={canManage} busy={busy} />;
  return <TaskEditorReady snapshot={snapshot} task={task} members={members} current={current} editorRevision={editorRevision} canManage={canManage} busy={busy} execute={execute} reloadData={reloadData} />;
}

function TaskEditor({ snapshot, task, members, canManage, busy, execute }: { snapshot: PanelSnapshotView; task: TaskSummary; members: MemberSummary[]; canManage: boolean; busy: boolean; execute: ExecuteCommand }) {
  const { current, editorRevision, reloadData } = useTaskEditorContext(task);
  if (!editableBeforeAttempt(task)) return <TaskEditorLocked task={task} />;
  return <TaskEditorData snapshot={snapshot} task={task} members={members} current={current} editorRevision={editorRevision} canManage={canManage} busy={busy} execute={execute} reloadData={reloadData} />;
}
function retryableTask(task: TaskSummary) { return task.status === 'failed' || task.status === 'cancelled'; }
function cancellableTask(task: TaskSummary) { return ['pending','ready','dispatching','running','blocked','waiting_decision'].includes(task.status); }

function TaskRetryForm({ snapshot, task, canManage, busy, execute }: { snapshot: PanelSnapshotView; task: TaskSummary; canManage: boolean; busy: boolean; execute: ExecuteCommand }) {
  const [reason, setReason] = useState('Повтор вручную из панели Agent Teams.');
  const [requestKey, setRequestKey] = useState(newRequestKey);
  const [error, setError] = useState<CommandError | string | null>(null);
  const retry = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const result = await execute('task.retry', { ...mutation(snapshot), requestKey, taskId: task.id, reason: reason.trim() });
    if (result.ok) { setReason('Повтор вручную из панели Agent Teams.'); setRequestKey(newRequestKey()); setError(null); }
    else { setError(result.error); if (isConflict(result)) setRequestKey(newRequestKey()); }
  };
  return <form onSubmit={event => void retry(event)}><label>Причина повтора<textarea value={reason} onChange={event => { setReason(event.target.value); setRequestKey(newRequestKey()); }} /></label>
    <FormError error={error} /><button type="submit" disabled={!canManage || busy || !reason.trim()}>Повторить задачу</button>
  </form>;
}

function TaskCancellation({ snapshot, task, canManage, busy, execute, confirm }: { snapshot: PanelSnapshotView; task: TaskSummary; canManage: boolean; busy: boolean; execute: ExecuteCommand; confirm: ConfirmAction }) {
  const [requestKey, setRequestKey] = useState(newRequestKey);
  const [error, setError] = useState<CommandError | string | null>(null);
  const cancel = async () => {
    const result = await execute('task.cancel', { ...mutation(snapshot), requestKey, taskId: task.id });
    if (result.ok) setError(null);
    else { setError(result.error); if (isConflict(result)) setRequestKey(newRequestKey()); }
  };
  return <>
    <button type="button" className="at-danger" disabled={!canManage || busy} onClick={() => confirm('Отменить задачу «' + task.name + '»? Поздний ответ останется в истории.', () => { void cancel(); })}>Отменить задачу</button>
    <FormError error={error} />
  </>;
}

const DELIVERY_RESOLUTIONS: { value: NonNullable<CommandInputs['task.reconcile']['resolution']>; label: string }[] = [
  { value: 'retry_check', label: 'Проверить доставку' }, { value: 'confirm_absent', label: 'Подтвердить отсутствие' },
  { value: 'confirm_delivered', label: 'Подтвердить доставку' }, { value: 'confirm_ended', label: 'Подтвердить завершение' },
];

type LazyText = { text: string; bytes: number; totalBytes: number; cursor: string | null; loaded: boolean };

function emptyLazyText(): LazyText {
  return { text: '', bytes: 0, totalBytes: 0, cursor: null, loaded: false };
}

function sameDetailVersion(left: PanelSnapshotView['version'], right: PanelSnapshotView['version']) {
  return left.planVersion === right.planVersion && left.eventCursor === right.eventCursor;
}

function refreshIfConflict(cause: unknown, refresh: () => void) {
  if (errorCodeOf(cause) === 'conflict') refresh();
}

function assertDetailVersion(page: PanelPageResult, snapshot: PanelSnapshotView, refresh: () => void) {
  if (sameDetailVersion(page.version, snapshot.version)) return;
  refresh();
  throw Object.assign(new Error('Снимок команды изменился; обновите данные и повторите загрузку.'), { code: 'conflict' });
}

function appendLazyText(current: LazyText, chunks: PanelTextChunk[], cursor: string | null): LazyText {
  const ordered = [...chunks].sort((a, b) => a.offsetBytes - b.offsetBytes);
  let text = current.text;
  let bytes = current.loaded ? current.bytes : 0;
  let totalBytes = current.loaded ? current.totalBytes : ordered[0]?.totalBytes ?? 0;
  for (const chunk of ordered) {
    if (chunk.offsetBytes !== bytes || chunk.totalBytes !== totalBytes) throw new Error('Текст страницы доставки имеет разрыв или неверное смещение.');
    text += chunk.text;
    bytes += new TextEncoder().encode(chunk.text).length;
  }
  return { text, bytes, totalBytes, cursor, loaded: true };
}

async function readOutboxDetailPage(client: PanelClient, snapshot: PanelSnapshotView, outboxId: string, field: 'text'|'error', cursor: string | undefined, refresh: () => void) {
  const page = await readVersionedPanelPage(client, { teamId: snapshot.team.id, version: snapshot.version, resource: 'outboxDetail', outboxId, field, ...(cursor !== undefined ? { cursor } : {}) }, snapshot, refresh, assertDetailVersion, 'Сервер вернул неверную страницу деталей.');
  return { chunks: page.items.flatMap(item => item.field === field ? [item.value] : []), version: page.version, cursor: page.nextCursor };
}

type LazyTextPage = { chunks: PanelTextChunk[]; version: PanelSnapshotView['version']; cursor: string | null };

function useLazyTextRead(snapshot: PanelSnapshotView, readPage: (cursor?: string) => Promise<LazyTextPage>, refresh: () => void, fallbackError: string) {
  const [value, setValue] = useState<LazyText>(emptyLazyText);
  const [version, setVersion] = useState<PanelSnapshotView['version'] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stale = value.loaded && version !== null && !sameDetailVersion(version, snapshot.version);
  const load = async (cursor?: string): Promise<LazyText | undefined> => {
    if (!canLoadVersionedCursor(stale, cursor)) return undefined;
    setLoading(true); setError(null);
    try {
      const page = await readPage(cursor);
      const next = appendLazyText(cursor === undefined ? emptyLazyText() : value, page.chunks, page.cursor);
      setValue(next); setVersion(page.version); return next;
    } catch (cause) { refreshIfConflict(cause, refresh); setError(cause instanceof Error ? cause.message : fallbackError); return undefined; }
    finally { setLoading(false); }
  };
  return { value, stale, loading, error, load };
}

function useOutboxDetailField(client: PanelClient, snapshot: PanelSnapshotView, outboxId: string, field: 'text'|'error', refresh: () => void) {
  return useLazyTextRead(snapshot, cursor => readOutboxDetailPage(client, snapshot, outboxId, field, cursor, refresh), refresh, 'Не удалось загрузить детали доставки.');
}

const OUTBOX_DETAIL_LABELS = {
  text: { title: 'Текст доставки', stale: 'Текст доставки относится к предыдущей версии.', load: 'Загрузить отправленный текст', reload: 'Перезагрузить текст доставки', next: 'Показать продолжение текста' },
  error: { title: 'Ошибка доставки', stale: 'Ошибка доставки относится к предыдущей версии.', load: 'Загрузить ошибку доставки', reload: 'Перезагрузить ошибку доставки', next: 'Показать продолжение ошибки' },
} as const;

function OutboxDetailControls({ field, read }: { field: 'text'|'error'; read: ReturnType<typeof useOutboxDetailField> }) {
  const labels = OUTBOX_DETAIL_LABELS[field];
  return <>
    {read.stale && <p role="status">{labels.stale}</p>}
    {(!read.value.loaded || read.stale) && <button type="button" disabled={read.loading} onClick={() => void read.load()}>{read.loading ? 'Загружаем…' : read.stale ? labels.reload : labels.load}</button>}
    {read.error && <p role="alert">{read.error}</p>}
  </>;
}

function OutboxDetailContent({ field, read }: { field: 'text'|'error'; read: ReturnType<typeof useOutboxDetailField> }) {
  if (read.stale) return null;
  return <>
    {read.value.loaded && <p>{read.value.text}</p>}
    {read.value.cursor && <button type="button" disabled={read.loading} onClick={() => void read.load(read.value.cursor ?? undefined)}>{OUTBOX_DETAIL_LABELS[field].next}</button>}
  </>;
}

function OutboxDetailSection({ field, available, read }: {
  field: 'text'|'error'; available: boolean; read: ReturnType<typeof useOutboxDetailField>;
}) {
  if (!available) return null;
  return <section aria-label={OUTBOX_DETAIL_LABELS[field].title}>
    <OutboxDetailControls field={field} read={read} />
    <OutboxDetailContent field={field} read={read} />
  </section>;
}

function useDeliveryResolution(snapshot: PanelSnapshotView, task: TaskSummary, outbox: OutboxSummary, canManage: boolean, busy: boolean, execute: ExecuteCommand, confirm: ConfirmAction) {
  const [error, setError] = useState<CommandError | string | null>(null);
  const reconcile = async (resolution: NonNullable<CommandInputs['task.reconcile']['resolution']>) => {
    const result = await execute('task.reconcile', { teamId: snapshot.team.id, taskId: task.id, resolution, confirmed: resolution !== 'retry_check', threadId: outbox.threadId ?? undefined });
    if (result.ok) setError(null); else setError(result.error);
  };
  const request = (resolution: NonNullable<CommandInputs['task.reconcile']['resolution']>) => {
    if (resolution === 'retry_check') void reconcile(resolution);
    else confirm('Подтвердить результат доставки: ' + resolution + '?', () => { void reconcile(resolution); });
  };
  return { error, request, canManage, busy };
}

function DeliveryResolutionControls({ status, canManage, busy, request }: { status: OutboxSummary['status']; canManage: boolean; busy: boolean; request(resolution: NonNullable<CommandInputs['task.reconcile']['resolution']>): void }) {
  if (status !== 'delivery_unknown') return null;
  return <div>{DELIVERY_RESOLUTIONS.map(item => <button key={item.value} type="button" disabled={!canManage || busy} onClick={() => request(item.value)}>{item.label}</button>)}</div>;
}

function DeliveryReconciliation({ snapshot, task, outbox, client, refresh, canManage, busy, execute, confirm, openThread }: { snapshot: PanelSnapshotView; task: TaskSummary; outbox: OutboxSummary; client: PanelClient; refresh(): void; canManage: boolean; busy: boolean; execute: ExecuteCommand; confirm: ConfirmAction; openThread(threadId: string): void }) {
  const message = useOutboxDetailField(client, snapshot, outbox.id, 'text', refresh);
  const deliveryError = useOutboxDetailField(client, snapshot, outbox.id, 'error', refresh);
  const resolution = useDeliveryResolution(snapshot, task, outbox, canManage, busy, execute, confirm);
  return <div aria-label="Сверка доставки"><p>Состояние доставки: {OUTBOX_STATUS_LABELS[outbox.status]}.</p>
    <OutboxDetailSection field="text" available={outbox.hasText} read={message} />
    <OutboxDetailSection field="error" available={outbox.hasError} read={deliveryError} />
    {outbox.threadId ? <button type="button" onClick={() => openThread(outbox.threadId!)}>Открыть тред доставки</button> : <span>Тред доставки не привязан.</span>}
    <DeliveryResolutionControls status={outbox.status} canManage={resolution.canManage} busy={resolution.busy} request={resolution.request} />
    <FormError error={resolution.error} />
  </div>;
}

type TaskOperationRead = NonNullable<NonNullable<ReturnType<typeof usePanelInspectorReads>>['task']>;

function useTaskOperationReads(task: TaskSummary) {
  const taskReads = usePanelInspectorReads()?.task;
  if (!taskReads || taskReads.summary.id !== task.id) return { taskReads: undefined, outbox: undefined };
  if (taskReads.outboxStale) return { taskReads, outbox: undefined };
  const assignments = taskReads.outbox.filter(item => item.kind === 'assignment');
  const outbox = assignments.find(item => item.attemptId !== null && item.attemptId === task.currentAttemptId)
    ?? (task.currentAttemptId === null ? assignments[0] : undefined);
  return { taskReads, outbox };
}

function TaskRetryAction({ snapshot, task, canManage, busy, execute }: { snapshot: PanelSnapshotView; task: TaskSummary; canManage: boolean; busy: boolean; execute: ExecuteCommand }) {
  if (!retryableTask(task)) return null;
  return <TaskRetryForm snapshot={snapshot} task={task} canManage={canManage} busy={busy} execute={execute} />;
}

function TaskCancellationAction({ snapshot, task, canManage, busy, execute, confirm }: { snapshot: PanelSnapshotView; task: TaskSummary; canManage: boolean; busy: boolean; execute: ExecuteCommand; confirm: ConfirmAction }) {
  if (!cancellableTask(task)) return null;
  return <TaskCancellation snapshot={snapshot} task={task} canManage={canManage} busy={busy} execute={execute} confirm={confirm} />;
}

function TaskOutboxStateControls({ read }: { read: TaskOperationRead }) {
  return <>
    {(read.outboxError || read.outboxStale) && <button type="button" disabled={read.outboxLoading} onClick={() => void read.loadOutbox()}>{read.outboxLoading ? 'Загружаем…' : read.outboxStale ? 'Перезагрузить историю доставки' : 'Загрузить историю доставки'}</button>}
    {read.outboxStale && <p role="status">История доставки относится к предыдущей версии; сверка заблокирована до перезагрузки.</p>}
    {read.outboxError && <p role="alert">{read.outboxError}</p>}
  </>;
}

function TaskOutboxDetails({ snapshot, task, outbox, client, refresh, canManage, busy, execute, confirm, openThread }: {
  snapshot: PanelSnapshotView; task: TaskSummary; outbox: OutboxSummary | undefined; client: PanelClient; refresh(): void; canManage: boolean; busy: boolean; execute: ExecuteCommand; confirm: ConfirmAction; openThread(threadId: string): void;
}) {
  if (!outbox) return null;
  return <DeliveryReconciliation snapshot={snapshot} task={task} outbox={outbox} client={client} refresh={refresh} canManage={canManage} busy={busy} execute={execute} confirm={confirm} openThread={openThread} />;
}

function TaskOutboxContinuation({ read }: { read: TaskOperationRead }) {
  if (read.outboxStale || !read.outboxCursor) return null;
  return <button type="button" disabled={read.outboxLoading} onClick={() => void read.loadOutbox(read.outboxCursor ?? undefined)}>Загрузить ещё записи доставки</button>;
}

function TaskDeliveryHistory({ snapshot, task, taskReads, outbox, client, refresh, canManage, busy, execute, confirm, openThread }: {
  snapshot: PanelSnapshotView; task: TaskSummary; taskReads: TaskOperationRead | undefined; outbox: OutboxSummary | undefined;
  client: PanelClient; refresh(): void; canManage: boolean; busy: boolean; execute: ExecuteCommand; confirm: ConfirmAction; openThread(threadId: string): void;
}) {
  if (!taskReads) return null;
  return <>
    <TaskOutboxStateControls read={taskReads} />
    <TaskOutboxDetails snapshot={snapshot} task={task} outbox={outbox} client={client} refresh={refresh} canManage={canManage} busy={busy} execute={execute} confirm={confirm} openThread={openThread} />
    <TaskOutboxContinuation read={taskReads} />
  </>;
}

function TaskOperations({ snapshot, task, client, refresh, canManage, busy, execute, confirm, openThread }: {
  snapshot: PanelSnapshotView; task: TaskSummary; client: PanelClient; refresh(): void; canManage: boolean; busy: boolean; execute: ExecuteCommand; confirm: ConfirmAction; openThread(threadId: string): void;
}) {
  const { taskReads, outbox } = useTaskOperationReads(task);
  return <section className="at-task-actions" aria-label="Действия задачи">
    <TaskRetryAction snapshot={snapshot} task={task} canManage={canManage} busy={busy} execute={execute} />
    <TaskCancellationAction snapshot={snapshot} task={task} canManage={canManage} busy={busy} execute={execute} confirm={confirm} />
    <TaskDeliveryHistory snapshot={snapshot} task={task} taskReads={taskReads} outbox={outbox} client={client} refresh={refresh} canManage={canManage} busy={busy} execute={execute} confirm={confirm} openThread={openThread} />
  </section>;
}

export function SelectedInspectorTools({ client, snapshot, selection, refresh, canManage, busy, execute, confirm, openThread }: {
  client: PanelClient;
  snapshot: PanelSnapshotView;
  selection: PanelSelection;
  refresh(): void;
  canManage: boolean;
  busy: boolean;
  execute: ExecuteCommand;
  confirm: ConfirmAction;
  openThread(threadId: string): void;
}) {
  if (selection.kind === 'task') {
    const task = snapshot.tasks.find(value => value.id === selection.id);
    if (!task) return null;
    return <>
      <TaskEditor key={snapshot.team.id + ':task:' + task.id} snapshot={snapshot} task={task} members={snapshot.members} canManage={canManage} busy={busy} execute={execute} />
      <TaskOperations snapshot={snapshot} task={task} client={client} refresh={refresh} canManage={canManage} busy={busy} execute={execute} confirm={confirm} openThread={openThread} />
    </>;
  }
  if (selection.kind === 'member') {
    const member = snapshot.members.find(value => value.id === selection.id);
    return member ? <MemberEditor key={snapshot.team.id + ':member:' + member.id} snapshot={snapshot} member={member} canManage={canManage} busy={busy} execute={execute} confirm={confirm} /> : null;
  }
  return null;
}


type LifecycleCommand = 'team.start' | 'team.pause' | 'team.resume' | 'team.stop' | 'team.complete' | 'team.archive';

function LifecycleButtons({ status, allSettled, disabled, send, ask }: { status: PanelSnapshotView['team']['status']; allSettled: boolean; disabled: boolean; send(type: LifecycleCommand): void; ask(type: 'team.stop' | 'team.complete' | 'team.archive', message: string): void }) {
  const stop = () => ask('team.stop', 'Остановить все задачи команды? Текущие результаты и журнал сохранятся.');
  const complete = () => ask('team.complete', 'Завершить команду? Состояние станет доступно только для чтения.');
  if (status === 'draft') return <button type="button" disabled={disabled} onClick={() => send('team.start')}>Запустить</button>;
  if (status === 'active') return <>
    <button type="button" disabled={disabled} onClick={() => send('team.pause')}>Приостановить</button>
    <button type="button" className="at-danger" disabled={disabled} onClick={stop}>Остановить</button>
    <button type="button" disabled={disabled || !allSettled} title={!allSettled ? 'Сначала завершите задачи и ответьте на открытые решения.' : undefined} onClick={complete}>Завершить команду</button>
  </>;
  if (status === 'paused') return <>
    <button type="button" disabled={disabled} onClick={() => send('team.resume')}>Продолжить</button>
    <button type="button" className="at-danger" disabled={disabled} onClick={stop}>Остановить</button>
    <button type="button" disabled={disabled || !allSettled} onClick={complete}>Завершить команду</button>
  </>;
  if (status === 'stopped' || status === 'completed') return <button type="button" className="at-danger" disabled={disabled} onClick={() => ask('team.archive', 'Архивировать команду? Её можно открыть через фильтр «Архив».')}>Архивировать</button>;
  return null;
}

function useTeamLifecycle(snapshot: PanelSnapshotView, execute: ExecuteCommand, confirm: ConfirmAction) {
  const [error, setError] = useState<CommandError | string | null>(null);
  const [keys, setKeys] = useState<Record<string, string>>({});
  const send = async (type: LifecycleCommand) => {
    const requestKey = keys[type] ?? newRequestKey();
    setKeys(current => ({ ...current, [type]: requestKey }));
    const result = await execute(type, { requestKey, expectedPlanVersion: snapshot.version.planVersion, teamId: snapshot.team.id });
    if (result.ok) {
      setError(null);
      setKeys(current => { const next = { ...current }; delete next[type]; return next; });
    } else {
      setError(result.error);
      if (isConflict(result)) setKeys(current => ({ ...current, [type]: newRequestKey() }));
    }
  };
  const ask = (type: 'team.stop' | 'team.complete' | 'team.archive', message: string) => confirm(message, () => { void send(type); });
  return { error, send, ask };
}

export function TeamLifecycle({ snapshot, canManage, busy, execute, confirm }: { snapshot: PanelSnapshotView; canManage: boolean; busy: boolean; execute: ExecuteCommand; confirm: ConfirmAction }) {
  const lifecycle = useTeamLifecycle(snapshot, execute, confirm);
  const allSettled = snapshot.tasks.every(task => ['succeeded', 'failed', 'cancelled', 'skipped'].includes(task.status)) && snapshot.decisions.every(decision => decision.status !== 'open');
  return <section className="at-lifecycle" aria-label="Жизненный цикл команды">
    <LifecycleButtons status={snapshot.team.status} allSettled={allSettled} disabled={!canManage || busy} send={lifecycle.send} ask={lifecycle.ask} />
    <FormError error={lifecycle.error} />
  </section>;
}

type DecisionItem = PanelSnapshotView['decisions'][number];

function DecisionForm({ snapshot, decision, options, optionsCursor, loading, canManage, busy, execute, stale, loadOptions }: {
  snapshot: PanelSnapshotView; decision: DecisionItem; options: string[]; optionsCursor: string | null; loading: boolean; canManage: boolean; busy: boolean; execute: ExecuteCommand; stale: boolean; loadOptions(cursor?: string): Promise<void>;
}) {
  const [answer, setAnswer] = useState('');
  const [requestKey, setRequestKey] = useState(newRequestKey);
  const [error, setError] = useState<CommandError | string | null>(null);
  const update = (value: string) => { setAnswer(value); setRequestKey(newRequestKey()); setError(null); };
  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const result = await execute('decision.answer', { teamId: snapshot.team.id, decisionId: decision.id, answer, requestKey });
    if (result.ok) setError(null);
    else { setError(result.error); if (isConflict(result)) setRequestKey(newRequestKey()); }
  };
  return <form aria-label={'Ответить на решение ' + decision.id} onSubmit={event => void submit(event)}>
    {options.map(option => <button key={option} type="button" disabled={stale} aria-pressed={isDecisionOptionSelected(option, answer)} onClick={() => update(option)}>{option}</button>)}
    {!stale && optionsCursor && <button type="button" disabled={loading} onClick={() => void loadOptions(optionsCursor)}>Загрузить ещё варианты</button>}
    <label>Ваш ответ<input required disabled={stale} value={answer} onChange={event => update(event.target.value)} /></label>
    <FormError error={error} /><button type="submit" disabled={!canManage || busy || stale || !answer.trim()}>Отправить ответ</button>
  </form>;
}

async function decisionTextPage(client: PanelClient, snapshot: PanelSnapshotView, decisionId: string, field: 'question'|'reason'|'answer', cursor: string | undefined, refresh: () => void): Promise<LazyTextPage> {
  const page = await client.page({ teamId: snapshot.team.id, version: snapshot.version, resource: 'decisionDetail', decisionId, field, ...(cursor !== undefined ? { cursor } : {}) });
  if (page.resource !== 'decisionDetail') throw new Error('Сервер вернул неверную страницу решения.');
  assertDetailVersion(page, snapshot, refresh);
  return { chunks: page.items.flatMap(item => item.field === field ? [item.value] : []), version: page.version, cursor: page.nextCursor };
}

function useDecisionTextField(client: PanelClient, snapshot: PanelSnapshotView, decisionId: string, field: 'question'|'reason'|'answer', refresh: () => void) {
  return useLazyTextRead(snapshot, cursor => decisionTextPage(client, snapshot, decisionId, field, cursor, refresh), refresh, 'Не удалось загрузить текст решения.');
}

async function readDecisionOptions(client: PanelClient, snapshot: PanelSnapshotView, decisionId: string, cursor: string | undefined, refresh: () => void) {
  const page = await readVersionedPanelPage(client, { teamId: snapshot.team.id, version: snapshot.version, resource: 'decisionDetail', decisionId, field: 'options', ...(cursor !== undefined ? { cursor } : {}) }, snapshot, refresh, assertDetailVersion, 'Сервер вернул неверную страницу деталей.');
  const values = page.items.flatMap(item => item.field === 'options' ? [{ index: item.index, value: item.value }] : []).sort((a, b) => a.index - b.index).map(item => item.value);
  return { values, version: page.version, cursor: page.nextCursor, total: page.total };
}

function useDecisionOptions(client: PanelClient, snapshot: PanelSnapshotView, decisionId: string, refresh: () => void) {
  const [values, setValues] = useState<string[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [total, setTotal] = useState(0);
  const [version, setVersion] = useState<PanelSnapshotView['version'] | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stale = loaded && version !== null && !sameDetailVersion(version, snapshot.version);
  const load = async (nextCursor?: string): Promise<boolean> => {
    if (!canLoadVersionedCursor(stale, nextCursor)) return false;
    setLoading(true); setError(null);
    try {
      const page = await readDecisionOptions(client, snapshot, decisionId, nextCursor, refresh);
      setValues(current => nextCursor !== undefined ? [...current, ...page.values] : page.values);
      setCursor(page.cursor); setTotal(page.total); setVersion(page.version); setLoaded(true); return true;
    } catch (cause) { refreshIfConflict(cause, refresh); setError(cause instanceof Error ? cause.message : 'Не удалось загрузить варианты решения.'); return false; }
    finally { setLoading(false); }
  };
  return { values, cursor, total, loaded, stale, loading, error, load };
}

function decisionDetailsLoadError(results: boolean[], errors: (string | null)[]): string | null {
  if (results.every(Boolean)) return null;
  return errors.find((error): error is string => error !== null) ?? 'Не удалось загрузить детали решения.';
}

function decisionDetailsLoaded(question: ReturnType<typeof useDecisionTextField>, reason: ReturnType<typeof useDecisionTextField>, options: ReturnType<typeof useDecisionOptions>) {
  return [question.value.loaded, reason.value.loaded, options.loaded].every(Boolean);
}

function decisionDetailsStale(question: ReturnType<typeof useDecisionTextField>, reason: ReturnType<typeof useDecisionTextField>, options: ReturnType<typeof useDecisionOptions>) {
  return [question.stale, reason.stale, options.stale].some(Boolean);
}

function decisionReadsLoading(detailsLoading: boolean, question: ReturnType<typeof useDecisionTextField>, reason: ReturnType<typeof useDecisionTextField>, answer: ReturnType<typeof useDecisionTextField>, options: ReturnType<typeof useDecisionOptions>) {
  return [detailsLoading, question.loading, reason.loading, answer.loading, options.loading].some(Boolean);
}

function firstDecisionReadError(detailsError: string | null, question: ReturnType<typeof useDecisionTextField>, reason: ReturnType<typeof useDecisionTextField>, answer: ReturnType<typeof useDecisionTextField>, options: ReturnType<typeof useDecisionOptions>) {
  return [detailsError, question.error, reason.error, options.error, answer.error].find((error): error is string => error !== null) ?? null;
}

async function loadDecisionDetails(question: ReturnType<typeof useDecisionTextField>, reason: ReturnType<typeof useDecisionTextField>, options: ReturnType<typeof useDecisionOptions>, setLoading: (loading: boolean) => void, setError: (error: string | null) => void) {
  setLoading(true); setError(null);
  try {
    const [questionResult, reasonResult, optionsResult] = await Promise.all([question.load(), reason.load(), options.load()]);
    setError(decisionDetailsLoadError([questionResult !== undefined, reasonResult !== undefined, optionsResult], [question.error, reason.error, options.error]));
  } finally { setLoading(false); }
}

function useDecisionCardReads(client: PanelClient, snapshot: PanelSnapshotView, decision: DecisionItem, refresh: () => void) {
  const question = useDecisionTextField(client, snapshot, decision.id, 'question', refresh);
  const reason = useDecisionTextField(client, snapshot, decision.id, 'reason', refresh);
  const answer = useDecisionTextField(client, snapshot, decision.id, 'answer', refresh);
  const options = useDecisionOptions(client, snapshot, decision.id, refresh);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [detailsError, setDetailsError] = useState<string | null>(null);
  const detailsLoaded = decisionDetailsLoaded(question, reason, options);
  const detailsStale = decisionDetailsStale(question, reason, options);
  const loading = decisionReadsLoading(detailsLoading, question, reason, answer, options);
  const loadDetails = () => loadDecisionDetails(question, reason, options, setDetailsLoading, setDetailsError);
  const loadOptions = async (cursor?: string) => { await options.load(cursor); };
  const error = firstDecisionReadError(detailsError, question, reason, answer, options);
  return { question, reason, answer, options, detailsLoaded, detailsStale, loading, loadDetails, loadOptions, error };
}

function DecisionDetailsCopy({ reason, stale }: { reason: LazyText; stale: boolean }) {
  return reason.loaded && !stale ? <p>{reason.text}</p> : null;
}

function DecisionLoadButton({ stale, loaded, loading, available, loadText, reloadText, load }: {
  stale: boolean; loaded: boolean; loading: boolean; available: boolean; loadText: string; reloadText: string; load(): void;
}) {
  if (!available || (loaded && !stale)) return null;
  return <button type="button" disabled={loading} onClick={load}>{loading ? 'Загружаем…' : stale ? reloadText : loadText}</button>;
}

function DecisionContinuationButton({ text, stale, loading, label, load }: {
  text: LazyText; stale: boolean; loading: boolean; label: string; load(cursor?: string): Promise<unknown>;
}) {
  if (stale || !text.cursor) return null;
  return <button type="button" disabled={loading} onClick={() => void load(text.cursor ?? undefined)}>{label}</button>;
}

function DecisionDetailsControls({ question, reason, stale, loaded, loading, hasDetails, error, reload, loadQuestion, loadReason }: {
  question: LazyText; reason: LazyText; stale: boolean; loaded: boolean; loading: boolean; hasDetails: boolean; error: string | null;
  reload(): Promise<void>; loadQuestion(cursor?: string): Promise<LazyText | undefined>; loadReason(cursor?: string): Promise<LazyText | undefined>;
}) {
  return <>
    {stale && <p role="status">Детали решения относятся к предыдущей версии; перезагрузите их перед ответом.</p>}
    <DecisionLoadButton stale={stale} loaded={loaded} loading={loading} available={hasDetails} loadText="Загрузить детали решения" reloadText="Перезагрузить детали решения" load={() => void reload()} />
    <DecisionContinuationButton text={question} stale={stale} loading={loading} label="Показать продолжение вопроса" load={loadQuestion} />
    <DecisionContinuationButton text={reason} stale={stale} loading={loading} label="Показать продолжение причины" load={loadReason} />
    {error && <p role="alert">{error}</p>}
  </>;
}

function DecisionDetailsPanel({ question, reason, stale, loaded, loading, hasDetails, error, reload, loadQuestion, loadReason }: {
  question: LazyText; reason: LazyText; stale: boolean; loaded: boolean; loading: boolean; hasDetails: boolean; error: string | null;
  reload(): Promise<void>; loadQuestion(cursor?: string): Promise<LazyText | undefined>; loadReason(cursor?: string): Promise<LazyText | undefined>;
}) {
  return <>
    <DecisionDetailsCopy reason={reason} stale={stale} />
    <DecisionDetailsControls question={question} reason={reason} stale={stale} loaded={loaded} loading={loading} hasDetails={hasDetails} error={error} reload={reload} loadQuestion={loadQuestion} loadReason={loadReason} />
  </>;
}

function DecisionAnswerControls({ answer, loading, stale, load }: { answer: LazyText; loading: boolean; stale: boolean; load(cursor?: string): Promise<LazyText | undefined> }) {
  return <>
    {stale && <p role="status">Ответ относится к предыдущей версии; перезагрузите его.</p>}
    <DecisionLoadButton stale={stale} loaded={answer.loaded} loading={loading} available={true} loadText="Загрузить текст ответа" reloadText="Перезагрузить текст ответа" load={() => void load()} />
    <DecisionContinuationButton text={answer} stale={stale} loading={loading} label="Показать продолжение ответа" load={load} />
  </>;
}

function DecisionAnswerContent({ answer, stale }: { answer: LazyText; stale: boolean }) {
  return answer.loaded && !stale ? <p>{answer.text}</p> : null;
}

function DecisionAnswerPanel({ answer, loading, stale, load }: { answer: LazyText; loading: boolean; stale: boolean; load(cursor?: string): Promise<LazyText | undefined> }) {
  return <section aria-label="Ответ решения"><DecisionAnswerControls answer={answer} loading={loading} stale={stale} load={load} /><DecisionAnswerContent answer={answer} stale={stale} /></section>;
}

function DecisionCard({ snapshot, decision, client, canManage, busy, execute, onSelectTask, refresh }: {
  snapshot: PanelSnapshotView; decision: DecisionItem; client: PanelClient; canManage: boolean; busy: boolean; execute: ExecuteCommand;
  onSelectTask(id: string, opener: HTMLElement): void; refresh(): void;
}) {
  const read = useDecisionCardReads(client, snapshot, decision, refresh);
  return <article className="at-decision"><h3>{read.question.value.loaded && !read.detailsStale ? read.question.value.text : decision.questionPreview}</h3>
    <p>Статус: {decision.status}</p>
    {decision.taskId && <button type="button" onClick={event => onSelectTask(decision.taskId!, event.currentTarget)}>Открыть задачу</button>}
    <DecisionDetailsPanel question={read.question.value} reason={read.reason.value} stale={read.detailsStale} loaded={read.detailsLoaded} loading={read.loading} hasDetails={decision.hasDetails} error={read.error} reload={read.loadDetails} loadQuestion={read.question.load} loadReason={read.reason.load} />
    {decision.status === 'open' && <DecisionForm snapshot={snapshot} decision={decision} options={read.options.values} optionsCursor={read.options.cursor} loading={read.loading} canManage={canManage} busy={busy} execute={execute} stale={read.detailsStale} loadOptions={read.loadOptions} />}
    {decision.status !== 'open' && <DecisionAnswerPanel answer={read.answer.value} loading={read.answer.loading} stale={read.answer.stale} load={read.answer.load} />}
  </article>;
}

function DecisionInbox({ snapshot, client, refresh, canManage, busy, execute, onSelectTask }: {
  snapshot: PanelSnapshotView; client: PanelClient; refresh(): void; canManage: boolean; busy: boolean; execute: ExecuteCommand; onSelectTask(id: string, opener: HTMLElement): void;
}) {
  const open = snapshot.decisions.filter(decision => decision.status === 'open');
  const history = snapshot.decisions.filter(decision => decision.status !== 'open');
  const renderDecision = (decision: DecisionItem) => <li key={decision.id}><DecisionCard snapshot={snapshot} decision={decision} client={client} refresh={refresh} canManage={canManage} busy={busy} execute={execute} onSelectTask={onSelectTask} /></li>;
  return <section className="at-decisions" aria-label="Решения"><h2>Решения</h2>
    {open.length === 0 && history.length === 0 && <p>Открытых решений нет.</p>}
    {open.length > 0 && <ol>{open.map(renderDecision)}</ol>}
    {history.length > 0 && <details><summary>История решений ({history.length})</summary><ol>{history.map(renderDecision)}</ol></details>}
  </section>;
}

async function readEventSummaryPage(client: PanelClient, snapshot: PanelSnapshotView, eventId: string, cursor: string | undefined, refresh: () => void) {
  const page = await client.page({ teamId: snapshot.team.id, version: snapshot.version, resource: 'eventDetail', eventId, field: 'summary', ...(cursor !== undefined ? { cursor } : {}) });
  if (page.resource !== 'eventDetail') throw new Error('Сервер вернул неверные детали события.');
  assertDetailVersion(page, snapshot, refresh);
  return { chunks: page.items.flatMap(item => item.field === 'summary' ? [item.value] : []), version: page.version, cursor: page.nextCursor };
}

function useEventSummary(client: PanelClient, snapshot: PanelSnapshotView, eventId: string, refresh: () => void) {
  const read = useLazyTextRead(snapshot, cursor => readEventSummaryPage(client, snapshot, eventId, cursor, refresh), refresh, 'Не удалось загрузить детали события.');
  return { ...read, summary: read.value };
}

function EventSummaryContent({ read }: { read: ReturnType<typeof useEventSummary> }) {
  if (!read.summary.loaded || read.stale) return null;
  return <>
    <p>{read.summary.text}</p>
    <DecisionContinuationButton text={read.summary} stale={read.stale} loading={read.loading} label="Показать продолжение события" load={read.load} />
  </>;
}

function EventSummaryPanel({ event, read }: { event: PanelSnapshotView['events'][number]; read: ReturnType<typeof useEventSummary> }) {
  return <>
    {read.stale && <p role="status">Детали события относятся к предыдущей версии; перезагрузите их.</p>}
    <DecisionLoadButton stale={read.stale} loaded={read.summary.loaded} loading={read.loading} available={event.summaryTruncated} loadText="Прочитать полное событие" reloadText="Перезагрузить полное событие" load={() => void read.load()} />
    <EventSummaryContent read={read} />
    {read.error && <p role="alert">{read.error}</p>}
  </>;
}

function JournalEvent({ snapshot, event, client, refresh, onSelectTask }: {
  snapshot: PanelSnapshotView; event: PanelSnapshotView['events'][number]; client: PanelClient; refresh(): void; onSelectTask(id: string, opener: HTMLElement): void;
}) {
  const read = useEventSummary(client, snapshot, event.id, refresh);
  const taskExists = snapshot.tasks.some(task => task.id === event.subjectId);
  return <li className="at-event"><p><strong>{event.type}</strong> · {event.summaryPreview}</p>
    <p className="at-event-meta">Событие #{event.sequence} · {new Date(event.createdAt).toLocaleString()}</p>
    {event.memberId && <p className="at-event-meta">Участник: {snapshot.members.find(member => member.id === event.memberId)?.name ?? event.memberId}</p>}
    {taskExists && <button type="button" onClick={click => onSelectTask(event.subjectId, click.currentTarget)}>Открыть задачу</button>}
    <EventSummaryPanel event={event} read={read} />
  </li>;
}

function matchesJournalFilters(event: PanelSnapshotView['events'][number], taskFilter: string, memberFilter: string) {
  return (!taskFilter || event.subjectId === taskFilter) && (!memberFilter || event.memberId === memberFilter);
}

function TeamJournal({ snapshot, client, refresh, loadMoreEvents, onSelectTask }: {
  snapshot: PanelSnapshotView; client: PanelClient; refresh(): void; loadMoreEvents(): Promise<void>; onSelectTask(id: string, opener: HTMLElement): void;
}) {
  const [taskFilter, setTaskFilter] = useState('');
  const [memberFilter, setMemberFilter] = useState('');
  const events = snapshot.events.filter(event => matchesJournalFilters(event, taskFilter, memberFilter));
  return <section className="at-journal" aria-label="Журнал команды"><h2>Журнал команды</h2>
    <div className="at-form-grid">
      <label>Фильтр журнала: задача<select value={taskFilter} onChange={event => setTaskFilter(event.target.value)}><option value="">Все задачи</option>{snapshot.tasks.map(task => <option key={task.id} value={task.id}>{task.name}</option>)}</select></label>
      <label>Фильтр журнала: участник<select value={memberFilter} onChange={event => setMemberFilter(event.target.value)}><option value="">Все участники</option>{snapshot.members.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}</select></label>
    </div>
    {snapshot.eventsError && <p role="alert">{snapshot.eventsError}</p>}
    <ol>{events.map(event => <JournalEvent key={event.id} snapshot={snapshot} event={event} client={client} refresh={refresh} onSelectTask={onSelectTask} />)}</ol>
    {snapshot.eventsNextCursor && <button type="button" disabled={snapshot.eventsLoading} onClick={() => void loadMoreEvents()}>{snapshot.eventsLoading ? 'Загружаем…' : 'Загрузить ещё события'}</button>}
  </section>;
}

export function DecisionsAndJournal({ snapshot, client, refresh, loadMoreEvents, canManage, busy, execute, onSelectTask }: {
  snapshot: PanelSnapshotView; client: PanelClient; refresh(): void; loadMoreEvents(): Promise<void>; canManage: boolean; busy: boolean; execute: ExecuteCommand; onSelectTask(id: string, opener: HTMLElement): void;
}) {
  return <div className="at-coordination">
    <DecisionInbox snapshot={snapshot} client={client} refresh={refresh} canManage={canManage} busy={busy} execute={execute} onSelectTask={onSelectTask} />
    <TeamJournal snapshot={snapshot} client={client} refresh={refresh} loadMoreEvents={loadMoreEvents} onSelectTask={onSelectTask} />
  </div>;
}
