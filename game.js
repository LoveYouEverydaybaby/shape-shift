/* Shape Shift — 主程序
 *
 * 设计要点（详见 tech_spec.md）：
 *  - 固定步长 60Hz + 累加器，避免卡顿穿墙
 *  - AABB 碰撞 + 分轴移动，贴墙可顺滑滑动
 *  - 所有关键信息四通道编码：形状 / 轮廓 / 动画 / 运动
 *  - 色盲模式：灰阶 + 斜纹，不靠颜色也能玩
 *  - 音效全部 WebAudio 合成，零外部文件
 */

(() => {
  'use strict';

  // ===== 常量 =====
  const TILE = 40;
  const COLS = 20;
  const ROWS = 12;
  const W = COLS * TILE;   // 800
  const H = ROWS * TILE;   // 480
  const STEP = 1 / 60;
  const STUN_TIME = 0.35;

  // 配色（经色盲模拟量化验证：四种视觉下最小两两距离均 >145）
  const COLOR = {
    bg: '#F5F6F8',
    grid: 'rgba(20,24,32,0.045)',
    player: '#191923',
    hazard: '#D72D2D',
    pickup: '#5FD2F0',
    pushable: '#FAF5D2',
    wall: '#8A919C',
    wallDark: '#6E757F',
    plate: '#B9A26F',
    exit: '#5FD2F0',
    exitLocked: '#9AA1AB',
    ink: '#191923',
    paper: '#FFFFFF',
  };

  // 三形态参数
  const FORMS = {
    S: { key: 'S', name: '稳态', speed: 180, bw: 34, bh: 34 },
    T: { key: 'T', name: '疾行', speed: 288, bw: 28, bh: 30 },
    C: { key: 'C', name: '柔性', speed: 135, bw: 30, bh: 30 },
  };
  const FORM_ORDER = ['S', 'T', 'C'];

  const ENEMY_SPEED = 90;
  const PUSH_CD = 0.18;       // 推箱节流：一次只推进一格
  // 第 7 关：火花循环闪烁（4.0s 可见 + 1.2s 隐藏），制造时间压力
  const SPARK_CYCLE = 5.2;
  const SPARK_VISIBLE = 4.0;

  // ===== 画布 =====
  const canvas = document.getElementById('game');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  // 静态层离屏画布
  const stat = document.createElement('canvas');
  stat.width = W;
  stat.height = H;
  const sctx = stat.getContext('2d');

  // ===== 音效（WebAudio 合成，无文件）=====
  const Audio_ = {
    ctx: null,
    muted: false,
    init() {
      if (this.ctx) return;
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      this.ctx = new AC();
    },
    blip(type, f0, f1, dur, vol) {
      if (this.muted || !this.ctx) return;
      const t = this.ctx.currentTime;
      const o = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      o.type = type;
      o.frequency.setValueAtTime(f0, t);
      if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(30, f1), t + dur);
      g.gain.setValueAtTime(vol, t);
      g.gain.exponentialRampToValueAtTime(0.0008, t + dur);
      o.connect(g);
      g.connect(this.ctx.destination);
      o.start(t);
      o.stop(t + dur + 0.02);
    },
    pickup() { this.blip('square', 440, 880, 0.08, 0.10); },
    shift() { this.blip('triangle', 660, 440, 0.06, 0.09); },
    brk() { this.blip('sawtooth', 220, 60, 0.10, 0.10); },
    hurt() { this.blip('sawtooth', 330, 110, 0.25, 0.12); },
    win() {
      if (this.muted || !this.ctx) return;
      const t = this.ctx.currentTime;
      [523, 659, 784].forEach((f, i) => {
        const o = this.ctx.createOscillator();
        const g = this.ctx.createGain();
        o.type = 'square';
        o.frequency.setValueAtTime(f, t + i * 0.09);
        g.gain.setValueAtTime(0.001, t + i * 0.09);
        g.gain.linearRampToValueAtTime(0.09, t + i * 0.09 + 0.01);
        g.gain.exponentialRampToValueAtTime(0.0008, t + i * 0.09 + 0.16);
        o.connect(g);
        g.connect(this.ctx.destination);
        o.start(t + i * 0.09);
        o.stop(t + i * 0.09 + 0.18);
      });
    },
  };

  // ===== 全局状态 =====
  const S = {
    scene: 'title',        // title | play | levelclear | allclear | dead
    levelIndex: 0,
    level: null,
    player: null,
    boxes: [],
    plates: [],
    sparks: [],
    enemies: [],
    breakables: [],        // 脆弱墙格子 {c,r}
    spikes: [],            // 尖刺坐标集合 Set("c,r")
    walls: new Set(),      // 墙 Set("c,r")
    exitCell: null,
    exitOpen: false,
    pattern: false,        // 色盲模式
    stun: 0,
    shake: 0,
    particles: [],
    time: 0,
    deathMsg: '',
    keys: {},
    rHold: 0,
    pushCd: 0,
    levelRects: [],       // 标题页关卡选择按钮的命中框（渲染时填充）
    sparkTimer: 0,
  };

  const key = (c, r) => c + ',' + r;

  // ===== 关卡加载 =====
  function loadLevel(idx) {
    const lv = LEVELS[idx];
    S.levelIndex = idx;
    S.level = lv;
    S.walls.clear();
    S.spikes = new Set();
    S.breakables = [];
    S.boxes = [];
    S.plates = [];
    S.sparks = [];
    S.enemies = [];
    S.particles = [];
    S.exitOpen = false;
    S.exitCell = null;
    S.stun = 0;
    S.pushCd = 0;
    S.shake = 0;
    S.time = 0;
    S.sparkTimer = 0;

    let spawn = { c: 1, r: 1 };
    for (let r = 0; r < lv.grid.length; r++) {
      const row = lv.grid[r];
      for (let c = 0; c < row.length; c++) {
        const ch = row[c];
        const px = c * TILE + TILE / 2;
        const py = r * TILE + TILE / 2;
        switch (ch) {
          case 'P': spawn = { c, r }; break;
          case '#': S.walls.add(key(c, r)); break;
          case 'W': S.breakables.push({ c, r }); break;
          case 'X': S.spikes.add(key(c, r)); break;
          case 'B': S.boxes.push({ c, r, x: px, y: py, bw: 34, bh: 34 }); break;
          case 'b': S.plates.push({ c, r, x: px, y: py }); break;
          case 'o': S.sparks.push({ c, r, x: px, y: py, taken: false, t: 0 }); break;
          case 'E': S.enemies.push({ c, r, x: px, y: py, bw: 26, bh: 26 }); break;
          case 'g': case 'G': S.exitCell = { c, r, x: px, y: py }; break;
          default: break;
        }
      }
    }
    const p = FORMS.S;
    S.player = {
      x: spawn.c * TILE + TILE / 2,
      y: spawn.r * TILE + TILE / 2,
      bw: p.bw, bh: p.bh,
      form: 'S',
      facing: { x: 1, y: 0 },
    };
    buildStatic();
  }

  // 静态层（墙/尖刺/脆墙/出口底座）预渲染
  function buildStatic() {
    sctx.clearRect(0, 0, W, H);
    sctx.fillStyle = COLOR.bg;
    sctx.fillRect(0, 0, W, H);

    // 极淡网格
    sctx.strokeStyle = COLOR.grid;
    sctx.lineWidth = 1;
    for (let c = 0; c <= COLS; c++) {
      sctx.beginPath(); sctx.moveTo(c * TILE, 0); sctx.lineTo(c * TILE, H); sctx.stroke();
    }
    for (let r = 0; r <= ROWS; r++) {
      sctx.beginPath(); sctx.moveTo(0, r * TILE); sctx.lineTo(W, r * TILE); sctx.stroke();
    }

    // 墙
    for (const k of S.walls) {
      const [c, r] = k.split(',').map(Number);
      drawWallTile(sctx, c, r);
    }
    // 脆弱墙
    for (const b of S.breakables) drawCrackTile(sctx, b.c, b.r);
    // 压力板
    for (const pl of S.plates) drawPlate(sctx, pl);
  }

  function drawWallTile(g, c, r) {
    const x = c * TILE, y = r * TILE;
    g.fillStyle = COLOR.wall;
    g.fillRect(x + 1, y + 1, TILE - 2, TILE - 2);
    g.fillStyle = COLOR.wallDark;
    g.fillRect(x + 1, y + 1, TILE - 2, 4);
    g.fillRect(x + 1, y + 1, 4, TILE - 2);
  }

  function drawCrackTile(g, c, r) {
    const x = c * TILE, y = r * TILE;
    const gray = S.pattern;
    // 土黄底（明度居中，色盲下仍与墙区分开）；色盲模式改为白底黑纹
    g.fillStyle = gray ? '#FFFFFF' : '#B9A88C';
    g.fillRect(x + 2, y + 2, TILE - 4, TILE - 4);
    // 裂纹图案 —— 这是"可通过"的第二通道
    g.strokeStyle = gray ? '#111111' : '#6B5C45';
    g.lineWidth = 2.5;
    g.beginPath();
    g.moveTo(x + 8, y + 6);  g.lineTo(x + 18, y + 20); g.lineTo(x + 12, y + 30); g.lineTo(x + 26, y + 34);
    g.moveTo(x + 18, y + 20); g.lineTo(x + 32, y + 14);
    g.stroke();
    // 色盲模式再加斜纹，第三通道
    if (gray) {
      g.save();
      g.beginPath();
      g.rect(x + 2, y + 2, TILE - 4, TILE - 4);
      g.clip();
      g.strokeStyle = 'rgba(17,17,17,0.35)';
      g.lineWidth = 2;
      for (let i = -TILE; i < TILE * 2; i += 8) {
        g.beginPath();
        g.moveTo(x + i, y);
        g.lineTo(x + i + TILE, y + TILE);
        g.stroke();
      }
      g.restore();
      g.strokeStyle = '#111111';
      g.lineWidth = 2;
      g.strokeRect(x + 2, y + 2, TILE - 4, TILE - 4);
    }
  }

  function drawPlate(g, pl) {
    g.save();
    g.strokeStyle = S.pattern ? '#111111' : COLOR.plate;
    g.lineWidth = 3;
    g.setLineDash([5, 4]);
    g.beginPath();
    g.arc(pl.x, pl.y, 14, 0, Math.PI * 2);
    g.stroke();
    if (S.pattern) {
      // 色盲模式：加一圈实线，避免与其它虚线元素混淆
      g.setLineDash([]);
      g.beginPath();
      g.arc(pl.x, pl.y, 8, 0, Math.PI * 2);
      g.stroke();
    }
    g.restore();
  }

  // 尖刺：三根三角齿 + 粗黑描边 + 脉冲（三通道，色盲可辨）
  // 注意：必须画在动态层，因为脉冲要用当前时间；静态层只在关卡加载时渲染一次。
  function drawSpikeTile(g, c, r, t, gray) {
    const x = c * TILE, y = r * TILE;
    const pulse = 1 + Math.sin(t * 7 + c * 0.6 + r * 0.4) * 0.07;
    const baseY = y + TILE - 5;
    const h = TILE * 0.66 * pulse;
    const w = TILE / 3;
    g.save();
    // 底部基座，让尖刺带看起来是一整条
    g.fillStyle = gray ? '#DDDDDD' : 'rgba(215,45,45,0.16)';
    g.fillRect(x, baseY - 2, TILE, 7);

    for (let i = 0; i < 3; i++) {
      const cx = x + w * i + w / 2;
      g.beginPath();
      g.moveTo(cx, baseY - h);
      g.lineTo(cx + w * 0.44, baseY);
      g.lineTo(cx - w * 0.44, baseY);
      g.closePath();
      g.fillStyle = gray ? '#1A1A1A' : COLOR.hazard;
      g.fill();
      g.lineWidth = 3;
      g.strokeStyle = gray ? '#000000' : '#111111';
      g.stroke();
    }

    if (gray) {
      // 色盲模式：叠斜纹，与敌人/其它危险物保持同一套图案语言
      g.beginPath();
      g.rect(x, y + TILE * 0.25, TILE, TILE * 0.75);
      g.clip();
      g.strokeStyle = 'rgba(255,255,255,0.55)';
      g.lineWidth = 2.5;
      for (let i = -TILE; i < TILE * 2; i += 8) {
        g.beginPath();
        g.moveTo(x + i, y);
        g.lineTo(x + i + TILE, y + TILE);
        g.stroke();
      }
    }
    g.restore();
  }

  // ===== 碰撞 =====
  function isSolidFor(c, r, form) {
    if (c < 0 || c >= COLS || r < 0 || r >= ROWS) return true;
    const k = key(c, r);
    if (S.walls.has(k)) return true;
    // 脆弱墙对"所有形态"都是实心：三角必须"撞击"才能开路，
    // 否则三角会直接穿过墙（视觉上墙还在），逻辑与表现不一致。
    for (const b of S.breakables) if (b.c === c && b.r === r) return true;
    if (S.spikes.has(k)) return form !== 'C';
    for (const bx of S.boxes) if (bx.c === c && bx.r === r) return true;
    return false;
  }

  // AABB 与实体格子重叠检测
  function boxCollides(x, y, bw, bh, form) {
    const left = x - bw / 2, right = x + bw / 2;
    const top = y - bh / 2, bottom = y + bh / 2;
    const c0 = Math.floor(left / TILE), c1 = Math.floor((right - 0.01) / TILE);
    const r0 = Math.floor(top / TILE), r1 = Math.floor((bottom - 0.01) / TILE);
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        if (isSolidFor(c, r, form)) {
          // 精确判定矩形是否真的与格子相交
          const tx = c * TILE, ty = r * TILE;
          if (right > tx && left < tx + TILE && bottom > ty && top < ty + TILE) return true;
        }
      }
    }
    return false;
  }

  function wouldBeStuck(form) {
    return boxCollides(S.player.x, S.player.y, FORMS[form].bw, FORMS[form].bh, form);
  }

  // ===== 输入 =====
  window.addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    S.keys[k] = true;
    if ([' ', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'tab'].includes(k)) e.preventDefault();

    // 标题页：数字键 1-8 直接进入对应关卡
    if (S.scene === 'title' && /^[1-8]$/.test(k)) {
      startAt(parseInt(k, 10) - 1);
      return;
    }

    if (k === '1') tryShift('S');
    else if (k === '2') tryShift('T');
    else if (k === '3') tryShift('C');
    else if (k === 'tab') {
      const i = FORM_ORDER.indexOf(S.player.form);
      tryShift(FORM_ORDER[(i + 1) % 3]);
    }
    else if (k === 'r') resetLevel();
    else if (k === 'm') { Audio_.muted = !Audio_.muted; }
    else if (k === 'b') { S.pattern = !S.pattern; buildStatic(); }
    else if (k === 'p' || k === 'escape') { if (S.scene === 'play') S.scene = 'paused'; else if (S.scene === 'paused') S.scene = 'play'; }
    else if (k === 'l' && (S.scene === 'play' || S.scene === 'paused')) { S.scene = 'title'; }

    if (S.scene === 'title' && (k === ' ' || k === 'enter')) startGame();
    else if (S.scene === 'allclear' && (k === ' ' || k === 'enter')) { S.levelIndex = 0; startGame(); }
    else if (S.scene === 'dead' && (k === ' ' || k === 'enter')) resetLevel();
    else if (S.scene === 'levelclear' && (k === ' ' || k === 'enter')) nextLevel();
  });
  window.addEventListener('keyup', (e) => { S.keys[e.key.toLowerCase()] = false; });

  // 触屏/鼠标点击也解锁音频
  canvas.addEventListener('pointerdown', (e) => {
    Audio_.init();
    if (S.scene === 'title') {
      // 点在关卡选择方块上就进那一关，否则从头开始
      const r = canvas.getBoundingClientRect();
      const px = (e.clientX - r.left) * (W / r.width);
      const py = (e.clientY - r.top) * (H / r.height);
      for (let i = 0; i < S.levelRects.length; i++) {
        const b = S.levelRects[i];
        if (b && px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h) {
          startAt(i);
          return;
        }
      }
      startGame();
    }
    else if (S.scene === 'dead') resetLevel();
    else if (S.scene === 'levelclear') nextLevel();
    else if (S.scene === 'allclear') { S.levelIndex = 0; startGame(); }
  });

  function startGame() {
    Audio_.init();
    S.scene = 'play';
    loadLevel(S.levelIndex);
  }
  // 从标题页直接进指定关卡（方便评委快速看到全部内容，也让玩家跳过已通过的关）
  function startAt(index) {
    if (index < 0 || index >= LEVELS.length) return;
    Audio_.init();
    S.levelIndex = index;
    S.scene = 'play';
    loadLevel(index);
  }
  function resetLevel() {
    if (S.scene === 'title') return;
    S.scene = 'play';
    loadLevel(S.levelIndex);
  }
  function nextLevel() {
    if (S.levelIndex + 1 < LEVELS.length) {
      loadLevel(S.levelIndex + 1);
      S.scene = 'play';
    } else {
      S.scene = 'allclear';
    }
  }

  function tryShift(target) {
    if (S.scene !== 'play') return;
    if (S.player.form === target) return;
    if (S.stun > 0) return;
    const f = FORMS[target];
    // 防卡墙：先按目标尺寸试位
    if (boxCollides(S.player.x, S.player.y, f.bw, f.bh, target)) {
      Audio_.blip('square', 180, 120, 0.08, 0.06);
      return;
    }
    S.player.form = target;
    S.player.bw = f.bw;
    S.player.bh = f.bh;
    S.stun = STUN_TIME;
    Audio_.shift();
    spawnParticles(S.player.x, S.player.y, 6, COLOR.player);
  }

  // ===== 更新 =====
  function update(dt) {
    if (S.scene !== 'play') {
      // 仍推进粒子，画面不僵
      updateParticles(dt);
      if (S.shake > 0) S.shake = Math.max(0, S.shake - dt * 30);
      return;
    }
    S.time += dt;
    if (S.stun > 0) S.stun = Math.max(0, S.stun - dt);
    if (S.pushCd > 0) S.pushCd = Math.max(0, S.pushCd - dt);
    if (S.shake > 0) S.shake = Math.max(0, S.shake - dt * 30);
    updateParticles(dt);

    const p = S.player;
    const f = FORMS[p.form];

    // 移动输入
    let dx = 0, dy = 0;
    if (S.keys['a'] || S.keys['arrowleft']) dx -= 1;
    if (S.keys['d'] || S.keys['arrowright']) dx += 1;
    if (S.keys['w'] || S.keys['arrowup']) dy -= 1;
    if (S.keys['s'] || S.keys['arrowdown']) dy += 1;
    if (dx && dy) { const inv = 1 / Math.SQRT2; dx *= inv; dy *= inv; }

    if (S.stun <= 0 && (dx || dy)) {
      p.facing = { x: Math.sign(dx), y: Math.sign(dy) };
      const speed = f.speed;

      // --- 分轴移动：X ---
      const nx = p.x + dx * speed * dt;
      if (!tryMoveWithBox(p, nx, p.y)) {
        if (!boxCollides(nx, p.y, p.bw, p.bh, p.form)) p.x = nx;
      }
      // --- 分轴移动：Y ---
      const ny = p.y + dy * speed * dt;
      if (!tryMoveWithBox(p, p.x, ny)) {
        if (!boxCollides(p.x, ny, p.bw, p.bh, p.form)) p.y = ny;
      }
    }

    // 火花循环闪烁（仅第 7 关：4.0 秒可见 / 1.2 秒隐藏，制造时间压力）
    for (const sp of S.sparks) {
      sp.t += dt;
      if (sp.t >= SPARK_CYCLE) sp.t -= SPARK_CYCLE;
    }

    // 敌人
    for (const en of S.enemies) {
      const ex = p.x - en.x, ey = p.y - en.y;
      const len = Math.hypot(ex, ey) || 1;
      const vx = (ex / len) * ENEMY_SPEED * dt;
      const vy = (ey / len) * ENEMY_SPEED * dt;
      const tx = en.x + vx, ty = en.y + vy;
      if (!enemyBlocked(tx, en.y, en)) en.x = tx;
      if (!enemyBlocked(en.x, ty, en)) en.y = ty;
      en.c = Math.floor(en.x / TILE);
      en.r = Math.floor(en.y / TILE);

      // 接触判定
      if (Math.abs(en.x - p.x) < (en.bw + p.bw) / 2 - 4 &&
          Math.abs(en.y - p.y) < (en.bh + p.bh) / 2 - 4) {
        die('被敌人抓住了');
        return;
      }
    }

    // 压力板 / 出口条件
    const allOnPlate = S.plates.length > 0 &&
      S.plates.every(pl => S.boxes.some(b => b.c === pl.c && b.r === pl.r));
    const allSparks = S.sparks.every(s => s.taken);
    const need = (S.plates.length > 0 ? allOnPlate : true) && allSparks;
    S.exitOpen = need;

    // 到达出口
    if (S.exitOpen && S.exitCell) {
      const d = Math.hypot(p.x - S.exitCell.x, p.y - S.exitCell.y);
      if (d < 26) {
        Audio_.win();
        S.scene = (S.levelIndex + 1 >= LEVELS.length) ? 'allclear' : 'levelclear';
        return;
      }
    }
  }

  function enemyBlocked(x, y, en) {
    const left = x - en.bw / 2, right = x + en.bw / 2;
    const top = y - en.bh / 2, bottom = y + en.bh / 2;
    const c0 = Math.floor(left / TILE), c1 = Math.floor((right - 0.01) / TILE);
    const r0 = Math.floor(top / TILE), r1 = Math.floor((bottom - 0.01) / TILE);
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const k = key(c, r);
        if (S.walls.has(k)) return true;
        if (S.spikes.has(k)) return true;                 // 敌人不穿尖刺
        for (const b of S.breakables) if (b.c === c && b.r === r) return true;
        for (const bx of S.boxes) if (bx.c === c && bx.r === r) return true;
      }
    }
    return false;
  }

  // 尝试推动箱子：返回 true 表示"被箱子挡住了"
  // 采用按格推进 + 节流，避免按住方向键把箱子推过头（压力板会被错过）
  function tryMoveWithBox(p, nx, ny) {
    // 找到玩家朝向方向上、与玩家重叠的箱子
    const dirX = Math.sign(nx - p.x);
    const dirY = Math.sign(ny - p.y);
    const probeX = nx + dirX * (p.bw / 2 + 4);
    const probeY = ny + dirY * (p.bh / 2 + 4);
    let hit = null;
    for (const b of S.boxes) {
      if (Math.abs(b.x - probeX) < TILE * 0.6 && Math.abs(b.y - probeY) < TILE * 0.6) { hit = b; break; }
    }
    if (!hit) return false;

    if (p.form !== 'S') return true;   // 非稳态推不动
    // 已落在压力板上的箱子锁住，避免继续推而错过目标
    if (S.plates.some(pl => pl.c === hit.c && pl.r === hit.r)) return true;
    if (S.pushCd > 0) return true;     // 节流：一次只推一格

    const tc = hit.c + dirX;
    const tr = hit.r + dirY;
    // 目标格是否可放箱子
    if (isSolidFor(tc, tr, 'S')) return true;
    for (const b of S.boxes) { if (b !== hit && b.c === tc && b.r === tr) return true; }

    // 推动（正好一格）
    hit.c = tc; hit.r = tr;
    hit.x = tc * TILE + TILE / 2;
    hit.y = tr * TILE + TILE / 2;
    S.pushCd = PUSH_CD;
    Audio_.blip('triangle', 300, 240, 0.05, 0.05);

    // 破脆墙（三角形态撞墙）
    return false;
  }

  // 撞击脆墙：三角形态移动时若前方是脆墙，击碎它
  function checkBreakWalls(p) {
    if (p.form !== 'T') return;
    const fx = p.x + p.facing.x * (p.bw / 2 + 6);
    const fy = p.y + p.facing.y * (p.bh / 2 + 6);
    const c = Math.floor(fx / TILE), r = Math.floor(fy / TILE);
    for (let i = 0; i < S.breakables.length; i++) {
      if (S.breakables[i].c === c && S.breakables[i].r === r) {
        S.breakables.splice(i, 1);
        buildStatic();
        Audio_.brk();
        S.shake = 4;
        spawnParticles(c * TILE + TILE / 2, r * TILE + TILE / 2, 10, '#B9A88C');
        return;
      }
    }
  }

  function die(msg) {
    S.deathMsg = msg || '被尖刺扎到';
    Audio_.hurt();
    S.shake = 8;
    S.scene = 'dead';
  }

  // 尖刺伤害检查（圆形免疫）
  function checkSpikes(p) {
    if (p.form === 'C') return;
    const left = p.x - p.bw / 2 + 3, right = p.x + p.bw / 2 - 3;
    const top = p.y - p.bh / 2 + 3, bottom = p.y + p.bh / 2 - 3;
    const c0 = Math.floor(left / TILE), c1 = Math.floor((right - 0.01) / TILE);
    const r0 = Math.floor(top / TILE), r1 = Math.floor((bottom - 0.01) / TILE);
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        if (S.spikes.has(key(c, r))) { die('被尖刺扎到'); return; }
      }
    }
  }

  // 火花是否可见（第 7 关会周期性隐藏）
  function sparkVisible(sp) {
    if (S.levelIndex !== 6 || sp.taken) return true;
    return (sp.t % SPARK_CYCLE) < SPARK_VISIBLE;
  }

  // 火花拾取
  function checkPickups(p) {
    for (const sp of S.sparks) {
      if (sp.taken) continue;
      if (!sparkVisible(sp)) continue;
      if (Math.hypot(p.x - sp.x, p.y - sp.y) < 24) {
        sp.taken = true;
        Audio_.pickup();
        spawnParticles(sp.x, sp.y, 8, COLOR.pickup);
      }
    }
  }

  // ===== 粒子 =====
  function spawnParticles(x, y, n, color) {
    for (let i = 0; i < n; i++) {
      const a = (Math.PI * 2 * i) / n + Math.random() * 0.5;
      const sp = 40 + Math.random() * 70;
      S.particles.push({
        x, y,
        vx: Math.cos(a) * sp,
        vy: Math.sin(a) * sp,
        life: 0.35 + Math.random() * 0.2,
        max: 0.55,
        color,
        r: 2 + Math.random() * 2.5,
      });
    }
  }
  function updateParticles(dt) {
    for (let i = S.particles.length - 1; i >= 0; i--) {
      const pt = S.particles[i];
      pt.x += pt.vx * dt;
      pt.y += pt.vy * dt;
      pt.vx *= 0.94;
      pt.vy *= 0.94;
      pt.life -= dt;
      if (pt.life <= 0) S.particles.splice(i, 1);
    }
  }

  // ===== 渲染 =====
  function render() {
    ctx.save();
    if (S.shake > 0.3) {
      ctx.translate((Math.random() - 0.5) * S.shake, (Math.random() - 0.5) * S.shake);
    }

    // 静态层
    ctx.drawImage(stat, 0, 0);

    if (S.scene === 'title') { drawTitle(); ctx.restore(); return; }
    if (S.scene === 'allclear') { drawAllClear(); ctx.restore(); return; }

    const gray = S.pattern;

    // 尖刺（画在动态层：它们需要脉冲动画，不能进静态层）
    for (const k of S.spikes) {
      const [sc, sr] = k.split(',').map(Number);
      drawSpikeTile(ctx, sc, sr, S.time, gray);
    }

    // 出口
    if (S.exitCell) drawExit(S.exitCell, S.exitOpen, gray);

    // 箱子
    for (const b of S.boxes) drawBox(b, gray);

    // 火花
    for (const sp of S.sparks) {
      if (sp.taken) continue;
      if (!sparkVisible(sp)) continue;   // 第 7 关闪烁隐藏
      drawSpark(sp, gray);
    }

    // 敌人
    for (const en of S.enemies) drawEnemy(en, gray, S.time);

    // 玩家
    drawPlayer(S.player, gray, S.time);

    // 粒子
    for (const pt of S.particles) {
      ctx.globalAlpha = Math.max(0, pt.life / pt.max);
      ctx.fillStyle = gray ? '#333' : pt.color;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, pt.r, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    ctx.restore();

    drawHUD();

    if (S.scene === 'paused') overlay('已暂停', '按 P 继续');
    if (S.scene === 'levelclear') overlay('过关！', '按空格进入下一关');
    if (S.scene === 'dead') overlay(S.deathMsg, '按 R 或空格重试本关');
  }

  function drawPlayer(p, gray, t) {
    const f = p.form;
    const fading = S.stun > 0 ? 0.55 : 1;
    ctx.globalAlpha = fading;
    ctx.save();
    ctx.translate(p.x, p.y);

    let fill = gray ? '#111' : COLOR.player;
    ctx.fillStyle = fill;
    ctx.strokeStyle = gray ? '#111' : COLOR.player;

    if (f === 'S') {
      const w = p.bw, h = p.bh;
      ctx.fillRect(-w / 2, -h / 2, w, h);
      // 朝向小缺口
      ctx.fillStyle = gray ? '#fff' : '#fff';
      const d = 4;
      ctx.fillRect(p.facing.x > 0 ? w / 2 - d - 3 : -w / 2 + 3,
                   p.facing.y > 0 ? h / 2 - d - 3 : -h / 2 + 3, d, d);
    } else if (f === 'T') {
      const w = p.bw, h = p.bh;
      // 三角尖端朝运动方向
      ctx.beginPath();
      const ang = Math.atan2(p.facing.y, p.facing.x);
      ctx.rotate(ang + Math.PI / 2);
      ctx.moveTo(0, -h / 2);
      ctx.lineTo(w / 2, h / 2);
      ctx.lineTo(-w / 2, h / 2);
      ctx.closePath();
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.arc(0, 0, p.bw / 2, 0, Math.PI * 2);
      ctx.fill();
      // 圆内加一圈，与"火花"区分（火花有浮动+更亮）
      ctx.strokeStyle = gray ? '#fff' : 'rgba(255,255,255,0.55)';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(0, 0, p.bw / 2 - 6, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
    ctx.globalAlpha = 1;

    // 硬直环
    if (S.stun > 0) {
      ctx.strokeStyle = 'rgba(25,25,35,0.35)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.bw / 2 + 6, -Math.PI / 2,
              -Math.PI / 2 + Math.PI * 2 * (1 - S.stun / STUN_TIME));
      ctx.stroke();
    }
  }

  function drawEnemy(en, gray, t) {
    const pulse = 1 + Math.sin(t * 8) * 0.08;
    const s = en.bw / 2 * pulse;
    ctx.save();
    ctx.translate(en.x, en.y);

    // 粗黑描边（第二通道）+ 脉冲（第三通道）
    ctx.beginPath();
    ctx.moveTo(0, -s);
    ctx.lineTo(s * 0.95, s * 0.8);
    ctx.lineTo(-s * 0.95, s * 0.8);
    ctx.closePath();
    ctx.fillStyle = gray ? '#222' : COLOR.hazard;
    ctx.fill();
    ctx.lineWidth = 5;
    ctx.strokeStyle = gray ? '#000' : '#111';
    ctx.stroke();

    if (S.pattern) drawStripes(s * 2, s * 2, '#fff', 0.5);
    ctx.restore();
  }

  function drawBox(b, gray) {
    const s = b.bw;
    // 空心方框（与实心玩家区分）
    ctx.fillStyle = gray ? '#eee' : COLOR.pushable;
    ctx.fillRect(b.x - s / 2, b.y - s / 2, s, s);
    ctx.strokeStyle = gray ? '#555' : '#8A7F5C';
    ctx.lineWidth = 3;
    ctx.strokeRect(b.x - s / 2 + 1.5, b.y - s / 2 + 1.5, s - 3, s - 3);
    // 对角纹
    ctx.strokeStyle = gray ? '#999' : 'rgba(138,127,92,0.5)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(b.x - s / 2 + 8, b.y + s / 2 - 8);
    ctx.lineTo(b.x + s / 2 - 8, b.y - s / 2 + 8);
    ctx.stroke();
  }

  function drawSpark(sp, gray) {
    // 上下浮动（第三通道）
    const float = Math.sin(sp.t * 3 + sp.c) * 3;
    const y = sp.y + float;
    ctx.beginPath();
    ctx.arc(sp.x, y, 10, 0, Math.PI * 2);
    ctx.fillStyle = gray ? '#000' : COLOR.pickup;
    ctx.fill();
    if (S.pattern) drawStripes(22, 22, '#fff', 0.4, sp.x - 11, y - 11);
    // 光晕
    ctx.globalAlpha = 0.18;
    ctx.beginPath();
    ctx.arc(sp.x, y, 16, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  function drawExit(cell, open, gray) {
    const x = cell.x, y = cell.y;
    ctx.save();
    if (open) {
      const br = 1 + Math.sin(S.time * 4) * 0.06;
      ctx.translate(x, y);
      ctx.scale(br, br);
      ctx.strokeStyle = gray ? '#000' : COLOR.exit;
      ctx.lineWidth = 5;
      ctx.strokeRect(-15, -15, 30, 30);
      // 进入箭头
      ctx.fillStyle = gray ? '#000' : COLOR.exit;
      ctx.beginPath();
      ctx.moveTo(0, -7); ctx.lineTo(8, 4); ctx.lineTo(-8, 4);
      ctx.closePath(); ctx.fill();
    } else {
      ctx.strokeStyle = gray ? '#888' : COLOR.exitLocked;
      ctx.lineWidth = 4;
      ctx.setLineDash([6, 5]);
      ctx.strokeRect(x - 15, y - 15, 30, 30);
      ctx.setLineDash([]);
      // 锁：叉
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(x - 7, y - 7); ctx.lineTo(x + 7, y + 7);
      ctx.moveTo(x + 7, y - 7); ctx.lineTo(x - 7, y + 7);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawStripes(w, h, color, alpha, ox, oy) {
    ctx.save();
    if (ox !== undefined) ctx.translate(ox, oy);
    else ctx.translate(-w / 2, -h / 2);
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.5;
    for (let i = -h; i < w; i += 7) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i + h, h);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.restore();
  }

  function drawHUD() {
    if (S.scene === 'title' || S.scene === 'allclear') return;
    ctx.save();
    ctx.font = '600 15px ui-monospace, Consolas, monospace';
    ctx.fillStyle = 'rgba(25,25,35,0.72)';

    // 文字描白边：保证 HUD 压在火花/障碍上时仍然可读（第 7 关顶行火花会撞上标题）
    const halo = (text, x, y) => {
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = 'rgba(250,251,253,0.92)';
      ctx.lineJoin = 'round';
      ctx.strokeText(text, x, y);
      ctx.fillText(text, x, y);
    };

    const taken = S.sparks.filter(s => s.taken).length;
    const total = S.sparks.length;
    const lv = S.level;
    const titleText = `第 ${S.levelIndex + 1}/${LEVELS.length} 关 · ${lv.name}`;
    halo(titleText, 14, 22);

    // 火花计数：紧跟在关卡名右侧，同一行（保持 HUD 只占顶部一条带）
    const nameW = ctx.measureText(titleText).width;
    const dotX0 = 14 + nameW + 14;
    for (let i = 0; i < total; i++) {
      ctx.beginPath();
      ctx.arc(dotX0 + 6 + i * 16, 17, 5, 0, Math.PI * 2);
      if (i < taken) { ctx.fillStyle = S.pattern ? '#111' : COLOR.pickup; ctx.fill(); }
      else { ctx.strokeStyle = 'rgba(25,25,35,0.4)'; ctx.lineWidth = 2; ctx.stroke(); }
    }

    // 当前形态（右侧）
    const f = FORMS[S.player.form];
    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(25,25,35,0.85)';
    halo(`${f.name}  [${S.player.form}]`, W - 14, 22);
    if (S.pattern) {
      ctx.fillStyle = '#000';
      ctx.font = '700 13px ui-monospace, Consolas, monospace';
      halo('● 色盲模式', W - 14, 42);
    }
    ctx.textAlign = 'left';

    // 提示（前 6 秒）
    if (S.time < 7 && lv.hint) {
      ctx.globalAlpha = Math.min(1, (7 - S.time) / 1.5);
      ctx.font = '500 14px system-ui, "Microsoft YaHei", sans-serif';
      const tw = ctx.measureText(lv.hint).width;
      ctx.fillStyle = 'rgba(25,25,35,0.88)';
      const bx = W / 2 - tw / 2 - 14, by = H - 52;
      roundRect(ctx, bx, by, tw + 28, 32, 8);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.fillText(lv.hint, bx + 14, by + 21);
      ctx.globalAlpha = 1;
    }
    ctx.restore();
  }

  function roundRect(g, x, y, w, h, r) {
    g.beginPath();
    g.moveTo(x + r, y);
    g.arcTo(x + w, y, x + w, y + h, r);
    g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r);
    g.arcTo(x, y, x + w, y, r);
    g.closePath();
  }

  function overlay(title, sub) {
    ctx.save();
    ctx.fillStyle = 'rgba(245,246,248,0.88)';
    ctx.fillRect(0, 0, W, H);
    ctx.textAlign = 'center';
    ctx.fillStyle = COLOR.ink;
    ctx.font = '700 34px system-ui, "Microsoft YaHei", sans-serif';
    ctx.fillText(title, W / 2, H / 2 - 6);
    ctx.font = '500 17px system-ui, "Microsoft YaHei", sans-serif';
    ctx.fillStyle = 'rgba(25,25,35,0.6)';
    ctx.fillText(sub, W / 2, H / 2 + 30);
    ctx.restore();
  }

  function drawTitle() {
    ctx.save();
    ctx.fillStyle = COLOR.bg;
    ctx.fillRect(0, 0, W, H);

    // 背景网格
    ctx.strokeStyle = COLOR.grid;
    ctx.lineWidth = 1;
    for (let c = 0; c <= COLS; c++) { ctx.beginPath(); ctx.moveTo(c * TILE, 0); ctx.lineTo(c * TILE, H); ctx.stroke(); }
    for (let r = 0; r <= ROWS; r++) { ctx.beginPath(); ctx.moveTo(0, r * TILE); ctx.lineTo(W, r * TILE); ctx.stroke(); }

    // 三个形态图标
    const cy = 150;
    const cx = [W / 2 - 150, W / 2, W / 2 + 150];
    // 方块
    ctx.fillStyle = COLOR.player;
    ctx.fillRect(cx[0] - 26, cy - 26, 52, 52);
    // 三角
    ctx.beginPath();
    ctx.moveTo(cx[1], cy - 30);
    ctx.lineTo(cx[1] + 30, cy + 24);
    ctx.lineTo(cx[1] - 30, cy + 24);
    ctx.closePath();
    ctx.fill();
    // 圆
    ctx.beginPath();
    ctx.arc(cx[2], cy, 28, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.55)';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(cx[2], cy, 18, 0, Math.PI * 2);
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.fillStyle = COLOR.ink;
    ctx.font = '800 54px system-ui, "Microsoft YaHei", sans-serif';
    ctx.fillText('SHAPE SHIFT', W / 2, 68);
    ctx.font = '600 18px system-ui, "Microsoft YaHei", sans-serif';
    ctx.fillStyle = 'rgba(25,25,35,0.62)';
    ctx.fillText('形状即语言 · 一款不依赖颜色也能玩的解谜游戏', W / 2, 100);

    ctx.font = '600 15px system-ui, "Microsoft YaHei", sans-serif';
    ctx.fillStyle = 'rgba(25,25,35,0.78)';
    ctx.fillText('方块推箱 · 三角破墙 · 圆形过刺', W / 2, 215);

    ctx.font = '700 20px system-ui, "Microsoft YaHei", sans-serif';
    ctx.fillStyle = COLOR.ink;
    ctx.fillText('按 空格 或 点击开始', W / 2, 292);

    // 关卡选择：8 个方块，可点击或按数字键
    const sq = 30, gap = 10;
    const totalW = LEVELS.length * sq + (LEVELS.length - 1) * gap;
    const sx0 = W / 2 - totalW / 2;
    const sy = 322;
    ctx.font = '700 14px ui-monospace, Consolas, monospace';
    for (let i = 0; i < LEVELS.length; i++) {
      const x = sx0 + i * (sq + gap);
      ctx.fillStyle = 'rgba(25,25,35,0.08)';
      roundRect(ctx, x, sy, sq, sq, 6);
      ctx.fill();
      ctx.strokeStyle = 'rgba(25,25,35,0.22)';
      ctx.lineWidth = 1.5;
      roundRect(ctx, x, sy, sq, sq, 6);
      ctx.stroke();
      ctx.fillStyle = 'rgba(25,25,35,0.7)';
      ctx.fillText(String(i + 1), x + sq / 2, sy + sq / 2 + 5);
      S.levelRects[i] = { x, y: sy, w: sq, h: sq };
    }
    ctx.font = '500 13px system-ui, "Microsoft YaHei", sans-serif';
    ctx.fillStyle = 'rgba(25,25,35,0.5)';
    ctx.fillText('按数字键 1–8 直接进入对应关卡', W / 2, sy + sq + 22);

    ctx.font = '500 14px ui-monospace, Consolas, monospace';
    ctx.fillStyle = 'rgba(25,25,35,0.55)';
    ctx.fillText('WASD 移动   1/2/3 切换形态   R 重开   B 色盲模式   M 静音', W / 2, 400);
    ctx.fillText('按 B 试试色盲模式 —— 所有信息靠形状、轮廓、动画传达', W / 2, 422);

    ctx.fillStyle = 'rgba(25,25,35,0.35)';
    ctx.font = '400 12px ui-monospace, Consolas, monospace';
    ctx.fillText('全部图形由 Canvas 代码绘制 · 全部音效由 Web Audio 实时合成 · 无任何外部素材', W / 2, H - 34);
    ctx.fillStyle = 'rgba(25,25,35,0.30)';
    ctx.fillText('AI 辅助创作 · AI+∞ 开发者创作大赛第三期「AI 造游戏」参赛作品', W / 2, H - 16);
    ctx.restore();
  }

  function drawAllClear() {
    ctx.save();
    ctx.fillStyle = COLOR.bg;
    ctx.fillRect(0, 0, W, H);
    ctx.textAlign = 'center';
    ctx.fillStyle = COLOR.ink;
    ctx.font = '800 44px system-ui, "Microsoft YaHei", sans-serif';
    ctx.fillText('全部通关！', W / 2, H / 2 - 40);
    ctx.font = '500 18px system-ui, "Microsoft YaHei", sans-serif';
    ctx.fillStyle = 'rgba(25,25,35,0.65)';
    ctx.fillText('你用了三种形态走完了 8 关。', W / 2, H / 2 + 4);
    ctx.fillText('注意：你全程没有依赖颜色判断任何东西。', W / 2, H / 2 + 32);
    ctx.font = '600 16px system-ui, "Microsoft YaHei", sans-serif';
    ctx.fillStyle = COLOR.ink;
    ctx.fillText('按 空格 重新开始', W / 2, H / 2 + 84);
    ctx.restore();
  }

  // ===== 主循环 =====
  let last = performance.now();
  let acc = 0;

  function frame(now) {
    let dt = (now - last) / 1000;
    last = now;
    if (dt > 0.25) dt = 0.25;
    acc += dt;
    let guard = 0;
    while (acc >= STEP && guard++ < 5) {
      update(STEP);
      // 移动后的后置检查
      if (S.scene === 'play') {
        checkBreakWalls(S.player);
        checkSpikes(S.player);
        checkPickups(S.player);
      }
      acc -= STEP;
    }
    render();
    requestAnimationFrame(frame);
  }

  // ===== 触屏控制绑定 =====
  function bindTouch() {
    const wrap = document.getElementById('touch');
    if (!wrap) return;

    // 方向键：按下置位，松开清除
    wrap.querySelectorAll('.tbtn').forEach(btn => {
      const k = btn.dataset.key;
      const on = (e) => {
        e.preventDefault();
        Audio_.init();
        S.keys[k] = true;
        btn.classList.add('on');
        // 触屏上同时充当"开始游戏"
        if (S.scene === 'title') startGame();
        else if (S.scene === 'dead') resetLevel();
        else if (S.scene === 'levelclear') nextLevel();
        else if (S.scene === 'allclear') { S.levelIndex = 0; startGame(); }
      };
      const off = (e) => {
        if (e) e.preventDefault();
        S.keys[k] = false;
        btn.classList.remove('on');
      };
      btn.addEventListener('pointerdown', on);
      btn.addEventListener('pointerup', off);
      btn.addEventListener('pointercancel', off);
      btn.addEventListener('pointerleave', off);
      btn.addEventListener('contextmenu', e => e.preventDefault());
    });

    // 形态切换
    wrap.querySelectorAll('.fbtn').forEach(btn => {
      btn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        Audio_.init();
        if (S.scene === 'title') startGame();
        tryShift(btn.dataset.form);
      });
      btn.addEventListener('contextmenu', e => e.preventDefault());
    });

    // 重开 / 色盲
    wrap.querySelectorAll('.mbtn').forEach(btn => {
      btn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        Audio_.init();
        const act = btn.dataset.act;
        if (act === 'restart') resetLevel();
        else if (act === 'pattern') { S.pattern = !S.pattern; buildStatic(); }
      });
      btn.addEventListener('contextmenu', e => e.preventDefault());
    });

    // 高亮当前形态
    setInterval(() => {
      if (!S.player) return;
      wrap.querySelectorAll('.fbtn').forEach(b => {
        b.classList.toggle('on', b.dataset.form === S.player.form);
      });
    }, 200);
  }

  // 启动
  loadLevel(0);
  S.scene = 'title';
  bindTouch();
  window.__SHAPE__ = S;          // 调试钩子
  window.__SHAPE_API__ = { loadLevel, tryShift, startGame, resetLevel };
  requestAnimationFrame(frame);
})();
