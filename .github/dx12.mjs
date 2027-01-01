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


// Gate physical gamepads once per frame. Keep keyboard, mouse and hotplug independent.
function edit(path, changes) {
  let text = readFileSync(path, 'utf8');
  for (const [before, after] of changes) {
    if (text.split(before).length !== 2) throw Error('Review input patch in ' + path + ': ' + before);
    text = text.replace(before, () => after);
  }
  writeFileSync(path, text);
}
const crates = join(dirname(deps[0].manifest_path), '..');
const pad = join(crates, 'input/src/game_controller.rs');
const manager = join(crates, 'framework_core/src/common/game_input_manager.rs');
for (const [key,path] of [['PAD',pad],['MANAGER',manager]]) {
  writeFileSync(join(process.env.RUNNER_TEMP, key+'.rs'), readFileSync(path));
  appendFileSync(process.env.GITHUB_ENV, key+'_FILE='+path+'\n');
}
edit(pad, [['impl GameController {', `impl GameController {
    pub fn clear_background_input(&mut self) {
        self.latest_button = None;
        self.previous_buttons.clear();
        self.pressed_buttons.clear();
        self.raw_left_stick_x = 0.0;
        self.raw_left_stick_y = 0.0;
        self.raw_right_stick_x = 0.0;
        self.raw_right_stick_y = 0.0;
        self.left_stick_x = 0.0;
        self.left_stick_y = 0.0;
        self.right_stick_x = 0.0;
        self.right_stick_y = 0.0;
        self.left_trigger = 0.0;
        self.right_trigger = 0.0;
    }
`]]);
edit(manager, [
  ['pub struct GameInputManager {', `#[cfg(windows)]
fn owns_foreground() -> bool {
    type Hwnd = *mut std::ffi::c_void;
    #[repr(C)]
    struct GuiInfo {
        size: u32, flags: u32,
        active: Hwnd, focus: Hwnd, capture: Hwnd, menu: Hwnd, moved: Hwnd, caret: Hwnd,
        caret_rect: [i32; 4],
    }
    #[link(name = "user32")]
    unsafe extern "system" {
        fn GetGUIThreadInfo(thread: u32, info: *mut GuiInfo) -> i32;
        fn GetWindowThreadProcessId(hwnd: Hwnd, pid: *mut u32) -> u32;
    }
    // Zero requests the system foreground GUI thread. Deny input on transitions.
    let mut owner = 0u32;
    let allowed = unsafe {
        let mut info: GuiInfo = std::mem::zeroed();
        info.size = std::mem::size_of::<GuiInfo>() as u32;
        GetGUIThreadInfo(0, &mut info) != 0 && !info.active.is_null()
            && GetWindowThreadProcessId(info.active, &mut owner) != 0
            && owner == std::process::id()
    };
    static LAST: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(2);
    if LAST.swap(allowed as u8, std::sync::atomic::Ordering::Relaxed) != allowed as u8 {
        use std::io::Write;
        let pid = std::process::id();
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true)
            .open(format!("gamepad-focus-{pid}.log")) {
            let _ = writeln!(f, "{:?} pid={pid} gamepad_allowed={allowed}", std::time::SystemTime::now());
        }
    }
    allowed
}

pub struct GameInputManager {
    pub allow_background_gamepad: bool,`],
  ['controllers: Vec::new(),', 'controllers: Vec::new(),\n            allow_background_gamepad: false,'],
  ['pub(crate) fn finalize_events(&mut self) {', `pub(crate) fn finalize_events(&mut self) {
        #[cfg(windows)]
        if !self.allow_background_gamepad && !self.controllers.is_empty() && !owns_foreground() {
            for controller in &mut self.controllers {
                controller.clear_background_input();
            }
            return;
        }`]
]);
edit('client/src/saves/config.rs', [
  ['pub controller_index: Option<usize>,', 'pub controller_index: Option<usize>,\n    pub background_input: bool,'],
  ['controller_index: None,', 'controller_index: None,\n            background_input: false,'],
  ['config.controller_index = properties.get("Index")', 'config.background_input = properties.get("BackgroundInput").is_some_and(|v| v.trim().eq_ignore_ascii_case("true"));\n            config.controller_index = properties.get("Index")'],
  ['writeln!(f, "[Controller]")?;', 'writeln!(f, "[Controller]")?;\n        writeln!(f, "BackgroundInput = {}", self.background_input)?;']
]);
edit('client/src/resources/globals.rs', [
  ['let config = Config::load(&assets);', `let config = Config::load(&assets);
        game_io.input_mut().allow_background_gamepad = config.background_input;
        log::info!("Controller focus v2 BackgroundInput = {}", config.background_input);`]
]);
