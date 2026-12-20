import { execFileSync } from 'node:child_process';

execFileSync(process.env.BB_CLI || 'bb', ['plugin', 'build', process.cwd()], { stdio: 'inherit' });
