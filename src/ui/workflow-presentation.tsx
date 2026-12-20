import type { CSSProperties } from 'react';
import type { MemberSummary, ReviewGateSummary, TaskSummary, TeamStatus } from '../contracts/index.js';

export type WorkflowTone = 'success' | 'active' | 'waiting' | 'error' | 'paused' | 'neutral';
export type DependencyDirection = 'incoming' | 'outgoing';

const STATUS_COLORS: Record<WorkflowTone, string> = {
  success: 'var(--success, #24a36a)',
  active: '#3d94f4',
  waiting: '#d3942e',
  error: 'var(--destructive, #e64f67)',
  paused: '#a575e8',
  neutral: 'var(--muted-foreground, var(--at-muted))',
};

const STATUS_ICONS: Record<WorkflowTone, string> = {
  success: '✓', active: '▶', waiting: '◷', error: '!', paused: 'Ⅱ', neutral: '–',
};

const TASK_TONES: Record<string, WorkflowTone> = {
  succeeded: 'success', running: 'active', dispatching: 'active',
  pending: 'waiting', ready: 'waiting', blocked: 'waiting', waiting_decision: 'waiting',
  failed: 'error', cancelled: 'neutral', paused: 'paused',
};

const MEMBER_TONES: Record<string, WorkflowTone> = {
  ready: 'neutral', busy: 'active', missing: 'error', retired: 'neutral',
};

const TEAM_TONES: Record<TeamStatus, WorkflowTone> = {
  draft: 'neutral', active: 'active', paused: 'paused', stopping: 'waiting',
  stopped: 'neutral', completed: 'success', archived: 'neutral',
};

const GATE_TONES: Record<ReviewGateSummary['status'], WorkflowTone> = {
  waiting: 'waiting', approved: 'success', waiting_decision: 'waiting', paused: 'paused', abandoned: 'neutral',
};

const MEMBER_COLORS = ['#54a5ff', '#e685b9', '#38bca8', '#e6a14e', '#a48bf6', '#8ba94c', '#e68276', '#6dbdcf'] as const;

export function taskStatusTone(status: TaskSummary['status'] | string): WorkflowTone {
  return TASK_TONES[status] ?? 'neutral';
}

export function memberStatusTone(status: MemberSummary['status'] | string): WorkflowTone {
  return MEMBER_TONES[status] ?? 'neutral';
}

export function teamStatusTone(status: TeamStatus): WorkflowTone {
  return TEAM_TONES[status];
}

export function gateStatusTone(status: ReviewGateSummary['status']): WorkflowTone {
  return GATE_TONES[status];
}

export function statusColor(tone: WorkflowTone): string {
  return STATUS_COLORS[tone];
}

export function StatusBadge({ tone, label }: { tone: WorkflowTone; label: string }) {
  const color = statusColor(tone);
  const style: CSSProperties = {
    color: 'color-mix(in srgb, ' + color + ' 40%, var(--at-fg))',
    backgroundColor: 'color-mix(in srgb, ' + color + ' 16%, var(--at-bg))',
    boxShadow: 'inset 0 0 0 1px color-mix(in srgb, ' + color + ' 32%, transparent)',
  };
  return <span className="at-status-badge" data-status-tone={tone} style={style}>
    <span className="at-status-icon" aria-hidden="true">{STATUS_ICONS[tone]}</span>
    <span>{label}</span>
  </span>;
}

export function memberColor(members: readonly MemberSummary[], memberId: string | null | undefined): string | undefined {
  if (!memberId) return undefined;
  const index = members.findIndex(member => member.id === memberId);
  return index < 0 ? undefined : MEMBER_COLORS[index % MEMBER_COLORS.length];
}

export function MemberName({ member, members }: { member: MemberSummary; members: readonly MemberSummary[] }) {
  const tone = memberColor(members, member.id);
  const style: CSSProperties | undefined = tone ? {
    color: 'color-mix(in srgb, ' + tone + ' 40%, var(--at-fg))',
    borderBottom: '2px solid ' + tone,
  } : undefined;
  return <strong className="at-member-name" data-member-tone={tone} style={style}>{member.name}</strong>;
}

const SELECTION_COLOR = 'var(--ring, var(--at-primary))';

export function selectionAccent(): string {
  return 'color-mix(in srgb, ' + SELECTION_COLOR + ' 70%, var(--at-fg))';
}

export function dependencyColor(direction: DependencyDirection): string {
  const sourceColor = direction === 'incoming' ? '#ba8df5' : '#39c9b6';
  return 'color-mix(in srgb, ' + sourceColor + ' 76%, var(--at-fg))';
}

export function dependencyEdgeColor(direction: DependencyDirection | undefined, highlighted: boolean): string {
  if (highlighted) return selectionAccent();
  return direction ? dependencyColor(direction) : 'var(--muted-foreground, var(--at-muted))';
}

export function workflowCardStyle(
  tone: WorkflowTone,
  selected: boolean,
  direction?: DependencyDirection,
  highlighted = false,
  assignmentMatch?: boolean,
): CSSProperties {
  if (selected) return {
    backgroundColor: 'color-mix(in srgb, ' + SELECTION_COLOR + ' 32%, var(--at-bg))',
    borderColor: selectionAccent(),
    boxShadow: 'inset 4px 0 ' + selectionAccent(),
  };
  if (direction) {
    const color = dependencyColor(direction);
    const emphasis = highlighted ? 28 : 12;
    return {
      backgroundColor: 'color-mix(in srgb, ' + color + ' ' + emphasis + '%, var(--at-bg))',
      borderColor: color,
      boxShadow: 'inset ' + (highlighted ? 3 : 1) + 'px 0 ' + color,
    };
  }
  return {
    borderColor: statusColor(tone),
    opacity: assignmentMatch === false ? 0.6 : 1,
  };
}

export function taskCardStyle(
  status: TaskSummary['status'] | string,
  selected: boolean,
  direction?: DependencyDirection,
  highlighted = false,
  assignmentMatch?: boolean,
): CSSProperties {
  return workflowCardStyle(taskStatusTone(status), selected, direction, highlighted, assignmentMatch);
}
