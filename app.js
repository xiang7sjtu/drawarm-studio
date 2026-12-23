/* global lucide */

const CANVAS_SIZE = 900;
const HOME_POSE = { b: 90, s: 90, e: 90 };
const SERVO_MIN = 0;
const SERVO_MAX = 180;
const DEFAULT_CALIB = {
  baseCenter: 90,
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
  connected: false,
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
  if (state.playing || (event.pointerType === "mouse" && event.button !== 0)) return;
  event.preventDefault();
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

  // Connectors between separate strokes.
  if (state.showConnectors && state.plan && state.strokes.length > 1) {
    for (const connector of state.plan.connectors) {
      drawPolyline([connector.from, connector.to], "#d65c2b", 3.2, [11, 9]);
    }
  }

  // Committed strokes.
  state.strokes.forEach((stroke) => {
    drawPolyline(stroke, "#182c37", 7);
    const first = stroke[0];
    ctx.beginPath();
    ctx.arc(first.x * CANVAS_SIZE, first.y * CANVAS_SIZE, 7.5, 0, Math.PI * 2);
    ctx.fillStyle = "#d65c2b";
    ctx.fill();
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 2;
    ctx.stroke();
  });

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

function mapPointToPose(point) {
  const c = state.calib;
  const nx = c.mirrorX ? 1 - point.x : point.x;
  const ny = c.invertReach ? 1 - point.y : point.y;
  const scale = c.charSize / 100;
  const rawBase = c.baseCenter + (nx * 2 - 1) * c.baseSwing;
  const rawShoulder = c.nearAngle + ny * (c.farAngle - c.nearAngle);
  // 以 90° 中位为中心放大所有摆角，最终限制在 SG90 的 0–180° 全行程。
  const base = clamp(90 + (rawBase - 90) * scale, SERVO_MIN, SERVO_MAX);
  const shoulder = clamp(90 + (rawShoulder - 90) * scale, SERVO_MIN, SERVO_MAX);
  const elbow = shoulder;
  return {
    // ArmStream 的 M 指令使用整数角度；先在这里取整，避免串口收到 69.6
    // 这类小数后被旧版固件判成 ERR。
    b: Math.round(base),
    s: Math.round(shoulder),
    e: Math.round(elbow),
  };
}

function durationForMove(from, to, speedDegPerSec) {
  const maxDelta = Math.max(
    Math.abs(to.b - from.b),
    Math.abs(to.s - from.s),
    Math.abs(to.e - from.e),
  );
  if (maxDelta <= 0.01) return 45;
  const raw = (maxDelta / speedDegPerSec) * 1000;
  return clamp(Math.ceil(raw / 5) * 5, 45, 5000);
}

function buildPlan() {
  const commands = [];
  const points = [];
  const connectors = [];
  let totalMs = 900;
  let previousPose = { ...HOME_POSE };
  let previousSource = null;

  // Always begin from the known neutral pose.
  commands.push({
    b: HOME_POSE.b,
    s: HOME_POSE.s,
    e: HOME_POSE.e,
    durationMs: 900,
    kind: "home",
    strokeIndex: -1,
  });

  state.strokes.forEach((stroke, strokeIndex) => {
    const simplified = simplifyRDP(stroke, 0.0045);
    const sampled = resampleStroke(simplified, state.calib.stepSize);

    sampled.forEach((source, pointIndex) => {
      const pose = mapPointToPose(source);
      const durationMs = durationForMove(previousPose, pose, state.calib.speed);
      const isStrokeStart = pointIndex === 0;
      const isConnector = isStrokeStart && strokeIndex > 0;

      if (isConnector && previousSource) {
        connectors.push({
          from: { ...previousSource },
          to: { ...source },
          strokeIndex,
        });
      }

      commands.push({
        ...pose,
        durationMs,
        kind: isStrokeStart ? "stroke-start" : "move",
        strokeIndex,
        isConnector,
      });
      points.push({
        x: source.x,
        y: source.y,
        ...pose,
        durationMs,
        strokeIndex,
        isStrokeStart,
        isConnector,
      });

      previousPose = pose;
      previousSource = source;
    });
  });

  for (let i = 1; i < commands.length; i += 1) {
    totalMs += commands[i].durationMs;
  }

  return {
    commands,
    points,
    connectors,
    totalMs,
    strokeCount: state.strokes.length,
    connectorCount: connectors.length,
  };
}

function updatePlanPreview() {
  const plan = state.plan;
  const count = plan && plan.points.length > 0 ? plan.commands.length : 0;
  dom.commandBadge.textContent = `${count} 条指令`;
  dom.strokeCount.textContent = state.strokes.length;
  dom.pointCount.textContent = plan ? plan.points.length : 0;
  dom.timeEstimate.textContent = formatDuration(plan ? plan.totalMs : 0);

  if (!plan || count === 0) {
    dom.planPreview.innerHTML = '<div class="empty-plan">画布有笔迹后，这里会自动出现串口动作摘要。</div>';
    dom.connectorWarning.hidden = true;
    return;
  }

  const firstDraw = plan.commands[1];
  const last = plan.commands[plan.commands.length - 1];
  const rows = [
    ["字形缩放", `${state.calib.charSize}%`],
    ["启动回中", `M 90 90 90 900`],
    ["首段动作", firstDraw ? `M ${firstDraw.b} ${firstDraw.s} ${firstDraw.e} ${firstDraw.durationMs}` : "—"],
    ["末段动作", last && plan.commands.length > 1 ? `M ${last.b} ${last.s} ${last.e} ${last.durationMs}` : "—"],
    ["角度范围", `底座 ${Math.min(...plan.points.map((p) => p.b)).toFixed(1)}–${Math.max(...plan.points.map((p) => p.b)).toFixed(1)}°`],
    ["双肩范围", `${Math.min(...plan.points.map((p) => p.s)).toFixed(1)}–${Math.max(...plan.points.map((p) => p.s)).toFixed(1)}°`],
  ];

  dom.planPreview.innerHTML = rows
    .map(([label, value]) => `<div class="plan-row"><span>${label}</span><strong>${value}</strong></div>`)
    .join("");

  if (plan.connectorCount > 0) {
    dom.connectorWarning.hidden = false;
    dom.connectorWarningText.textContent =
      `检测到 ${plan.strokeCount} 条独立笔画。当前没有抬笔电机，笔画之间会出现 ${plan.connectorCount} 段橙色虚线直连，这些线也会实际画出来。`;
  } else {
    dom.connectorWarning.hidden = true;
  }
}

function rebuildPlan() {
  state.plan = buildPlan();
  updatePlanPreview();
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
  "Each stroke is one continuous pen path. Use 2 to 16 strokes and roughly 8 to 120 points per stroke.",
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

  dom.aiGenerateBtn.disabled = true;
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
    dom.aiGenerateBtn.disabled = false;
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
  }

  static isSupported() {
    return "serial" in navigator;
  }

  setState(connected, message = "") {
    this.connected = connected;
    state.connected = connected;
    updateConnectionUI(connected, message);
  }

  async connect() {
    if (!ArmSerial.isSupported()) {
      throw new Error("当前浏览器不支持 Web Serial，请用桌面版 Chrome 或 Edge");
    }
    try {
      this.port = await navigator.serial.requestPort();
      this.sawReady = false;
      await this.port.open({ baudRate: 115200 });
      this.writer = this.port.writable.getWriter();
      this.reader = this.port.readable.getReader();
      this.readLoop();

      // Uno 打开串口时通常会复位。不要只发一次 PING，否则很容易正好撞上
      // bootloader 启动阶段，随后一直等不到 PONG。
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
        throw new Error(
          `未收到 ArmStream 固件响应${lastError ? `（${lastError.message}）` : ""}。请确认已上传 output/ArmStream/ArmStream.ino（115200），并关闭 Arduino IDE 的串口监视器。`,
        );
      }

      // 新固件支持 L 指令。旧固件会返回 ERR，或仍把角度截回旧限位。
      let limitsReply;
      try {
        limitsReply = await this.sendLine("L", ["LIMITS"], 1600);
      } catch (error) {
        throw new Error(`Arduino 仍在运行旧固件（${error.message}）。请重新上传最新版 output/ArmStream/ArmStream.ino。`);
      }
      const limits = limitsReply.line.split(/\s+/).slice(1).map(Number);
      if (limits.length < 6 || limits[1] < SERVO_MAX || limits[3] < SERVO_MAX || limits[5] < SERVO_MAX) {
        throw new Error("Arduino 固件尚未开放 0–180° 全行程，请重新上传最新版 ArmStream.ino。");
      }
      this.setState(true, "已连接");
      return;
    } catch (error) {
      // 关键：连接失败也必须释放 COM 口，否则 Arduino IDE 随后会报
      // “cannot open port COMx / Access is denied”。
      this.rejectPending(error);
      await this.closeResources();
      this.setState(false);
      throw error;
    }
  }

  async readLoop() {
    let buffer = "";
    try {
      while (true) {
        const { value, done } = await this.reader.read();
        if (done) break;
        buffer += this.decoder.decode(value, { stream: true });
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index).replace(/\r/g, "").trim();
          buffer = buffer.slice(index + 1);
          if (line) this.handleLine(line);
        }
      }
    } catch (error) {
      if (this.connected) {
        this.rejectPending(new Error(`串口读取中断：${error.message}`));
        this.setState(false, "连接中断");
      }
    }
  }

  handleLine(line) {
    if (line.startsWith("READY")) this.sawReady = true;
    if (!this.pending) return;
    const pending = this.pending;
    const matched = pending.expected.some((token) => line === token || line.startsWith(`${token} `));
    if (matched) {
      window.clearTimeout(pending.timer);
      this.pending = null;
      pending.resolve({ line });
    } else if (line === "ERR") {
      window.clearTimeout(pending.timer);
      this.pending = null;
      pending.reject(new Error("Arduino 返回 ERR"));
    } else if (line === "STOP" && !pending.expected.includes("STOP")) {
      window.clearTimeout(pending.timer);
      this.pending = null;
      pending.resolve({ line });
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
      this.pending = { expected, resolve, reject, timer };
    });
  }

  async writeRaw(text) {
    if (!this.writer) throw new Error("串口尚未连接");
    await this.writer.write(new TextEncoder().encode(text));
  }

  async sendLine(line, expected = ["OK"], timeoutMs = 5000) {
    const waiter = this.waitForLine(expected, timeoutMs);
    try {
      await this.writeRaw(`${line}\n`);
    } catch (error) {
      this.rejectPending(error);
      throw error;
    }
    return waiter;
  }

  async stop() {
    if (!this.writer) return;
    try {
      await this.writeRaw("S\n");
    } catch (_) {
      // Disconnect race: nothing else to do.
    }
  }

  async disconnect() {
    try {
      if (this.connected) await this.stop();
      await this.closeResources();
    } finally {
      this.rejectPending(new Error("连接已断开"));
      this.setState(false);
    }
  }

  async closeResources() {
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
    this.port = null;
  }
}

function updateConnectionUI(connected, message = "") {
  dom.connectionState.classList.toggle("is-connected", connected);
  dom.connectionState.classList.toggle("is-error", !connected && Boolean(message) && message !== "机械臂未连接");
  dom.statusText.textContent = connected ? "机械臂已连接 · 115200" : message || "机械臂未连接";
  dom.connectBtn.querySelector("span").textContent = connected ? "断开 USB 串口" : "连接 USB 串口";
  dom.connectBtn.classList.toggle("btn-dark", !connected);
  dom.connectBtn.classList.toggle("btn-secondary", connected);
  dom.serialNote.classList.toggle("is-good", connected);
  dom.serialNote.classList.remove("is-bad");
  if (connected) {
    dom.serialNote.textContent = "串口已就绪。点击“开始绘制”后，网页会逐段发送轨迹并等待 Arduino 返回 OK。";
  } else if (message && message !== "机械臂未连接") {
    dom.serialNote.classList.add("is-bad");
    dom.serialNote.textContent = message;
  } else {
    dom.serialNote.textContent = "用桌面版 Chrome 或 Edge 打开本网站，点右上角“连接 USB 串口”；USB 线连接的是当前电脑上的 Arduino。";
  }
}

async function toggleConnection() {
  if (!serial) return;
  if (state.connected) {
    if (state.playing) await stopDrawing();
    try {
      await serial.disconnect();
    } catch (error) {
      toast(`断开失败：${error.message}`, "error");
    }
    return;
  }
  dom.connectBtn.disabled = true;
  try {
    await serial.connect();
    toast("USB 串口已连接，可以开始绘制。", "success");
  } catch (error) {
    serial.setState(false, error.message || "连接失败");
    toast(`连接失败：${error.message || error}`, "error", 5000);
  } finally {
    dom.connectBtn.disabled = false;
  }
}

function setPlaybackUI(playing) {
  state.playing = playing;
  dom.playBtn.disabled = playing;
  dom.stopBtn.disabled = !playing;
  dom.undoBtn.disabled = playing;
  dom.clearBtn.disabled = playing;
  dom.sampleDaBtn.disabled = playing;
  dom.textGenerateBtn.disabled = playing;
  dom.aiGenerateBtn.disabled = playing;
  if (!playing) refreshIcons();
}

function setProgress(completed, total, label) {
  const percent = total > 0 ? clamp(Math.round((completed / total) * 100), 0, 100) : 0;
  dom.progressFill.style.width = `${percent}%`;
  dom.progressPercent.textContent = `${percent}%`;
  dom.progressLabel.textContent = label;
}

async function playPlan() {
  if (state.playing) return;
  if (!state.plan || state.plan.commands.length === 0) {
    toast("画布还是空的，先画一个形状或载入示例。", "error");
    return;
  }
  if (!serial || !state.connected) {
    toast("先点右上角“连接 USB 串口”，并确认已经上传 ArmStream.ino。", "error");
    return;
  }

  setPlaybackUI(true);
  setProgress(0, state.plan.commands.length, "准备回中…");
  let completed = 0;

  try {
    for (let i = 0; i < state.plan.commands.length; i += 1) {
      if (!state.playing) break;
      const command = state.plan.commands[i];
      const line = `M ${command.b} ${command.s} ${command.e} ${command.durationMs}`;
      const result = await serial.sendLine(
        line,
        ["OK", "STOP"],
        command.durationMs + 6000,
      );
      if (result.line === "STOP") {
        setProgress(completed, state.plan.commands.length, "已急停");
        toast("机械臂已急停，停在当前姿态。", "error");
        return;
      }
      completed += 1;
      const label = i === 0 ? "正在回到中位…" : `正在绘制 ${completed}/${state.plan.commands.length}`;
      setProgress(completed, state.plan.commands.length, label);
    }
    if (completed === state.plan.commands.length) {
      setProgress(completed, state.plan.commands.length, "绘制完成");
      toast("轨迹发送完成，机械臂已完成动作。", "success");
    }
  } catch (error) {
    dom.progressLabel.textContent = "串口动作中断";
    toast(`绘制中断：${error.message}`, "error", 5500);
  } finally {
    setPlaybackUI(false);
  }
}

async function stopDrawing() {
  if (!state.playing || !serial) return;
  dom.progressLabel.textContent = "正在急停…";
  await serial.stop();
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

function loadSampleDa() {
  if (state.playing) return;
  state.activeStroke = null;
  state.strokes = [[
    { x: 0.16, y: 0.24 },
    { x: 0.84, y: 0.24 },
    { x: 0.50, y: 0.24 },
    { x: 0.88, y: 0.82 },
    { x: 0.50, y: 0.24 },
    { x: 0.12, y: 0.82 },
  ]];
  rebuildPlan();
  toast("已载入单线“大”示例：回描段会画得稍粗。", "info", 3000);
}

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
  const strokes = generateTextOutline(dom.textInput.value);
  if (strokes.length === 0) return;
  state.strokes = strokes;
  rebuildPlan();
  toast(`已从文字提取 ${strokes.length} 条轮廓轨迹。多轮廓之间的橙色虚线会实际画出。`, "success", 4200);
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
    state.calib = { ...DEFAULT_CALIB };
    syncCalibrationControls();
    rebuildPlan();
    toast("机械臂映射已恢复默认的 200% 摆幅。", "info");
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
    "playBtn", "stopBtn", "serialNote",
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
  dom.playBtn.addEventListener("click", playPlan);
  dom.stopBtn.addEventListener("click", stopDrawing);

  dom.firmwareBtn.addEventListener("click", () => dom.firmwareDialog.showModal());
  dom.closeFirmwareBtn.addEventListener("click", () => dom.firmwareDialog.close());
  dom.firmwareDialog.addEventListener("click", (event) => {
    if (event.target === dom.firmwareDialog) dom.firmwareDialog.close();
  });

  bindCalibration();
  syncCalibrationControls();
  refreshIcons();

  // Open with a useful, immediately inspectable example.
  state.strokes = [[
    { x: 0.16, y: 0.24 },
    { x: 0.84, y: 0.24 },
    { x: 0.50, y: 0.24 },
    { x: 0.88, y: 0.82 },
    { x: 0.50, y: 0.24 },
    { x: 0.12, y: 0.82 },
  ]];
  rebuildPlan();
  setProgress(0, 0, "尚未开始");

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
