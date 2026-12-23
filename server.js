const express = require('express');
const session = require('express-session');
const path = require('path');
const fs = require('fs');
const os = require('os');
const https = require('https');
const net = require('net');
const { exec } = require('child_process');
const { Client } = require('ssh2');
const db = require('./database');

// 로그 레벨 정의
const LOG_LEVELS = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3, NONE: 4 };

// 기본 로그 레벨 설정 (환경변수 LOG_LEVEL이 없으면 INFO)
const CURRENT_LOG_LEVEL = LOG_LEVELS[process.env.LOG_LEVEL?.toUpperCase()] ?? LOG_LEVELS.INFO;

const logger = {
  debug: (...args) => {
    if (CURRENT_LOG_LEVEL <= LOG_LEVELS.DEBUG) {
      console.log(`[${getKSTISOString()}] [DEBUG]`, ...args);
    }
  },
  info: (...args) => {
    if (CURRENT_LOG_LEVEL <= LOG_LEVELS.INFO) {
      console.log(`[${getKSTISOString()}] [INFO]`, ...args);
    }
  },
  warn: (...args) => {
    if (CURRENT_LOG_LEVEL <= LOG_LEVELS.WARN) {
      console.warn(`[${getKSTISOString()}] [WARN]`, ...args);
    }
  },
  error: (...args) => {
    if (CURRENT_LOG_LEVEL <= LOG_LEVELS.ERROR) {
      console.error(`[${getKSTISOString()}] [ERROR]`, ...args);
    }
  }
};

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(session({
  secret: 'raspberry_pi_multi_pc_secret',
  resave: false,
  saveUninitialized: true
}));

const checkAuth = (req, res, next) => {
  if (req.session.authenticated) next();
  else res.status(401).json({ error: '인증 필요' });
};

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const REFILL_HOUR_KST = 6; // 오전 6시 (KST)
const BASE_DEDUCT_SECONDS = 30;
const NOMINAL_SECONDS_PER_DAY = (2 * 1.5 + 4 * 2.5 + 18 * 1) * 3600; // 00~02(1~2x) + 02~06(2~3x) + 06~24(1x) = 31h

function getKSTDate(nowMs = Date.now(), offsetMs = 0) {
  return new Date(nowMs + offsetMs + KST_OFFSET_MS);
}

function getKSTISOString(nowMs = Date.now()) {
  return getKSTDate(nowMs).toISOString().replace('T', ' ').substring(0, 19);
}

function getKSTDateString(offsetMs = 0, nowMs = Date.now()) {
  return getKSTDate(nowMs, offsetMs).toISOString().substring(0, 10); // YYYY-MM-DD
}

// 오전 6시(KST) 기준 서비스 일자 문자열 (00:00~05:59는 전날 날짜로 계산)
function getRefillCycleDateString(nowMs = Date.now()) {
  return getKSTDateString(-(REFILL_HOUR_KST * 60 * 60 * 1000), nowMs);
}

function getRefillDayOfWeek(nowMs = Date.now()) {
  return getKSTDate(nowMs, -(REFILL_HOUR_KST * 60 * 60 * 1000)).getUTCDay();
}

// KST 시간대별 차감 배율
// - 00:00 ~ 02:00: 1배속 ~ 2배속 점진 증가
// - 02:00 ~ 06:00(리필): 2배속 ~ 3배속 점진 증가
// - 그 외 (06:00 ~ 24:00): 1배속
function getDeductionMultiplier(nowMs = Date.now(), enabled = true) {
  if (!enabled) return 1;
  const kst = getKSTDate(nowMs);
  const secondsOfDay =
    kst.getUTCHours() * 3600 +
    kst.getUTCMinutes() * 60 +
    kst.getUTCSeconds() +
    kst.getUTCMilliseconds() / 1000;

  if (secondsOfDay >= 0 && secondsOfDay < 2 * 3600) {
    return 1 + (secondsOfDay / (2 * 3600));
  }

  if (secondsOfDay >= 2 * 3600 && secondsOfDay < REFILL_HOUR_KST * 3600) {
    const startSec = 2 * 3600;
    const endSec = REFILL_HOUR_KST * 3600;
    const progress = (secondsOfDay - startSec) / (endSec - startSec);
    return 2 + progress;
  }

  return 1;
}

function getDeductionSeconds(baseSeconds = BASE_DEDUCT_SECONDS, nowMs = Date.now(), enabled = true) {
  return Math.round(baseSeconds * getDeductionMultiplier(nowMs, enabled));
}

// 가속 영향을 반영해 실제 사용 가능한 남은 시간(초) 계산
function getEffectiveRemainingSeconds(nominalSeconds, nowMs = Date.now(), enabled = true) {
  const safeNominal = Math.max(0, Number(nominalSeconds) || 0);
  if (safeNominal === 0) return 0;
  if (!enabled) return safeNominal;

  let remaining = safeNominal;
  let elapsedRealSeconds = 0;
  let cursorMs = nowMs;

  if (remaining >= NOMINAL_SECONDS_PER_DAY) {
    const fullDays = Math.floor(remaining / NOMINAL_SECONDS_PER_DAY);
    elapsedRealSeconds += fullDays * 86400;
    remaining -= fullDays * NOMINAL_SECONDS_PER_DAY;
    cursorMs += fullDays * 86400 * 1000;
  }

  while (remaining > 0) {
    const stepNominal = getDeductionSeconds(BASE_DEDUCT_SECONDS, cursorMs, true);
    if (remaining >= stepNominal) {
      elapsedRealSeconds += BASE_DEDUCT_SECONDS;
      remaining -= stepNominal;
      cursorMs += BASE_DEDUCT_SECONDS * 1000;
    } else {
      elapsedRealSeconds += Math.max(1, Math.round(BASE_DEDUCT_SECONDS * (remaining / stepNominal)));
      remaining = 0;
    }
  }

  return elapsedRealSeconds;
}

function getEffectiveTimeSummary(pc, nowMs = Date.now(), enabled = true) {
  const baseNominal = Math.max(0, pc.remaining_seconds || 0);
  const bonusNominal = Math.max(0, pc.bonus_seconds || 0);
  const totalNominal = baseNominal + bonusNominal;

  const effectiveTotal = getEffectiveRemainingSeconds(totalNominal, nowMs, enabled);
  const effectiveBase = getEffectiveRemainingSeconds(baseNominal, nowMs, enabled);
  const effectiveBonus = Math.max(0, effectiveTotal - effectiveBase);

  return {
    nominal_total_seconds: totalNominal,
    effective_remaining_seconds: effectiveTotal,
    effective_base_seconds: effectiveBase,
    effective_bonus_seconds: effectiveBonus,
    deduction_multiplier: Number(getDeductionMultiplier(nowMs, enabled).toFixed(2))
  };
}

// 로그 생성 헬퍼 함수 (최대 50개 보관)
function addLog(pc, type, message) {
  if (!pc.logs) pc.logs = [];
  pc.logs.unshift({
    timestamp: getKSTISOString(),
    type, // 'PING', 'SHUTDOWN', 'TIME_CHANGE'
    message
  });
  if (pc.logs.length > 50) pc.logs.pop();
}

// 로컬 IPv4 기준 서브넷(/24) 프리픽스 자동 감지
function detectSubnetPrefix(fallbackPrefix = '192.168.1') {
  const interfaces = os.networkInterfaces();
  const candidates = [];

  for (const [ifName, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;

    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;

      const octets = addr.address.split('.');
      if (octets.length !== 4) continue;

      const prefix3 = `${octets[0]}.${octets[1]}.${octets[2]}`;
      const isPrivateLan =
        prefix3.startsWith('192.168.') ||
        addr.address.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(addr.address);

      candidates.push({
        ifName,
        address: addr.address,
        prefix3,
        isPrivateLan
      });
    }
  }

  const preferred192 = candidates.find(c => c.prefix3.startsWith('192.168.'));
  const preferredPrivate = candidates.find(c => c.isPrivateLan);
  const chosen = preferred192 || preferredPrivate || candidates[0];

  return chosen ? chosen.prefix3 : fallbackPrefix;
}

// 디스코드 웹훅 전송 함수 (유연한 알림 옵션 지원)
function sendDiscordWebhook(webhookUrl, pcName, ip, message, options = {}) {
  if (!webhookUrl) return;

  const {
    content = '**[경고] PC SSH 접속 실패 알림**',
    title = `PC: ${pcName} (${ip || 'IP 미확인'})`,
    color = 15158332 // Red
  } = options;

  const payload = JSON.stringify({
    username: "PC 모니터링 알림",
    avatar_url: "https://github.com/raculus/pc-control-server/blob/main/public/icon.png?raw=true",
    content,
    embeds: [{
      title,
      description: message,
      color,
      timestamp: new Date().toISOString()
    }]
  });

  try {
    const url = new URL(webhookUrl);
    const req = https.request({
      hostname: url.hostname,
      path: url.pathname + url.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    });

    req.on('error', (e) => console.error('[Discord Webhook Error]', e.message));
    req.write(payload);
    req.end();
  } catch (err) {
    console.error('[Discord URL Error]', err.message);
  }
}

// 웹훅 테스트 API
app.post('/api/admin/webhook/test', checkAuth, (req, res) => {
  const { discord_webhook_url } = req.body;

  if (!discord_webhook_url) {
    return res.status(400).json({ success: false, message: '웹훅 URL을 입력해주세요.' });
  }

  try {
    const payload = JSON.stringify({
      username: "PC 모니터링 알림",
      avatar_url: "https://github.com/raculus/pc-control-server/blob/main/public/icon.png?raw=true",
      content: `**디스코드 웹훅 연동 성공**`,
      embeds: [{
        title: `연동 성공`,
        description: `디스코드 웹훅이 성공적으로 연동되었습니다.`,
        color: 3066993, // Green
        timestamp: new Date().toISOString()
      }]
    });

    const url = new URL(discord_webhook_url);
    const reqDiscord = https.request({
      hostname: url.hostname,
      path: url.pathname + url.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    });

    reqDiscord.on('error', (e) => {
      console.error('[Discord Webhook Test Error]', e.message);
      res.status(500).json({ success: false, message: '웹훅 전송 중 오류 발생: ' + e.message });
    });

    reqDiscord.write(payload);
    reqDiscord.end();

    res.json({ success: true, message: '테스트 메시지가 전송되었습니다.' });
  } catch (err) {
    res.status(400).json({ success: false, message: '올바르지 않은 Webhook URL 형식입니다.' });
  }
});

// MAC 주소 기반 남은 시간 조회
app.get('/api/client/status-by-mac', (req, res) => {
  const mac = req.query.mac;
  if (!mac) return res.status(400).json({ error: 'MAC 주소가 필요합니다.' });

  try {
    const data = db.read();
    const cleanMac = mac.trim().toLowerCase();
    const pc = data.pcs.find(p => p.mac.trim().toLowerCase() === cleanMac);

    if (!pc) {
      return res.status(404).json({ error: '등록되지 않은 PC입니다.' });
    }

    const nightAccelerationEnabled = data.admin_config?.night_acceleration_enabled !== false;
    const summary = getEffectiveTimeSummary(pc, Date.now(), nightAccelerationEnabled);
    const effectiveMinutes = Math.floor(summary.effective_remaining_seconds / 60);

    res.json({
      id: pc.id,
      name: pc.name,
      remaining_seconds: summary.effective_remaining_seconds,
      bonus_seconds: pc.bonus_seconds || 0,
      total_remaining_seconds: summary.effective_remaining_seconds,
      nominal_remaining_seconds: summary.nominal_total_seconds,
      deduction_multiplier: summary.deduction_multiplier,
      hours: Math.floor(effectiveMinutes / 60),
      minutes: effectiveMinutes % 60,
      should_shutdown: summary.nominal_total_seconds <= 0,
      last_booted_at: pc.last_booted_at
    });
  } catch (err) {
    res.status(500).json({ error: 'DB 조회 실패' });
  }
});

// SSH Port(22) 오픈 여부 확인 헬퍼 함수
function checkSshPort(ip, timeout = 3000) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let isConnected = false;

    socket.setTimeout(timeout);
    socket.on('connect', () => {
      isConnected = true;
      socket.destroy();
    });
    socket.on('timeout', () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('close', () => resolve(isConnected));

    socket.connect(22, ip);
  });
}

// SSH 원격 종료 함수
function shutdownPCviaSSH(ip, user, password, pc) {
  const conn = new Client();
  conn.on('ready', () => {
    conn.exec('shutdown /s /t 60 /f || shutdown -h now', (err, stream) => {
      if (stream) stream.on('close', () => conn.end());
      else conn.end();
    });
  }).on('error', (err) => {
    console.error(`[SSH Error] ${ip}:`, err.message);
  }).connect({
    host: ip,
    port: 22,
    username: user || 'administrator',
    password: password || '',
    readyTimeout: 5000
  });
}

// 오전 6시(KST) 기준 일자 변경 감지, 하루 미차감 알림 및 제공시간 리셋/제공
let lastRefillDate = null;

function checkDailyRefill(nowMs = Date.now()) {
  const currentCycleDate = getRefillCycleDateString(nowMs);
  if (lastRefillDate === currentCycleDate) {
    return false;
  }

  try {
    const store = db.read();
    if (!store.admin_config) store.admin_config = {};

    const storedRefillDate = store.admin_config.last_refill_date;
    if (!storedRefillDate) {
      store.admin_config.last_refill_date = currentCycleDate;
      lastRefillDate = currentCycleDate;
      db.write(store);
      return false;
    }

    if (storedRefillDate === currentCycleDate) {
      lastRefillDate = currentCycleDate;
      return false;
    }

    const finishedDate = storedRefillDate;
    const webhookUrl = store.admin_config.discord_webhook_url || '';
    const currentDayOfWeek = getRefillDayOfWeek(nowMs);

    store.pcs.forEach((pc) => {
      if (!pc.deducted_today) {
        logger.info(`[일일 미차감 알림] ${pc.name} (${finishedDate}) 사용 시간 차감 이력 없음`);
        addLog(pc, 'TIME_CHANGE', `[${finishedDate}] 하루 동안 사용 시간 차감 없음`);
        sendDiscordWebhook(
          webhookUrl,
          pc.name,
          pc.ip,
          `${finishedDate} 하루 동안 사용 시간이 한 번도 차감되지 않았습니다.`,
          {
            content: '**[알림] 일일 사용 시간 미차감 안내**',
            color: 3447003 // Blue
          }
        );
      }

      // 다음 날을 위해 차감 여부 플래그 초기화
      pc.deducted_today = false;

      const todaySchedule = Array.isArray(pc.schedules)
        ? pc.schedules.find(s => s.day_of_week === currentDayOfWeek)
        : null;

      if (todaySchedule) {
        pc.remaining_seconds = todaySchedule.default_minutes * 60;
        addLog(pc, 'TIME_CHANGE', `[오전 6시 리필] 기본 시간 ${todaySchedule.default_minutes}분 설정`);
      } else {
        pc.remaining_seconds = 0;
        addLog(pc, 'TIME_CHANGE', `[오전 6시 리셋] 기본 시간 0분 초기화`);
      }
    });

    store.admin_config.last_refill_date = currentCycleDate;
    lastRefillDate = currentCycleDate;
    db.write(store);
    logger.info(`[오전 6시 리필 완료] 기준일: ${currentCycleDate}`);
    return true;
  } catch (err) {
    logger.error('[Refill Error]', err.message);
    return false;
  }
}

// /proc/net/arp 파일 직접 읽기 (리눅스 커널 ARP 캐시 최우선 조회)
function getArpTable() {
  return new Promise((resolve) => {
    if (fs.existsSync('/proc/net/arp')) {
      try {
        const content = fs.readFileSync('/proc/net/arp', 'utf-8');
        const lines = content.split('\n').slice(1);
        const arpMap = new Map();

        lines.forEach(line => {
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 4) {
            const ip = parts[0];
            const flags = parts[2];
            const mac = parts[3];

            if (flags !== '0x0' && mac && mac !== '00:00:00:00:00:00') {
              const formattedMac = mac.split(':').map(hex => hex.padStart(2, '0')).join(':').toLowerCase();
              arpMap.set(formattedMac, ip);
            }
          }
        });
        return resolve(arpMap);
      } catch (e) {
        logger.error('[ARP Read Error]', e.message);
      }
    }

    exec('arp -a', (err, stdout) => {
      if (err || !stdout) return resolve(new Map());

      const arpMap = new Map();
      const lines = stdout.split('\n');
      const ipMacRegex = /((?:\d{1,3}\.){3}\d{1,3})\s+([0-9a-fa-f]{2}[:-][0-9a-fa-f]{2}[:-][0-9a-fa-f]{2}[:-][0-9a-fa-f]{2}[:-][0-9a-fa-f]{2}[:-][0-9a-fa-f]{2})/i;

      lines.forEach(line => {
        const match = line.match(ipMacRegex);
        if (match) {
          const ip = match[1];
          const mac = match[2].replace(/-/g, ':').toLowerCase();
          arpMap.set(mac, ip);
        }
      });
      resolve(arpMap);
    });
  });
}

// 서브넷 Ping 스캔 (서브넷 자동 감지 지원)
function refreshNetworkArp(subnetPrefix = null) {
  return new Promise((resolve) => {
    const targetPrefix = subnetPrefix || detectSubnetPrefix('192.168.1');
    logger.debug(`ARP 갱신 대상 서브넷: ${targetPrefix}.0/24`);

    const cmd = `command -v fping >/dev/null 2>&1 && fping -g ${targetPrefix}.0/24 -a -q -t 50 || seq 1 254 | xargs -I{} -P 50 ping -c 1 -W 1 ${targetPrefix}.{} >/dev/null 2>&1`;

    exec(cmd, () => {
      setTimeout(resolve, 1000);
    });
  });
}

// Single IP Ping
function pingHost(ip) {
  return new Promise((resolve) => {
    const pingCmd = process.platform === 'win32'
      ? `ping -n 1 -w 1000 ${ip}`
      : `ping -c 1 -W 1 ${ip}`;

    exec(pingCmd, (error) => resolve(!error));
  });
}

let isNetworkCheckRunning = false;

// 네트워크 스캔 및 상태 점검 메인 함수
async function checkNetworkStatus() {
  if (isNetworkCheckRunning) return;
  isNetworkCheckRunning = true;
  logger.debug("=== 네트워크 MAC 스캔 및 상태 점검 시작 ===");

  try {
    checkDailyRefill();

    const store = db.read();
    const webhookUrl = store.admin_config ? store.admin_config.discord_webhook_url : '';
    const detectedSubnet = detectSubnetPrefix('192.168.1');

    logger.debug(`서브넷 Ping 스캔 진행 중 (${detectedSubnet}.1~254)...`);
    await refreshNetworkArp(detectedSubnet);

    const arpMap = await getArpTable();
    logger.debug(`ARP 테이블 수집 완료 (감지된 장비 수: ${arpMap.size}개)`);

    for (const pc of store.pcs) {
      const targetMac = pc.mac.trim().toLowerCase();
      const detectedIp = arpMap.get(targetMac);
      let isOnline = false;
      let currentIp = pc.ip;

      logger.debug(`대상 PC: ${pc.name} (MAC: ${targetMac} | 기존 IP: ${pc.ip})`);

      if (detectedIp) {
        if (pc.ip !== detectedIp) {
          logger.info(`[DHCP IP 변동 감지] ${pc.name} (${targetMac}): ${pc.ip} -> ${detectedIp}`);
          pc.ip = detectedIp;
          addLog(pc, 'PING', `MAC 추적 IP 자동 변경 (${detectedIp})`);
        }
        currentIp = detectedIp;
        isOnline = await pingHost(currentIp);
        logger.debug(`Ping (${currentIp}) 결과: ${isOnline ? 'ONLINE' : 'OFFLINE'}`);
      } else {
        logger.debug(`MAC(${targetMac}) 네트워크 미감지 (OFFLINE)`);
        isOnline = false;
      }

      const tickNowMs = Date.now();
      const kstNow = getKSTISOString(tickNowMs);
      const nightAccelerationEnabled = store.admin_config?.night_acceleration_enabled !== false;
      const deductMultiplier = getDeductionMultiplier(tickNowMs, nightAccelerationEnabled);
      const baseDeduct = getDeductionSeconds(BASE_DEDUCT_SECONDS, tickNowMs, nightAccelerationEnabled);

      if (isOnline) {
        let deduct = baseDeduct;
        let actuallyDeducted = 0;

        if (pc.remaining_seconds > 0) {
          if (pc.remaining_seconds >= deduct) {
            pc.remaining_seconds -= deduct;
            actuallyDeducted += deduct;
            deduct = 0;
          } else {
            actuallyDeducted += pc.remaining_seconds;
            deduct -= pc.remaining_seconds;
            pc.remaining_seconds = 0;
          }
        }

        if (deduct > 0 && pc.bonus_seconds > 0) {
          const prevBonus = pc.bonus_seconds;
          pc.bonus_seconds = Math.max(0, pc.bonus_seconds - deduct);
          actuallyDeducted += (prevBonus - pc.bonus_seconds);
        }

        if (actuallyDeducted > 0) {
          pc.deducted_today = true;
          logger.debug(`[시간 차감] ${pc.name}: ${actuallyDeducted}초 차감 (${deductMultiplier}x)`);
        }

        const totalRemaining = pc.remaining_seconds + (pc.bonus_seconds || 0);

        if (pc.is_online === 0) {
          pc.is_online = 1;
          pc.last_seen = kstNow;
          pc.last_booted_at = kstNow;
          logger.info(`[상태 변경] ${pc.name} 온라인 감지 (${currentIp})`);
          addLog(pc, 'PING', `온라인 감지 (${currentIp})`);
        } else {
          pc.is_online = 1;
          pc.last_seen = kstNow;
        }

        const sshOk = await checkSshPort(currentIp);
        if (!sshOk) {
          if (!pc.ssh_failed) {
            pc.ssh_failed = true;
            logger.warn(`[SSH 실패] ${pc.name} (${currentIp}) 22번 포트 응답 없음`);
            addLog(pc, 'PING', `Ping은 도달하나 SSH(22) 접속 실패`);
            sendDiscordWebhook(webhookUrl, pc.name, currentIp, `Ping 응답은 정상이지만 SSH(Port 22) 응답이 없습니다.`);
          }
        } else {
          pc.ssh_failed = false;
        }

        if (totalRemaining === 0) {
          logger.info(`[시간 소진] ${pc.name} 원격 종료 명령 전송`);
          addLog(pc, 'SHUTDOWN', `시간 소진으로 인한 원격 종료`);
          shutdownPCviaSSH(currentIp, pc.ssh_user, pc.ssh_password, pc);
        }
      } else {
        if (pc.is_online === 1) {
          logger.info(`[상태 변경] ${pc.name} 오프라인 전환`);
          addLog(pc, 'PING', `오프라인 전환`);
        }
        pc.is_online = 0;
        pc.ssh_failed = false;
      }
    }

    db.write(store);

  } catch (dbErr) {
    logger.error("[Timer Error] DB 작업 에러:", dbErr.message);
  } finally {
    isNetworkCheckRunning = false;
  }
}

if (require.main === module) {
  // 1. 서버 시작 시 즉시 1회 실행
  checkNetworkStatus();

  // 2. 이후 30초마다 주기적 실행
  setInterval(checkNetworkStatus, 30000);
}

// Admin API - 목록 조회
app.get('/api/pcs', checkAuth, (req, res) => {
  const store = db.read();
  const nowMs = Date.now();
  const nightAccelerationEnabled = store.admin_config?.night_acceleration_enabled !== false;

  const rows = store.pcs.map(pc => {
    const summary = getEffectiveTimeSummary(pc, nowMs, nightAccelerationEnabled);
    return {
      id: pc.id,
      name: pc.name,
      ip: pc.ip,
      mac: pc.mac,
      ssh_user: pc.ssh_user,
      remaining_seconds: pc.remaining_seconds,
      bonus_seconds: pc.bonus_seconds || 0,
      effective_remaining_seconds: summary.effective_remaining_seconds,
      effective_base_seconds: summary.effective_base_seconds,
      effective_bonus_seconds: summary.effective_bonus_seconds,
      deduction_multiplier: summary.deduction_multiplier,
      is_online: pc.is_online,
      ssh_failed: pc.ssh_failed || false,
      last_booted_at: pc.last_booted_at
    };
  });
  res.json(rows || []);
});

// Admin API
app.post('/api/admin/login', (req, res) => {
  const { password } = req.body;
  const store = db.read();
  if (store.admin_config && store.admin_config.admin_password === password) {
    req.session.authenticated = true;
    res.json({ success: true });
  } else {
    res.status(400).json({ success: false, message: '비밀번호가 올바르지 않습니다.' });
  }
});

app.post('/api/admin/change-password', checkAuth, (req, res) => {
  const { currentPassword, newPassword } = req.body;
  const store = db.read();
  if (store.admin_config && store.admin_config.admin_password === currentPassword) {
    store.admin_config.admin_password = newPassword;
    db.write(store);
    res.json({ success: true });
  } else {
    res.status(400).json({ message: '현재 비밀번호 불일치' });
  }
});

// 웹훅 설정 가져오기 및 저장 API
app.get('/api/admin/webhook', checkAuth, (req, res) => {
  const store = db.read();
  res.json({ discord_webhook_url: store.admin_config?.discord_webhook_url || '' });
});

app.post('/api/admin/webhook', checkAuth, (req, res) => {
  const { discord_webhook_url } = req.body;
  const store = db.read();
  if (!store.admin_config) store.admin_config = {};
  store.admin_config.discord_webhook_url = discord_webhook_url || '';
  db.write(store);
  res.json({ success: true });
});

// 관리자 기능 설정 조회 및 저장 API
app.get('/api/admin/settings', checkAuth, (req, res) => {
  const store = db.read();
  const enabled = store.admin_config?.night_acceleration_enabled !== false;
  res.json({
    night_acceleration_enabled: enabled,
    current_multiplier: Number(getDeductionMultiplier(Date.now(), enabled).toFixed(2))
  });
});

app.post('/api/admin/settings', checkAuth, (req, res) => {
  const { night_acceleration_enabled } = req.body;
  if (typeof night_acceleration_enabled !== 'boolean') {
    return res.status(400).json({ success: false, message: '올바른 설정 값이 아닙니다.' });
  }

  const store = db.read();
  if (!store.admin_config) store.admin_config = {};
  store.admin_config.night_acceleration_enabled = night_acceleration_enabled;
  db.write(store);
  logger.info(`[설정 변경] 심야 가속 차감 ${night_acceleration_enabled ? '활성화' : '비활성화'}`);
  res.json({
    success: true,
    night_acceleration_enabled,
    current_multiplier: Number(getDeductionMultiplier(Date.now(), night_acceleration_enabled).toFixed(2))
  });
});

// LAN ARP 탐색
app.get('/api/lan/devices', checkAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  if (fs.existsSync('/proc/net/arp')) {
    try {
      const content = fs.readFileSync('/proc/net/arp', 'utf-8');
      const lines = content.split('\n').slice(1);
      const devices = [];
      lines.forEach(line => {
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 4) {
          const ip = parts[0];
          const flags = parts[2];
          const mac = parts[3];
          if (flags !== '0x0' && mac && mac !== '00:00:00:00:00:00') {
            const formattedMac = mac.split(':').map(hex => hex.padStart(2, '0')).join(':').toLowerCase();
            if (!devices.some(d => d.mac === formattedMac) && !ip.startsWith('127.')) {
              devices.push({ ip, mac: formattedMac });
            }
          }
        }
      });
      return res.json(devices);
    } catch (e) {
      console.error('[ARP Read Error]', e);
    }
  }

  exec('arp -a', (err, stdout) => {
    if (err) return res.json([]);
    const devices = [];
    const ipMacRegex = /((?:\d{1,3}\.){3}\d{1,3})\s+([0-9a-fa-f]{2}[:-][0-9a-fa-f]{2}[:-][0-9a-fa-f]{2}[:-][0-9a-fa-f]{2}[:-][0-9a-fa-f]{2}[:-][0-9a-fa-f]{2})/i;
    stdout.split('\n').forEach(line => {
      const match = line.match(ipMacRegex);
      if (match) {
        const ip = match[1];
        const mac = match[2].replace(/-/g, ':').toLowerCase();
        if (!devices.some(d => d.mac === mac)) {
          devices.push({ ip, mac });
        }
      }
    });
    res.json(devices);
  });
});

app.post('/api/pcs', checkAuth, (req, res) => {
  const { name, ip, mac, ssh_user, ssh_password } = req.body;
  const cleanMac = mac ? mac.trim().toLowerCase() : '';
  const cleanIp = ip ? ip.trim() : '';

  try {
    const store = db.read();
    if (store.pcs.some(p => p.mac.toLowerCase() === cleanMac)) {
      return res.status(400).json({ error: '이미 등록된 MAC 주소입니다.' });
    }

    const newId = store.pcs.length > 0 ? Math.max(...store.pcs.map(p => p.id)) + 1 : 1;
    const defaultSchedules = [];
    for (let i = 0; i < 7; i++) {
      defaultSchedules.push({ day_of_week: i, default_minutes: 60 });
    }

    const newPc = {
      id: newId,
      name: name.trim(),
      ip: cleanIp,
      mac: cleanMac,
      ssh_user: ssh_user || 'administrator',
      ssh_password: ssh_password || '',
      remaining_seconds: 0,
      bonus_seconds: 0,
      deducted_today: false,
      is_online: 0,
      ssh_failed: false,
      last_seen: null,
      last_booted_at: null,
      schedules: defaultSchedules,
      logs: []
    };

    store.pcs.push(newPc);
    db.write(store);

    res.json({ success: true, pcId: newId });
  } catch (err) {
    res.status(400).json({ error: 'PC 등록 실패' });
  }
});

app.get('/api/pcs/:id', checkAuth, (req, res) => {
  const pcId = parseInt(req.params.id);
  const store = db.read();
  const pc = store.pcs.find(p => p.id === pcId);

  if (!pc) return res.status(404).json({ error: 'PC를 찾을 수 없습니다.' });

  const nightAccelerationEnabled = store.admin_config?.night_acceleration_enabled !== false;
  const summary = getEffectiveTimeSummary(pc, Date.now(), nightAccelerationEnabled);
  const { schedules, logs, ...pcData } = pc;

  res.json({
    pc: {
      ...pcData,
      effective_remaining_seconds: summary.effective_remaining_seconds,
      effective_base_seconds: summary.effective_base_seconds,
      effective_bonus_seconds: summary.effective_bonus_seconds,
      deduction_multiplier: summary.deduction_multiplier
    },
    schedules: schedules || [],
    logs: logs || []
  });
});

app.post('/api/pcs/:id/adjust-time', checkAuth, (req, res) => {
  const pcId = parseInt(req.params.id);
  const { minutes } = req.body;
  const addSeconds = minutes * 60;

  const store = db.read();
  const pc = store.pcs.find(p => p.id === pcId);
  if (pc) {
    pc.remaining_seconds = Math.max(0, pc.remaining_seconds + addSeconds);
    const actionStr = minutes >= 0 ? `+${minutes}분 추가` : `${minutes}분 차감`;
    addLog(pc, 'TIME_CHANGE', `기본 시간 ${actionStr}`);
    db.write(store);
  }
  res.json({ success: true });
});

app.post('/api/pcs/:id/adjust-bonus-time', checkAuth, (req, res) => {
  const pcId = parseInt(req.params.id);
  const { minutes } = req.body;
  const addSeconds = minutes * 60;

  const store = db.read();
  const pc = store.pcs.find(p => p.id === pcId);
  if (pc) {
    if (!pc.bonus_seconds) pc.bonus_seconds = 0;
    pc.bonus_seconds = Math.max(0, pc.bonus_seconds + addSeconds);
    const actionStr = minutes >= 0 ? `+${minutes}분 추가` : `${minutes}분 차감`;
    addLog(pc, 'TIME_CHANGE', `보너스 시간 ${actionStr}`);
    db.write(store);
  }
  res.json({ success: true });
});

app.post('/api/pcs/:id/update-schedule', checkAuth, (req, res) => {
  const pcId = parseInt(req.params.id);
  let { day_of_week, default_minutes } = req.body;
  const cappedMinutes = Math.min(1440, Math.max(0, parseInt(default_minutes) || 0));

  const store = db.read();
  const pc = store.pcs.find(p => p.id === pcId);

  if (pc) {
    if (day_of_week === 'bulk') {
      pc.schedules.forEach(s => s.default_minutes = cappedMinutes);
      addLog(pc, 'TIME_CHANGE', `전체 요일 기본 시간 ${cappedMinutes}분 일괄 설정`);
    } else {
      const targetDay = parseInt(day_of_week);
      const schedule = pc.schedules.find(s => s.day_of_week === targetDay);
      if (schedule) schedule.default_minutes = cappedMinutes;
      const days = ['일', '월', '화', '수', '목', '금', '토'];
      addLog(pc, 'TIME_CHANGE', `${days[targetDay]}요일 기본 시간 ${cappedMinutes}분 설정`);
    }
    db.write(store);
  }
  res.json({ success: true, default_minutes: cappedMinutes });
});

app.post('/api/pcs/:id/shutdown-now', checkAuth, (req, res) => {
  const pcId = parseInt(req.params.id);
  const store = db.read();
  const pc = store.pcs.find(p => p.id === pcId);

  if (!pc) return res.status(404).json({ error: 'PC 없음' });
  shutdownPCviaSSH(pc.ip, pc.ssh_user, pc.ssh_password, pc);
  addLog(pc, 'SHUTDOWN', `관리자 즉시 종료 명령 전송`);
  db.write(store);
  res.json({ success: true, message: '종료 명령을 전송했습니다.' });
});

app.delete('/api/pcs/:id', checkAuth, (req, res) => {
  const pcId = parseInt(req.params.id);
  const store = db.read();
  store.pcs = store.pcs.filter(p => p.id !== pcId);
  db.write(store);
  res.json({ success: true });
});

app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on port ${PORT}`);
  });
}

module.exports = {
  app,
  checkDailyRefill,
  getRefillCycleDateString,
  getRefillDayOfWeek,
  getDeductionMultiplier,
  getDeductionSeconds,
  getEffectiveRemainingSeconds,
  getEffectiveTimeSummary
};