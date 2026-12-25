/*
  SG90 三舵机连杆机械臂：接线测试与逐关节标定程序
  开发板：Arduino Uno R3（Nano / Mega 的 D9、D13、D11 也可直接使用）

  逻辑分配（可在下面三行改引脚）：
    D9  -> 底座回转舵机 J1
    D13 -> 右肩主抬升舵机 J2（原 D10 信号迁移；带动主抬升摇杆的那一只）
    D11 -> 左肩肘连杆舵机 J3（带动副摇杆/肘部推拉杆的那一只）

  供电：
    三只 SG90 的红线接外部稳压 5V；棕/黑线接外部电源 GND；
    外部电源 GND 必须再与 Arduino 的 GND 相连。
    不要把三只舵机的红线接到 Arduino 的 5V 引脚。

  首次使用务必先拆开舵盘/连杆再上电，先让舵机回到 HOME，
  再按无预紧、无卡死的中间姿态装回舵盘。下面 MIN/MAX 只是保守起点，
  必须用串口“- / +”逐关节实测后改成你自己的安全范围。

  Arduino IDE 串口监视器：9600 baud，行结尾选“无行结尾”或“换行”均可。
    1 / 2 / 3  选择 J1 底座 / J2 肩主抬 / J3 肘连杆
    - / +      当前关节减 / 加 5 度
    h          三关节缓慢回到各自的 HOME 姿态
    d          运行小幅演示（先完成标定再试）
    p          打印当前角度、软限位和操作提示
    M b s e ms 三轴同步插值到目标角度，两个肩关节同时启动、同时到达
    T9..T13    仅驱动所选主板信号端：90 -> +12 -> -12 -> 90 度
    X          中止正在运行的端口测试
*/

#include <Servo.h>

// ------------------------------ 引脚与软限位 ------------------------------
const uint8_t PIN_BASE = 9;
const uint8_t PIN_SHOULDER = 13;
const uint8_t PIN_ELBOW = 11;

// 这些值不是从视频中测得的机械极限，只是避免一上来撞 0/180 的保守初值。
// 装回连杆后，以小步进实测，再把每个 MIN / MAX / HOME 改成实际安全值。
const int BASE_MIN = 25;
const int BASE_MAX = 155;
const int BASE_HOME = 90;

const int SHOULDER_MIN = 60;
const int SHOULDER_MAX = 120;
const int SHOULDER_HOME = 90;

const int ELBOW_MIN = 55;
const int ELBOW_MAX = 125;
const int ELBOW_HOME = 90;

const int NUDGE_STEP = 5;              // 串口“- / +”每次改变的角度
const unsigned long HOME_MOVE_MS = 1800;
const int DEMO_BASE_SWING = 25;        // 演示时底座左右摆幅
const int DEMO_ARM_SWING = 6;          // 演示时肩/肘的小幅配对摆幅，宜小勿大
const int TEST_CENTER = 90;            // 端口测试中心角
const int TEST_SWING = 12;             // 端口测试左右摆幅
const unsigned long TEST_OUT_MS = 650;
const unsigned long TEST_ACROSS_MS = 900;
const unsigned long TEST_RETURN_MS = 750;
const unsigned long TEST_HOLD_MS = 120;

// ------------------------------ 运行状态 ------------------------------
Servo baseServo;
Servo shoulderServo;
Servo elbowServo;
Servo testServo;

int currentBase = BASE_HOME;
int currentShoulder = SHOULDER_HOME;
int currentElbow = ELBOW_HOME;
uint8_t selectedJoint = 1;
bool pinTestActive = false;
uint8_t pinTestPin = 0;
int pinTestRestore = -1;               // 0=底座，1=肩，2=肘；-1=无需恢复
unsigned long pinTestStarted = 0;
bool readingTestCommand = false;
char testPinDigits[3];
uint8_t testPinDigitCount = 0;
bool readingMotionCommand = false;
char motionLine[32];
uint8_t motionUsed = 0;
bool invalidMotionLine = false;
bool syncMoveActive = false;
int syncOrigin[3];
int syncTarget[3];
unsigned long syncStarted = 0;
unsigned long syncLastWrite = 0;
unsigned long syncDuration = 0;

int clampInt(int value, int low, int high) {
  if (value < low) return low;
  if (value > high) return high;
  return value;
}

int homeBase() {
  return clampInt(BASE_HOME, BASE_MIN, BASE_MAX);
}

int homeShoulder() {
  return clampInt(SHOULDER_HOME, SHOULDER_MIN, SHOULDER_MAX);
}

int homeElbow() {
  return clampInt(ELBOW_HOME, ELBOW_MIN, ELBOW_MAX);
}

void attachServosAtHome() {
  currentBase = homeBase();
  currentShoulder = homeShoulder();
  currentElbow = homeElbow();

  baseServo.attach(PIN_BASE);
  shoulderServo.attach(PIN_SHOULDER);
  elbowServo.attach(PIN_ELBOW);

  // 尽快写入各自的 HOME，减少 attach 默认脉宽造成的初始抽动。
  baseServo.write(currentBase);
  shoulderServo.write(currentShoulder);
  elbowServo.write(currentElbow);
}

// 端口检查只临时接管所选输出，其他没有复用的关节保持原位和力矩。
void beginPinTest(uint8_t pin) {
  if (pin < 9 || pin > 13) {
    Serial.println(F("ERR"));
    return;
  }
  if (pinTestActive || syncMoveActive) {
    Serial.println(F("BUSY"));
    return;
  }

  pinTestPin = pin;
  pinTestRestore = -1;
  if (pin == PIN_BASE) {
    baseServo.detach();
    pinTestRestore = 0;
  } else if (pin == PIN_SHOULDER) {
    shoulderServo.detach();
    pinTestRestore = 1;
  } else if (pin == PIN_ELBOW) {
    elbowServo.detach();
    pinTestRestore = 2;
  }

  pinTestActive = true;
  pinTestStarted = millis();
  testServo.attach(pin);
  testServo.write(TEST_CENTER);
  Serial.print(F("TEST START D"));
  Serial.println(pin);
}

int pinTestAngle(unsigned long elapsed) {
  if (elapsed < TEST_OUT_MS) {
    return TEST_CENTER + (long)TEST_SWING * (long)elapsed / (long)TEST_OUT_MS;
  }
  const unsigned long across = elapsed - TEST_OUT_MS;
  if (across < TEST_ACROSS_MS) {
    return TEST_CENTER + TEST_SWING -
           (long)(2 * TEST_SWING) * (long)across / (long)TEST_ACROSS_MS;
  }
  const unsigned long returning = across - TEST_ACROSS_MS;
  if (returning < TEST_RETURN_MS) {
    return TEST_CENTER - TEST_SWING +
           (long)TEST_SWING * (long)returning / (long)TEST_RETURN_MS;
  }
  return TEST_CENTER;
}

void finishPinTest(bool aborted) {
  if (!pinTestActive) return;
  testServo.detach();

  // 恢复测试前被临时摘下的那一路，保持原记录角度，不额外回中。
  if (pinTestRestore == 0) {
    baseServo.attach(PIN_BASE);
    baseServo.write(currentBase);
  } else if (pinTestRestore == 1) {
    shoulderServo.attach(PIN_SHOULDER);
    shoulderServo.write(currentShoulder);
  } else if (pinTestRestore == 2) {
    elbowServo.attach(PIN_ELBOW);
    elbowServo.write(currentElbow);
  }

  pinTestActive = false;
  pinTestRestore = -1;
  Serial.print(aborted ? F("TEST STOP D") : F("TEST DONE D"));
  Serial.println(pinTestPin);
  pinTestPin = 0;
}

void servicePinTest() {
  if (!pinTestActive) return;
  const unsigned long elapsed = millis() - pinTestStarted;
  if (elapsed >= TEST_OUT_MS + TEST_ACROSS_MS + TEST_RETURN_MS + TEST_HOLD_MS) {
    finishPinTest(false);
    return;
  }
  testServo.write(pinTestAngle(elapsed));
}

// 三个目标同时按同一时间进度线性移动，避免逐个到位时连杆互相拉扯。
void moveAll(int targetBase, int targetShoulder, int targetElbow,
             unsigned long durationMs) {
  targetBase = clampInt(targetBase, BASE_MIN, BASE_MAX);
  targetShoulder = clampInt(targetShoulder, SHOULDER_MIN, SHOULDER_MAX);
  targetElbow = clampInt(targetElbow, ELBOW_MIN, ELBOW_MAX);

  const int startBase = currentBase;
  const int startShoulder = currentShoulder;
  const int startElbow = currentElbow;

  if (durationMs == 0) {
    baseServo.write(targetBase);
    shoulderServo.write(targetShoulder);
    elbowServo.write(targetElbow);
  } else {
    const unsigned long startMs = millis();
    unsigned long elapsed = 0;

    while (elapsed < durationMs) {
      elapsed = millis() - startMs;
      const unsigned long t = (elapsed > durationMs) ? durationMs : elapsed;

      const int b = startBase +
                    (long)(targetBase - startBase) * (long)t / (long)durationMs;
      const int s = startShoulder +
                    (long)(targetShoulder - startShoulder) * (long)t /
                        (long)durationMs;
      const int e = startElbow +
                    (long)(targetElbow - startElbow) * (long)t /
                        (long)durationMs;

      baseServo.write(b);
      shoulderServo.write(s);
      elbowServo.write(e);
      delay(15);
    }
  }

  // 保证最终脉宽精确落在目标值，而不是停在最后一次采样的插值点。
  baseServo.write(targetBase);
  shoulderServo.write(targetShoulder);
  elbowServo.write(targetElbow);

  currentBase = targetBase;
  currentShoulder = targetShoulder;
  currentElbow = targetElbow;
}

// 非阻塞三轴同步插值：同一轮 update 同时写底座、右肩 D13 和左肩 D11。
void startSyncMove(int targetBase, int targetShoulder, int targetElbow,
                   unsigned long durationMs) {
  syncOrigin[0] = currentBase;
  syncOrigin[1] = currentShoulder;
  syncOrigin[2] = currentElbow;
  syncTarget[0] = targetBase;
  syncTarget[1] = targetShoulder;
  syncTarget[2] = targetElbow;
  syncDuration = durationMs;
  syncStarted = syncLastWrite = millis();
  syncMoveActive = true;
}

void updateSyncMove() {
  if (!syncMoveActive) return;
  const unsigned long now = millis();
  const unsigned long elapsed = now - syncStarted;
  if (elapsed < syncDuration && now - syncLastWrite < 15) return;
  syncLastWrite = now;
  const unsigned long t = elapsed >= syncDuration ? syncDuration : elapsed;
  const int angles[3] = {
    syncOrigin[0] + (long)(syncTarget[0] - syncOrigin[0]) * (long)t / (long)syncDuration,
    syncOrigin[1] + (long)(syncTarget[1] - syncOrigin[1]) * (long)t / (long)syncDuration,
    syncOrigin[2] + (long)(syncTarget[2] - syncOrigin[2]) * (long)t / (long)syncDuration
  };
  currentBase = angles[0];
  currentShoulder = angles[1];
  currentElbow = angles[2];
  baseServo.write(currentBase);
  shoulderServo.write(currentShoulder);
  elbowServo.write(currentElbow);
  if (elapsed >= syncDuration) {
    syncMoveActive = false;
    Serial.println(F("OK"));
  }
}

void stopSyncMove() {
  if (!syncMoveActive) return;
  syncMoveActive = false;
  Serial.println(F("STOP"));
}

void handleMotionLine() {
  if (invalidMotionLine || motionLine[0] != 'M' || motionUsed < 2) {
    Serial.println(F("ERR"));
    return;
  }
  if (pinTestActive || syncMoveActive) {
    Serial.println(F("BUSY"));
    return;
  }
  char *cursor = motionLine + 1;
  long args[4];
  for (uint8_t i = 0; i < 4; i++) {
    if (*cursor != ' ') { Serial.println(F("ERR")); return; }
    while (*cursor == ' ') cursor++;
    if (*cursor < '0' || *cursor > '9') { Serial.println(F("ERR")); return; }
    args[i] = strtol(cursor, &cursor, 10);
    if (args[i] > (i == 3 ? 30000 : 180)) { Serial.println(F("ERR")); return; }
  }
  if (*cursor || args[3] < 30) { Serial.println(F("ERR")); return; }
  if (args[0] < BASE_MIN || args[0] > BASE_MAX ||
      args[1] < SHOULDER_MIN || args[1] > SHOULDER_MAX ||
      args[2] < ELBOW_MIN || args[2] > ELBOW_MAX) {
    Serial.println(F("ERR"));
    return;
  }
  startSyncMove((int)args[0], (int)args[1], (int)args[2], (unsigned long)args[3]);
}

void goHome() {
  Serial.println(F("HOME: 三关节缓慢回到各自的 HOME 姿态..."));
  moveAll(homeBase(), homeShoulder(), homeElbow(), HOME_MOVE_MS);
  Serial.println(F("HOME: 到位。"));
}

void printStatus() {
  Serial.println();
  Serial.println(F("---------------- 当前状态 ----------------"));
  Serial.print(F("J1 底座回转  D9 : "));
  Serial.print(currentBase);
  Serial.print(F(" deg   安全范围 "));
  Serial.print(BASE_MIN);
  Serial.print(F(".."));
  Serial.print(BASE_MAX);
  Serial.print(F("   HOME "));
  Serial.println(homeBase());

  Serial.print(F("J2 右肩部主抬 D13: "));
  Serial.print(currentShoulder);
  Serial.print(F(" deg   安全范围 "));
  Serial.print(SHOULDER_MIN);
  Serial.print(F(".."));
  Serial.print(SHOULDER_MAX);
  Serial.print(F("   HOME "));
  Serial.println(homeShoulder());

  Serial.print(F("J3 左肩部连杆 D11: "));
  Serial.print(currentElbow);
  Serial.print(F(" deg   安全范围 "));
  Serial.print(ELBOW_MIN);
  Serial.print(F(".."));
  Serial.print(ELBOW_MAX);
  Serial.print(F("   HOME "));
  Serial.println(homeElbow());

  Serial.println(F("SYNC 1"));
  // 网页连接时硬校验这一行；旧版 D12 映射不会再被误认成 D13 已就绪。
  Serial.print(F("PINS "));
  Serial.print(PIN_BASE);
  Serial.print(' ');
  Serial.print(PIN_SHOULDER);
  Serial.print(' ');
  Serial.println(PIN_ELBOW);
  Serial.print(F("当前选中: J"));
  Serial.println(selectedJoint);
  Serial.println(F("-----------------------------------------"));
}

void printHelp() {
  Serial.println();
  Serial.println(F("SG90 三舵机连杆机械臂 / 串口标定程序"));
  Serial.println(F("串口 9600；发送单个字符即可，不需要回车。"));
  Serial.println(F("1=选底座  2=选肩主抬  3=选肘连杆"));
  Serial.println(F("- / + = 当前关节减/加 5 度"));
  Serial.println(F("h=缓慢回 HOME   d=小幅演示   p=查看角度与限位"));
  Serial.println(F("M b s e ms=三轴同步动作（双肩同时启动、同时到达）"));
  Serial.println(F("T9..T13=测试对应主板信号端   X=中止端口测试"));
  Serial.println(F("注意：第一次先脱开连杆，确认舵机中位后再装回。"));
}

void nudgeSelected(int direction) {
  const int delta = direction * NUDGE_STEP;
  int next = 0;
  int low = 0;
  int high = 0;

  if (selectedJoint == 1) {
    next = currentBase + delta;
    low = BASE_MIN;
    high = BASE_MAX;
    next = clampInt(next, low, high);
    if (next != currentBase) {
      currentBase = next;
      baseServo.write(currentBase);
    }
  } else if (selectedJoint == 2) {
    next = currentShoulder + delta;
    low = SHOULDER_MIN;
    high = SHOULDER_MAX;
    next = clampInt(next, low, high);
    if (next != currentShoulder) {
      currentShoulder = next;
      shoulderServo.write(currentShoulder);
    }
  } else {
    next = currentElbow + delta;
    low = ELBOW_MIN;
    high = ELBOW_MAX;
    next = clampInt(next, low, high);
    if (next != currentElbow) {
      currentElbow = next;
      elbowServo.write(currentElbow);
    }
  }

  delay(25);  // 给舵机一点响应时间，再打印结果

  Serial.print(F("J"));
  Serial.print(selectedJoint);
  Serial.print(F(" -> "));
  if (selectedJoint == 1) {
    Serial.print(currentBase);
  } else if (selectedJoint == 2) {
    Serial.print(currentShoulder);
  } else {
    Serial.print(currentElbow);
  }
  Serial.print(F(" deg  (软限位 "));
  Serial.print(low);
  Serial.print(F(".."));
  Serial.print(high);
  Serial.println(F(")"));
}

void runDemo() {
  Serial.println(F("DEMO: 开始小幅演示；如听到持续嗡鸣或看到连杆顶紧，立即断电！"));

  const int b0 = homeBase();
  const int s0 = homeShoulder();
  const int e0 = homeElbow();

  // 先只摆底座，确认回转空间和舵机线不会被拉紧。
  moveAll(b0 + DEMO_BASE_SWING, s0, e0, 1200);
  moveAll(b0 - DEMO_BASE_SWING, s0, e0, 1800);
  moveAll(b0, s0, e0, 1200);

  // 肩、肘做很小的配对变化。不同装配方向可能相反；卡滞就减小摆幅或停用演示。
  moveAll(b0,
          s0 + DEMO_ARM_SWING,
          e0 - DEMO_ARM_SWING,
          1000);
  moveAll(b0,
          s0 - DEMO_ARM_SWING,
          e0 + DEMO_ARM_SWING,
          1400);
  moveAll(b0, s0, e0, 1000);

  Serial.println(F("DEMO: 结束，已回到 HOME。"));
}

void setup() {
  Serial.begin(9600);
  printHelp();
  attachServosAtHome();
  delay(400);
  printStatus();
}

void loop() {
  while (Serial.available() > 0) {
    const char command = (char)Serial.read();

    // T 后接 9..13；收到回车、换行或空格后启动，允许 T12 / T 12 两种写法。
    if (readingTestCommand) {
      if (command == '\r' || command == '\n' || command == ' ') {
        if (testPinDigitCount > 0) {
          testPinDigits[testPinDigitCount] = '\0';
          const int pin = atoi(testPinDigits);
          readingTestCommand = false;
          testPinDigitCount = 0;
          beginPinTest((uint8_t)pin);
        } else if (command == '\r' || command == '\n') {
          readingTestCommand = false;
          Serial.println(F("ERR"));
        }
      } else if (command >= '0' && command <= '9' && testPinDigitCount < 2) {
        testPinDigits[testPinDigitCount++] = command;
      } else {
        readingTestCommand = false;
        testPinDigitCount = 0;
        Serial.println(F("ERR"));
      }
      continue;
    }

    if (command == 't' || command == 'T') {
      readingTestCommand = true;
      testPinDigitCount = 0;
      continue;
    }

    // M 后接收四个整数，以换行结束；用于双肩与底座的同步插值。
    if (readingMotionCommand) {
      if (command == '\r') continue;
      if (command == '\n') {
        motionLine[motionUsed] = '\0';
        readingMotionCommand = false;
        handleMotionLine();
        motionUsed = 0;
        invalidMotionLine = false;
      } else if (motionUsed < sizeof(motionLine) - 1 && command >= ' ' && command <= '~') {
        motionLine[motionUsed++] = command;
      } else {
        invalidMotionLine = true;
      }
      continue;
    }
    if (command == 'M') {
      readingMotionCommand = true;
      motionUsed = 0;
      invalidMotionLine = false;
      motionLine[motionUsed++] = command;
      continue;
    }

    if (command == '\r' || command == '\n' || command == ' ') {
      continue;
    } else if (command == 's' || command == 'S' || command == 'x' || command == 'X') {
      // 即使当前没有长动作，也明确回 STOP，网页在双肩测试的停顿阶段急停时不会收到帮助文本。
      if (syncMoveActive) stopSyncMove();
      else if (pinTestActive) finishPinTest(true);
      else Serial.println(F("STOP"));
    } else if (syncMoveActive || pinTestActive) {
      Serial.println(F("BUSY"));
    } else if (command == '1' || command == '2' || command == '3') {
      selectedJoint = (uint8_t)(command - '0');
      Serial.print(F("已选中 J"));
      Serial.println(selectedJoint);
    } else if (command == '+' || command == '=') {
      nudgeSelected(+1);
    } else if (command == '-' || command == '_') {
      nudgeSelected(-1);
    } else if (command == 'h' || command == 'H') {
      goHome();
      printStatus();
    } else if (command == 'd' || command == 'D') {
      runDemo();
      printStatus();
    } else if (command == 'p' || command == 'P' || command == '?') {
      printStatus();
    } else {
      Serial.print(F("未知指令: "));
      Serial.println(command);
      printHelp();
    }
  }
  servicePinTest();
  updateSyncMove();
}
