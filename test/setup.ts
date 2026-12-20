import { afterEach, vi } from 'vitest';
// Unit tests must not reach network or a live BB host.
vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('Network forbidden in unit tests'))));
afterEach(() => { vi.useRealTimers(); });
