// ArmStream 3 · Arduino Uno / 三舵机写字
// D9 底座 / 右侧 J2=D12、左侧 J3=D11 双肩。M 指令会让三轴同步插值。
// I 返回 PINS 底座 右肩 左肩；引脚来自实际 attach 使用的数组。
// 115200 baud，整数角度，每行一条指令。Q 返回最近指令角度，无位置传感器。
// T 9..T 13 可单独测试所选主板信号端，S 中止。
#include <Servo.h>
#include <stdlib.h>
#include <string.h>

Servo motors[3];
Servo testMotor;
const byte pins[] = {9, 12, 11};
int pose[] = {90, 90, 90};
int origin[3], target[3];
unsigned long started, duration, lastStep;
bool moving = false;
char buffer[48];
byte used = 0;
bool invalidLine = false;
bool pinTestActive = false;
byte pinTestPin = 0;
Servo *testOutput = nullptr;
int pinTestRestore = 0;
unsigned long pinTestStarted = 0;
const int TEST_CENTER = 90;
const int TEST_SWING = 12;
const unsigned long TEST_OUT_MS = 650;
const unsigned long TEST_ACROSS_MS = 900;
const unsigned long TEST_RETURN_MS = 750;
const unsigned long TEST_HOLD_MS = 120;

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

void beginPinTest(byte pin) {
  if (pin < 9 || pin > 13) { Serial.println(F("ERR")); return; }
  if (pinTestActive || moving) { Serial.println(F("BUSY")); return; }
  pinTestPin = pin;
  // 写字轴复用原通道，避免诊断期间 detach / attach 导致信号中断。
  testOutput = &testMotor;
  for (byte i = 0; i < 3; i++) {
    if (pins[i] == pin) {
      testOutput = &motors[i];
      pinTestRestore = pose[i];
      break;
    }
  }
  if (testOutput == &testMotor) testMotor.attach(pin);
  pinTestActive = true;
  pinTestStarted = millis();
  testOutput->write(TEST_CENTER);
  Serial.print(F("TEST START D"));
  Serial.println(pin);
}

void finishPinTest(bool aborted) {
  if (!pinTestActive) return;
  if (testOutput == &testMotor) {
    testMotor.detach();
    digitalWrite(pinTestPin, LOW);
  } else {
    testOutput->write(pinTestRestore);
  }
  pinTestActive = false;
  testOutput = nullptr;
  Serial.print(aborted ? F("TEST STOP D") : F("TEST DONE D"));
  Serial.println(pinTestPin);
  pinTestPin = 0;
}

void updatePinTest() {
  if (!pinTestActive) return;
  const unsigned long elapsed = millis() - pinTestStarted;
  if (elapsed >= TEST_OUT_MS + TEST_ACROSS_MS + TEST_RETURN_MS + TEST_HOLD_MS) {
    finishPinTest(false);
    return;
  }
  testOutput->write(pinTestAngle(elapsed));
}

void updateMotion() {
  if (!moving) return;
  const unsigned long now = millis();
  const unsigned long elapsed = now - started;
  if (elapsed < duration && now - lastStep < 10) return;
  lastStep = now;
  const long t = elapsed >= duration ? duration : elapsed;
  const long half = (long)duration / 2;
  for (byte i = 0; i < 3; i++) {
    // 双肩正负位移对称取整，1° 的短笔段在中点就会更新。
    const long delta = (target[i] - origin[i]) * t;
    pose[i] = origin[i] + (delta + (delta < 0 ? -half : half)) / (long)duration;
  }
  for (byte i = 0; i < 3; i++) motors[i].write(pose[i]);
  if (elapsed >= duration) {
    moving = false;
    Serial.println(F("OK"));
  }
}

void handleCommand() {
  if (!strcmp(buffer, "S") || !strcmp(buffer, "s")) {
    if (pinTestActive) { finishPinTest(true); return; }
    moving = false;
    Serial.println(F("STOP"));
    return;
  }
  if (pinTestActive) { Serial.println(F("BUSY")); return; }
  if (!strcmp(buffer, "P")) { Serial.println(F("PONG 3")); return; }
  if (!strcmp(buffer, "I")) {
    Serial.print(F("PINS"));
    for (byte i = 0; i < 3; i++) { Serial.print(' '); Serial.print(pins[i]); }
    Serial.println();
    return;
  }
  if (!strcmp(buffer, "L")) { Serial.println(F("LIMITS 0 180 0 180 0 180")); return; }
  if (!strcmp(buffer, "Q")) {
    Serial.print(F("POSE"));
    for (byte i = 0; i < 3; i++) { Serial.print(' '); Serial.print(pose[i]); }
    Serial.println();
    return;
  }
  if (buffer[0] == 'T') {
    char *cursor = buffer + 1;
    while (*cursor == ' ') cursor++;
    char *after = cursor;
    const long pin = strtol(cursor, &after, 10);
    if (cursor == after || *after || pin < 9 || pin > 13) {
      Serial.println(F("ERR"));
      return;
    }
    beginPinTest((byte)pin);
    return;
  }
  if (moving || buffer[0] != 'M' || buffer[1] != ' ') {
    Serial.println(F("ERR"));
    return;
  }
  // AVR 默认的 scanf 不适合解析浮点数。严格检查四个整数字段后才允许动作。
  char *cursor = buffer + 1;
  long args[4];
  for (byte i = 0; i < 4; i++) {
    if (*cursor != ' ') { Serial.println(F("ERR")); return; }
    while (*cursor == ' ') cursor++;
    if (*cursor < '0' || *cursor > '9') { Serial.println(F("ERR")); return; }
    args[i] = strtol(cursor, &cursor, 10);
    if (args[i] > (i == 3 ? 30000 : 180)) { Serial.println(F("ERR")); return; }
  }
  if (*cursor || args[3] < 30) { Serial.println(F("ERR")); return; }
  for (byte i = 0; i < 3; i++) {
    origin[i] = pose[i];
    target[i] = args[i];
  }
  duration = args[3];
  started = lastStep = millis();
  moving = true;
}

void setup() {
  Serial.begin(115200);
  for (byte i = 0; i < 3; i++) {
    motors[i].attach(pins[i]);
    motors[i].write(pose[i]);
  }
  Serial.println(F("READY 3"));
}

void loop() {
  while (Serial.available()) {
    const char c = Serial.read();
    // 即使上一个 M 数据帧被截断，后续 S 换行仍独立作为急停处理。
    if (c == 'S' || c == 's') {
      used = 0;
      invalidLine = false;
    }
    if (c == '\n') {
      buffer[used] = 0;
      if (invalidLine) Serial.println(F("ERR"));
      else if (used) handleCommand();
      used = 0;
      invalidLine = false;
    } else if (c != '\r') {
      if (used >= sizeof(buffer) - 1 || c < ' ' || c > '~') invalidLine = true;
      else buffer[used++] = c;
    }
  }
  updateMotion();
  updatePinTest();
}
