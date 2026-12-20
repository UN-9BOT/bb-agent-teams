import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it('builds a frontend that can load through the BB shared runtime', () => {
  const root = resolve(import.meta.dirname, '../..');
  const working = mkdtempSync(join(tmpdir(), 'bb-agent-teams-build-'));
  try {
    cpSync(join(root, 'package.json'), join(working, 'package.json'));
    cpSync(join(root, 'src'), join(working, 'src'), { recursive: true });
    cpSync(join(root, 'scripts'), join(working, 'scripts'), { recursive: true });
    symlinkSync(join(root, 'node_modules'), join(working, 'node_modules'));
    execFileSync(process.execPath, [join(working, 'scripts/build.mjs')], { cwd: working, stdio: 'pipe', timeout: 60000 });
    const app = readFileSync(join(working, 'dist/app.js'), 'utf8');
    expect(app).toContain('__bbPluginRuntime');
    const metadata = JSON.parse(readFileSync(join(working, 'dist/app.meta.json'), 'utf8'));
    expect(app).not.toMatch(/from\s*["'](?:react|@get-bb\/plugin-sdk)/);
    expect(metadata.runtimeSlots).toContain('react');
  } finally {
    rmSync(working, { recursive: true, force: true });
  }
}, 70000);
