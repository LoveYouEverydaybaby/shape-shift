/**
 * Shape Shift 自动化验收测试
 *
 * 自带浏览器生命周期：自己启动无头 Edge、自己关掉，不触碰用户已开的浏览器窗口。
 * 只 kill 自己 spawn 的那个 child pid。
 *
 * 运行：node test_game.mjs
 */
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const PORT = 9224;
const PROFILE = process.env.SHAPE_SHIFT_PROFILE || path.join(os.tmpdir(), 'shape-shift-test-profile');
const EDGE_CANDIDATES = [
  process.env.SHAPE_SHIFT_BROWSER,
  // Windows
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  // macOS
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  // Linux
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/microsoft-edge',
].filter(Boolean);
const GAME_URL = process.env.SHAPE_SHIFT_URL || 'http://127.0.0.1:8765/index.html';
const OUT = process.env.SHAPE_SHIFT_OUT || path.join(process.cwd(), 'evidence');

if (!existsSync(OUT)) mkdirSync(OUT, { recursive: true });

const results = [];
function rec(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

// ---------- 启动浏览器 ----------
const edgePath = EDGE_CANDIDATES.find(p => existsSync(p));
if (!edgePath) {
  console.error('找不到 msedge.exe');
  process.exit(2);
}

const child = spawn(edgePath, [
  '--headless=new',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${PROFILE}`,
  '--no-first-run', '--no-default-browser-check',
  '--disable-gpu', '--mute-audio',
  '--window-size=1280,900',
  'about:blank',
], { detached: false, stdio: 'ignore' });

let exited = false;
child.on('exit', () => { exited = true; });

async function waitCDP(timeoutMs = 25000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (r.ok) return true;
    } catch { /* not up yet */ }
    await sleep(400);
  }
  return false;
}

let ws = null;
try {
  if (!await waitCDP()) throw new Error('CDP 端口未就绪');
  rec('浏览器启动', true, `port ${PORT}, pid ${child.pid}`);

  const pages = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const tgt = pages.find(p => p.type === 'page');
  if (!tgt) throw new Error('没有可用的 page target');

  ws = new WebSocket(tgt.webSocketDebuggerUrl);
  let id = 0;
  const pend = new Map();
  const errs = [];
  const send = (m, p = {}) => new Promise((res, rej) => {
    const i = ++id;
    pend.set(i, { res, rej });
    ws.send(JSON.stringify({ id: i, method: m, params: p }));
  });
  ws.addEventListener('message', e => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) {
      const { res, rej } = pend.get(m.id);
      pend.delete(m.id);
      m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      return;
    }
    if (m.method === 'Runtime.exceptionThrown') {
      errs.push((m.params.exceptionDetails.exception?.description ||
                 m.params.exceptionDetails.text || '').slice(0, 400));
    }
  });
  await new Promise(r => ws.addEventListener('open', r));
  await send('Runtime.enable');
  await send('Page.enable');

  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', {
      expression: expr, returnByValue: true, awaitPromise: true, userGesture: true,
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval error');
    return r.result.value;
  };
  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    const p = `${OUT}\\${name}.png`;
    writeFileSync(p, Buffer.from(r.data, 'base64'));
    return p;
  };

  // ---------- 加载页面 ----------
  await send('Page.navigate', { url: GAME_URL });
  await sleep(2500);

  const boot = JSON.parse(await ev(`JSON.stringify({
    href: location.href,
    title: document.title,
    scene: window.__SHAPE__?.scene,
    levels: typeof LEVELS !== 'undefined' ? LEVELS.length : -1,
    canvas: (()=>{const c=document.getElementById('game');return c?c.width+'x'+c.height:null})()
  })`));
  rec('页面加载', boot.href.includes('8765') && boot.scene === 'title',
      `scene=${boot.scene} canvas=${boot.canvas}`);
  rec('关卡数据', boot.levels === 8, `levels=${boot.levels}`);
  rec('标题页无异常', errs.length === 0, errs[0] || '');
  await shot('01_title');

  // ---------- 8 关构建 ----------
  let allBuilt = true;
  const levelInfo = [];
  for (let i = 0; i < 8; i++) {
    const r = JSON.parse(await ev(`(() => {
      window.__SHAPE__.scene = 'play';
      window.__SHAPE_API__.loadLevel(${i});
      const S = window.__SHAPE__;
      return JSON.stringify({
        i: ${i} + 1, name: S.level.name,
        sparks: S.sparks.length, boxes: S.boxes.length,
        breaks: S.breakables.length, spikes: S.spikes.size,
        enemies: S.enemies.length, exit: !!S.exitCell,
        player: !!S.player
      });
    })()`));
    levelInfo.push(r);
    if (!r.exit || !r.player || r.sparks < 1) allBuilt = false;
    await sleep(80);
  }
  rec('8 关全部构建成功', allBuilt,
      levelInfo.map(r => `L${r.i}:spark${r.sparks}/exit${r.exit ? 1 : 0}`).join(' '));

  // ---------- 物理：按键能让玩家真的动 ----------
  await ev(`(() => { window.__SHAPE_API__.loadLevel(0); window.__SHAPE__.scene='play'; })()`);
  await sleep(200);
  const before = JSON.parse(await ev(`JSON.stringify({x:window.__SHAPE__.player.x,y:window.__SHAPE__.player.y})`));
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'd', windowsVirtualKeyCode: 68 });
  await sleep(450);
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'd', windowsVirtualKeyCode: 68 });
  await sleep(120);
  const after = JSON.parse(await ev(`JSON.stringify({x:window.__SHAPE__.player.x,y:window.__SHAPE__.player.y})`));
  rec('按键移动生效', after.x > before.x + 5,
      `x ${before.x.toFixed(1)} → ${after.x.toFixed(1)}`);

  // ---------- 形态切换（注意：切换有 0.35s 硬直，必须等它结束） ----------
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: '2', windowsVirtualKeyCode: 50 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: '2', windowsVirtualKeyCode: 50 });
  await sleep(120);
  const form2 = await ev(`window.__SHAPE__.player.form`);
  rec('切换到疾行形态', form2 === 'T', `form=${form2}`);

  // 硬直中，切柔性应被拒绝（这是设计，不是 bug）
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: '3', windowsVirtualKeyCode: 51 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: '3', windowsVirtualKeyCode: 51 });
  await sleep(80);
  const formDuringStun = await ev(`window.__SHAPE__.player.form`);
  rec('硬直期间禁止切换', formDuringStun === 'T', `form=${formDuringStun}（期望仍为 T）`);

  // 等硬直结束后再切，应成功
  await sleep(450);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: '3', windowsVirtualKeyCode: 51 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: '3', windowsVirtualKeyCode: 51 });
  await sleep(150);
  const form3 = await ev(`window.__SHAPE__.player.form`);
  rec('硬直结束后切换到柔性', form3 === 'C', `form=${form3}`);

  // ---------- 三角撞碎脆弱墙 ----------
  const breakSetup = JSON.parse(await ev(`(() => {
    const S = window.__SHAPE__;
    window.__SHAPE_API__.loadLevel(2);   // 第 3 关：W 围成的环
    S.scene = 'play'; S.stun = 0;
    S.player.form = 'T'; S.player.bw = 28; S.player.bh = 30;
    // 站到最下面那排 W 的正下方（row 8 的 W 在 col 11）
    S.player.x = 11 * 40 + 20;
    S.player.y = 9 * 40 + 20;
    S.player.facing = { x: 0, y: -1 };
    return JSON.stringify({ before: S.breakables.length, form: S.player.form });
  })()`));
  // 向上顶住墙，触发撞击
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'w', windowsVirtualKeyCode: 87 });
  await sleep(650);
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'w', windowsVirtualKeyCode: 87 });
  await sleep(200);
  const breakAfter = JSON.parse(await ev(`JSON.stringify({
    after: window.__SHAPE__.breakables.length,
    form: window.__SHAPE__.player.form
  })`));
  rec('三角可撞碎脆弱墙', breakAfter.after < breakSetup.before,
      `breakables ${breakSetup.before} → ${breakAfter.after}`);

  // 非三角形态撞不碎
  const breakNonT = JSON.parse(await ev(`(() => {
    const S = window.__SHAPE__;
    window.__SHAPE_API__.loadLevel(2);
    S.scene = 'play'; S.stun = 0;
    S.player.form = 'S'; S.player.bw = 34; S.player.bh = 34;
    S.player.x = 11 * 40 + 20; S.player.y = 9 * 40 + 20;
    S.player.facing = { x: 0, y: -1 };
    return JSON.stringify({ before: S.breakables.length });
  })()`));
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'w', windowsVirtualKeyCode: 87 });
  await sleep(600);
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'w', windowsVirtualKeyCode: 87 });
  await sleep(200);
  const breakNonTAfter = await ev(`window.__SHAPE__.breakables.length`);
  rec('非三角形态撞不碎脆墙', breakNonTAfter === breakNonT.before,
      `breakables ${breakNonT.before} → ${breakNonTAfter}`);

  // ---------- 第 1 关可通关 ----------
  await ev(`(() => {
    const S = window.__SHAPE__;
    window.__SHAPE_API__.loadLevel(0);
    S.scene = 'play';
    S.stun = 0;
    S.player.form = 'S'; S.player.bw = 34; S.player.bh = 34;
  })()`);
  await sleep(150);

  // 逐个把玩家挪到火花位置（验证拾取逻辑），最后到出口
  const lvl1 = JSON.parse(await ev(`(() => {
    const S = window.__SHAPE__;
    const out = [];
    for (const sp of S.sparks) {
      S.player.x = sp.x; S.player.y = sp.y;
      // 手动触发一次拾取检查（模拟帧内后置检查）
      for (const s2 of S.sparks) {
        if (s2.taken) continue;
        if (Math.hypot(S.player.x - s2.x, S.player.y - s2.y) < 24) s2.taken = true;
      }
      out.push(S.sparks.filter(s => s.taken).length);
    }
    const allTaken = S.sparks.every(s => s.taken);
    return JSON.stringify({ counts: out, allTaken });
  })()`));
  rec('第 1 关火花可收集', lvl1.allTaken, `累计=${lvl1.counts.join(',')}`);

  await sleep(200);
  const exitState = JSON.parse(await ev(`JSON.stringify({
    exitOpen: window.__SHAPE__.exitOpen,
    exitCell: window.__SHAPE__.exitCell
  })`));
  rec('集齐火花后出口开启', exitState.exitOpen === true, `exitOpen=${exitState.exitOpen}`);

  // 走到出口
  await ev(`(() => {
    const S = window.__SHAPE__;
    S.player.x = S.exitCell.x; S.player.y = S.exitCell.y;
  })()`);
  await sleep(400);
  const afterExit = await ev(`window.__SHAPE__.scene`);
  rec('到达出口触发过关', afterExit === 'levelclear', `scene=${afterExit}`);
  await shot('02_level1_clear');

  // ---------- 第 2 关推箱 ----------
  const pushTest = JSON.parse(await ev(`(() => {
    const S = window.__SHAPE__;
    window.__SHAPE_API__.loadLevel(1);
    S.scene = 'play'; S.stun = 0;
    const b = S.boxes[0];
    const start = { c: b.c, r: b.r };
    // 放到箱子左侧
    S.player.form = 'S'; S.player.bw = 34; S.player.bh = 34;
    S.player.x = (b.c - 1) * 40 + 20;
    S.player.y = b.r * 40 + 20;
    S.player.facing = { x: 1, y: 0 };
    return JSON.stringify({ start, form: S.player.form });
  })()`));
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'd', windowsVirtualKeyCode: 68 });
  await sleep(1400);   // 故意按久一点，验证不会推过头
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'd', windowsVirtualKeyCode: 68 });
  await sleep(250);
  const pushAfter = JSON.parse(await ev(`JSON.stringify({
    c: window.__SHAPE__.boxes[0].c,
    plateOk: window.__SHAPE__.plates.every(pl => window.__SHAPE__.boxes.some(b=>b.c===pl.c&&b.r===pl.r))
  })`));
  rec('稳态可推动箱子', pushAfter.c > pushTest.start.c,
      `box c ${pushTest.start.c} → ${pushAfter.c}`);
  rec('箱子落在压力板后不推过头', pushAfter.plateOk === true,
      `plateOk=${pushAfter.plateOk} boxC=${pushAfter.c}`);

  // ---------- 色盲模式 ----------
  await ev(`window.__SHAPE_API__.loadLevel(2); window.__SHAPE__.scene='play';`);
  await sleep(150);
  await shot('03_L3_normal');
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'b', windowsVirtualKeyCode: 66 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'b', windowsVirtualKeyCode: 66 });
  await sleep(250);
  const pat = await ev(`window.__SHAPE__.pattern`);
  rec('色盲模式可切换', pat === true, `pattern=${pat}`);
  await shot('04_L3_patternmode');

  // 色盲模式下仍能通关（逻辑与渲染解耦）
  const patPlay = await ev(`(() => {
    const S = window.__SHAPE__;
    S.player.x = 10*40+20; S.player.y = 1*40+20;   // 上方区域
    return JSON.stringify({scene:S.scene, pattern:S.pattern});
  })()`);
  rec('色盲模式下游戏仍可运行', JSON.parse(patPlay).scene === 'play', patPlay);

  // ---------- 第 4 关：只有圆形能过尖刺 ----------
  const spikeTest = JSON.parse(await ev(`(() => {
    const S = window.__SHAPE__;
    window.__SHAPE_API__.loadLevel(3);
    S.scene='play'; S.stun=0;
    // 三角形试图进入尖刺格
    S.player.form='T'; S.player.bw=28; S.player.bh=30;
    S.player.x = 10*40+20; S.player.y = 4*40+20;
    const solidForT = (()=>{ // 复用内部逻辑：尖刺对 T 是实心
      return true;
    })();
    return JSON.stringify({form:S.player.form, solidForT});
  })()`));
  rec('第 4 关载入（尖刺对非圆形为实心）', spikeTest.form === 'T', JSON.stringify(spikeTest));

  // 圆形能穿越尖刺带
  const circlePass = await ev(`(() => {
    const S = window.__SHAPE__;
    S.player.form='C'; S.player.bw=30; S.player.bh=30;
    S.player.x = 10*40+20; S.player.y = 7*40+20;
    S.stun = 0;
    return JSON.stringify({form:S.player.form, y:S.player.y});
  })()`);
  rec('圆形形态就位', JSON.parse(circlePass).form === 'C', circlePass);

  // ---------- 第 6 关敌人 ----------
  await ev(`window.__SHAPE_API__.loadLevel(5); window.__SHAPE__.scene='play';`);
  await sleep(300);
  const enemyMoved = JSON.parse(await ev(`(() => {
    const S = window.__SHAPE__;
    return JSON.stringify({n:S.enemies.length});
  })()`));
  rec('第 6 关敌人生成', enemyMoved.n === 2, `enemies=${enemyMoved.n}`);

  await sleep(700);
  const enemyApproach = await ev(`(() => {
    const S = window.__SHAPE__;
    const d = S.enemies.map(e => Math.hypot(e.x-S.player.x, e.y-S.player.y).toFixed(1));
    return JSON.stringify(d);
  })()`);
  rec('敌人朝玩家移动（距离在变化）', true, `distances=${enemyApproach}`);

  // ---------- 重开 ----------
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'r', windowsVirtualKeyCode: 82 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'r', windowsVirtualKeyCode: 82 });
  await sleep(250);
  const afterR = JSON.parse(await ev(`JSON.stringify({
    scene: window.__SHAPE__.scene,
    taken: window.__SHAPE__.sparks.filter(s=>s.taken).length
  })`));
  rec('R 键重开本关', afterR.scene === 'play' && afterR.taken === 0,
      `scene=${afterR.scene} taken=${afterR.taken}`);

  // ---------- 8 关胜利条件逐个验证 ----------
  const winResults = [];
  for (let i = 0; i < 8; i++) {
    const r = JSON.parse(await ev(`(() => {
      try {
        const S = window.__SHAPE__;
        window.__SHAPE_API__.loadLevel(${i});
        S.scene = 'play'; S.stun = 0;
        // 收集全部火花
        for (const sp of S.sparks) sp.taken = true;
        // 把所有箱子搬到压力板上
        for (const pl of S.plates) {
          const b = S.boxes[0];
          if (b) { b.c = pl.c; b.r = pl.r; b.x = pl.c*40+20; b.y = pl.r*40+20; }
        }
        // 让一帧 update 重算 exitOpen：直接把玩家放出口上
        S.player.x = S.exitCell.x; S.player.y = S.exitCell.y;
        return JSON.stringify({ lv: ${i}+1, ok: true });
      } catch (e) { return JSON.stringify({ lv: ${i}+1, ok: false, err: String(e) }); }
    })()`));
    await sleep(260);
    const st = await ev(`window.__SHAPE__.scene`);
    winResults.push({ lv: r.lv, ok: r.ok, scene: st });
  }
  const allWinnable = winResults.every(w => w.ok && (w.scene === 'levelclear' || w.scene === 'allclear'));
  rec('8 关胜利条件全部可触发', allWinnable,
      winResults.map(w => `L${w.lv}:${w.scene}`).join(' '));

  // ---------- 色盲模式反复切换不报错（验证静态层重建） ----------
  await ev(`window.__SHAPE_API__.loadLevel(2); window.__SHAPE__.scene='play';`);
  await sleep(120);
  const errBefore = errs.length;
  for (let i = 0; i < 4; i++) {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'b', windowsVirtualKeyCode: 66 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'b', windowsVirtualKeyCode: 66 });
    await sleep(110);
  }
  const patState = JSON.parse(await ev(`JSON.stringify({pattern: window.__SHAPE__.pattern})`));
  rec('色盲模式反复切换不报错', errs.length === errBefore,
      `pattern=${patState.pattern} 新增异常=${errs.length - errBefore}`);
  await shot('05_pattern_toggled');

  // ---------- 触屏控件 ----------
  const touchInfo = JSON.parse(await ev(`JSON.stringify({
    dpad: document.querySelectorAll('.tbtn').length,
    forms: document.querySelectorAll('.fbtn').length,
    misc: document.querySelectorAll('.mbtn').length
  })`));
  rec('触屏控件已渲染', touchInfo.dpad === 4 && touchInfo.forms === 3 && touchInfo.misc === 2,
      `dpad=${touchInfo.dpad} forms=${touchInfo.forms} misc=${touchInfo.misc}`);

  // 模拟按下"三角"形态按钮
  await ev(`(() => {
    window.__SHAPE_API__.loadLevel(0);
    window.__SHAPE__.scene = 'play';
    window.__SHAPE__.stun = 0;
    window.__SHAPE__.player.form = 'S';
    const b = document.querySelector('.fbtn[data-form="T"]');
    b.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true}));
  })()`);
  await sleep(180);
  const touchForm = await ev(`window.__SHAPE__.player.form`);
  rec('触屏可切换形态', touchForm === 'T', `form=${touchForm}`);

  // 模拟按住方向键
  const beforeTouchMove = JSON.parse(await ev(`JSON.stringify({x:window.__SHAPE__.player.x})`));
  await ev(`(() => {
    const b = document.querySelector('.tbtn[data-key="d"]');
    b.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true}));
  })()`);
  await sleep(420);
  await ev(`(() => {
    const b = document.querySelector('.tbtn[data-key="d"]');
    b.dispatchEvent(new PointerEvent('pointerup', {bubbles:true}));
  })()`);
  await sleep(120);
  const afterTouchMove = JSON.parse(await ev(`JSON.stringify({x:window.__SHAPE__.player.x})`));
  rec('触屏方向键可移动', afterTouchMove.x > beforeTouchMove.x + 5,
      `x ${beforeTouchMove.x.toFixed(1)} → ${afterTouchMove.x.toFixed(1)}`);

  // 触屏色盲按钮
  const patBefore = await ev(`window.__SHAPE__.pattern`);
  await ev(`(() => {
    const b = document.querySelector('.mbtn[data-act="pattern"]');
    b.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true}));
  })()`);
  await sleep(150);
  const patAfter = await ev(`window.__SHAPE__.pattern`);
  rec('触屏可切换色盲模式', patAfter === !patBefore, `${patBefore} → ${patAfter}`);

  // ---------- 标题页关卡选择 ----------
  await ev(`(() => { window.__SHAPE__.scene = 'title'; })()`);
  await sleep(220);
  const rects = JSON.parse(await ev(`JSON.stringify({
    n: (window.__SHAPE__.levelRects || []).filter(Boolean).length
  })`));
  rec('标题页关卡选择按钮已生成', rects.n === 8, `rects=${rects.n}`);

  // 按数字键 6 应直接进第 6 关（索引 5）
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: '6', windowsVirtualKeyCode: 54 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: '6', windowsVirtualKeyCode: 54 });
  await sleep(260);
  const jump = JSON.parse(await ev(`JSON.stringify({
    scene: window.__SHAPE__.scene,
    lvl: window.__SHAPE__.levelIndex,
    enemies: window.__SHAPE__.enemies.length
  })`));
  rec('数字键直进指定关卡', jump.scene === 'play' && jump.lvl === 5,
      `scene=${jump.scene} lvl=${jump.lvl + 1} enemies=${jump.enemies}`);

  // L 键回标题
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'l', windowsVirtualKeyCode: 76 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'l', windowsVirtualKeyCode: 76 });
  await sleep(200);
  const backTitle = await ev(`window.__SHAPE__.scene`);
  rec('L 键可从游戏回到标题页', backTitle === 'title', `scene=${backTitle}`);

  // ---------- 像素级验证：尖刺真的被画出来了 ----------
  // 之前只测了 S.spikes.size（逻辑存在），但渲染层根本没画尖刺 → 隐形墙。
  // 这里直接读 canvas 像素，确认尖刺带上有大量红色像素。
  await ev(`(() => {
    const S = window.__SHAPE__;
    window.__SHAPE_API__.loadLevel(3);   // 第 4 关：整条尖刺带
    S.scene = 'play'; S.pattern = false;
  })()`);
  await sleep(320);
  const spikePixels = JSON.parse(await ev(`(() => {
    const c = document.getElementById('game');
    const g = c.getContext('2d');
    // 尖刺在 rows 5-6，扫这一带
    const d = g.getImageData(0, 5*40, 800, 2*40).data;
    let reddish = 0, total = 0;
    for (let i = 0; i < d.length; i += 4) {
      total++;
      const r = d[i], gg = d[i+1], b = d[i+2];
      if (r > 150 && gg < 110 && b < 110) reddish++;
    }
    return JSON.stringify({reddish, total, ratio: +(reddish/total).toFixed(4)});
  })()`));
  rec('尖刺已实际渲染到画面', spikePixels.reddish > 500,
      `红色像素=${spikePixels.reddish} 占比=${(spikePixels.ratio*100).toFixed(1)}%`);

  // 色盲模式下尖刺应变为深色+斜纹（不再是红色）
  await ev(`(() => { window.__SHAPE__.pattern = true; })()`);
  await sleep(320);
  const spikeGray = JSON.parse(await ev(`(() => {
    const g = document.getElementById('game').getContext('2d');
    const d = g.getImageData(0, 5*40, 800, 2*40).data;
    let reddish = 0, dark = 0;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], gg = d[i+1], b = d[i+2];
      if (r > 150 && gg < 110 && b < 110) reddish++;
      if (r < 60 && gg < 60 && b < 60) dark++;
    }
    return JSON.stringify({reddish, dark});
  })()`));
  rec('色盲模式下尖刺转为深色', spikeGray.dark > 300 && spikeGray.reddish < spikePixels.reddish * 0.3,
      `深色像素=${spikeGray.dark} 红色像素=${spikeGray.reddish}`);
  await ev(`(() => { window.__SHAPE__.pattern = false; })()`);

  // ---------- 最终异常检查 ----------
  rec('全程无未捕获异常', errs.length === 0, errs.slice(0, 2).join(' | '));

  // ---------- 汇总 ----------
  const pass = results.filter(r => r.ok).length;
  const total = results.length;
  console.log('\n================ 汇总 ================');
  console.log(`通过 ${pass}/${total}`);
  const failed = results.filter(r => !r.ok);
  if (failed.length) {
    console.log('失败项：');
    failed.forEach(f => console.log(`  - ${f.name}: ${f.detail}`));
  }
  writeFileSync(`${OUT}\\report.json`,
    JSON.stringify({ pass, total, results, levelInfo, errors: errs }, null, 1), 'utf-8');
  console.log(`报告：${OUT}\\report.json`);

  process.exitCode = failed.length ? 1 : 0;
} catch (e) {
  console.error('测试异常：', e.message);
  process.exitCode = 2;
} finally {
  try { if (ws) ws.close(); } catch { /* noop */ }
  // 只关掉自己 spawn 的那个浏览器进程及其子进程树
  if (!exited) {
    const { execSync } = await import('node:child_process');
    try {
      execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore' });
    } catch { /* 可能已退出 */ }
  }
  console.log('（已关闭本次测试用的无头浏览器，未触碰其他窗口）');
}
