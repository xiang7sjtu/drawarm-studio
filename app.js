/* global lucide */

const CANVAS_SIZE = 900;
const HOME_POSE = { b: 90, s: 90, e: 90 };
const SERVO_MIN = 0;
const SERVO_MAX = 180;
const STREAM_DRIVER = {
  key: "stream",
  name: "ArmStream 3",
  baudRate: 115200,
  angleStep: 1,
  limits: { b: [0, 180], s: [0, 180], e: [0, 180] },
};
// 工作区里现有的 Arduino IDE 标定程序：9600 baud，每按一次 +/- 改变 5°。
const CALIBRATION_DRIVER = {
  key: "calibration",
  name: "Arduino IDE 标定固件",
  baudRate: 9600,
  angleStep: 5,
  limits: { b: [25, 155], s: [60, 120], e: [55, 125] },
};
const SERVO_TEST_PINS = [9, 10, 11, 12, 13];
const EXPECTED_PIN_MAP = Object.freeze({ b: 9, s: 13, e: 11 });
const SHOULDER_PAIR_STEP = 6;
const SHOULDER_PAIR_MOVE_MS = 1000;
const SHOULDER_PAIR_HOLD_MS = 650;
const DEFAULT_CALIB = {
  // 每次按控制器上一次指令角度定位。
  charSize: 200,
  baseSwing: 30,
  nearAngle: 75,
  farAngle: 105,
  speed: 55,
  stepSize: 0.024,
  mirrorX: false,
  invertReach: false,
};

const state = {
  strokes: [],
  activeStroke: null,
  calib: { ...DEFAULT_CALIB },
  plan: null,
  playing: false,
  pose: null,
  trace: null,
  run: null,
  lift: { s: 0, e: 0, tested: false, enabled: false },
  connected: false,
  testingServo: false,
  testingPair: false,
  showConnectors: true,
};

const dom = {};
let canvas;
let ctx;
let serial = null;

function $(id) {
  return document.getElementById(id);
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

function round(value, digits = 1) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function refreshIcons() {
  if (window.lucide && typeof window.lucide.createIcons === "function") {
    window.lucide.createIcons();
  }
}

function toast(message, type = "info", duration = 3600) {
  const node = document.createElement("div");
  node.className = `toast${type === "error" ? " is-error" : type === "success" ? " is-success" : ""}`;
  node.textContent = message;
  dom.toastStack.appendChild(node);
  window.setTimeout(() => {
    node.style.opacity = "0";
    node.style.transform = "translateY(6px)";
    window.setTimeout(() => node.remove(), 180);
  }, duration);
}

function formatDuration(ms) {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)} 秒`;
  const minutes = Math.floor(seconds / 60);
  const remain = Math.round(seconds % 60);
  return `${minutes} 分 ${remain} 秒`;
}

function pointDistance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

// ---------------------------------------------------------------------------
// Canvas input and rendering
// ---------------------------------------------------------------------------

function pointerToNormalized(event) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: clamp((event.clientX - rect.left) / rect.width, 0, 1),
    y: clamp((event.clientY - rect.top) / rect.height, 0, 1),
  };
}

function onPointerDown(event) {
  if (state.playing || state.generating || state.activeStroke || (event.pointerType === "mouse" && event.button !== 0)) return;
  event.preventDefault();
  state.trace = null;
  canvas.setPointerCapture(event.pointerId);
  const p = pointerToNormalized(event);
  state.activeStroke = [{ ...p }];
  redrawCanvas();
}

function onPointerMove(event) {
  if (!state.activeStroke) return;
  event.preventDefault();
  const p = pointerToNormalized(event);
  const last = state.activeStroke[state.activeStroke.length - 1];
  if (pointDistance(last, p) >= 0.0035) {
    state.activeStroke.push({ ...p });
    redrawCanvas();
  }
}

function finishActiveStroke(event) {
  if (!state.activeStroke) return;
  if (event && canvas.hasPointerCapture && canvas.hasPointerCapture(event.pointerId)) {
    canvas.releasePointerCapture(event.pointerId);
  }
  const finished = state.activeStroke;
  state.activeStroke = null;
  if (finished.length >= 2) {
    state.strokes.push(finished);
    rebuildPlan();
  } else {
    redrawCanvas();
  }
}

function drawPolyline(points, color, width, dash = []) {
  if (!points || points.length < 2) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, CANVAS_SIZE, CANVAS_SIZE);
  ctx.clip();
  ctx.beginPath();
  ctx.moveTo(points[0].x * CANVAS_SIZE, points[0].y * CANVAS_SIZE);
  for (let i = 1; i < points.length; i += 1) {
    ctx.lineTo(points[i].x * CANVAS_SIZE, points[i].y * CANVAS_SIZE);
  }
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.setLineDash(dash);
  ctx.stroke();
  ctx.restore();
}

function redrawCanvas() {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);
  ctx.fillStyle = "#fffdf8";
  ctx.fillRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);

  // 10 x 10 subtle reference grid.
  ctx.save();
  ctx.strokeStyle = "#e7e3d9";
  ctx.lineWidth = 1;
  for (let i = 0; i <= 10; i += 1) {
    const pos = Math.round((CANVAS_SIZE * i) / 10) + 0.5;
    ctx.beginPath();
    ctx.moveTo(pos, 0);
    ctx.lineTo(pos, CANVAS_SIZE);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, pos);
    ctx.lineTo(CANVAS_SIZE, pos);
    ctx.stroke();
  }

  // Mechanical safe-area frame.
  const pad = 30;
  ctx.strokeStyle = "#cfd9dd";
  ctx.lineWidth = 2;
  ctx.setLineDash([9, 8]);
  ctx.strokeRect(pad, pad, CANVAS_SIZE - pad * 2, CANVAS_SIZE - pad * 2);
  ctx.restore();

  const plan = state.plan;
  if (plan && (state.showConnectors || state.trace)) {
    for (const c of plan.connectors) {
      drawPolyline([c.from, c.to], c.lift ? "#2867a8" : "#d65c2b", 4, [11, 9]);
    }
  }
  for (const stroke of state.strokes) {
    drawPolyline(stroke, state.trace ? "#d4dde1" : "#182c37", 7);
  }
  const start = state.strokes[0]?.[0];
  function dot(p, color, radius) {
    ctx.beginPath();
    ctx.arc(p.x * CANVAS_SIZE, p.y * CANVAS_SIZE, radius, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 3;
    ctx.stroke();
  }
  if (state.trace) {
    const { plan: active, count } = state.trace;
    let last = active.start;
    for (let i = 0; i < count; i++) {
      const cmd = active.commands[i];
      if (cmd.kind === "draw" || cmd.kind === "connector") {
        drawPolyline([last, cmd], cmd.kind === "draw" ? "#182c37" : "#d65c2b", 8);
      }
      last = cmd;
    }
    if (last) dot(last, last.air ? "#2867a8" : "#d65c2b", 15);
  }
  if (start) dot(start, "#167c71", 11);

  // Active stroke being drawn.
  if (state.activeStroke) {
    drawPolyline(state.activeStroke, "#d65c2b", 7);
  }

  dom.canvasHint.classList.toggle("is-hidden", state.strokes.length > 0 || Boolean(state.activeStroke));
}

// ---------------------------------------------------------------------------
// Polyline simplification and sampling
// ---------------------------------------------------------------------------

function pointLineDistanceSq(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (dx === 0 && dy === 0) {
    return (p.x - a.x) ** 2 + (p.y - a.y) ** 2;
  }
  const t = clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy), 0, 1);
  const px = a.x + t * dx;
  const py = a.y + t * dy;
  return (p.x - px) ** 2 + (p.y - py) ** 2;
}

function simplifyRDP(points, epsilon) {
  if (!points || points.length <= 2) return points ? points.map((p) => ({ ...p })) : [];
  const epsSq = epsilon * epsilon;
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];

  while (stack.length > 0) {
    const [first, last] = stack.pop();
    let maxDist = 0;
    let index = -1;
    for (let i = first + 1; i < last; i += 1) {
      const dist = pointLineDistanceSq(points[i], points[first], points[last]);
      if (dist > maxDist) {
        maxDist = dist;
        index = i;
      }
    }
    if (maxDist > epsSq && index !== -1) {
      keep[index] = 1;
      stack.push([first, index], [index, last]);
    }
  }

  const result = [];
  for (let i = 0; i < points.length; i += 1) {
    if (keep[i]) result.push({ ...points[i] });
  }
  return result;
}

function resampleStroke(points, maxSpacing) {
  if (!points || points.length === 0) return [];
  if (points.length === 1) return [{ ...points[0] }];
  const out = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i];
    const b = points[i + 1];
    const length = pointDistance(a, b);
    const steps = Math.max(1, Math.ceil(length / maxSpacing));
    for (let k = 0; k < steps; k += 1) {
      const t = k / steps;
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    }
  }
  out.push({ ...points[points.length - 1] });
  return out;
}

// ---------------------------------------------------------------------------
// Coordinate mapping and robot plan generation
// ---------------------------------------------------------------------------

const axes = ["b", "s", "e"];
function poseOf(p) { return { b: p.b, s: p.s, e: p.e }; }
function samePose(a, b) { return axes.every(k => a[k] === b[k]); }
function activeDriver() {
  return serial?.protocol === CALIBRATION_DRIVER.key ? CALIBRATION_DRIVER : STREAM_DRIVER;
}
function pinMapMatches(reportedPins) {
  return Boolean(reportedPins) &&
    axes.every(key => reportedPins[key] === EXPECTED_PIN_MAP[key]);
}
function formatPinMap(reportedPins) {
  if (!reportedPins) return "未报告";
  return axes.map(key => reportedPins[key] == null
    ? "?"
    : `J${axes.indexOf(key) + 1}→D${reportedPins[key]}`).join("，");
}
// 9600 标定固件必须同时满足两件事才允许驱动完整连杆：
// 1. 固件实际绑定 D9/D13/D11，而不是旧版 D9/D12/D11；
// 2. 支持单条 M 同步插值，D13 与 D11 才会在同一轮更新。
// ArmStream 3 源码固定使用 D9/D13/D11，且本来就在同一循环更新三轴。
function hardwareWriteBlockReason() {
  if (!state.connected || !serial) return "请先连接 USB 串口。";
  if (serial.protocol !== CALIBRATION_DRIVER.key) return "";
  if (!pinMapMatches(serial.reportedPins)) {
    const actual = formatPinMap(serial.reportedPins);
    return `主板回报的引脚是 ${actual}，而当前接线要求 D9/D13/D11。` +
      "右肩 D13 在完整动作中不会受控，请先上传新版三舵机固件并重新连接。";
  }
  if (!serial.supportsSync) {
    return "主板引脚虽然是 D9/D13/D11，但仍是旧版固件（没有回报 SYNC 1），" +
      "无法保证 D13 与 D11 同一帧同步。请上传新版三舵机固件并重新连接。";
  }
  return "";
}
function hardwareReadyForWrite() {
  return state.connected && Boolean(state.pose) && !hardwareWriteBlockReason();
}
function validPose(p, driver = activeDriver()) {
  return axes.every(k => {
    const [low, high] = driver.limits[k];
    // 急停后的同步插值可以停在任意整数角度；angleStep 决定下一步和目标网格，
    // 但回读与急停恢复必须接受这个中间位置。
    return Number.isInteger(p[k]) && p[k] >= low && p[k] <= high;
  });
}
function hardwarePose(p, driver = activeDriver()) {
  if (driver.angleStep === 1) return poseOf(p);
  return Object.fromEntries(axes.map(k => {
    const [low, high] = driver.limits[k];
    return [k, clamp(Math.round(p[k] / driver.angleStep) * driver.angleStep, low, high)];
  }));
}

function mapPointToPose(point, start = state.strokes[0]?.[0] || point, anchor = state.pose || HOME_POSE) {
  const c = state.calib;
  const scale = c.charSize / 100;
  const dx = (point.x - start.x) * (c.mirrorX ? -1 : 1);
  const dy = (point.y - start.y) * (c.invertReach ? -1 : 1);
  const reach = Math.round(dy * (c.farAngle - c.nearAngle) * scale);
  return { b: anchor.b + Math.round(dx * 2 * c.baseSwing * scale),
    // 这两个舵机驱动同一套双摇臂并联机构。前后径向伸缩要左右反向协同：
    // D13 加多少，D11 就减多少；同向相加会互相拧住。底座只负责左右回转。
    s: anchor.s + reach, e: anchor.e - reach };
}

function durationForMove(from, to, speed) {
  const delta = Math.max(...axes.map(k => Math.abs(to[k] - from[k])));
  return Math.max(45, Math.ceil(delta * 200 / speed) * 5);
}

function buildPlan(origin = state.pose || HOME_POSE) {
  const commands = [], connectors = [];
  const anchor = poseOf(origin);
  const start = state.strokes[0]?.[0];
  const lift = state.lift;
  const useLift = lift.enabled && lift.tested && Boolean(lift.s || lift.e);
  const range = Object.fromEntries(axes.map(k => [k, [anchor[k], anchor[k]]]));
  const plan = { commands, connectors, anchor, start, range, totalMs: 0, error: "", useLift };
  if (!start) return plan;
  let last = { ...start, ...anchor };
  function append(p, kind, air = false) {
    // 标定固件只有 5° 步进和较窄的软限位；预览和实际发送必须使用同一组角度。
    p = hardwarePose(p);
    if (!validPose(p)) plan.error = "轨迹超出 0–180°，请缩小字形或调整方向。";
    if (samePose(p, last)) {
      if (kind === "draw" && last.kind === "draw") {
        last.x = p.x;
        last.y = p.y;
      }
      return;
    }
    for (const k of axes) {
      range[k][0] = Math.min(range[k][0], p[k]);
      range[k][1] = Math.max(range[k][1], p[k]);
    }
    const slow = kind === "lift" || kind === "lower";
    const durationMs = Math.max(slow ? 320 : 45, durationForMove(last, p, slow ? 10 : state.calib.speed));
    if (durationMs > 30000) plan.error = "单段移动超过 30 秒，请缩短笔画间距或调高速度。";
    const cmd = { ...p, kind, durationMs, air };
    commands.push(cmd);
    plan.totalMs += durationMs;
    last = cmd;
  }
  const raised = p => ({ ...p, s: p.s + lift.s, e: p.e + lift.e });
  for (const stroke of state.strokes) {
    const samples = resampleStroke(simplifyRDP(stroke, 0.0045), state.calib.stepSize);
    if (!samples.length) continue;
    const first = { ...samples[0], ...mapPointToPose(samples[0], start, anchor) };
    if (!samePose(last, first)) {
      connectors.push({ from: last, to: first, lift: useLift });
      if (useLift) {
        append(raised(last), "lift", true);
        append(raised(first), "travel", true);
        append(first, "lower");
      } else {
        append(first, "connector");
      }
    }
    for (const p of samples.slice(1)) {
      append({ ...p, ...mapPointToPose(p, start, anchor) }, "draw");
    }
  }
  if (!commands.some(p => p.kind === "draw")) plan.error = "笔迹小于舵机分辨率，请放大字形或增加摆幅。";
  return plan;
}

function describeRange(plan) {
  return ["底座", "肩 1", "肩 2"].map((name, i) => {
    const [a,b] = plan.range[axes[i]];
    return name + " " + (a === b ? a : a + "–" + b) + "°";
  }).join(" · ");
}

function updatePlanPreview() {
  const plan = state.plan;
  const count = plan.commands.length, gaps = plan.connectors.length;
  const driver = activeDriver();
  dom.commandBadge.textContent = count + " 条指令";
  dom.strokeCount.textContent = state.strokes.length;
  dom.pointCount.textContent = plan.start ? count + 1 : 0;
  dom.timeEstimate.textContent = formatDuration(plan.totalMs);
  dom.penCaption.classList.toggle("problem", !!plan.error);
  dom.penCaption.textContent = plan.error || (!plan.start ? "请先画一笔或选择试笔示例" :
    (state.pose ? "控制器指令范围" : "按中位估算") + " · " + describeRange(plan));
  dom.connectorWarning.hidden = !gaps;
  dom.connectorWarningText.textContent = plan.useLift ?
    "有 " + gaps + " 段抬笔移位。请先确认整段都能离纸。" :
    "笔尖贴纸时，" + gaps + " 段橙色连线也会写出来。可在左侧调试抬笔。";
  dom.connectorLegend.textContent = plan.useLift ? "计划抬笔移位" : "会落墨的连线";
  document.body.classList.toggle("lift-active", plan.useLift);
  const rows = [
    ["起笔角度", axes.map(k => plan.anchor[k] + "°").join(" / ")],
    ["执行方式", driver.name + " · " + driver.baudRate + " · " + driver.angleStep + "°步进"],
    ["字形缩放", state.calib.charSize + "%"],
    ["笔画间移动", gaps ? (plan.useLift ? "抬笔 " : "贴纸 ") + gaps + " 次" : "无"],
    ["结束动作", "停在末笔"],
  ];
  dom.planPreview.innerHTML = plan.start ? rows.map(([label,value]) =>
    '<div class="plan-row"><span>' + label + '</span><strong>' + value + '</strong></div>').join("") :
    '<div class="empty-plan">画布上有笔迹后会显示动作摘要。</div>';
  syncButtons();
}

function rebuildPlan() {
  if (state.playing) return;
  state.trace = null;
  state.plan = buildPlan();
  updatePlanPreview();
  setProgress(0, 0, "尚未开始");
  redrawCanvas();
}

// ---------------------------------------------------------------------------
// Offline text outline tracing
// ---------------------------------------------------------------------------

function simplifyClosedLoop(loop, epsilon) {
  if (loop.length < 12) return loop;
  const mid = Math.floor(loop.length / 2);
  const firstHalf = simplifyRDP(loop.slice(0, mid + 1), epsilon);
  const secondHalf = simplifyRDP(loop.slice(mid).concat([loop[0]]), epsilon);
  return firstHalf.slice(0, -1).concat(secondHalf.slice(0, -1));
}

function generateTextOutline(text) {
  const value = String(text || "").trim();
  if (!value) {
    toast("先在左侧输入一个或多个字。", "error");
    return [];
  }

  const width = 640;
  const height = 640;
  const offscreen = document.createElement("canvas");
  offscreen.width = width;
  offscreen.height = height;
  const octx = offscreen.getContext("2d", { willReadFrequently: true });
  octx.fillStyle = "#ffffff";
  octx.fillRect(0, 0, width, height);

  const chars = Array.from(value);
  const fontSize = chars.length <= 1 ? 470 : chars.length === 2 ? 315 : chars.length === 3 ? 225 : 170;
  octx.fillStyle = "#000000";
  octx.textAlign = "center";
  octx.textBaseline = "middle";
  octx.font = `900 ${fontSize}px "Microsoft YaHei", "SimHei", "Segoe UI Symbol", sans-serif`;
  octx.fillText(value, width / 2, height / 2 + fontSize * 0.025, width - 28);

  const data = octx.getImageData(0, 0, width, height).data;
  const mask = new Uint8Array(width * height);
  for (let i = 0; i < mask.length; i += 1) {
    const p = i * 4;
    const brightness = data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114;
    mask[i] = brightness < 150 ? 1 : 0;
  }

  const stride = width + 1;
  const outgoing = new Map();

  function addEdge(x1, y1, x2, y2, dir) {
    const id = y1 * stride + x1;
    let list = outgoing.get(id);
    if (!list) {
      list = [];
      outgoing.set(id, list);
    }
    list.push({ x: x2, y: y2, dir, used: false });
  }

  // Directed pixel-boundary edges; black region stays on the right.
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = y * width + x;
      if (!mask[idx]) continue;
      if (y === 0 || !mask[idx - width]) addEdge(x, y, x + 1, y, 0);
      if (x === width - 1 || !mask[idx + 1]) addEdge(x + 1, y, x + 1, y + 1, 1);
      if (y === height - 1 || !mask[idx + width]) addEdge(x + 1, y + 1, x, y + 1, 2);
      if (x === 0 || !mask[idx - 1]) addEdge(x, y + 1, x, y, 3);
    }
  }

  const turnPreference = [1, 0, 3, 2]; // right, straight, left, back
  const loops = [];

  for (const [startId, startEdges] of outgoing.entries()) {
    for (const firstEdge of startEdges) {
      if (firstEdge.used) continue;
      const startX = startId % stride;
      const startY = Math.floor(startId / stride);
      let cx = startX;
      let cy = startY;
      let edge = firstEdge;
      const loop = [];

      while (edge && loop.length < 200000) {
        edge.used = true;
        loop.push({ x: cx, y: cy });
        cx = edge.x;
        cy = edge.y;
        if (cx === startX && cy === startY) break;

        const candidates = outgoing.get(cy * stride + cx) || [];
        let next = null;
        for (const offset of turnPreference) {
          const wantedDir = (edge.dir + offset) % 4;
          next = candidates.find((candidate) => !candidate.used && candidate.dir === wantedDir);
          if (next) break;
        }
        if (!next) next = candidates.find((candidate) => !candidate.used) || null;
        edge = next;
      }

      if (loop.length >= 16) loops.push(loop);
    }
  }

  const strokes = [];
  for (const loop of loops) {
    let minX = width;
    let maxX = 0;
    let minY = height;
    let maxY = 0;
    for (const p of loop) {
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y);
      maxY = Math.max(maxY, p.y);
    }
    if (maxX - minX < 5 && maxY - minY < 5) continue;
    const simplified = simplifyClosedLoop(loop, 1.9);
    if (simplified.length < 4) continue;
    strokes.push({
      area: (maxX - minX) * (maxY - minY),
      points: simplified.map((p) => ({ x: p.x / width, y: p.y / height })),
    });
  }

  strokes.sort((a, b) => b.area - a.area);
  return strokes.map((item) => item.points);
}

// ---------------------------------------------------------------------------
// Optional AI single-line generation through local proxy
// ---------------------------------------------------------------------------

function parseAIStrokes(content) {
  if (typeof content !== "string") throw new Error("AI 返回内容不是文本");
  let cleaned = content.trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  const first = cleaned.indexOf("{");
  const last = cleaned.lastIndexOf("}");
  if (first < 0 || last <= first) throw new Error("AI 返回中没有 JSON");
  const object = JSON.parse(cleaned.slice(first, last + 1));
  const raw = Array.isArray(object) ? object : object.strokes;
  if (!Array.isArray(raw)) throw new Error("JSON 缺少 strokes 数组");

  let maxCoordinate = 0;
  for (const stroke of raw) {
    if (!Array.isArray(stroke)) continue;
    for (const point of stroke) {
      if (Array.isArray(point) && point.length >= 2) {
        maxCoordinate = Math.max(maxCoordinate, Math.abs(Number(point[0])), Math.abs(Number(point[1])));
      }
    }
  }
  const divisor = maxCoordinate > 1.25 ? maxCoordinate : 1;

  const result = [];
  for (const stroke of raw) {
    if (!Array.isArray(stroke)) continue;
    const points = [];
    for (const point of stroke) {
      if (!Array.isArray(point) || point.length < 2) continue;
      const x = Number(point[0]) / divisor;
      const y = Number(point[1]) / divisor;
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      points.push({ x: clamp(x, 0, 1), y: clamp(y, 0, 1) });
    }
    if (points.length >= 2) result.push(points);
  }
  if (result.length === 0) throw new Error("AI 没有返回可用笔画");
  return result;
}

const AI_SYSTEM_PROMPT = [
  "You convert a requested word, glyph, or simple picture into clean single-line robot drawing strokes.",
  "Return ONLY valid JSON, with no markdown fences and no explanation.",
  'Schema: {"strokes":[[[x,y],[x,y],...],[[x,y],...]]}',
  "Coordinates are normalized from 0 to 1. x grows right; y grows down.",
  "Keep all coordinates within 0.06..0.94.",
  "Prefer one continuous path. Retrace existing lines rather than draw extra connectors.",
  "For Chinese characters, approximate the standard simplified character with smooth center-line strokes, not hollow outlines.",
  "Put the whole drawing in the center and make it large.",
  "Prefer simple, legible geometry over decorative detail.",
  "Never wrap the JSON in Markdown.",
].join("\n");

function extractAIContent(payload) {
  const choices = payload && payload.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new Error("上游响应中没有 choices");
  }
  const message = choices[0].message || {};
  let content = message.content || "";
  if (Array.isArray(content)) {
    content = content.map((part) => (part && typeof part === "object" ? part.text || "" : String(part))).join("");
  }
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("上游模型返回了空内容");
  }
  return content;
}

async function requestAIDirect({ endpoint, model, key, prompt }) {
  const url = endpoint.endsWith("/chat/completions") ? endpoint : `${endpoint}/chat/completions`;
  const headers = { "Content-Type": "application/json" };
  if (key) headers.Authorization = `Bearer ${key}`;
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      temperature: 0.2,
      messages: [
        { role: "system", content: AI_SYSTEM_PROMPT },
        { role: "user", content: prompt },
      ],
    }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = payload && payload.error ? payload.error.message || JSON.stringify(payload.error) : `HTTP ${response.status}`;
    throw new Error(`上游接口：${detail}`);
  }
  return extractAIContent(payload);
}

async function requestAI() {
  const prompt = dom.aiPrompt.value.trim();
  const endpoint = dom.aiEndpoint.value.trim();
  const model = dom.aiModel.value.trim();
  const key = dom.aiKey.value.trim();
  if (!prompt) {
    toast("先写下想让 AI 生成的字形或图案。", "error");
    return;
  }
  if (!endpoint || !model) {
    toast("AI 接口地址和模型名不能为空。", "error");
    return;
  }

  state.generating = true;
  syncButtons();
  const label = dom.aiGenerateBtn.querySelector("span");
  const oldLabel = label.textContent;
  label.textContent = "AI 生成中…";

  try {
    let content = null;
    const isLocal = ["localhost", "127.0.0.1"].includes(window.location.hostname);
    if (isLocal) {
      try {
        const response = await fetch("/api/ai", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ endpoint, model, key, prompt }),
        });
        const payload = await response.json().catch(() => ({}));
        if (response.ok && payload.ok) content = payload.content;
      } catch (_) {
        // 静态本地服务器没有代理时，继续走浏览器直连。
      }
    }
    if (!content) content = await requestAIDirect({ endpoint, model, key, prompt });
    const strokes = parseAIStrokes(content);
    state.strokes = strokes;
    rebuildPlan();
    toast(`AI 已生成 ${strokes.length} 条单线笔画，请先在画布检查。`, "success");
  } catch (error) {
    toast(`AI 生成失败：${error.message}`, "error", 5200);
  } finally {
    state.generating = false;
    syncButtons();
    label.textContent = oldLabel;
  }
}

// ---------------------------------------------------------------------------
// Web Serial connection and streaming
// ---------------------------------------------------------------------------

class ArmSerial {
  constructor() {
    this.port = null;
    this.reader = null;
    this.writer = null;
    this.pending = null;
    this.connected = false;
    this.decoder = new TextDecoder();
    this.sawReady = false;
    this.protocol = null;
    this.currentPose = null;
    this.stopRequested = false;
    this.linkId = 0;
    this.testingPin = null;
    this.testingPair = false;
    this.pairStopRequested = false;
    this.supportsSync = false;
    this.reportedPins = null;
  }

  static isSupported() {
    return "serial" in navigator;
  }

  setState(connected, message = "") {
    this.connected = connected;
    state.connected = connected;
    if (!connected) {
      state.pose = null;
      state.testingPair = false;
      lastDirection = "";
      if (placement) closePlacement();
      resetLift();
      if (dom.runDialog.open) dom.runDialog.close("cancel");
    }
    if (state.plan && !state.playing) rebuildPlan();
    updateConnectionUI(connected, message);
  }

  async connect() {
    if (!ArmSerial.isSupported()) {
      throw new Error("当前浏览器不支持 Web Serial，请用桌面版 Chrome 或 Edge");
    }
    try {
      this.port = await navigator.serial.requestPort();
      this.protocol = null;
      this.currentPose = null;
      this.stopRequested = false;
      this.testingPin = null;
      this.testingPair = false;
      this.pairStopRequested = false;
      this.supportsSync = false;
      this.reportedPins = null;
      let calibrationError = null;
      let pose = null;

      // 先识别 Arduino IDE 里正在运行的标定程序。它会回显 J1/J2/J3 角度，
      // 所以不需要用户为了用网页而重新烧录固件。
      try {
        pose = await this.tryCalibrationFirmware();
        this.protocol = CALIBRATION_DRIVER.key;
      } catch (error) {
        calibrationError = error;
      }

      if (!pose) {
        const port = this.port;
        await this.closeResources(true);
        this.port = port;
        try {
          pose = await this.connectStreamFirmware();
          this.protocol = STREAM_DRIVER.key;
        } catch (streamError) {
          const specific = /旧固件|全行程|起笔角度/.test(streamError.message || "");
          if (specific) throw streamError;
          const detail = [calibrationError?.message, streamError?.message].filter(Boolean).join("；");
          throw new Error(
            "自动识别未完成：已尝试 Arduino IDE 标定固件（9600）和 ArmStream 3（115200）。" +
            (detail ? `串口结果：${detail}` : "请重新插好 USB 后再连接。"),
          );
        }
      }

      this.currentPose = pose;
      state.pose = pose;
      this.setState(true, "已连接");
      return pose;
    } catch (error) {
      // 连接失败也必须释放 COM 口，否则 Arduino IDE 随后会报 Access is denied。
      this.rejectPending(error);
      await this.closeResources();
      this.protocol = null;
      this.currentPose = null;
      this.setState(false);
      throw error;
    }
  }

  async openLink(baudRate) {
    const linkId = ++this.linkId;
    this.decoder = new TextDecoder();
    await this.port.open({ baudRate });
    this.writer = this.port.writable.getWriter();
    this.reader = this.port.readable.getReader();
    void this.readLoop(linkId);
  }

  async tryCalibrationFirmware() {
    await this.openLink(CALIBRATION_DRIVER.baudRate);
    await delay(700);
    let lastError = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        return await this.queryCalibrationPose(1500);
      } catch (error) {
        lastError = error;
        await delay(250);
      }
    }
    throw lastError || new Error("标定固件无回复");
  }

  async connectStreamFirmware() {
    await this.openLink(STREAM_DRIVER.baudRate);
    this.sawReady = false;

    // Uno 打开串口时通常会复位。重试以避开 bootloader 启动阶段。
    await delay(900);
    let lastError = null;
    let firmwareReplied = false;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (this.sawReady) {
        firmwareReplied = true;
        break;
      }
      try {
        const reply = await this.sendLine("P", ["PONG", "READY"], 1200);
        if (reply.line.startsWith("PONG") || reply.line.startsWith("READY")) {
          firmwareReplied = true;
          break;
        }
      } catch (error) {
        lastError = error;
        await delay(450);
      }
    }
    if (!firmwareReplied) {
      throw new Error(`115200 无回复${lastError ? `（${lastError.message}）` : ""}`);
    }

    // 新固件支持 L 指令。旧固件会返回 ERR，或仍把角度截回旧限位。
    let limitsReply;
    try {
      limitsReply = await this.sendLine("L", ["LIMITS"], 1600);
    } catch (error) {
      throw new Error(`ArmStream 固件版本不匹配（${error.message}）。`);
    }
    const limits = limitsReply.line.split(/\s+/).slice(1).map(Number);
    if (limits.length < 6 || limits[1] < SERVO_MAX || limits[3] < SERVO_MAX || limits[5] < SERVO_MAX) {
      throw new Error("ArmStream 固件尚未开放 0–180° 全行程。");
    }
    try {
      return await this.queryPose();
    } catch {
      throw new Error("ArmStream 未能返回当前角度。");
    }
  }

  async queryCalibrationPose(timeoutMs = 1800) {
    // 标定程序的 p 指令会输出完整状态，以最后一排横线作为结束标记。
    const { lines } = await this.sendLine("p", [line => /^-{20,}$/.test(line)], timeoutMs);
    const values = {};
    const reportedPins = {};
    for (const line of lines) {
      const match = line.match(/^J([123])\b.*?:\s*(\d+)\s+deg/i);
      if (match) {
        const index = Number(match[1]);
        values[index] = Number(match[2]);
        // 即使旧固件没有 PINS 行，也能从 J2 ... D12 里识别真实输出口。
        const pin = line.match(/\bD(\d+)\b/i);
        if (pin) reportedPins[axes[index - 1]] = Number(pin[1]);
      }
    }
    for (const line of lines) {
      const match = line.match(/^PINS\s+D?(\d+)\s+D?(\d+)\s+D?(\d+)$/i);
      if (match) {
        reportedPins.b = Number(match[1]);
        reportedPins.s = Number(match[2]);
        reportedPins.e = Number(match[3]);
      }
    }
    this.supportsSync = lines.includes("SYNC 1");
    this.reportedPins = axes.every(k => Number.isInteger(reportedPins[k]))
      ? reportedPins
      : null;
    const pose = { b: values[1], s: values[2], e: values[3] };
    if (!axes.every(k => Number.isFinite(pose[k])) || !validPose(pose, CALIBRATION_DRIVER)) {
      throw new Error("未读到 J1/J2/J3 角度");
    }
    this.currentPose = pose;
    return pose;
  }

  async queryPose() {
    if (this.protocol === CALIBRATION_DRIVER.key) return this.queryCalibrationPose();
    const { line } = await this.sendLine("Q", ["POSE"], 1800);
    if (!/^POSE \d+ \d+ \d+$/.test(line)) throw new Error("角度回复不完整");
    const [, b, s, e] = line.split(" ").map(Number);
    const pose = { b, s, e };
    if (!validPose(pose)) throw new Error("角度超限");
    this.currentPose = pose;
    return pose;
  }

  async testPin(pin) {
    if (!SERVO_TEST_PINS.includes(pin)) throw new Error("只允许测试主板 D9、D10、D11、D12 或 D13");
    if (!this.connected) throw new Error("请先连接 USB 串口");
    if (this.testingPin || this.testingPair) throw new Error("已经有一项舵机测试正在运行");
    this.testingPin = pin;
    try {
      const terminal = line =>
        line === `TEST DONE D${pin}` || line === `TEST STOP D${pin}`;
      const reply = await this.sendLine(`T${pin}`, [terminal], 6000);
      return reply.line;
    } finally {
      this.testingPin = null;
    }
  }

  async testShoulderPair() {
    if (!this.connected) throw new Error("请先连接 USB 串口");
    if (this.testingPin || this.testingPair) throw new Error("已经有一项舵机测试正在运行");
    const blocked = hardwareWriteBlockReason();
    if (blocked) throw new Error(blocked);

    this.testingPair = true;
    this.pairStopRequested = false;
    try {
      const origin = poseOf(await this.queryPose());
      const driver = this.protocol === CALIBRATION_DRIVER.key
        ? CALIBRATION_DRIVER
        : STREAM_DRIVER;
      const delta = SHOULDER_PAIR_STEP;
      let target = null;
      // 先试 D13 增、D11 减；若已经靠近软限位，则自动改为相反方向。
      if (origin.s + delta <= driver.limits.s[1] && origin.e - delta >= driver.limits.e[0]) {
        target = { ...origin, s: origin.s + delta, e: origin.e - delta };
      } else if (origin.s - delta >= driver.limits.s[0] && origin.e + delta <= driver.limits.e[1]) {
        target = { ...origin, s: origin.s - delta, e: origin.e + delta };
      }
      if (!target) throw new Error("当前姿态太靠近软限位，无法安全执行双肩同步测试。");

      const outCommand = "M " + [origin.b, target.s, target.e, SHOULDER_PAIR_MOVE_MS].join(" ");
      const out = await this.sendLine(outCommand, ["OK", "STOP"], SHOULDER_PAIR_MOVE_MS + 2000);
      if (out.line === "STOP" || this.pairStopRequested) {
        this.currentPose = await this.queryPose();
        return { line: "STOP", origin, target, pose: this.currentPose, outCommand };
      }

      await delay(SHOULDER_PAIR_HOLD_MS);
      if (this.pairStopRequested) {
        this.currentPose = await this.queryPose();
        return { line: "STOP", origin, target, pose: this.currentPose, outCommand };
      }

      const backCommand = "M " + [origin.b, origin.s, origin.e, SHOULDER_PAIR_MOVE_MS].join(" ");
      const back = await this.sendLine(backCommand, ["OK", "STOP"], SHOULDER_PAIR_MOVE_MS + 2000);
      this.currentPose = back.line === "OK" ? origin : await this.queryPose();
      return {
        line: back.line,
        origin,
        target,
        pose: this.currentPose,
        outCommand,
        backCommand,
      };
    } finally {
      this.testingPair = false;
      this.pairStopRequested = false;
    }
  }

  async readLoop(linkId = this.linkId) {
    let buffer = "";
    try {
      while (true) {
        const { value, done } = await this.reader.read();
        if (done) throw new Error("USB 已断开");
        buffer += this.decoder.decode(value, { stream: true });
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index).replace(/\r/g, "").trim();
          buffer = buffer.slice(index + 1);
          if (line) this.handleLine(line);
        }
      }
    } catch (error) {
      if (linkId === this.linkId && this.connected) {
        this.rejectPending(new Error(`串口读取中断：${error.message}`));
        this.setState(false, "连接中断");
        await this.closeResources();
      }
    }
  }

  handleLine(line) {
    if (line.startsWith("READY")) {
      this.sawReady = true;
      if (this.connected) {
        this.rejectPending(new Error("控制器已复位"));
        this.setState(false, "控制器复位，请移开纸后重新连接");
        void this.closeResources();
        return;
      }
    }
    if (!this.pending) return;
    const pending = this.pending;
    pending.lines.push(line);
    const matched = pending.expected.some((token) => typeof token === "function"
      ? token(line)
      : line === token || line.startsWith(`${token} `));
    if (matched) {
      window.clearTimeout(pending.timer);
      this.pending = null;
      pending.resolve({ line, lines: pending.lines });
    } else if (line === "ERR" || line === "BUSY") {
      window.clearTimeout(pending.timer);
      this.pending = null;
      pending.reject(new Error(line === "BUSY" ? "控制器正在执行其他动作" : "Arduino 返回 ERR"));
    } else if (line === "STOP" && !pending.expected.some(token => token === "STOP")) {
      window.clearTimeout(pending.timer);
      this.pending = null;
      pending.resolve({ line, lines: pending.lines });
    }
  }

  rejectPending(error) {
    if (!this.pending) return;
    window.clearTimeout(this.pending.timer);
    const pending = this.pending;
    this.pending = null;
    pending.reject(error);
  }

  waitForLine(expected, timeoutMs) {
    if (this.pending) return Promise.reject(new Error("上一条串口指令尚未结束"));
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        if (this.pending) this.pending = null;
        reject(new Error("等待 Arduino 响应超时"));
      }, timeoutMs);
      this.pending = { expected, resolve, reject, timer, lines: [] };
    });
  }

  async writeRaw(text) {
    if (!this.writer) throw new Error("串口尚未连接");
    await this.writer.write(new TextEncoder().encode(text));
  }

  async sendLine(line, expected = ["OK"], timeoutMs = 5000) {
    if (this.pending) throw new Error("正在等待上一条指令");
    const waiter = this.waitForLine(expected, timeoutMs);
    this.writeRaw(line + "\n").catch(error => this.rejectPending(error));
    return waiter;
  }

  async selectCalibrationJoint(index) {
    await this.sendLine(
      String(index),
      [line => new RegExp(`J${index}\\s*$`).test(line)],
      1200,
    );
  }

  async nudgeCalibrationJoint(index, direction) {
    const reply = await this.sendLine(
      direction,
      [line => new RegExp(`^J${index}\\s*->\\s*\\d+\\s+deg`).test(line)],
      1200,
    );
    const match = reply.line.match(/^J([123])\s*->\s*(\d+)\s+deg/);
    if (!match || Number(match[1]) !== index) throw new Error("马达角度回执不完整");
    this.currentPose[axes[index - 1]] = Number(match[2]);
  }

  async moveCalibration(target) {
    if (!this.currentPose) this.currentPose = await this.queryCalibrationPose();
    const pose = poseOf(this.currentPose);
    const wanted = hardwarePose(target, CALIBRATION_DRIVER);
    this.stopRequested = false;

    // 旧标定固件只能选轴后发送 +/-，而且单条指令会阻塞约 25 ms。
    // 每个循环给仍需移动的各轴各发送一步，让 D9、D13、D11 交替连续前进，
    // 而不是把一只肩全部走完才轮到另一只。每次都等待真实角度回显。
    const deltas = axes.map(key => wanted[key] - pose[key]);
    if (deltas.some(delta => delta % CALIBRATION_DRIVER.angleStep !== 0)) {
      throw new Error("角度不是 5° 的整数倍");
    }
    while (axes.some(key => wanted[key] !== pose[key])) {
      for (let index = 0; index < axes.length; index += 1) {
        const key = axes[index];
        const delta = wanted[key] - pose[key];
        if (!delta) continue;
        if (this.stopRequested) return { line: "STOP", pose: poseOf(pose) };
        await this.selectCalibrationJoint(index + 1);
        if (this.stopRequested) return { line: "STOP", pose: poseOf(pose) };
        await this.nudgeCalibrationJoint(index + 1, delta > 0 ? "+" : "-");
        pose[key] = this.currentPose[key];
      }
    }
    return { line: this.stopRequested ? "STOP" : "OK", pose: poseOf(pose) };
  }

  async moveTo(command) {
    if (this.protocol === CALIBRATION_DRIVER.key && !this.supportsSync) {
      return this.moveCalibration(command);
    }
    if (this.protocol === CALIBRATION_DRIVER.key) this.stopRequested = false;
    const reply = await this.sendLine(
      "M " + [command.b, command.s, command.e, command.durationMs].join(" "),
      ["OK", "STOP"],
      command.durationMs + 2000,
    );
    if (reply.line === "OK") {
      this.currentPose = poseOf(command);
    } else if (this.protocol === CALIBRATION_DRIVER.key) {
      try {
        this.currentPose = await this.queryCalibrationPose();
      } catch (_) {
        // 固件已在停止时保留最后写出的位置；下一次查询会重新同步。
      }
    }
    return { line: reply.line, pose: this.currentPose || poseOf(command) };
  }

  async stop() {
    if (!this.writer) return;
    if (this.testingPair) {
      this.pairStopRequested = true;
      try {
        await this.writeRaw("S\n");
      } catch (_) {
        // Disconnect race: nothing else to do.
      }
      return;
    }
    if (this.protocol === CALIBRATION_DRIVER.key) {
      if (this.testingPin) {
        try {
          await this.writeRaw("X\n");
        } catch (_) {
          // Disconnect race: nothing else to do.
        }
        return;
      }
      if (this.supportsSync) {
        try {
          await this.writeRaw("S\n");
        } catch (_) {
          // Disconnect race: nothing else to do.
        }
        return;
      }
      // 标定程序每次 +/- 都立即完成，没有长动作可取消；此标志会截断尚未发送的后续 5° 步。
      this.stopRequested = true;
      return;
    }
    try {
      await this.writeRaw("S\n");
    } catch (_) {
      // Disconnect race: nothing else to do.
    }
  }

  async disconnect() {
    try {
      if (this.connected) await this.stop();
      this.connected = false;
      await this.closeResources();
    } finally {
      this.rejectPending(new Error("连接已断开"));
      this.protocol = null;
      this.currentPose = null;
      this.stopRequested = false;
      this.testingPin = null;
      this.testingPair = false;
      this.pairStopRequested = false;
      this.supportsSync = false;
      this.reportedPins = null;
      this.setState(false);
    }
  }

  async closeResources(keepPort = false) {
    try {
      if (this.reader) await this.reader.cancel().catch(() => {});
    } catch (_) {
      // Reader may already be released after a USB unplug.
    }
    try {
      if (this.writer) this.writer.releaseLock();
    } catch (_) {
      // Ignore a lock that was already released.
    }
    try {
      if (this.reader) this.reader.releaseLock();
    } catch (_) {
      // Ignore a lock that was already released.
    }
    try {
      if (this.port) await this.port.close();
    } catch (_) {
      // Port may already be closed after a disconnect.
    }
    this.reader = null;
    this.writer = null;
    if (!keepPort) this.port = null;
  }
}

function updateConnectionUI(connected, message = "") {
  const driver = activeDriver();
  const calibration = connected && serial?.protocol === CALIBRATION_DRIVER.key;
  const pinsMatch = !calibration || pinMapMatches(serial?.reportedPins);
  const writeBlocked = connected ? hardwareWriteBlockReason() : "";
  dom.connectionState.classList.toggle("is-connected", connected);
  dom.connectionState.classList.toggle("is-error", !connected && Boolean(message) && message !== "机械臂未连接");
  dom.statusText.textContent = connected
    ? (calibration && !pinsMatch
      ? "已连接但引脚错误 · 右肩 D13 未接管"
      : writeBlocked
        ? "已连接但固件不同步 · 完整写字已锁定"
        : `机械臂已连接 · ${calibration ? "IDE 9600 · D13/D11 同步" : "ArmStream 115200"}`)
    : message || "机械臂未连接";
  dom.connectBtn.querySelector("span").textContent = connected ? "断开 USB 串口" : "连接 USB 串口";
  dom.connectBtn.classList.toggle("btn-dark", !connected);
  dom.connectBtn.classList.toggle("btn-secondary", connected);
  dom.serialNote.classList.toggle("is-good", connected && !writeBlocked);
  dom.serialNote.classList.toggle("is-bad", !connected && Boolean(message) && message !== "机械臂未连接" || Boolean(writeBlocked));
  if (connected) {
    dom.serialNote.textContent = writeBlocked
      ? writeBlocked + " 当前仍可打开“舵机测试”逐口排查，但“实机落笔”和“双肩同步测试”已被安全锁定。"
      : calibration
        ? `主板回报：${formatPinMap(serial.reportedPins)}，SYNC 1。已确认 D13 右肩与 D11 左肩都接入；网页每次用一条 M 指令发送，三轴同一进度更新，双肩同时启动、同时到达。`
        : "已识别 ArmStream 3：115200，D9/D13/D11，1°步进，三轴同帧更新。点“实机落笔”前先移开纸张并确认笔位。";
  } else if (message && message !== "机械臂未连接") {
    dom.serialNote.classList.add("is-bad");
    dom.serialNote.textContent = message;
  } else {
    dom.serialNote.textContent = "模拟不驱动舵机。请先让笔尖离纸，再用电脑 Chrome 或 Edge 连接 USB，复位可能回中。";
  }
  for (const id of ["liftS", "liftE"]) {
    if (dom[id]) dom[id].step = String(driver.angleStep);
  }
}

async function toggleConnection() {
  if (!serial || state.playing || state.connecting) return;
  if (state.connected) {
    state.connecting = true;
    syncButtons();
    try {
      await serial.disconnect();
    } catch (error) {
      toast(`断开失败：${error.message}`, "error");
    } finally {
      state.connecting = false;
      syncButtons();
    }
    return;
  }
  state.connecting = true;
  syncButtons();
  try {
    await serial.connect();
    const blocked = hardwareWriteBlockReason();
    if (blocked) {
      toast(`已连上串口，但完整写字已锁定：${blocked}`, "error", 8000);
    } else {
      toast(
        serial.protocol === CALIBRATION_DRIVER.key
          ? "已连接新版三舵机固件：主板确认 D9/D13/D11，D13 与 D11 同帧同步。"
          : "已连接 ArmStream 3：D9/D13/D11 同帧同步。",
        "success",
      );
    }
  } catch (error) {
    serial.setState(false, error.message || "连接失败");
    toast(`连接失败：${error.message || error}`, "error", 5000);
  } finally {
    state.connecting = false;
    syncButtons();
  }
}

async function runServoTest() {
  const pin = Number(dom.testPin.value);
  if (!SERVO_TEST_PINS.includes(pin)) {
    dom.servoTestStatus.textContent = "请选择 D9、D10、D11、D12 或 D13。";
    return;
  }
  if (!state.connected) {
    dom.servoTestStatus.textContent = "请先连接 USB 串口，再开始测试。";
    return;
  }
  if (state.testingServo || state.playing || state.connecting) return;

  state.testingServo = true;
  dom.servoTestStatus.textContent = `正在测试 D${pin}：舵机应小幅摆动后回中，请观察约 2–3 秒。`;
  syncButtons();
  try {
    const reply = await serial.testPin(pin);
    if (reply.startsWith("TEST STOP")) {
      dom.servoTestStatus.textContent = `D${pin} 测试已中止。`;
      toast(`D${pin} 测试已中止。`, "info");
    } else {
      dom.servoTestStatus.textContent =
        `D${pin} 测试完成，已输出回中信号。若舵机动了，说明这个口能驱动该舵机；若完全不动，换一个口再测。`;
      toast(`D${pin} 已完成摆动并回中。`, "success");
    }
  } catch (error) {
    dom.servoTestStatus.textContent = `D${pin} 测试失败：${error.message || error}`;
    toast(`D${pin} 测试失败：${error.message || error}`, "error", 5000);
  } finally {
    state.testingServo = false;
    syncButtons();
  }
}

async function runShoulderPairTest() {
  if (!state.connected) {
    dom.shoulderPairStatus.textContent = "请先连接 USB 串口，并上传使用 D13/D11 的新版固件。";
    return;
  }
  const blocked = hardwareWriteBlockReason();
  if (blocked) {
    dom.shoulderPairStatus.textContent = blocked;
    return;
  }
  if (state.testingServo || state.playing || state.connecting) return;

  state.testingServo = true;
  state.testingPair = true;
  dom.shoulderPairStatus.textContent =
    "正在发送双肩同步命令：底座保持不动，D13 与 D11 同时反向移动约 6°，停住再同步回原位。请观察两只蓝色舵机是否同时开始、同时结束。";
  syncButtons();
  try {
    const result = await serial.testShoulderPair();
    const targetText = `D13 ${result.origin.s}°→${result.target.s}°、D11 ${result.origin.e}°→${result.target.e}°`;
    if (result.line === "STOP") {
      dom.shoulderPairStatus.textContent =
        `双肩同步测试已中止；当前位置 D13 ${result.pose.s}°、D11 ${result.pose.e}°。`;
      toast("双肩同步测试已中止。", "info");
    } else {
      dom.shoulderPairStatus.textContent =
        `同步完成：${targetText}，两只肩由同一条指令同时启动，再同时回位。` +
        `实际发送：${result.outCommand}；${result.backCommand}。` +
        "若机械臂是整体上下抬而不是水平前后，立即停止，不要继续写字。";
      toast("D13 与 D11 已同时发出反向同步动作并回位。", "success");
    }
  } catch (error) {
    dom.shoulderPairStatus.textContent = `双肩同步测试失败：${error.message || error}`;
    toast(`双肩同步测试失败：${error.message || error}`, "error", 5000);
  } finally {
    state.testingServo = false;
    state.testingPair = false;
    syncButtons();
  }
}

function syncButtons() {
  const busy = !!placement || state.playing || state.connecting || state.generating || state.testingServo;
  const bad = !state.plan?.commands.length || state.plan.error;
  const writeBlocked = !!hardwareWriteBlockReason();
  dom.playBtn.disabled = !!(busy || bad || !hardwareReadyForWrite());
  dom.simulateBtn.disabled = !!(busy || bad);
  dom.connectBtn.disabled = !!busy || !window.isSecureContext || !ArmSerial.isSupported();
  dom.stopBtn.disabled = !state.playing && !state.testingServo;
  for (const el of document.querySelectorAll(".left-panel button, .left-panel input, .left-panel textarea, .right-panel input, #resetCalibBtn, #firmwareBtn")) {
    el.disabled = !!busy;
  }
  dom.servoTestBtn.disabled = !!busy || !window.isSecureContext || !ArmSerial.isSupported();
  dom.runServoTestBtn.disabled = !!busy || !state.connected;
  dom.testLiftBtn.disabled = !!busy || !hardwareReadyForWrite() || !(state.lift.s || state.lift.e);
  dom.useLift.disabled = !!busy || !state.lift.tested;
  dom.stopBtn.querySelector("span").textContent = state.testingServo
    ? (state.testingPair ? "停止双肩测试" : "停止单口测试")
    : state.run?.mode === "simulate" ? "停止模拟" : "急停";
  document.body.classList.toggle(
    "in-motion",
    state.testingServo || (state.playing && state.run?.mode !== "simulate"),
  );
  if (dom.runShoulderPairBtn) {
    dom.runShoulderPairBtn.disabled = !!(busy || writeBlocked || !state.connected);
  }
}

function resetLift() {
  state.lift.tested = state.lift.enabled = false;
  dom.useLift.checked = false;
  dom.liftHint.textContent = "先试抬，目测离纸且偏移很小再启用。不同位置的抬升高度可能不同。";
}

function setProgress(completed, total, label) {
  const percent = total > 0 ? clamp(Math.round((completed / total) * 100), 0, 100) : 0;
  dom.progressFill.style.width = `${percent}%`;
  dom.progressPercent.textContent = `${percent}%`;
  dom.progressLabel.textContent = label;
}

// One placement session per drawing. The controller reports commands, not contact.
const STEP_LIMIT = 5;
let placement = null;
let lastDirection = "";

function openPlacement(simulate) {
  if (placement || state.playing || state.connecting || state.generating || state.activeStroke ||
      !state.plan?.commands.length || state.plan.error || (!simulate && (!state.connected || !state.pose))) return;
  if (!simulate && !hardwareReadyForWrite()) {
    const reason = hardwareWriteBlockReason();
    dom.serialNote.classList.add("is-bad");
    dom.serialNote.textContent = reason;
    toast(reason, "error", 7000);
    return;
  }
  placement = { simulate, pose: poseOf(state.plan.anchor), source: state.plan, plan: state.plan,
    history: [], busy: false, moving: false, cancelled: false };
  dom.positionMode.textContent = simulate ? "模拟 · 不动实机" : "实机 · 手离开连杆";
  const step = activeDriver().angleStep;
  dom.positionHelp.textContent = simulate
    ? "模拟只改变屏幕上的角度。可试降一步，也可以直接确认预览笔迹。"
    : `已贴纸可直接确认。否则选一只肩，每次只动 ${step}°，停住看笔尖。方向反了就撤回换向。看不出变化时先停止，别连续点。`;
  dom.jogDirection.value = simulate ? "s-" : lastDirection;
  dom.confirmPositionBtn.textContent = simulate ? "确认起点并模拟" : "确认起点并写字";
  syncButtons();
  renderPlacement();
  dom.positionDialog.showModal();
}

function nextStep(p) {
  const d = dom.jogDirection.value;
  if (!/^[se][+-]$/.test(d) || p.history.length >= STEP_LIMIT) return null;
  const target = poseOf(p.pose);
  const step = p.simulate && !state.connected ? STREAM_DRIVER.angleStep : activeDriver().angleStep;
  target[d[0]] += d[1] === "+" ? step : -step;
  return validPose(target) ? target : null;
}

function renderPlacement() {
  const p = placement;
  if (!p) return;
  const { plan, pose, busy, history } = p;
  const step = nextStep(p);
  dom.jogDirection.disabled = busy;
  dom.jogBtn.disabled = busy || !step;
  dom.undoJogBtn.disabled = busy || !history.length;
  dom.confirmPositionBtn.disabled = busy || !!plan.error || !plan.commands.length;
  dom.cancelPositionBtn.disabled = p.cancelled;
  dom.cancelPositionBtn.textContent = p.cancelled ? "正在停止" : busy ? "停止" : "取消";
  dom.cancelPositionBtn.classList.toggle("btn-danger", busy);
  dom.cancelPositionBtn.classList.toggle("btn-secondary", !busy);
  const note = busy ? "正在微调…" : history.length >= STEP_LIMIT ? "已达 5 步，请检查笔位" :
    !step && dom.jogDirection.value ? "方向超限" : "已调 " + history.length + " / " + STEP_LIMIT + " 步";
  dom.positionStatus.textContent = note + "　" + (p.simulate ? "模拟" : "指令") +
    "角度 · 底座 " + pose.b + "° / 肩 1 " + pose.s + "° / 肩 2 " + pose.e + "°";
  dom.positionRange.textContent = "写字范围 · " + describeRange(plan) + "。从这里开始，写完停在末笔。";
  dom.positionWarning.hidden = !plan.error && !plan.connectors.length;
  dom.positionWarning.textContent = plan.error || dom.connectorWarningText.textContent;
}

function closePlacement() {
  placement = null;
  if (dom.positionDialog.open) dom.positionDialog.close();
  syncButtons();
}

function cancelPlacement() {
  const p = placement;
  if (!p || p.cancelled) return;
  p.cancelled = true;
  if (p.busy) {
    renderPlacement();
    if (p.moving && !p.simulate) void serial.stop();
    return;
  }
  closePlacement();
  if (!p.simulate) rebuildPlan();
}

async function jogPen(undo = false) {
  const p = placement;
  if (!p || p.busy || p.cancelled || p.source !== state.plan) return;
  const target = undo ? p.history.at(-1) : nextStep(p);
  if (!target) return;
  p.busy = true;
  renderPlacement();
  try {
    if (p.simulate) {
      await new Promise(resolve => setTimeout(resolve, 400));
    } else {
      const before = await serial.queryPose();
      if (placement !== p || !state.connected) return;
      state.pose = before;
      if (!samePose(before, p.pose)) throw new Error("起点已变化，请重新调笔");
      if (p.cancelled) return;
      p.moving = true;
      const reply = await serial.moveTo({ ...target, durationMs: 650 });
      p.moving = false;
      if (placement !== p || !state.connected) return;
      const after = await serial.queryPose();
      if (placement !== p || !state.connected) return;
      state.pose = after;
      if (reply.line !== "OK") p.cancelled = true;
      if (p.cancelled) return;
      if (!samePose(after, hardwarePose(target))) throw new Error("微调角度不符，请检查笔位");
    }
    if (placement !== p || p.cancelled) return;
    if (undo) p.history.pop();
    else p.history.push(p.pose);
    p.pose = target;
    p.plan = buildPlan(target);
  } catch (err) {
    if (placement !== p) return;
    p.cancelled = true;
    if (!p.simulate && serial.connected) await serial.disconnect();
    toast(err.message, "error");
  } finally {
    if (placement === p) {
      p.busy = false;
      if (p.cancelled) {
        closePlacement();
        if (!p.simulate) rebuildPlan();
      } else renderPlacement();
    }
  }
}

function confirmPlacement() {
  const p = placement;
  if (!p || !dom.positionDialog.open || p.busy || p.cancelled || p.source !== state.plan ||
      p.plan.error || !p.plan.commands.length || (!p.simulate && !state.connected)) return;
  if (!p.simulate && p.history.length) {
    const prev = p.history.at(-1);
    const axis = p.pose.s !== prev.s ? "s" : "e";
    lastDirection = axis + (p.pose[axis] > prev[axis] ? "+" : "-");
  }
  return playPlan(p.simulate ? "simulate" : "write", p.plan, p);
}

function confirmLiftTest() {
  if (placement || state.playing || !hardwareReadyForWrite() || !state.pose || state.activeStroke) return;
  const { s, e } = state.lift;
  const anchor = poseOf(state.pose);
  const up = hardwarePose({ ...anchor, s: anchor.s + s, e: anchor.e + e });
  if (!validPose(up) || (!s && !e)) return toast("请选择有效的微调角度。", "error");
  if (samePose(up, anchor)) return toast(`当前固件每步 ${activeDriver().angleStep}°，请调大试抬幅度。`, "error");
  const plan = { anchor, commands: [
    { ...up, durationMs: 700, kind: "lift" },
    { ...anchor, durationMs: 700, kind: "lower" },
  ] };
  dom.runSummary.textContent = "底座保持不动。肩 1 从 " + anchor.s + "° 到 " + up.s +
    "°，肩 2 从 " + anchor.e + "° 到 " + up.e + "°。停留 1.5 秒后放回。";
  dom.runWarning.hidden = false;
  dom.runWarning.textContent = `方向未标定，可能向下压纸。首次仅调一只肩 ${activeDriver().angleStep}°，如有顶紧立即断电。`;
  dom.runDialog.returnValue = "cancel";
  dom.runDialog.onclose = () => {
    if (dom.runDialog.returnValue === "write" && state.connected) {
      void playPlan("test", plan);
    }
  };
  dom.runDialog.showModal();
}

async function playPlan(mode, plan, confirmed) {
  const simulate = mode === "simulate", test = mode === "test";
  if (state.playing || state.connecting || state.generating || state.activeStroke || !plan?.commands.length ||
      plan.error || (!simulate && !hardwareReadyForWrite())) return;
  if (!test) {
    if (!placement || confirmed !== placement || placement.plan !== plan || placement.busy ||
        placement.cancelled || placement.simulate !== simulate) return;
    closePlacement();
  } else if (placement) return;
  const run = { mode, cancelled: false };
  state.run = run;
  state.playing = true;
  if (test) resetLift();
  const total = plan.commands.length;
  let completed = 0;
  state.trace = test ? null : { plan, count: 0 };
  syncButtons();
  setProgress(0, total, simulate ? "屏幕模拟" : "核对起笔角度");
  redrawCanvas();
  try {
    if (!simulate) {
      const pose = await serial.queryPose();
      state.pose = pose;
      if (!samePose(pose, plan.anchor)) throw new Error("起笔角度已变化，请重新检查范围");
    }
    const phases = { lift: "抬笔", travel: "移到下一笔", lower: "落笔", draw: "写字", connector: "贴纸连线" };
    for (const cmd of plan.commands) {
      if (run.cancelled) break;
      if (!validPose(cmd) || !Number.isInteger(cmd.durationMs) || cmd.durationMs < 30 || cmd.durationMs > 30000)
        throw new Error("指令超出范围");
      dom.progressLabel.textContent = (simulate ? "模拟 · " : "实机 · ") + phases[cmd.kind];
      if (simulate) {
        await new Promise(resolve => {
          const timer = setTimeout(resolve, cmd.durationMs);
          run.cancelWait = () => { clearTimeout(timer); resolve(); };
        });
      } else {
        if (!state.connected) throw new Error("串口已断开");
        const r = await serial.moveTo(cmd);
        if (r.line !== "OK") run.cancelled = true;
        else state.pose = r.pose;
      }
      if (run.cancelled) break;
      completed++;
      if (state.trace) state.trace.count = completed;
      redrawCanvas();
      setProgress(completed, total, dom.progressLabel.textContent);
      if (test && completed === 1) {
        dom.progressLabel.textContent = "观察笔尖是否离纸";
        await new Promise(resolve => {
          const timer = setTimeout(resolve, 1500);
          run.cancelWait = () => { clearTimeout(timer); resolve(); };
        });
      }
    }
    if (!simulate && !state.connected) throw new Error("连接中断，请先检查笔位");
    if (!simulate) {
      state.pose = await serial.queryPose();
      if (!run.cancelled && !samePose(state.pose, plan.commands.at(-1))) throw new Error("终点角度不符");
    }
    if (run.cancelled) {
      dom.progressLabel.textContent = simulate ? "模拟已停止" : "已中止，请检查笔位";
      if (!simulate) resetLift();
    } else if (test) {
      state.lift.tested = true;
      dom.liftHint.textContent = "仅在确认笔尖离纸且能回到原点后勾选。若向下压纸，请改用相反方向。";
      dom.progressLabel.textContent = "已发送试抬与放回指令";
    } else {
      dom.progressLabel.textContent = simulate ? "模拟完成 · 未驱动机械臂" : "指令已完成 · 请检查纸面";
    }
  } catch (err) {
    dom.progressLabel.textContent = "已中断 · " + err.message;
    toast(err.message, "error");
    if (!simulate && serial.connected) await serial.disconnect();
  } finally {
    state.playing = false;
    state.run = null;
    if (!simulate) {
      state.trace = null;
      state.plan = buildPlan();
      updatePlanPreview();
      redrawCanvas();
    }
    syncButtons();
  }
}

async function stopDrawing() {
  if (state.testingServo) {
    if (state.testingPair) {
      dom.shoulderPairStatus.textContent = "正在停止双肩同步测试…";
    } else {
      dom.servoTestStatus.textContent = "正在停止 D" + dom.testPin.value + " 测试…";
    }
    await serial.stop();
    return;
  }
  const run = state.run;
  if (!run || run.cancelled) return;
  run.cancelled = true;
  dom.progressLabel.textContent = "正在停止";
  run.cancelWait?.();
  if (run.mode !== "simulate") await serial.stop();
}

// ---------------------------------------------------------------------------
// UI bindings
// ---------------------------------------------------------------------------

function switchMode(mode) {
  document.querySelectorAll(".mode-tab").forEach((tab) => {
    tab.classList.toggle("is-active", tab.dataset.mode === mode);
  });
  document.querySelectorAll(".mode-panel").forEach((panel) => {
    panel.classList.toggle("is-active", panel.dataset.modePanel === mode);
  });
}

const samples = {
  "一": [[.20,.5],[.80,.5]],
  "十": [[.5,.5],[.14,.5],[.86,.5],[.5,.5],[.5,.10],[.5,.90]],
  "口": [[.18,.16],[.82,.16],[.82,.84],[.18,.84],[.18,.16]],
  "大": [[.50,.35],[.50,.10],[.50,.35],[.14,.35],[.86,.35],
          [.50,.35],[.46,.53],[.34,.72],[.12,.88],[.34,.72],[.46,.53],
          [.50,.35],[.59,.55],[.71,.73],[.88,.87]],
};

function glyph(name) {
  return [samples[name].map(([x,y]) => ({ x,y }))];
}

function loadSample(name, notify = true) {
  if (state.playing) return;
  const line = name === "一";
  state.activeStroke = null;
  state.strokes = glyph(name);
  Object.assign(state.calib, { charSize: 50, baseSwing: line ? 10 : 30,
    nearAngle: 70, farAngle: 110, speed: line ? 2 : 15, stepSize: 0.024 });
  syncCalibrationControls();
  rebuildPlan();
  if (notify) toast("已载入“" + name + "”，先点模拟试写查看路线。");
}

function loadSampleDa() { loadSample("大"); }

function undoStroke() {
  if (state.playing || state.strokes.length === 0) return;
  state.strokes.pop();
  rebuildPlan();
}

function clearCanvas() {
  if (state.playing) return;
  state.activeStroke = null;
  state.strokes = [];
  rebuildPlan();
  setProgress(0, 0, "尚未开始");
}

function applyTextToCanvas() {
  if (state.playing) return;
  const text = dom.textInput.value.trim();
  const simple = Object.hasOwn(samples, text);
  const strokes = simple ? glyph(text) : generateTextOutline(text);
  if (strokes.length === 0) return;
  state.strokes = strokes;
  rebuildPlan();
  toast(simple ? "已载入单线路径。" : "已生成轮廓，请先模拟检查笔画之间的移动。", "success");
}

function syncCalibrationControls() {
  const c = state.calib;
  dom.charSize.value = c.charSize;
  dom.charSizeOut.textContent = `${c.charSize}%`;
  dom.baseSwing.value = c.baseSwing;
  dom.baseSwingOut.textContent = `±${c.baseSwing}°`;
  dom.nearAngle.value = c.nearAngle;
  dom.nearAngleOut.textContent = `${c.nearAngle}°`;
  dom.farAngle.value = c.farAngle;
  dom.farAngleOut.textContent = `${c.farAngle}°`;
  dom.speed.value = c.speed;
  dom.speedOut.textContent = `${c.speed}°/秒`;
  dom.stepSize.value = Math.round(c.stepSize * 1000);
  dom.stepSizeOut.textContent = c.stepSize.toFixed(3);
  dom.mirrorX.checked = c.mirrorX;
  dom.invertReach.checked = c.invertReach;
}

function bindCalibration() {
  dom.charSize.addEventListener("input", () => {
    state.calib.charSize = Number(dom.charSize.value);
    dom.charSizeOut.textContent = `${state.calib.charSize}%`;
    rebuildPlan();
  });
  dom.baseSwing.addEventListener("input", () => {
    state.calib.baseSwing = Number(dom.baseSwing.value);
    dom.baseSwingOut.textContent = `±${state.calib.baseSwing}°`;
    rebuildPlan();
  });
  dom.nearAngle.addEventListener("input", () => {
    state.calib.nearAngle = Number(dom.nearAngle.value);
    dom.nearAngleOut.textContent = `${state.calib.nearAngle}°`;
    rebuildPlan();
  });
  dom.farAngle.addEventListener("input", () => {
    state.calib.farAngle = Number(dom.farAngle.value);
    dom.farAngleOut.textContent = `${state.calib.farAngle}°`;
    rebuildPlan();
  });
  dom.speed.addEventListener("input", () => {
    state.calib.speed = Number(dom.speed.value);
    dom.speedOut.textContent = `${state.calib.speed}°/秒`;
    rebuildPlan();
  });
  dom.stepSize.addEventListener("input", () => {
    state.calib.stepSize = Number(dom.stepSize.value) / 1000;
    dom.stepSizeOut.textContent = state.calib.stepSize.toFixed(3);
    rebuildPlan();
  });
  dom.mirrorX.addEventListener("change", () => {
    state.calib.mirrorX = dom.mirrorX.checked;
    rebuildPlan();
  });
  dom.invertReach.addEventListener("change", () => {
    state.calib.invertReach = dom.invertReach.checked;
    rebuildPlan();
  });
  dom.resetCalibBtn.addEventListener("click", () => {
    resetLift();
    state.calib = { ...DEFAULT_CALIB };
    syncCalibrationControls();
    rebuildPlan();
    toast("已切换到 200% 摆幅，请重新核对动作范围。", "info");
  });
}

function init() {
  [
    "toastStack", "connectionState", "statusDot", "statusText", "connectBtn",
    "firmwareBtn", "closeFirmwareBtn", "firmwareDialog", "undoBtn", "clearBtn",
    "sampleDaBtn", "textInput", "textGenerateBtn", "aiPrompt", "aiGenerateBtn",
    "aiEndpoint", "aiModel", "aiKey", "strokeCount", "pointCount", "timeEstimate",
    "showConnectors", "fitBtn", "drawCanvas", "canvasHint", "baseSwing",
    "charSize", "charSizeOut", "baseSwingOut", "nearAngle", "nearAngleOut", "farAngle", "farAngleOut",
    "speed", "speedOut", "stepSize", "stepSizeOut", "mirrorX", "invertReach",
    "resetCalibBtn", "commandBadge", "planPreview", "connectorWarning",
    "connectorWarningText", "progressLabel", "progressPercent", "progressFill",
    "positionDialog", "positionMode", "positionHelp", "jogDirection", "jogBtn", "undoJogBtn",
    "positionStatus", "positionRange", "positionWarning", "cancelPositionBtn", "confirmPositionBtn",
    "playBtn", "stopBtn", "serialNote", "penCaption", "simulateBtn",
    "sampleLineBtn", "sampleBoxBtn", "sampleTenBtn", "liftS", "liftE", "liftSOut", "liftEOut",
    "useLift", "testLiftBtn", "liftHint", "connectorLegend", "runDialog", "runSummary", "runWarning", "runTitle",
    "servoTestBtn", "servoTestDialog", "closeServoTestBtn", "testPin", "runServoTestBtn", "servoTestStatus",
    "runShoulderPairBtn", "shoulderPairStatus",
  ].forEach((id) => {
    dom[id] = $(id);
  });

  canvas = dom.drawCanvas;
  ctx = canvas.getContext("2d");
  serial = new ArmSerial();

  if (!window.isSecureContext) {
    dom.connectBtn.disabled = true;
    updateConnectionUI(false, "请使用 HTTPS 公网网址或 localhost 打开，浏览器才允许连接 USB 串口");
  } else if (!ArmSerial.isSupported()) {
    dom.connectBtn.disabled = true;
    updateConnectionUI(false, "当前浏览器不支持 Web Serial，请改用桌面 Chrome/Edge");
  }

  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", finishActiveStroke);
  canvas.addEventListener("pointercancel", finishActiveStroke);
  canvas.addEventListener("pointerleave", (event) => {
    if (event.pointerType === "mouse" && event.buttons === 0) finishActiveStroke(event);
  });

  document.querySelectorAll(".mode-tab").forEach((tab) => {
    tab.addEventListener("click", () => switchMode(tab.dataset.mode));
  });

  dom.undoBtn.addEventListener("click", undoStroke);
  dom.clearBtn.addEventListener("click", clearCanvas);
  dom.sampleDaBtn.addEventListener("click", loadSampleDa);
  dom.textGenerateBtn.addEventListener("click", applyTextToCanvas);
  dom.aiGenerateBtn.addEventListener("click", requestAI);
  dom.showConnectors.addEventListener("change", () => {
    state.showConnectors = dom.showConnectors.checked;
    redrawCanvas();
  });
  dom.fitBtn.addEventListener("click", () => {
    dom.drawCanvas.closest(".canvas-frame").scrollIntoView({ behavior: "smooth", block: "center" });
    redrawCanvas();
  });
  dom.connectBtn.addEventListener("click", toggleConnection);
  dom.playBtn.addEventListener("click", () => openPlacement(false));
  dom.simulateBtn.addEventListener("click", () => openPlacement(true));
  dom.jogDirection.addEventListener("change", renderPlacement);
  dom.jogBtn.addEventListener("click", () => jogPen());
  dom.undoJogBtn.addEventListener("click", () => jogPen(true));
  dom.cancelPositionBtn.addEventListener("click", cancelPlacement);
  dom.confirmPositionBtn.addEventListener("click", confirmPlacement);
  dom.positionDialog.addEventListener("cancel", event => {
    event.preventDefault();
    cancelPlacement();
  });
  dom.testLiftBtn.addEventListener("click", confirmLiftTest);
  dom.sampleLineBtn.addEventListener("click", () => loadSample("一"));
  dom.sampleTenBtn.addEventListener("click", () => loadSample("十"));
  dom.sampleBoxBtn.addEventListener("click", () => loadSample("口"));
  for (const name of ["liftS", "liftE"]) {
    dom[name].addEventListener("input", () => {
      const v = Number(dom[name].value);
      state.lift[name === "liftS" ? "s" : "e"] = v;
      dom[name + "Out"].textContent = (v > 0 ? "+" : "") + v + "°";
      resetLift();
      rebuildPlan();
    });
  }
  dom.useLift.addEventListener("change", () => {
    state.lift.enabled = dom.useLift.checked && state.lift.tested;
    rebuildPlan();
  });
  window.addEventListener("keydown", event => {
    if (event.key === "Escape" && state.playing) void stopDrawing();
  });
  window.addEventListener("pagehide", () => {
    cancelPlacement();
    if (state.playing) void stopDrawing();
  });
  dom.stopBtn.addEventListener("click", stopDrawing);

  dom.servoTestBtn.addEventListener("click", () => {
    const mapping = serial?.protocol === CALIBRATION_DRIVER.key && serial?.reportedPins
      ? `主板当前回报：${formatPinMap(serial.reportedPins)}${serial.supportsSync ? "，SYNC 1" : "，没有 SYNC 1"}。`
      : "";
    dom.servoTestStatus.textContent = state.connected
      ? mapping + "选择你实际接线的信号端，再把舵机抬离桌面或脱开连杆后开始测试。"
      : "请先关闭 Arduino IDE 串口监视器并连接 USB 串口。";
    const blocked = hardwareWriteBlockReason();
    dom.shoulderPairStatus.textContent = blocked ||
      "已确认识别到 D9/D13/D11 与 SYNC 1。请移开连杆附近障碍物，再点“双肩一起前后测试”。";
    syncButtons();
    dom.servoTestDialog.showModal();
  });
  dom.closeServoTestBtn.addEventListener("click", () => dom.servoTestDialog.close());
  dom.servoTestDialog.addEventListener("cancel", (event) => {
    if (state.testingServo) event.preventDefault();
  });
  dom.servoTestDialog.addEventListener("click", (event) => {
    if (event.target === dom.servoTestDialog && !state.testingServo) dom.servoTestDialog.close();
  });
  dom.testPin.addEventListener("change", () => {
    if (!state.testingServo) {
      dom.servoTestStatus.textContent =
        `已选择 D${dom.testPin.value}。确认舵机信号线接在这个口，再点“开始摆动测试”。`;
    }
  });
  dom.runServoTestBtn.addEventListener("click", runServoTest);
  dom.runShoulderPairBtn.addEventListener("click", runShoulderPairTest);

  dom.firmwareBtn.addEventListener("click", () => dom.firmwareDialog.showModal());
  dom.closeFirmwareBtn.addEventListener("click", () => dom.firmwareDialog.close());
  dom.firmwareDialog.addEventListener("click", (event) => {
    if (event.target === dom.firmwareDialog) dom.firmwareDialog.close();
  });

  bindCalibration();
  syncCalibrationControls();
  refreshIcons();

  loadSample("大", false);

  // Test/debug surface; not required by the UI.
  window.DrawArmStudio = {
    state,
    rebuildPlan,
    buildPlan,
    mapPointToPose,
    generateTextOutline,
    parseAIStrokes,
    loadSampleDa,
    clearCanvas,
  };
}

window.addEventListener("DOMContentLoaded", init);
