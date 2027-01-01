import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';

const packages = JSON.parse(execFileSync('cargo', ['metadata', '--locked', '--format-version', '1', '--filter-platform', 'x86_64-pc-windows-gnu'], {maxBuffer: 128*1024*1024})).packages;
const deps = packages.filter(p => p.name === 'sdl3_game_loop' && /^git\+https:\/\/github\.com\/Hub-OS\/framework[#?]/i.test(p.source));
if (deps.length !== 1) throw Error('Expected one locked Hub OS SDL3 framework dependency');
const file = join(dirname(deps[0].manifest_path), 'src', 'sdl3_game_window.rs');
const src = readFileSync(file,'utf8');
const pattern = /backends:\s*Default::default\(\),/g;
if (src.match(pattern)?.length !== 1) throw Error('Upstream backend setup changed. Review before building.');
const patched = src.replace(pattern, 'backends: wgpu::Backends::DX12,');
writeFileSync(file, patched);
console.log('Applied DX12 to', deps[0].source);
