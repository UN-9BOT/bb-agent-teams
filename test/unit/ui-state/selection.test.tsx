// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { panelSnapshotView } from '../../../src/ui/state/panel-pages.js';
import { useSelectionNavigation } from '../../../src/ui/panel-hooks.js';
import { snapshot as makeSnapshot } from '../../fixtures/state.js';

afterEach(cleanup);

describe('selection across summary refreshes', () => {
  it('keeps the selected entity while a refreshed summary is only partially loaded', () => {
    const complete = panelSnapshotView(makeSnapshot());
    const partial = {
      ...complete,
      tasks: complete.tasks.filter(task => task.id !== 'consumer'),
      summaryState: 'loading' as const,
      pageProgress: { ...complete.pageProgress, tasks: { loaded: 1, total: 2, complete: false } },
    };
    const { result, rerender } = renderHook(({ snapshot: _snapshot }) => useSelectionNavigation(false), {
      initialProps: { snapshot: complete },
    });
    const opener = document.createElement('button');
    act(() => result.current.selectItem({ kind: 'task', id: 'consumer' }, opener));
    expect(result.current.selection).toEqual({ kind: 'task', id: 'consumer' });

    rerender({ snapshot: partial });

    expect(result.current.selection).toEqual({ kind: 'task', id: 'consumer' });
  });
});
