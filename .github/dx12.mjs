import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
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
const start = patched.indexOf('fn resized(&mut self, size: UVec2) {');
const end = patched.indexOf('fn ', start + 3);
const body = patched.slice(start, end);
const old = 'self.surface_config.width = size.x.max(1);';
if (start < 0 || end < 0 || !body.includes(old) || !body.includes('self.size = size;') ||
    !body.includes('self.surface_config.height = size.y.max(1);') ||
    !body.includes('surface.configure(device, &self.surface_config);')) {
  throw Error('Review changed SDL resize implementation');
}
const first = body.indexOf(old);
const last = body.indexOf('self.set_ime_cursor_area(self.ime_cursor_area);');
if (first < 0 || last < first || body.slice(first,last).trim().replace(/\s+/g,' ') !==
    'self.surface_config.width = size.x.max(1); self.surface_config.height = size.y.max(1); if let Some(surface) = &self.surface { let device = self.graphics().device(); surface.configure(device, &self.surface_config); }') {
  throw Error('Review upstream surface resize before applying DXGI scaling');
}
// DXGI_SCALING_STRETCH scales the existing buffers to the new client area.
// Keep logical window size and input coordinates current, even in fullscreen.
const guarded = (body.slice(0,first) + body.slice(last)).replace('self.size = size;', `if size.x == 0 || size.y == 0 || self.size == size { return; }
        self.size = size;`);
if (guarded.includes('surface.configure(')) throw Error('Unexpected resize configuration');
if (process.env.RUNNER_TEMP) writeFileSync(join(process.env.RUNNER_TEMP, 'original-window.rs'), src);
writeFileSync(file, patched.slice(0, start) + guarded + patched.slice(end));
if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `PATCHED_FILE=${file}\n`);
console.log('Applied DX12 to', deps[0].source);

