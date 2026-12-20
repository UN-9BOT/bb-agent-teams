import { describe, expect, it } from 'vitest';
import { notificationOperationKey } from '../../../src/contracts/index.js';

describe('notification outbox key contract', () => {
  it('keeps the existing event-scoped idempotency namespace', () => {
    expect(notificationOperationKey('event-7')).toBe('notification:event-7');
  });
});
