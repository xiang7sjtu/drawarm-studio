const fs = require("node:fs");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const context = vm.createContext({
  window: { addEventListener() {}, isSecureContext: true },
  navigator: {serial:{}}, setTimeout, clearTimeout, TextDecoder, TextEncoder,
  document: { body:{classList:{toggle(){}}}, querySelectorAll:()=>[] },
  assert, console,
});
const script = fs.readFileSync("app.js", "utf8");
const test = async () => {
  const ui = { style:{}, classList:{toggle(){}}, querySelector:()=>({}) };
  for (const id of ["strokeCount","pointCount","timeEstimate","commandBadge","penCaption","connectorWarning",
    "connectorWarningText","connectorLegend","planPreview","playBtn","simulateBtn","connectBtn","stopBtn",
    "testLiftBtn","useLift","progressFill","progressPercent","progressLabel","liftHint"]) {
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
  loadSample("一",false);
  assert.deepEqual(state.plan.commands.map(c=>c.b),[91,92,93,94,95,96]);
  assert(state.plan.commands.every(c=>c.s===90 && c.e===90 && c.durationMs===500));
  let current = poseOf(state.pose);
  const sent = [];
  serial = {
    queryPose: async()=>poseOf(current), stop: async()=>{},
    async sendLine(line) {
      sent.push(line);
      const [,b,s,e] = line.split(" ").map(Number);
      current = { b,s,e };
      return {line:"OK"};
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
  serial.sendLine = async line => {
    sent.push(line);
    cancelPlacement();
    return {line:"STOP"};
  };
  openPlacement(false);
  await jogPen();
  assert.equal(placement,null);
  assert.equal(stops,1);
  assert.equal(sent.length,15);

  serial.sendLine = async line => {
    sent.push(line);
    await stopDrawing();
    return {line:"OK"};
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
  assert.equal(p.commands[idx+2].s,94);
  assert.equal(p.commands[idx+2].e,99);
  assert.equal(p.commands.at(-1).kind,"draw");
  state.pose.s = 180;
  assert.match(buildPlan().error,/超出/);
  console.log("PASS: samples, per-job confirmation, jog, undo, limit, stale pose, cancellation, repeat, simulation, stop race, limits, pen lift and landing.");
};
vm.runInContext(script + "\n(" + test.toString() + ")()",context).catch(err => {
  console.error(err);
  process.exitCode = 1;
});
