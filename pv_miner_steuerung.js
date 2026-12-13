// PV-Miner-Steuerung (Shelly Pro 1PM + Fronius Symo + Braiins OS+)
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 LeiDom Nutzung auf eigene Gefahr, ohne Gewaehr
// pv_miner_steuerung.js - KOMPAKTE VARIANTE (inkl. Boot-Schutz, Pause-Fehler-Alarm & ramFree)
let CONFIG = {
  FRONIUS_IP: "192.168.0.69",
  MINER_IP: "192.168.1.50",
  MINER_USER: "root",
  MINER_PASS: "DEIN_PASSWORT",
  START_SURPLUS_W: 1700,
  STOP_SURPLUS_W: 1450,
  MIN_GRID_BUFFER_W: 200,
  MIN_MINER_W: 1200,
  MAX_MINER_W: 3000,
  TARGET_GRID_BUFFER_W: 500,
  POWER_STEP_W: 100,
  SCALE_UP_DEADBAND_W: 200,
  SCALE_DOWN_DEADBAND_W: 100,
  SCALE_UP_DEBOUNCE: 3,
  SCALE_DOWN_DEBOUNCE: 2,
  SCALE_UP_INTERVAL_SEC: 90,
  SCALE_DOWN_INTERVAL_SEC: 20,
  SCALE_SETTLE_SEC: 40,
  SURPLUS_MIN_WINDOW: 3,
  MAX_TARGET_WRITES_PER_HOUR: 20,
  POWER_TARGET_SAVE_ACTION: null,
  TARGET_RESET_MAX_ATTEMPTS: 2,
  SHELLY_THROTTLE_TEMP_C: 75,
  SHELLY_STOP_TEMP_C: 82,
  SHELLY_RESUME_TEMP_C: 68,
  POLL_INTERVAL_MS: 10000,
  DEBOUNCE_COUNT: 3,
  COOLDOWN_SEC: 60,
  MIN_ON_SEC: 180,
  MIN_OFF_SEC: 180,
  MAX_SAFE_CUTOFF_W: 250,
  MAX_SAFETY_RETRIES: 5,
  MAX_PAUSE_FAILS: 6,
  FORCE_CUT_AFTER_ALARM: false,
  MAX_FRONIUS_ERRORS: 6,
  TOKEN_MAX_AGE_SEC: 2400,
  ENFORCE_INITIAL_STATE_OFF: true,
  MANUAL_ON_OVERRIDE: false
};
let state = "OFF";
let startCounter = 0;
let stopCounter = 0;
let scaleUpCounter = 0;
let scaleDownCounter = 0;
let froniusErrCount = 0;
let lastSwitchTs = 0;
let lastScaleTs = 0;
let cooldownStartTs = 0;
let lowPowerSinceTs = 0;
let currentTarget = 0;
let pauseConfirmed = false;
let targetResetDone = false;
let resetAttempts = 0;
let safetyStopCount = 0;
let pauseFailCount = 0;
let safetyAlarm = false;
let froniusBusy = false;
let minerApiBusy = false;
let switchBusy = false;
let authToken = null;
let authTokenTs = 0;
let surplusHist = [];
let surplusHistIdx = 0;
let surplusHistCount = 0;
for (let hi = 0; hi < CONFIG.SURPLUS_MIN_WINDOW; hi++) {
  surplusHist.push(0);
}
let writeWindowStartTs = 0;
let writeWindowCount = 0;
let writeLimitNotified = false;
let telemetry = {
  pvW: 0,
  gridExportW: 0,
  minerW: 0,
  surplusW: 0,
  shellyTempC: null,
  lastPollSec: 0,
  lastEvent: "Gestartet"
};
function nowSec() {
  let sys = Shelly.getComponentStatus("sys");
  if (sys && typeof sys.uptime === "number") {
    return sys.uptime;
  }
  return Math.floor(Date.now() / 1000);
}
function clearAuthToken() {
  authToken = null;
  authTokenTs = 0;
}
function getSwitchStatus() {
  let st = Shelly.getComponentStatus("switch:0");
  if (!st) return { output: false, apower: 0, tempC: null, errors: [] };
  let tC = (st.temperature && typeof st.temperature.tC === "number") ? st.temperature.tC : null;
  return {
    output: st.output === true,
    apower: typeof st.apower === "number" ? st.apower : 0,
    tempC: tC,
    errors: st.errors ? st.errors : []
  };
}
function setRelay(on, callback) {
  if (switchBusy) {
    if (callback) callback(false);
    return;
  }
  switchBusy = true;
  Shelly.call("Switch.Set", { id: 0, on: on }, function (res, err, msg) {
    switchBusy = false;
    if (err !== 0) {
      print("FEHLER Switch.Set(" + on + "): " + err + " " + (msg || ""));
      if (callback) callback(false);
    } else {
      if (callback) callback(true);
    }
  });
}
function resetSurplusHist() {
  surplusHistIdx = 0;
  surplusHistCount = 0;
}
function pushSurplus(v) {
  surplusHist[surplusHistIdx] = v;
  surplusHistIdx = (surplusHistIdx + 1) % CONFIG.SURPLUS_MIN_WINDOW;
  if (surplusHistCount < CONFIG.SURPLUS_MIN_WINDOW) {
    surplusHistCount = surplusHistCount + 1;
  }
}
function minRecentSurplus() {
  let m = surplusHist[0];
  for (let i = 1; i < surplusHistCount; i++) {
    if (surplusHist[i] < m) m = surplusHist[i];
  }
  return m;
}
function writeBudgetTick(now) {
  if ((now - writeWindowStartTs) >= 3600) {
    writeWindowStartTs = now;
    writeWindowCount = 0;
    writeLimitNotified = false;
  }
}
function scaleUpAllowed(now) {
  writeBudgetTick(now);
  return CONFIG.MAX_TARGET_WRITES_PER_HOUR <= 0 || writeWindowCount < CONFIG.MAX_TARGET_WRITES_PER_HOUR;
}
function braiinsLogin(callback) {
  let loginUrl = "http://" + CONFIG.MINER_IP + "/api/v1/auth/login";
  let loginBody = JSON.stringify({
    username: CONFIG.MINER_USER,
    password: CONFIG.MINER_PASS
  });
  Shelly.call(
    "HTTP.Request",
    {
      method: "POST",
      url: loginUrl,
      headers: { "Content-Type": "application/json" },
      body: loginBody,
      timeout: 5
    },
    function (res, err) {
      if (err !== 0 || !res || res.code < 200 || res.code >= 300) {
        print("Braiins Login fehlgeschlagen (Code: " + (res ? res.code : err) + ")");
        clearAuthToken();
        callback(false);
        return;
      }
      let token = null;
      if (res.headers) {
        token = res.headers["authorization"] || res.headers["Authorization"] || null;
      }
      if (!token && res.body) {
        try {
          let parsed = JSON.parse(res.body);
          if (parsed && parsed.token) {
            token = parsed.token;
          }
        } catch (e) {
          print("Braiins Login JSON-Fehler");
        }
      }
      if (!token) {
        print("Kein Token von Braiins OS+ erhalten (weder Header noch Body)");
        clearAuthToken();
        callback(false);
        return;
      }
      authToken = token;
      authTokenTs = nowSec();
      callback(true);
    }
  );
}
function executeBraiinsHttp(method, path, bodyObj, allowRetry, callback) {
  let tokenAge = nowSec() - authTokenTs;
  if (!authToken || tokenAge >= CONFIG.TOKEN_MAX_AGE_SEC) {
    braiinsLogin(function (loggedIn) {
      if (!loggedIn) {
        minerApiBusy = false;
        if (callback) callback(false, 0);
        return;
      }
      executeBraiinsHttp(method, path, bodyObj, false, callback);
    });
    return;
  }
  let reqHeaders = { Authorization: authToken };
  let reqBody = "";
  if (bodyObj !== null) {
    reqHeaders["Content-Type"] = "application/json";
    reqBody = JSON.stringify(bodyObj);
  }
  Shelly.call(
    "HTTP.Request",
    {
      method: method,
      url: "http://" + CONFIG.MINER_IP + path,
      headers: reqHeaders,
      body: reqBody,
      timeout: 5
    },
    function (res, err) {
      if (err === 0 && res && (res.code === 401 || res.code === 403) && allowRetry) {
        print("Braiins Token abgelaufen -> erneuter Login...");
        clearAuthToken();
        executeBraiinsHttp(method, path, bodyObj, false, callback);
        return;
      }
      minerApiBusy = false;
      if (err === 0 && res && res.code >= 200 && res.code < 300) {
        if (callback) callback(true, res.code);
      } else {
        let errInfo = res ? ("Code " + res.code + " " + (res.body || "")) : ("Err " + err);
        print("Braiins API Fehler [" + method + " " + path + "]: " + errInfo);
        if (callback) callback(false, res ? res.code : err);
      }
    }
  );
}
function braiinsApiCall(method, path, bodyObj, callback) {
  if (minerApiBusy) {
    if (callback) callback(false, 0);
    return;
  }
  minerApiBusy = true;
  executeBraiinsHttp(method, path, bodyObj, true, callback);
}
function sendBraiinsCommand(action, callback) {
  braiinsApiCall("PUT", "/api/v1/actions/" + action, {}, function (ok) {
    if (ok) {
      print("Braiins OS+ Befehl '" + action + "' erfolgreich.");
    }
    if (callback) callback(ok);
  });
}
function setBraiinsPowerTarget(watt, callback) {
  let body = { watt: watt };
  if (CONFIG.POWER_TARGET_SAVE_ACTION !== null) {
    body.save_action = CONFIG.POWER_TARGET_SAVE_ACTION;
  }
  braiinsApiCall("PUT", "/api/v1/performance/power-target", body, function (ok, code) {
    if (ok) {
      writeBudgetTick(nowSec());
      writeWindowCount = writeWindowCount + 1;
    }
    if (callback) callback(ok, code);
  });
}
function calcDesiredTarget(totalSurplus, shellyTempC) {
  if (shellyTempC !== null && shellyTempC >= CONFIG.SHELLY_THROTTLE_TEMP_C) {
    return CONFIG.MIN_MINER_W;
  }
  let raw = totalSurplus - CONFIG.TARGET_GRID_BUFFER_W;
  let stepped = Math.floor(raw / CONFIG.POWER_STEP_W) * CONFIG.POWER_STEP_W;
  if (stepped < CONFIG.MIN_MINER_W) return CONFIG.MIN_MINER_W;
  if (stepped > CONFIG.MAX_MINER_W) return CONFIG.MAX_MINER_W;
  return stepped;
}
function applyPowerTarget(targetW, reason) {
  setBraiinsPowerTarget(targetW, function (ok) {
    if (state !== "RUNNING") return;
    if (ok) {
      currentTarget = targetW;
      lastScaleTs = nowSec();
      scaleUpCounter = 0;
      scaleDownCounter = 0;
      resetSurplusHist();
      telemetry.lastEvent = reason + " -> " + targetW + " W";
      print("Leistung angepasst (" + reason + "): " + targetW + " W");
    }
  });
}
function resetControlState() {
  pauseConfirmed = false;
  targetResetDone = false;
  resetAttempts = 0;
  safetyStopCount = 0;
  pauseFailCount = 0;
  safetyAlarm = false;
  lowPowerSinceTs = 0;
  currentTarget = 0;
  startCounter = 0;
  stopCounter = 0;
  scaleUpCounter = 0;
  scaleDownCounter = 0;
  resetSurplusHist();
}
function leaveCooldown(eventMsg) {
  state = "RUNNING";
  pauseConfirmed = false;
  lowPowerSinceTs = 0;
  targetResetDone = false;
  resetAttempts = 0;
  safetyStopCount = 0;
  pauseFailCount = 0;
  safetyAlarm = false;
  lastScaleTs = nowSec();
  startCounter = 0;
  stopCounter = 0;
  resetSurplusHist();
  telemetry.lastEvent = eventMsg;
}
function resetTargetAfterPause() {
  if (targetResetDone || resetAttempts >= CONFIG.TARGET_RESET_MAX_ATTEMPTS) return;
  if (minerApiBusy) return;
  resetAttempts = resetAttempts + 1;
  setBraiinsPowerTarget(CONFIG.MIN_MINER_W, function (ok) {
    if (state !== "COOLDOWN") return;
    if (ok) {
      currentTarget = CONFIG.MIN_MINER_W;
      targetResetDone = true;
      print("Power-Target fuer naechsten Start auf " + CONFIG.MIN_MINER_W + " W gesetzt (Miner pausiert).");
    } else {
      print("WARNUNG: Power-Target-Reset fehlgeschlagen (Versuch " + resetAttempts + "/" + CONFIG.TARGET_RESET_MAX_ATTEMPTS + ").");
    }
  });
}
function sendPause(isRetry) {
  if (minerApiBusy) return;
  sendBraiinsCommand("pause", function (ok) {
    if (state !== "COOLDOWN") return;
    if (ok) {
      pauseConfirmed = true;
      pauseFailCount = 0;
      if (safetyStopCount < CONFIG.MAX_SAFETY_RETRIES) {
        safetyAlarm = false;
      }
      cooldownStartTs = nowSec();
      telemetry.lastEvent = "Pausiert (Abkuehlung)";
      print(
        (isRetry ? "Pause im Wiederholungsversuch bestaetigt" : "Hashing pausiert") +
        " -> " + CONFIG.COOLDOWN_SEC + " s Abkuehlphase gestartet."
      );
      resetTargetAfterPause();
    } else {
      pauseFailCount = pauseFailCount + 1;
      print("WARNUNG: Pause fehlgeschlagen #" + pauseFailCount + " - erneuter Versuch im naechsten Zyklus (kein harter Cut!).");
      if (pauseFailCount >= CONFIG.MAX_PAUSE_FAILS) {
        let sw = getSwitchStatus();
        if (sw.apower > CONFIG.MAX_SAFE_CUTOFF_W) {
          let w = Math.round(sw.apower);
          if (!safetyAlarm) {
            safetyAlarm = true;
            print("ALARM: Braiins-Pause " + pauseFailCount + "x fehlgeschlagen bei " + w + " W!");
          }
          telemetry.lastEvent = "ALARM: Pause fehlgeschlagen (" + w + " W)";
          if (CONFIG.FORCE_CUT_AFTER_ALARM) {
            shutOffRelay(
              "ALARM: erzwinge Relais AUS bei " + w + " W (FORCE_CUT_AFTER_ALARM).",
              "Erzwungen AUS (Alarm)"
            );
          }
        }
      }
    }
  });
}
function shutOffRelay(logMsg, eventMsg) {
  print(logMsg);
  setRelay(false, function (ok) {
    if (ok) {
      resetControlState();
      state = "OFF";
      lastSwitchTs = nowSec();
      telemetry.lastEvent = eventMsg;
      clearAuthToken();
    }
  });
}
function syncSwitchState(sw, now) {
  if (!sw.output && state !== "OFF") {
    let reason = sw.errors.length > 0
      ? "Schutzabschaltung: " + JSON.stringify(sw.errors)
      : "manuell/extern ausgeschaltet";
    print("Relais ist AUS (" + reason + ") -> Zustand OFF, Sperrzeit gestartet.");
    telemetry.lastEvent = "Relais AUS (" + reason + ")";
    resetControlState();
    state = "OFF";
    lastSwitchTs = now;
    clearAuthToken();
    return true;
  }
  if (sw.output && state === "OFF" && !CONFIG.MANUAL_ON_OVERRIDE) {
    print("Relais manuell eingeschaltet -> uebernehme Steuerung (RUNNING).");
    telemetry.lastEvent = "Manuell EIN uebernommen";
    resetControlState();
    state = "RUNNING";
    lastSwitchTs = now;
    lastScaleTs = now;
    return true;
  }
  return false;
}
function enterCooldown(reason) {
  print("Starte sanftes Abschalten (" + reason + ")...");
  telemetry.lastEvent = "Cooldown: " + reason;
  state = "COOLDOWN";
  stopCounter = 0;
  startCounter = 0;
  scaleUpCounter = 0;
  scaleDownCounter = 0;
  pauseConfirmed = false;
  targetResetDone = (currentTarget === CONFIG.MIN_MINER_W);
  resetAttempts = 0;
  safetyStopCount = 0;
  pauseFailCount = 0;
  safetyAlarm = false;
  lowPowerSinceTs = 0;
  cooldownStartTs = nowSec();
  sendPause(false);
}
function handleSafetyStop(sw) {
  safetyStopCount = safetyStopCount + 1;
  let w = Math.round(sw.apower);
  print(
    "SICHERHEITSSTOPP #" + safetyStopCount + ": Miner zieht noch " + w +
    " W (> " + CONFIG.MAX_SAFE_CUTOFF_W + " W). Relais bleibt AN, sende erneut Pause."
  );
  telemetry.lastEvent = "Sicherheitsstopp #" + safetyStopCount + " (" + w + " W)";
  if (safetyStopCount >= CONFIG.MAX_SAFETY_RETRIES) {
    if (!safetyAlarm) {
      safetyAlarm = true;
      print("ALARM: Miner laesst sich nach " + safetyStopCount + " Pause-Versuchen nicht unter " + CONFIG.MAX_SAFE_CUTOFF_W + " W bringen!");
    }
    telemetry.lastEvent = "ALARM: Miner zieht nach Pause noch " + w + " W";
    if (CONFIG.FORCE_CUT_AFTER_ALARM) {
      shutOffRelay(
        "ALARM: erzwinge Relais AUS bei " + w + " W (FORCE_CUT_AFTER_ALARM).",
        "Erzwungen AUS (Alarm)"
      );
      return;
    }
  }
  pauseConfirmed = false;
}
function tickCooldown(sw, now) {
  if (!sw.output) {
    syncSwitchState(sw, now);
    return;
  }
  if (sw.apower <= CONFIG.MAX_SAFE_CUTOFF_W) {
    if (lowPowerSinceTs === 0) {
      lowPowerSinceTs = now;
    }
  } else {
    lowPowerSinceTs = 0;
  }
  if (!pauseConfirmed) {
    if (lowPowerSinceTs > 0 && (now - lowPowerSinceTs) >= CONFIG.COOLDOWN_SEC) {
      shutOffRelay(
        "Fallback: Miner seit " + CONFIG.COOLDOWN_SEC + " s unter " + CONFIG.MAX_SAFE_CUTOFF_W +
        " W (" + Math.round(sw.apower) + " W) ohne API-Bestaetigung -> schalte Relais sicher AUS.",
        "Fallback-Aus (Niedriglast)"
      );
      return;
    }
    sendPause(true);
    return;
  }
  resetTargetAfterPause();
  if ((now - cooldownStartTs) >= CONFIG.COOLDOWN_SEC) {
    if (sw.apower <= CONFIG.MAX_SAFE_CUTOFF_W) {
      shutOffRelay(
        "Abkuehlphase fertig (" + Math.round(sw.apower) + " W) -> schalte Relais AUS.",
        "Sanft abgeschaltet"
      );
    } else {
      handleSafetyStop(sw);
    }
  }
}
function handleFroniusError(reason) {
  let sw = getSwitchStatus();
  let now = nowSec();
  telemetry.shellyTempC = sw.tempC !== null ? Math.round(sw.tempC * 10) / 10 : null;
  telemetry.minerW = Math.round(sw.apower);
  froniusErrCount = froniusErrCount + 1;
  telemetry.lastEvent = "Fronius-Fehler #" + froniusErrCount + ": " + reason;
  print("Fronius-Fehler #" + froniusErrCount + " (" + reason + ")");
  if (syncSwitchState(sw, now)) return;
  if (state === "RUNNING") {
    if (sw.tempC !== null && sw.tempC >= CONFIG.SHELLY_STOP_TEMP_C) {
      enterCooldown("Shelly Uebertemperatur bei Fronius-Fehler (" + Math.round(sw.tempC) + " C)");
      return;
    }
    if ((now - lastSwitchTs) < CONFIG.MIN_ON_SEC) return;
    if (froniusErrCount >= CONFIG.MAX_FRONIUS_ERRORS) {
      enterCooldown("Fronius-Fehler: " + reason);
    }
  } else if (state === "COOLDOWN") {
    tickCooldown(sw, now);
  }
}
function processMeasurement(pGrid, pPv) {
  let sw = getSwitchStatus();
  let minerPower = sw.apower;
  let now = nowSec();
  let gridExport = -pGrid;
  let totalSurplus = gridExport + minerPower;
  let targetInfo = currentTarget > 0 ? (currentTarget + " W") : "auto";
  let tempInfo = sw.tempC !== null ? (" | Shelly: " + Math.round(sw.tempC) + "C") : "";
  telemetry.pvW = Math.round(pPv);
  telemetry.gridExportW = Math.round(gridExport);
  telemetry.minerW = Math.round(minerPower);
  telemetry.surplusW = Math.round(totalSurplus);
  telemetry.shellyTempC = sw.tempC !== null ? Math.round(sw.tempC * 10) / 10 : null;
  telemetry.lastPollSec = now;
  print(
    "[" + state + " | Ziel: " + targetInfo + "] PV: " + telemetry.pvW +
    " W | Export: " + telemetry.gridExportW +
    " W | Miner: " + telemetry.minerW +
    " W | Ueberschuss: " + telemetry.surplusW + " W" + tempInfo
  );
  if (syncSwitchState(sw, now)) return;
  pushSurplus(totalSurplus);
  let tempTooHighToStart = sw.tempC !== null && sw.tempC >= CONFIG.SHELLY_RESUME_TEMP_C;
  let tempCritical = sw.tempC !== null && sw.tempC >= CONFIG.SHELLY_STOP_TEMP_C;
  if (state === "OFF") {
    if (sw.errors.length > 0) {
      startCounter = 0;
      print("Einschalten blockiert - aktiver Schutzfehler: " + JSON.stringify(sw.errors));
      return;
    }
    if (tempTooHighToStart) {
      startCounter = 0;
      print("Einschalten blockiert - Shelly-Temperatur zu hoch (" + Math.round(sw.tempC) + " C).");
      return;
    }
    if (sw.output) {
      startCounter = 0;
      return;
    }
    if (totalSurplus >= CONFIG.START_SURPLUS_W) {
      startCounter = startCounter + 1;
      if (startCounter >= CONFIG.DEBOUNCE_COUNT && (now - lastSwitchTs) >= CONFIG.MIN_OFF_SEC) {
        print("Ueberschuss ausreichend -> schalte Shelly EIN.");
        setRelay(true, function (ok) {
          if (ok) {
            resetControlState();
            state = "RUNNING";
            lastSwitchTs = nowSec();
            lastScaleTs = lastSwitchTs;
            telemetry.lastEvent = "Shelly EIN";
          }
        });
      }
    } else {
      startCounter = 0;
    }
    return;
  }
  if (state === "RUNNING") {
    if (tempCritical) {
      enterCooldown("Shelly Uebertemperatur (" + Math.round(sw.tempC) + " C)");
      return;
    }
    if ((now - lastSwitchTs) < CONFIG.MIN_ON_SEC) {
      stopCounter = 0;
      scaleUpCounter = 0;
      scaleDownCounter = 0;
      return;
    }
    let desiredTarget = calcDesiredTarget(totalSurplus, sw.tempC);
    let desiredUpTarget = calcDesiredTarget(minRecentSurplus(), sw.tempC);
    let inScaleSettle = (now - lastScaleTs) < CONFIG.SCALE_SETTLE_SEC;
    let bufferTooLow = gridExport < CONFIG.MIN_GRID_BUFFER_W && !inScaleSettle;
    if (totalSurplus < CONFIG.STOP_SURPLUS_W || bufferTooLow) {
      stopCounter = stopCounter + 1;
      scaleUpCounter = 0;
      if (stopCounter >= CONFIG.DEBOUNCE_COUNT) {
        enterCooldown("Ueberschuss " + Math.round(totalSurplus) + " W / Puffer " + Math.round(gridExport) + " W");
        return;
      }
      if (
        (currentTarget === 0 || desiredTarget < currentTarget) &&
        (now - lastScaleTs) >= CONFIG.SCALE_DOWN_INTERVAL_SEC
      ) {
        applyPowerTarget(desiredTarget, "Schnell-Drosselung");
      }
      return;
    }
    stopCounter = 0;
    if (telemetry.minerW < 200 && !minerApiBusy && (now - lastScaleTs) >= 90) {
      print("Miner pausiert trotz RUNNING (" + Math.round(telemetry.minerW) + " W) -> sende Resume.");
      lastScaleTs = now;
      sendBraiinsCommand("resume", function () {});
      return;
    }
    if (currentTarget === 0) {
      if ((now - lastScaleTs) >= CONFIG.SCALE_DOWN_INTERVAL_SEC) {
        applyPowerTarget(desiredUpTarget, "Initial-Sync");
      }
      return;
    }
    let diffDown = desiredTarget - currentTarget;
    let diffUp = desiredUpTarget - currentTarget;
    if (
      diffDown <= -CONFIG.SCALE_DOWN_DEADBAND_W ||
      (desiredTarget === CONFIG.MIN_MINER_W && currentTarget > CONFIG.MIN_MINER_W)
    ) {
      scaleUpCounter = 0;
      scaleDownCounter = scaleDownCounter + 1;
      if (
        scaleDownCounter >= CONFIG.SCALE_DOWN_DEBOUNCE &&
        (now - lastScaleTs) >= CONFIG.SCALE_DOWN_INTERVAL_SEC
      ) {
        let downReason = (sw.tempC !== null && sw.tempC >= CONFIG.SHELLY_THROTTLE_TEMP_C)
          ? "Temp-Drosselung"
          : "Runterregeln";
        applyPowerTarget(desiredTarget, downReason);
      }
      return;
    }
    if (
      diffUp >= CONFIG.SCALE_UP_DEADBAND_W ||
      (desiredUpTarget === CONFIG.MAX_MINER_W && currentTarget < CONFIG.MAX_MINER_W && diffUp > 0)
    ) {
      scaleDownCounter = 0;
      scaleUpCounter = scaleUpCounter + 1;
      if (
        scaleUpCounter >= CONFIG.SCALE_UP_DEBOUNCE &&
        (now - lastScaleTs) >= CONFIG.SCALE_UP_INTERVAL_SEC
      ) {
        if (scaleUpAllowed(now)) {
          applyPowerTarget(desiredUpTarget, "Hochregeln");
        } else if (!writeLimitNotified) {
          writeLimitNotified = true;
          telemetry.lastEvent = "Hochregeln gesperrt (Schreiblimit)";
          print(
            "Schreiblimit erreicht (" + writeWindowCount + "/" + CONFIG.MAX_TARGET_WRITES_PER_HOUR +
            " pro Stunde) -> Hochregeln pausiert bis zum naechsten Zeitfenster."
          );
        }
      }
      return;
    }
    scaleUpCounter = 0;
    scaleDownCounter = 0;
    return;
  }
  if (state === "COOLDOWN") {
    if (totalSurplus >= CONFIG.START_SURPLUS_W && sw.errors.length === 0 && !tempTooHighToStart) {
      startCounter = startCounter + 1;
      if (startCounter >= CONFIG.DEBOUNCE_COUNT) {
        if (minerApiBusy) {
          return;
        }
        if (!pauseConfirmed && telemetry.minerW >= 200) {
          print("Ueberschuss wieder da (Pause war nicht aktiv) -> direkt weiter in RUNNING.");
          leaveCooldown("Cooldown abgebrochen");
        } else {
          print("Ueberschuss wieder da -> sende Resume an Braiins OS+.");
          sendBraiinsCommand("resume", function (ok) {
            if (ok && state === "COOLDOWN") {
              leaveCooldown("Resume nach Cooldown");
            }
          });
        }
      }
      return;
    }
    startCounter = 0;
    tickCooldown(sw, now);
  }
}
function pollFronius() {
  if (froniusBusy) return;
  froniusBusy = true;
  let url = "http://" + CONFIG.FRONIUS_IP + "/solar_api/v1/GetPowerFlowRealtimeData.fcgi";
  Shelly.call("HTTP.Request", { method: "GET", url: url, timeout: 5 }, function (res, err) {
    froniusBusy = false;
    if (err !== 0 || !res || res.code !== 200) {
      handleFroniusError("HTTP/Netzwerk Code " + (res ? res.code : err));
      return;
    }
    let pGrid = null;
    let pPv = 0;
    try {
      let data = JSON.parse(res.body);
      if (data && data.Body && data.Body.Data && data.Body.Data.Site) {
        pGrid = data.Body.Data.Site.P_Grid;
        if (typeof data.Body.Data.Site.P_PV === "number") {
          pPv = data.Body.Data.Site.P_PV;
        }
      }
    } catch (e) {
      handleFroniusError("JSON Parse-Fehler");
      return;
    }
    if (typeof pGrid !== "number") {
      handleFroniusError("P_Grid ist null");
      return;
    }
    froniusErrCount = 0;
        Timer.set(50, false, function (d) {
      processMeasurement(d.g, d.p);
    }, { g: pGrid, p: pPv });
  });
}
function onInitialStateSet(res, err) {
  if (err === 0) {
    print("Relais initial_state auf 'off' gesetzt.");
  } else {
    print("initial_state konnte nicht gesetzt werden (Err " + err + ").");
  }
}
function onInitialStateConfig(cfg, err) {
  if (err !== 0 || !cfg) {
    print("initial_state konnte nicht gelesen werden (Err " + err + ").");
    return;
  }
  if (cfg.initial_state === "off") return;
  print("Relais initial_state ist '" + cfg.initial_state + "' -> setze auf 'off'.");
  Shelly.call("Switch.SetConfig", { id: 0, config: { initial_state: "off" } }, onInitialStateSet);
}
function ensureInitialStateOff() {
  if (!CONFIG.ENFORCE_INITIAL_STATE_OFF) return;
  Shelly.call("Switch.GetConfig", { id: 0 }, onInitialStateConfig);
}
let scriptId = Shelly.getCurrentScriptId();
if (typeof HTTPServer !== "undefined") {
  HTTPServer.registerEndpoint("status", function (req, res) {
    let sys = Shelly.getComponentStatus("sys");
    let ramFree = (sys && typeof sys.ram_free === "number") ? sys.ram_free : null;
    let upSec = (sys && typeof sys.uptime === "number") ? sys.uptime : nowSec();
    res.code = 200;
    res.headers = [["Content-Type", "application/json"]];
    res.body = JSON.stringify({
      state: state,
      currentTargetW: currentTarget,
      pvW: telemetry.pvW,
      gridExportW: telemetry.gridExportW,
      minerW: telemetry.minerW,
      surplusW: telemetry.surplusW,
      shellyTempC: telemetry.shellyTempC,
      froniusErrors: froniusErrCount,
      targetWritesInWindow: writeWindowCount,
      safetyStops: safetyStopCount,
      pauseFails: pauseFailCount,
      alarm: safetyAlarm,
      ramFree: ramFree,
      uptimeSec: upSec,
      lastEvent: telemetry.lastEvent
    });
    res.send();
  });
}
let initSw = getSwitchStatus();
if (initSw.output) {
  state = "RUNNING";
  currentTarget = 0;
  lastSwitchTs = nowSec();
  lastScaleTs = lastSwitchTs;
} else {
  lastSwitchTs = nowSec() - CONFIG.MIN_OFF_SEC;
}
print("PV-Miner-Steuerung gestartet (Script-ID " + scriptId + "). Ausgangszustand: " + state);
print("Status-URL: http://INSERT-SHELLY-IP/script/" + scriptId + "/status");
ensureInitialStateOff();
Timer.set(CONFIG.POLL_INTERVAL_MS, true, pollFronius);