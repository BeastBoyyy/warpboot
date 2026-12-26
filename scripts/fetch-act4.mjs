// Gets the official RISC-V tests built for this machine (.github/workflows/act4.yml) into build/act4/. Needs `gh`, signed in.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';

const REPO = 'BeastBoyyy/warpboot', gh = (...a) => execFileSync('gh', [...a, '-R', REPO], { encoding: 'utf8' }).trim();
const run = process.argv[2] ?? gh('run', 'list', '-w', 'act4', '-s', 'success', '-L', '1', '--json', 'databaseId', '--jq', '.[0].databaseId');
if (!run) throw new Error('no finished build: gh workflow run act4');
rmSync('build/act4', { recursive: true, force: true });
mkdirSync('build/act4', { recursive: true });
gh('run', 'download', run, '-n', 'act4', '-D', 'build/act4');
execFileSync('tar', ['xf', 'act4-warpboot.tar.xz'], { cwd: 'build/act4' });
console.log(`run ${run}: ${readFileSync('build/act4/list.txt', 'utf8').trim().split('\n').length} tests in build/act4`);
