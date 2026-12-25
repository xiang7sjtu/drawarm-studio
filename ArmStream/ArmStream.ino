// ArmStream 3 · Arduino Uno / 三舵机写字
// D9 底座 / D13、D11 双肩（肩 1 已从 D10 迁到 D13）。上电或串口复位会回中，连接前先移开纸张。
// 115200 baud，整数角度，每行一条指令。Q 返回最近指令角度，无位置传感器。
#include <Servo.h>
#include <stdlib.h>
#include <string.h>

Servo motors[3];
const byte pins[] = {9, 13, 11};
int pose[] = {90, 90, 90};
int origin[3], target[3];
unsigned long started, duration, lastStep;
bool moving = false;
char buffer[48];
byte used = 0;
bool invalidLine = false;

void updateMotion() {
  if (!moving) return;
  const unsigned long now = millis();
  const unsigned long elapsed = now - started;
  if (elapsed < duration && now - lastStep < 10) return;
  lastStep = now;
  const long t = elapsed >= duration ? duration : elapsed;
  for (byte i = 0; i < 3; i++) {
    pose[i] = origin[i] + (target[i] - origin[i]) * t / (long)duration;
    motors[i].write(pose[i]);
  }
  if (elapsed >= duration) {
    moving = false;
    Serial.println(F("OK"));
  }
}

void handleCommand() {
  if (!strcmp(buffer, "S") || !strcmp(buffer, "s")) {
    moving = false;
    Serial.println(F("STOP"));
    return;
  }
  if (!strcmp(buffer, "P")) { Serial.println(F("PONG 3")); return; }
  if (!strcmp(buffer, "L")) { Serial.println(F("LIMITS 0 180 0 180 0 180")); return; }
  if (!strcmp(buffer, "Q")) {
    Serial.print(F("POSE"));
    for (byte i = 0; i < 3; i++) { Serial.print(' '); Serial.print(pose[i]); }
    Serial.println();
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
}
