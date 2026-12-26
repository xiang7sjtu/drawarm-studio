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
    "servoTestBtn","runServoTestBtn","runShoulderPairBtn","shoulderPairStatus",
    "stopTestBtn","closeServoTestBtn","testPin","sameDirection","pairDirection","pairInfo","pairModeHint",
    "markPaperA","markPaperB","paperGuide","paperStatus","clearPaperBtn","nearAngle","farAngle","invertReach"]) {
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
    assert(plan.commands.every(c => Number.isFinite(c.x) && Number.isFinite(c.y)),
      "角度换算不能丢失画布轨迹坐标");
    assert(samePose(mapPointToPose(plan.start),state.pose));
  }
  // 默认 D12 右、D11 左同向。反向选项应始终保持等量配对。
  loadSample("十", false);
  assert.equal(state.calib.sameDirection,true);
  assert.deepEqual(mapPointToPose({x:.5,y:.9}, {x:.5,y:.1}, HOME_POSE), {b:90,s:106,e:106});
  state.calib.sameDirection = false;
  const verticalDown = mapPointToPose(
    { x:.5, y:.9 }, { x:.5, y:.1 }, { b:90, s:90, e:90 });
  const verticalUp = mapPointToPose(
    { x:.5, y:.1 }, { x:.5, y:.9 }, { b:90, s:90, e:90 });
  assert.deepEqual(verticalDown, { b:90, s:106, e:74 });
  assert.deepEqual(verticalUp, { b:90, s:74, e:106 });
  assert.equal(verticalDown.s + verticalDown.e, 180);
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
    protocol: "stream", supportsSync: true, reportedPins: {b:9,s:12,e:11},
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
  assert.ok(buildPlan().error);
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
  assert.ok(buildPlan().error);

  for (const id of ["connectionState","statusText","serialNote","liftS","liftE"]) dom[id] = {...ui};
  for (const id of ["connectionState","serialNote"]) {
    dom[id].classList = {toggle(){}, add(){}, remove(){}};
  }
  dom.connectBtn.querySelector = () => ({});
  dom.runDialog = {open:false, close(){this.open=false;}};
  delay = async () => {};

  // 模拟网页真正读写的串口字节，保留每一次 write 的边界。
  function makePort({ stream = false, sync = true, j2 = 12, pins = j2 } = {}) {
    let controller;
    let angles = [90, 90, 90];
    let baudRate = null;
    let moving = false;
    const testedPins = [], motionLines = [], rawLines = [];
    const send = text => controller.enqueue(new TextEncoder().encode(text + "\r\n"));
    const port = {
      get baudRate() { return baudRate; },
      testedPins, motionLines, rawLines,
      async open(options) {
        baudRate = options.baudRate;
        this.readable = new ReadableStream({start(value) { controller = value; }});
        this.writable = new WritableStream({
          write(chunk) {
            const input = new TextDecoder().decode(chunk).trim();
            rawLines.push(input);
            if (baudRate !== (stream ? 115200 : 9600)) return send("ERR");
            if (!stream && input === "p") {
              send("---------------- 当前状态 ----------------");
              send("J1 底座回转  D9 : " + angles[0] + " deg   安全范围 25..155   HOME 90");
              send(`J2 右肩部主抬 D${j2}: ${angles[1]} deg   安全范围 60..120   HOME 90`);
              send("J3 左肩部连杆 D11: " + angles[2] + " deg   安全范围 55..125   HOME 90");
              if (sync) send("SYNC 1");
              if (pins) send("PINS 9 " + pins + " 11");
              send("当前选中: J1");
              send("-----------------------------------------");
            } else if (stream && input === "P") {
              send("PONG 3");
            } else if (stream && input === "I") {
              send(pins ? "PINS 9 " + pins + " 11" : "ERR");
            } else if (stream && input === "L") {
              send("LIMITS 0 180 0 180 0 180");
            } else if (stream && input === "Q") {
              send("POSE " + angles.join(" "));
            } else if (sync && /^M \d+ \d+ \d+ \d+$/.test(input)) {
              motionLines.push(input);
              if (input === "M 90 105 85 5000") {
                // 只接受 S 中断，下次查询回报停住的非整 5° 位置。
                moving = true;
                return;
              }
              angles = input.split(" ").slice(1, 4).map(Number);
              send("OK");
            } else if (!sync && /^(?:[123][+-]){1,3}$/.test(input)) {
              motionLines.push(input);
              for (let i = 0; i < input.length; i += 2) {
                const joint = Number(input[i]);
                send("已选中 J" + joint);
                angles[joint - 1] += input[i + 1] === "+" ? 5 : -5;
                const reported = angles[joint - 1] + (port.wrongAck === joint ? 5 : 0);
                const ack = `J${joint} -> ${reported} deg  (软限位)`;
                if (port.holdLastAck && i + 2 === input.length) {
                  port.holdLastAck = false;
                  port.release = () => send(ack);
                } else {
                  send(ack);
                }
              }
            } else if (input === "S") {
              if (moving) angles = [90,98,88];
              moving = false;
              send("STOP");
            } else if (/^T(?:9|1[0-3])$/.test(input)) {
              const pin = Number(input.slice(1));
              testedPins.push(pin);
              send("TEST START D" + pin);
              send("TEST DONE D" + pin);
            } else {
              send("ERR");
            }
          }
        });
      },
      async close() {
        try { controller.close(); } catch (_) {}
      }
    };
    return port;
  }

  async function connectPort(options) {
    const port = makePort(options);
    navigator.serial = {requestPort: async () => port};
    serial = new ArmSerial();
    state.playing = state.connected = false;
    state.pose = null;
    state.lift = {s:0,e:0,tested:false,enabled:false};
    state.calib.sameDirection = true;
    assert.deepEqual(await serial.connect(), HOME_POSE);
    assert.equal(serial.protocol, options.stream ? "stream" : "calibration");
    assert.equal(port.baudRate, options.stream ? 115200 : 9600);
    loadSample("大",false);
    return port;
  }

  // 从“确认起点”走完整的写字路径，校验实际发出的动作，不能只测映射函数。
  async function writeDa(port, step, sameDirection) {
    state.pose = await serial.queryPose();
    loadSample("大", false);
    state.calib.sameDirection = sameDirection;
    rebuildPlan();
    const plan = state.plan;
    assert.equal(plan.error, "");
    assert.equal(dom.playBtn.disabled, false);
    assert(plan.commands.every(c => Number.isFinite(c.x) && Number.isFinite(c.y)));
    const before = port.motionLines.length;
    openPlacement(false);
    assert(placement);
    assert.equal(port.motionLines.length, before, "确认起点前不应发送动作");
    await confirmPlacement();
    const lines = port.motionLines.slice(before);
    assert(lines.length > 1);
    assert.equal(lines.length, plan.commands.length);
    assert.equal(dom.progressPercent.textContent, "100%");
    let prev = poseOf(plan.anchor);
    let paired = 0, turned = false;
    for (const [i,line] of lines.entries()) {
      let next;
      if (step === 5) {
        assert.match(line, /^(?:2[+-]3[+-](?:1[+-])?|1[+-])$/, "双肩必须包含在同一组字节里");
        next = poseOf(prev);
        for (let j = 0; j < line.length; j += 2) {
          next[axes[Number(line[j])-1]] += line[j+1] === "+" ? 5 : -5;
        }
      } else {
        assert.match(line,/^M \d+ \d+ \d+ \d+$/);
        const [,b,s,e,durationMs] = line.split(" ").map(Number);
        next = {b,s,e};
        assert.equal(durationMs, plan.commands[i].durationMs);
      }
      assert.deepEqual(next, poseOf(plan.commands[i]));
      const ds = next.s - prev.s, de = next.e - prev.e;
      assert.equal(de - (sameDirection ? ds : -ds), 0, `单肩动作或双肩方向错误 ${line}`);
      if (i === 0) assert(ds !== 0 && de !== 0, "大字首段应让左右两肩一起走");
      if (ds) paired++;
      if (next.b !== prev.b) turned = true;
      prev = next;
    }
    assert(paired > 1 && turned, "完整大字要包含双肩往返和底座转动");
    if (step === 1) {
      assert(plan.commands.some(c => (c.s - plan.anchor.s) % 5 !== 0), "同步模式不能再强制 5° 网格");
    }
    assert.deepEqual(prev,poseOf(plan.commands.at(-1)));
    assert.deepEqual(prev,plan.anchor,"重复试写大字不能逐次漂向单肩限位");
    assert.deepEqual(state.pose,prev);
    assert.deepEqual(await serial.queryPose(),prev);
  }

  const expectedPins = {b:9,s:12,e:11};
  const tick = () => new Promise(resolve => setTimeout(resolve,0));

  // 已烧录的旧版 9600 只在 J1/J2/J3 行里报告引脚，不能向它发 M。
  const legacy = await connectPort({sync:false,pins:null});
  assert.deepEqual(serial.reportedPins,expectedPins);
  assert.equal(serial.supportsSync,false);
  assert.equal(hardwareReadyForWrite(),true);
  assert.equal(dom.runShoulderPairBtn.disabled,false);
  assert(state.plan.commands.every(c => axes.every(k => c[k] % 5 === 0)));
  loadSample("丨",false);
  assert.deepEqual(state.plan.commands.map(p => [p.b,p.s,p.e]), [
    [90,95,95],[90,100,100],[90,95,95],[90,90,90]
  ],"旧固件上竖线两侧各走两步再回位，底座全程不动");
  loadSample("十",false);
  state.calib.farAngle = state.calib.nearAngle + 8;
  assert.match(buildPlan().warning,/竖线/,"十的上半截被取整吞掉时应明确提示");
  state.calib.farAngle = state.calib.nearAngle + 4;
  assert.ok(buildPlan().error, "竖向笔画不足 5° 时不能只写出横线就报成功");
  loadSample("大",false);
  for (const pin of [9,10,11,12,13]) {
    assert.equal(await serial.testPin(pin), "TEST DONE D" + pin);
  }
  assert.deepEqual(legacy.testedPins,[9,10,11,12,13]);
  await assert.rejects(serial.testPin(8));
  const oldPair = await serial.testShoulderPair();
  assert.equal(oldPair.line,"OK");
  assert.deepEqual(oldPair.target,{b:90,s:95,e:95});
  assert.deepEqual(oldPair.pose,HOME_POSE);
  assert.deepEqual(legacy.motionLines,["2+3+","2-3-"]);

  // 暂扣本组最后一个关节的回执，不能仅凭前两个回执发送下一组。
  legacy.holdLastAck = true;
  const moving = serial.moveTo({b:95,s:100,e:80,durationMs:650});
  await tick();
  assert.deepEqual(legacy.motionLines.slice(2),["2+3-1+"]);
  legacy.release();
  assert.deepEqual((await moving).pose,{b:95,s:100,e:80});
  assert.deepEqual(legacy.motionLines.slice(2),["2+3-1+","2+3-"]);
  await serial.moveTo({...HOME_POSE,durationMs:650});
  await writeDa(legacy,5,true);
  await writeDa(legacy,5,false);
  legacy.holdLastAck = true;
  const oldStop = serial.moveTo({b:state.pose.b,s:state.pose.s-10,e:state.pose.e+10,durationMs:650});
  await tick();
  const sentBeforeStop = legacy.motionLines.length;
  await serial.stop();
  legacy.release();
  assert.equal((await oldStop).line,"STOP");
  assert.equal(legacy.motionLines.length,sentBeforeStop,"旧版停止后不能再发下一组");
  // 第二只肩回执正确也不能掩盖第一只肩回执异常。
  legacy.wrongAck = 2;
  const here = await serial.queryPose();
  await assert.rejects(serial.moveTo({...here,s:here.s-10,e:here.e+10,durationMs:650}));
  assert.equal(legacy.motionLines.length,sentBeforeStop+1,"回执不符时不能继续写");
  await serial.disconnect();

  const sync = await connectPort({});
  assert.deepEqual(serial.reportedPins,expectedPins);
  assert.equal(serial.supportsSync,true);
  assert.equal(hardwareReadyForWrite(),true);
  assert.equal(dom.runShoulderPairBtn.disabled,false);
  // 两个贴纸点给出不等幅的实测联动。50% 竖线从 B 到 A 再回 B，超出标定段则提示。
  state.paper = {a:{b:90,s:100,e:85}, b:{b:90,s:90,e:90}};
  loadSample("丨",false);
  assert.equal(state.calib.charSize,50);
  const measured = buildPlan(state.paper.b);
  assert.equal(measured.error,"");
  assert.equal(measured.outOfCalibration,false);
  assert(measured.commands.some(c => samePose(c,state.paper.a)));
  assert.deepEqual(poseOf(measured.commands.at(-1)),state.paper.b);
  assert(measured.commands.every(c => c.b===90 && (c.s-90)===-2*(c.e-90)));
  assert.equal(buildPlan(state.paper.a).outOfCalibration,true);
  openPlacement(false);
  await confirmPlacement();
  assert.deepEqual(sync.motionLines, measured.commands.map(c => `M ${c.b} ${c.s} ${c.e} ${c.durationMs}`));
  assert.deepEqual(state.pose,state.paper.b);
  state.paper = null;
  loadSample("口",false);
  assert.ok(buildPlan({b:90,s:115,e:90}).error,"不能把右肩截到 120° 后继续单动左肩");
  await assert.rejects(serial.moveTo({b:90,s:121,e:116,durationMs:500}));
  assert.equal(sync.motionLines.length,measured.commands.length);
  loadSample("一",false);
  assert(state.plan.commands.every(c=>c.s===90 && c.e===90),"纯横线仅需底座");
  const pair = await serial.testShoulderPair();
  assert.equal(pair.line,"OK");
  assert.deepEqual(pair.target,{b:90,s:96,e:96});
  assert.deepEqual(pair.pose,HOME_POSE);
  assert.deepEqual(sync.motionLines.slice(measured.commands.length),["M 90 96 96 1000","M 90 90 90 1000"]);

  // 起始查询尚未回来就停止，不能随后再启动双肩。
  const pendingPair = runShoulderPairTest();
  assert.equal(dom.stopTestBtn.hidden,false);
  assert.equal(dom.closeServoTestBtn.disabled,true);
  await stopDrawing();
  await pendingPair;
  assert.equal(dom.stopTestBtn.hidden,true);
  assert.equal(state.testingServo,false);
  assert.equal(sync.motionLines.length,measured.commands.length+2);
  await writeDa(sync,1,true);

  // 停在非 5° 起点后，重新走写字流程，全程仍需双肩配对。
  const stopping = serial.moveTo({b:90,s:105,e:85,durationMs:5000});
  await tick();
  await serial.stop();
  const stopped = await stopping;
  assert.equal(stopped.line,"STOP");
  assert.deepEqual(stopped.pose,{b:90,s:98,e:88});
  const stopIndex = sync.rawLines.lastIndexOf("S");
  assert.notEqual(stopIndex,-1);
  assert.equal(sync.rawLines[stopIndex+1],"p","停止后回读控制器指令角度");
  await writeDa(sync,1,false);
  await serial.disconnect();

  // 只有实机定位时允许记录贴纸点。成对微调与撤回也要复用同一动作路径。
  const paperPort = await connectPort({});
  loadSample("丨",false);
  openPlacement(true);
  await markPaperPoint("a");
  await markPaperPoint("b");
  assert.equal(state.paper,null);
  assert.equal(paperPort.motionLines.length,0);
  cancelPlacement();

  openPlacement(false);
  await markPaperPoint("a");
  await markPaperPoint("b");
  assert.equal(state.paper,null,"相同角度不能用于推算前后行程");
  assert.equal(dom.confirmPositionBtn.disabled,true);
  await confirmPlacement();
  assert.equal(paperPort.motionLines.length,0,"记录 A 后等待 B，不能提前写字");
  dom.jogDirection.value = "p-";
  await jogPen();
  assert.deepEqual(placement.pose,{b:90,s:89,e:89});
  await jogPen(true);
  assert.deepEqual(placement.pose,HOME_POSE);
  dom.jogDirection.value = "p+";
  for (let i = 0; i < 3; i++) await jogPen();
  assert.deepEqual(placement.pose,{b:90,s:93,e:93});
  await markPaperPoint("b");
  assert.deepEqual(state.paper.a,HOME_POSE);
  assert.deepEqual(state.paper.b,placement.pose);
  assert.equal(dom.confirmPositionBtn.disabled,false);
  const fromB = paperPort.motionLines.length;
  await confirmPlacement();
  assert(paperPort.motionLines.length > fromB);
  assert.deepEqual(state.pose,state.paper.b);
  assert.equal(dom.nearAngle.disabled,true);
  await serial.disconnect();
  assert.equal(state.paper,null,"换连接后不能沿用上次贴纸标定");

  // 主板实际仍为 D13、J2 与 PINS 冲突，均不能假装右肩 D12 已接管。
  for (const options of [{j2:13}, {j2:13,pins:12}, {j2:12,pins:13}, {stream:true,pins:13}]) {
    const wrong = await connectPort(options);
    assert.equal(hardwareReadyForWrite(),false);
    assert.equal(dom.playBtn.disabled,true);
    assert.equal(dom.runShoulderPairBtn.disabled,true);
    openPlacement(false);
    assert.equal(placement,null);
    await assert.rejects(serial.testShoulderPair());
    await assert.rejects(serial.moveTo({b:90,s:95,e:95,durationMs:500}));
    assert.equal(await serial.testPin(12),"TEST DONE D12","引脚不匹配时仍能逐口诊断");
    assert.equal(wrong.motionLines.length,0);
    await serial.disconnect();
  }

  const unknown = await connectPort({stream:true,pins:null});
  assert(unknown.rawLines.includes("I"));
  assert(!pinMapMatches(serial.reportedPins),"PONG 3 不代表已验证 D12");
  assert.equal(hardwareReadyForWrite(),false);
  await serial.disconnect();

  const stream = await connectPort({stream:true});
  assert(stream.rawLines.includes("I"));
  assert.deepEqual(serial.reportedPins,expectedPins);
  assert.equal(hardwareReadyForWrite(),true);
  assert.equal(await serial.testPin(13),"TEST DONE D13");
  await writeDa(stream,1,true);
  await serial.disconnect();

  console.log("PASS: D9/D12/D11 full writing, both shoulder directions, B-A-B calibration, placement, lift, 9600 grouped 5° + sync 1°, ArmStream pin checks, stop/resume, mismatches and single-pin tests.");
};
vm.runInContext(script + "\n(" + test.toString() + ")()",context).catch(err => {
  console.error(err);
  process.exitCode = 1;
});
