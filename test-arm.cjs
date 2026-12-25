const fs = require("node:fs");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const context = vm.createContext({
  window: { addEventListener() {}, isSecureContext: true, setTimeout, clearTimeout },
  navigator: {serial:{}}, setTimeout, clearTimeout, TextDecoder, TextEncoder,
  ReadableStream, WritableStream,
  document: { body:{classList:{toggle(){}}}, querySelectorAll:()=>[] },
  assert, console,
});
const script = fs.readFileSync("app.js", "utf8");
const test = async () => {
  const ui = { style:{}, classList:{toggle(){}}, querySelector:()=>({}) };
  for (const id of ["strokeCount","pointCount","timeEstimate","commandBadge","penCaption","connectorWarning",
    "connectorWarningText","connectorLegend","planPreview","playBtn","simulateBtn","connectBtn","stopBtn",
    "testLiftBtn","useLift","progressFill","progressPercent","progressLabel","liftHint",
    "servoTestBtn","runServoTestBtn","runShoulderPairBtn","shoulderPairStatus"]) {
    dom[id] = {...ui};
  }
  for (const id of ["positionMode","positionHelp","jogDirection","jogBtn","undoJogBtn","positionStatus",
    "positionRange","positionWarning","confirmPositionBtn","cancelPositionBtn"]) dom[id] = {...ui};
  dom.positionDialog = {showModal(){ this.open=true; }, close(){ this.open=false; }};
  const errors = [];
  toast = msg => errors.push(msg);
  redrawCanvas = () => {};
  state.pose = { b:90, s:90, e:90 };
  state.connected = true;
  assert.equal(buildPlan().commands.length,0);
  syncCalibrationControls = () => {};
  for (const name of Object.keys(samples)) {
    loadSample(name,false);
    const plan = state.plan;
    assert.equal(plan.error,"");
    assert.equal(plan.connectors.length,0);
    assert(plan.commands.length > 0);
    assert(plan.commands.every(c => validPose(c) && c.kind === "draw"));
    assert(samePose(mapPointToPose(plan.start),state.pose));
  }
  // 照片中的结构是双摇臂并联机构：底座管左右圆弧，纸面纵向的正/负行程
  // 必须让 D13 与 D11 一加一减；两个角度同向相加会把连杆拧住。
  loadSample("十", false);
  const verticalDown = mapPointToPose(
    { x:.5, y:.9 }, { x:.5, y:.1 }, { b:90, s:90, e:90 });
  const verticalUp = mapPointToPose(
    { x:.5, y:.1 }, { x:.5, y:.9 }, { b:90, s:90, e:90 });
  assert.deepEqual(verticalDown, { b:90, s:106, e:74 });
  assert.deepEqual(verticalUp, { b:90, s:74, e:106 });
  assert.equal(verticalDown.s + verticalDown.e, 180, "前后伸缩时双肩必须反向对称，不能同向");
  const diagonal = mapPointToPose(
    { x:.8, y:.9 }, { x:.2, y:.1 }, { b:90, s:90, e:90 });
  assert.equal(diagonal.b > 90, true, "左右运动由底座负责");
  assert.equal(diagonal.s - 90, -(diagonal.e - 90), "前后运动由双肩反向协同负责");
  assert.equal(diagonal.s > 90 && diagonal.e < 90, true);
  loadSample("一",false);
  assert.deepEqual(state.plan.commands.map(c=>c.b),[91,92,93,94,95,96]);
  assert(state.plan.commands.every(c=>c.s===90 && c.e===90 && c.durationMs===500));
  let current = poseOf(state.pose);
  const sent = [];
  serial = {
    queryPose: async()=>poseOf(current), stop: async()=>{},
    async moveTo(command) {
      const line = "M " + [command.b, command.s, command.e, command.durationMs].join(" ");
      sent.push(line);
      current = poseOf(command);
      return {line:"OK", pose:poseOf(current)};
    }
  };
  await playPlan("write",state.plan);
  assert.equal(sent.length,0);
  openPlacement(false);
  assert.equal(dom.jogBtn.disabled,true);
  assert.equal(sent.length,0);
  dom.jogDirection.value="s-";
  const jogging = jogPen();
  await jogPen();
  await confirmPlacement();
  await jogging;
  assert.deepEqual(sent,["M 90 89 90 650"]);
  assert.equal(placement.plan.anchor.s,89);
  await jogPen(true);
  assert.equal(current.s,90);
  dom.jogDirection.value="e+";
  await jogPen();
  assert.equal(current.e,91);
  dom.jogDirection.value="s+"; // An untried selection must not replace the last actual step.
  const writing = confirmPlacement();
  await confirmPlacement();
  await writing;
  assert.equal(sent.length,9);
  assert.equal(sent[3],"M 91 90 91 500");
  assert.equal(state.plan.anchor.b,96);
  assert.equal(state.plan.commands[0].b,97);
  assert.equal(state.plan.commands.at(-1).b,102);
  assert.equal(placement,null);
  await confirmPlacement();
  assert.equal(sent.length,9);

  openPlacement(true);
  await jogPen();
  assert.equal(placement.pose.s,89);
  assert.equal(state.pose.s,90);
  const sim = confirmPlacement();
  await stopDrawing();
  await sim;
  assert.equal(sent.length,9);
  assert.equal(dom.progressLabel.textContent,"模拟已停止");

  openPlacement(false);
  assert.equal(dom.jogDirection.value,"e+");
  const pending = jogPen();
  cancelPlacement();
  await pending;
  assert.equal(placement,null);
  assert.equal(sent.length,9);
  openPlacement(false);
  for(let i=0;i<6;i++) await jogPen();
  assert.equal(sent.length,14);
  assert.equal(dom.jogBtn.disabled,true);
  cancelPlacement();
  assert.equal(state.plan.anchor.e,96);
  assert.equal(placement,null);
  openPlacement(false);
  current.s++;
  await confirmPlacement();
  assert.equal(sent.length,14);
  assert.match(errors.pop(),/起笔角度已变化/);

  let stops=0;
  serial.stop = async()=>{stops++;};
  serial.moveTo = async command => {
    const line = "M " + [command.b, command.s, command.e, command.durationMs].join(" ");
    sent.push(line);
    cancelPlacement();
    return {line:"STOP", pose:poseOf(current)};
  };
  openPlacement(false);
  await jogPen();
  assert.equal(placement,null);
  assert.equal(stops,1);
  assert.equal(sent.length,15);

  serial.moveTo = async command => {
    const line = "M " + [command.b, command.s, command.e, command.durationMs].join(" ");
    sent.push(line);
    await stopDrawing();
    return {line:"OK", pose:poseOf(current)};
  };
  openPlacement(false);
  await confirmPlacement();
  assert.equal(sent.length,16);
  assert.equal(sent.at(-1),"M 97 91 96 500");
  assert.match(dom.progressLabel.textContent,/已中止/);
  assert.equal(errors.length,0);
  state.pose.b = 179;
  assert.match(buildPlan().error,/超出/);
  state.pose = {b:90,s:88,e:93};
  state.strokes = [[{x:.1,y:.1},{x:.5,y:.1}],[{x:.2,y:.4},{x:.6,y:.4}]];
  state.lift = {s:1,e:-2,enabled:true,tested:false};
  assert.equal(buildPlan().commands.filter(c=>c.kind === "connector").length,1);
  state.lift.tested = true;
  const p = buildPlan();
  const idx = p.commands.findIndex(c=>c.kind === "lift");
  assert(idx>0);
  assert.deepEqual(p.commands.slice(idx,idx+3).map(c=>c.kind),["lift","travel","lower"]);
  assert.equal(p.commands[idx].s,89);
  assert.equal(p.commands[idx].e,91);
  assert.equal(p.commands[idx+1].s,95);
  assert.equal(p.commands[idx+1].e,85);
  assert.equal(p.commands[idx+2].s,94);
  assert.equal(p.commands[idx+2].e,87);
  assert.equal(p.commands.at(-1).kind,"draw");
  state.pose.s = 180;
  assert.match(buildPlan().error,/超出/);

  for (const id of ["connectionState","statusText","serialNote","liftS","liftE"]) dom[id] = {...ui};
  for (const id of ["connectionState","serialNote"]) {
    dom[id].classList = {toggle(){}, add(){}, remove(){}};
  }
  dom.connectBtn.querySelector = () => ({});
  dom.runDialog = {open:false, close(){this.open=false;}};
  delay = async () => {};

  function makePort(kind) {
    let controller;
    let selected = 1;
    let angles = [90, 90, 90];
    let baudRate = null;
    let activeSyncTimer = null;
    const testedPins = [];
    const motionLines = [];
    const rawLines = [];
    const send = text => controller.enqueue(new TextEncoder().encode(text + "\r\n"));
    return {
      get baudRate() { return baudRate; },
      get angles() { return angles; },
      get testedPins() { return testedPins; },
      get motionLines() { return motionLines; },
      get rawLines() { return rawLines; },
      async open(options) {
        baudRate = options.baudRate;
        this.readable = new ReadableStream({ start(value) { controller = value; } });
        this.writable = new WritableStream({
          write(chunk) {
            const input = new TextDecoder().decode(chunk).trim();
            rawLines.push(input);
            if (kind === "calibration" || kind === "legacy") {
              if (baudRate !== 9600) return;
              if (input === "p") {
                send("---------------- 当前状态 ----------------");
                send("J1 底座回转  D9 : " + angles[0] + " deg   安全范围 25..155   HOME 90");
                send("J2 " + (kind === "calibration" ? "肩部主抬 D12" : "右肩部主抬 D13") +
                  ": " + angles[1] + " deg   安全范围 60..120   HOME 90");
                send("J3 肘部连杆 D11: " + angles[2] + " deg   安全范围 55..125   HOME 90");
                if (kind === "legacy") send("PINS 9 13 11");
                send("-----------------------------------------");
              } else if (/^[123]$/.test(input)) {
                selected = Number(input);
                send("已选中 J" + selected);
              } else if (input === "+" || input === "-") {
                angles[selected - 1] += input === "+" ? 5 : -5;
                send("J" + selected + " -> " + angles[selected - 1] + " deg  (软限位)");
              } else if (/^T(?:9|1[0-3])$/.test(input)) {
                const pin = Number(input.slice(1));
                testedPins.push(pin);
                send("TEST START D" + pin);
                send("TEST DONE D" + pin);
              }
              return;
            }
            if (kind === "sync") {
              if (baudRate !== 9600) return;
              if (input === "p") {
                send("---------------- 当前状态 ----------------");
                send("J1 底座回转  D9 : " + angles[0] + " deg   安全范围 25..155   HOME 90");
                send("J2 右肩部主抬 D13: " + angles[1] + " deg   安全范围 60..120   HOME 90");
                send("J3 左肩部连杆 D11: " + angles[2] + " deg   安全范围 55..125   HOME 90");
                send("SYNC 1");
                send("PINS 9 13 11");
                send("-----------------------------------------");
              } else if (input.startsWith("M ")) {
                motionLines.push(input);
                const values = input.split(/\s+/).slice(1).map(Number);
                if (input === "M 90 105 85 5000") {
                  // 模拟一个正在运行的长动作；S 必须中止它并停在中间位置。
                  activeSyncTimer = setTimeout(() => {
                    angles = values.slice(0, 3);
                    activeSyncTimer = null;
                    send("OK");
                  }, 80);
                } else {
                  angles = values.slice(0, 3);
                  send("OK");
                }
              } else if (input === "S") {
                if (activeSyncTimer) {
                  clearTimeout(activeSyncTimer);
                  activeSyncTimer = null;
                  angles = [90, 98, 88];
                  send("STOP");
                }
              } else if (/^T(?:9|1[0-3])$/.test(input)) {
                const pin = Number(input.slice(1));
                testedPins.push(pin);
                send("TEST START D" + pin);
                send("TEST DONE D" + pin);
              }
              return;
            }
            if (baudRate !== 115200) {
              send("ERR");
            } else if (input === "P") {
              send("PONG 3");
            } else if (input === "L") {
              send("LIMITS 0 180 0 180 0 180");
            } else if (input === "Q") {
              send("POSE " + angles.join(" "));
            } else if (input.startsWith("M ")) {
              angles = input.split(/\s+/).slice(1, 4).map(Number);
              send("OK");
            } else if (/^T(?:9|1[0-3])$/.test(input)) {
              const pin = Number(input.slice(1));
              testedPins.push(pin);
              send("TEST START D" + pin);
              send("TEST DONE D" + pin);
            }
          }
        });
      },
      async close() {
        try { controller.close(); } catch (_) {}
      }
    };
  }

  const calibrationPort = makePort("calibration");
  navigator.serial = {requestPort: async () => calibrationPort};
  serial = new ArmSerial();
  state.playing = false;
  state.connected = false;
  state.pose = null;
  state.lift = {s:0,e:0,tested:false,enabled:false};
  assert.deepEqual(await serial.connect(), {b:90,s:90,e:90});
  assert.equal(serial.protocol, "calibration");
  assert.equal(calibrationPort.baudRate, 9600);
  assert.equal(serial.supportsSync, false);
  assert.deepEqual(serial.reportedPins, {b:9,s:12,e:11});
  assert.match(hardwareWriteBlockReason(), /D12.*D13/);
  assert.equal(hardwareReadyForWrite(), true, "旧固件也必须允许用户实机试写");
  assert.equal(dom.statusText.textContent, "已连接但引脚错误 · 右肩 D13 未接管");
  loadSample("一",false);
  assert(state.plan.commands.length > 0);
  assert(state.plan.commands.every(c => validPose(c, CALIBRATION_DRIVER)));
  assert(state.plan.commands.every(c => axes.every(k => c[k] % 5 === 0)));
  const moved = await serial.moveTo({b:95,s:100,e:85,durationMs:650});
  assert.equal(moved.line,"OK");
  assert.deepEqual(moved.pose,{b:95,s:100,e:85});
  assert.deepEqual(calibrationPort.rawLines, [
    "p",
    "1", "+", "2", "+", "3", "-", "2", "+",
  ], "旧固件下三个轴也必须在同一批周期内交替前进，不能一次走完一整只肩");
  assert.deepEqual(await serial.queryPose(),{b:95,s:100,e:85});
  for (const pin of [9, 10, 11, 12, 13]) {
    assert.equal(await serial.testPin(pin), "TEST DONE D" + pin);
  }
  assert.deepEqual(calibrationPort.testedPins, [9, 10, 11, 12, 13]);
  await assert.rejects(serial.testPin(8), /只允许测试主板/);
  await serial.disconnect();

  const syncPort = makePort("sync");
  navigator.serial = {requestPort: async () => syncPort};
  serial = new ArmSerial();
  assert.deepEqual(await serial.connect(), {b:90,s:90,e:90});
  assert.equal(serial.protocol, "calibration");
  assert.equal(syncPort.baudRate, 9600);
  assert.equal(serial.supportsSync, true);
  assert.equal(dom.statusText.textContent, "机械臂已连接 · IDE 9600 · D13/D11 同步");
  assert.deepEqual(serial.reportedPins, {b:9,s:13,e:11});
  assert.equal(hardwareReadyForWrite(), true);
  const syncMoved = await serial.moveTo({b:95,s:105,e:85,durationMs:650});
  assert.equal(syncMoved.line, "OK");
  assert.deepEqual(syncMoved.pose, {b:95,s:105,e:85});
  assert.deepEqual(syncPort.angles, [95,105,85]);
  assert.equal(syncPort.motionLines.length, 1);
  assert.equal(syncPort.motionLines[0], "M 95 105 85 650",
    "三轴目标必须在同一条 M 指令里提交，不能逐轴串行");
  const pair = await serial.testShoulderPair();
  assert.equal(pair.line, "OK");
  assert.deepEqual(pair.target, {b:95,s:111,e:79});
  assert.deepEqual(pair.pose, {b:95,s:105,e:85});
  assert.deepEqual(syncPort.motionLines.slice(-2), [
    "M 95 111 79 1000",
    "M 95 105 85 1000",
  ]);
  const syncTest = await serial.testPin(11);
  assert.equal(syncTest, "TEST DONE D11");
  assert.deepEqual(syncPort.testedPins, [11]);

  // 长动作期间按急停：网页必须发原始 S，不等当前 M 超时，也不继续发送剩余动作。
  const stoppingMove = serial.moveTo({b:90,s:105,e:85,durationMs:5000});
  await delay(5);
  await serial.stop();
  const stopped = await stoppingMove;
  assert.equal(stopped.line, "STOP");
  assert.deepEqual(stopped.pose, {b:90,s:98,e:88});
  const stopIndex = syncPort.rawLines.lastIndexOf("S");
  assert.notEqual(stopIndex, -1, "急停必须向新版 9600 固件发送原始 S 指令");
  assert.equal(syncPort.rawLines[stopIndex + 1], "p", "收到 STOP 后必须回读实际停住的位置");
  assert.equal(syncPort.motionLines.length, 4);
  assert.equal(syncPort.motionLines.at(-1), "M 90 105 85 5000");
  assert.deepEqual(await serial.queryPose(), {b:90,s:98,e:88});
  const resume = await serial.moveTo({b:90,s:103,e:88,durationMs:300});
  assert.equal(resume.line, "OK");
  assert.deepEqual(syncPort.angles, [90,103,88]);
  await serial.disconnect();

  const legacyPort = makePort("legacy");
  navigator.serial = {requestPort: async () => legacyPort};
  serial = new ArmSerial();
  assert.deepEqual(await serial.connect(), {b:90,s:90,e:90});
  assert.deepEqual(serial.reportedPins, {b:9,s:13,e:11});
  assert.equal(serial.supportsSync, false);
  assert.match(hardwareWriteBlockReason(), /SYNC 1/);
  assert.equal(hardwareReadyForWrite(), true);
  assert.equal(dom.statusText.textContent, "已连接但固件不同步 · 可实机试写");
  await serial.disconnect();

  const streamPort = makePort("stream");
  navigator.serial = {requestPort: async () => streamPort};
  serial = new ArmSerial();
  assert.deepEqual(await serial.connect(), {b:90,s:90,e:90});
  assert.equal(serial.protocol, "stream");
  assert.equal(streamPort.baudRate, 115200);
  const streamMove = await serial.moveTo({b:91,s:90,e:90,durationMs:500});
  assert.equal(streamMove.line,"OK");
  assert.deepEqual(streamMove.pose,{b:91,s:90,e:90});
  assert.equal(await serial.testPin(13), "TEST DONE D13");
  assert.deepEqual(streamPort.testedPins, [13]);
  await serial.disconnect();

  console.log("PASS: samples, placement, jog, cancellation, lift, old 9600 interleaved three-axis fallback, new 9600 single-command D9/D13/D11 same-frame sync plus STOP, D9-D13 servo-pin tests, ArmStream 115200 fallback.");
};
vm.runInContext(script + "\n(" + test.toString() + ")()",context).catch(err => {
  console.error(err);
  process.exitCode = 1;
});
