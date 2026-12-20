import { describe, expect, it } from 'vitest';
import type { PanelPageRequest } from '../../../src/contracts/commands.js';
import type { PanelPageResult, TaskDetailField, TaskDetailItem } from '../../../src/contracts/model.js';
import { taskWriteResourceNullItem, taskWriteResourcePage, taskWriteResourceResult } from '../../fixtures/panel-contract.js';

const nonEmptyItem: TaskDetailItem = { field: 'writeResource', value: '/project/fox' };
const emptyItem: TaskDetailItem = { field: 'writeResource', value: null };
const field: TaskDetailField = 'writeResource';
const request: PanelPageRequest = {
  teamId: 'team', version: { planVersion: 7, eventCursor: 44 },
  resource: 'taskDetail', taskId: 'task', field: 'writeResource',
};
const response: PanelPageResult = {
  resource: 'taskDetail', version: request.version,
  items: [nonEmptyItem], total: 1, nextCursor: null,
};

describe('task writeResource detail contract', () => {
  it('round-trips an assigned resource and preserves the unset value', () => {
    expect(field).toBe('writeResource');
    expect(nonEmptyItem).toEqual({ field: 'writeResource', value: '/project/fox' });
    expect(emptyItem).toEqual({ field: 'writeResource', value: null });
    expect(request).toMatchObject({ resource: 'taskDetail', taskId: 'task', field: 'writeResource' });
    expect(response.items).toEqual([{ field: 'writeResource', value: '/project/fox' }]);
    expect(taskWriteResourcePage).toMatchObject({ resource: 'taskDetail', field: 'writeResource' });
    expect(taskWriteResourceResult.items).toEqual([{ field: 'writeResource', value: '/project/fox' }]);
    expect(taskWriteResourceNullItem.value).toBe(null);
  });
});
