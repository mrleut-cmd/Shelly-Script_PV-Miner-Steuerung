# PV-Miner-Steuerung für Shelly Pro 1PM

Shelly-Skript (mit KI-Unterstützung erstellt), das einen Bitcoin-Miner (Antminer S19 Pro mit Braiins OS+) mit **Photovoltaik-Überschuss** betreibt. Es liest die Netzeinspeisung vom Fronius-Wechselrichter, schaltet den Miner über das Relais des Shelly Pro 1PM ein und aus und passt seine Leistung (Power-Target) laufend an den Überschuss an.

> **English summary:** mJS script for a Shelly Pro 1PM that runs an Antminer S19 Pro (Braiins OS+) on PV surplus read from a Fronius inverter (Solar API). It switches the relay, scales the miner's power target (1200–3000 W by default) and shuts the miner down softly (pause, cool-down, relay off). Code comments and log messages are in German. Use at your own risk.

> [!WARNING]
> **Nutzung auf eigene Gefahr.** Das Skript schaltet eine Last von bis zu 3 kW (ca. 13 A bei 230 V) über ein Relais. Es gibt keine Gewähr (siehe [LICENSE](LICENSE)). Die Elektroinstallation gehört in die Hände einer Elektrofachkraft. Software ersetzt weder Sicherung noch Leitungsschutz noch FI-Schutzschalter. Prüfe, ob Shelly (max. 16 A), Zuleitung und Gehäuse für die Dauerlast ausgelegt sind. Getestet wurde nur mit dem Setup unter „Voraussetzungen“.

## Was macht das Skript?

- Fragt alle 10 Sekunden die Leistungsdaten des Fronius ab (Solar API) und berechnet den **Überschuss**: Netzeinspeisung plus aktuelle Leistung des Miners.
- **Startet** den Miner, wenn der Überschuss 3 Messungen lang mindestens 1700 W beträgt. **Stoppt** ihn, wenn der Überschuss unter 1450 W oder die Einspeisung unter 200 W fällt (jeweils 3 Messungen in Folge).
- **Regelt** das Power-Target in 100-W-Schritten zwischen 1200 W und 3000 W. Ziel ist der Überschuss minus 500 W Puffer. Nach unten wird schnell geregelt, nach oben langsam: Grundlage ist das Minimum der letzten 3 Messwerte, höchstens alle 90 s. Hochregeln pausiert, wenn in der laufenden Stunde schon 20 Power-Target-Änderungen erfolgt sind.
- **Schaltet sanft ab:** Pause, 60 s Abkühlphase, dann Relais aus. Das Relais wird nur geöffnet, wenn der Miner höchstens 250 W zieht.
- **Schützt den Shelly** über seinen internen Temperatursensor (Drosselung ab 75 °C, Abschaltung ab 82 °C).
- Stellt den Zustand als **JSON-Statusseite** bereit.

Zustände: `OFF` (Relais aus, wartet auf Überschuss), `RUNNING` (Relais an, regelt das Power-Target) und `COOLDOWN` (Miner pausiert, Abkühlphase vor dem Abschalten; kommt der Überschuss zurück, läuft der Miner weiter).

Regelgröße ist ausschließlich `P_Grid` am Zähler. Batteriespeicher, Wallbox o. Ä. werden nicht gesondert berücksichtigt: Alles, was ins Netz fließt, gilt als Überschuss.

## Voraussetzungen

| Komponente | Anforderung | Getestet mit |
|---|---|---|
| Shelly Pro 1PM | Gen2-Firmware mit Skript-Unterstützung; der Miner hängt am Relais | `<Firmware 2.2.0>` |
| Fronius-Wechselrichter | Solar API v1 erreichbar und **Smart Meter** am Netzanschlusspunkt (ohne Zähler liefert die API kein `P_Grid`) | Fronius Symo, `<Firmware-Version 3.34.1-7>` |
| Miner | Braiins OS+ mit REST-API | Antminer S19 Pro, `<Braiins-OS+-Version 2026-07-07-0-c5a2978a-26.07-plus>` |
| Netzwerk | Feste IP-Adressen (z. B. DHCP-Reservierung) für Fronius, Miner und Shelly | – |

## Installation

### 1. Miner-API testen

Ersetze `MINER_IP`, das Passwort und `TOKEN` (steht in der Login-Antwort):

```bash
curl -X POST http://MINER_IP/api/v1/auth/login -H "Content-Type: application/json" -d '{"username":"root","password":"DEIN_PASSWORT"}'
curl -X PUT http://MINER_IP/api/v1/actions/pause -H "Authorization: TOKEN" -H "Content-Type: application/json" -d '{}'
curl -X PUT http://MINER_IP/api/v1/actions/resume -H "Authorization: TOKEN" -H "Content-Type: application/json" -d '{}'
curl -X PUT http://MINER_IP/api/v1/performance/power-target -H "Authorization: TOKEN" -H "Content-Type: application/json" -d '{"watt":1200}'
```

### 2. Fronius testen

```bash
curl http://FRONIUS_IP/solar_api/v1/GetPowerFlowRealtimeData.fcgi
```

`Body.Data.Site.P_Grid` muss eine Zahl sein (negativ = Einspeisung).

### 3. Skript auf den Shelly laden

1. Shelly-Weboberfläche öffnen, **Scripts**, **Create script**.
2. Den Inhalt von `pv_miner_steuerung.js` einfügen.
3. Im Block `CONFIG` am Anfang mindestens `FRONIUS_IP`, `MINER_IP`, `MINER_USER` und `MINER_PASS` anpassen.
4. Speichern, **Start** drücken und „Run on startup“ aktivieren.

Beim ersten Start setzt das Skript einmalig das Relais-Startverhalten (`initial_state`) auf „off“, damit der Miner nach einem Stromausfall nicht ungeregelt anläuft (abschaltbar mit `ENFORCE_INITIAL_STATE_OFF`).

### 4. Beobachten

Die Skript-Konsole zeigt alle 10 s eine Zeile mit Zustand, Ziel, PV-Leistung, Einspeisung, Miner-Leistung und Überschuss. Beobachte die ersten Zyklen am besten tagsüber bei guter Sonne.

## Konfiguration

Alle Einstellungen stehen im Block `CONFIG` am Anfang des Skripts. Die wichtigsten (Standardwerte für einen S19 Pro an einem 16-A-Shelly):

| Einstellung | Standard | Bedeutung |
|---|---|---|
| `FRONIUS_IP`, `MINER_IP` | –, – | IP-Adressen von Fronius und Miner |
| `MINER_USER`, `MINER_PASS` | root, – | Zugangsdaten für Braiins OS+ |
| `START_SURPLUS_W` | 1700 | Start ab diesem Überschuss |
| `STOP_SURPLUS_W` | 1450 | Stopp unterhalb dieses Überschusses |
| `MIN_GRID_BUFFER_W` | 200 | Mindest-Einspeisung im Betrieb, darunter wird abgeschaltet |
| `MIN_MINER_W`, `MAX_MINER_W` | 1200, 3000 | Bereich des Power-Targets |
| `TARGET_GRID_BUFFER_W` | 500 | Puffer, der beim Regeln im Netz bleiben soll |
| `POWER_STEP_W` | 100 | Schrittweite des Power-Targets |
| `SCALE_UP_DEADBAND_W`, `SCALE_DOWN_DEADBAND_W` | 200, 100 | Mindestabweichung für Hoch- bzw. Runterregeln |
| `SCALE_UP_INTERVAL_SEC`, `SCALE_DOWN_INTERVAL_SEC` | 90, 20 | Mindestabstand zwischen zwei Änderungen |
| `MAX_TARGET_WRITES_PER_HOUR` | 20 | Hochregeln pausiert, wenn in der laufenden Stunde schon so viele Power-Target-Änderungen erfolgt sind (0 = aus) |
| `SHELLY_THROTTLE_TEMP_C`, `SHELLY_STOP_TEMP_C`, `SHELLY_RESUME_TEMP_C` | 75, 82, 68 | Shelly-Temperatur in °C: drosseln, abschalten, erst darunter wieder einschalten |
| `POLL_INTERVAL_MS` | 10000 | Abfrageintervall in Millisekunden |
| `DEBOUNCE_COUNT` | 3 | Messungen in Folge für Start und Stopp |
| `COOLDOWN_SEC` | 60 | Abkühlphase nach der Pause |
| `MIN_ON_SEC`, `MIN_OFF_SEC` | 180, 180 | Mindest-Ein- und -Aus-Zeit des Relais |
| `MAX_SAFE_CUTOFF_W` | 250 | Das Relais wird nur unterhalb dieser Leistung geöffnet |
| `MAX_SAFETY_RETRIES`, `MAX_PAUSE_FAILS` | 5, 6 | Versuche bis zum ALARM (Miner bleibt über der Grenze bzw. Pause schlägt fehl) |
| `FORCE_CUT_AFTER_ALARM` | false | `true`: nach einem ALARM das Relais auch unter Last öffnen (nicht empfohlen) |
| `MAX_FRONIUS_ERRORS` | 6 | Fehlgeschlagene Fronius-Abfragen bis zum Abschalten |
| `ENFORCE_INITIAL_STATE_OFF` | true | Relais-Startzustand auf „off“ setzen |
| `MANUAL_ON_OVERRIDE` | false | `false`: ein von Hand eingeschaltetes Relais wird vom Skript übernommen |

Weitere Einstellungen (Entprellung beim Regeln, Einschwingzeit, Token-Lebensdauer) stehen im Skript.

## Verhalten in Sonderfällen

| Situation | Reaktion |
|---|---|
| Fronius nicht erreichbar | Nach 6 fehlgeschlagenen Abfragen (ca. 60 s, frühestens 3 min nach dem Einschalten) sanftes Abschalten. Übertemperatur des Shelly wird auch bei Fronius-Ausfall sofort behandelt. |
| Pause schlägt fehl (Miner-API nicht erreichbar) | Die Pause wird jeden Zyklus wiederholt. Solange der Miner mehr als 250 W zieht, bleibt das Relais geschlossen. Nach 6 Fehlversuchen gibt es einen ALARM (Log und `alarm` in der Statusseite). Fällt die Leistung trotzdem unter 250 W, wird das Relais nach 60 s geöffnet. |
| Miner zieht nach der Abkühlphase noch über 250 W | „SICHERHEITSSTOPP“: Die Pause wird erneut gesendet, nach 5 Versuchen gibt es einen ALARM. |
| Miner pausiert, obwohl er laufen sollte (unter 200 W im Zustand `RUNNING`) | Bei ausreichendem Überschuss sendet das Skript Resume, frühestens 3 min nach dem Einschalten und danach höchstens alle 90 s. |
| Shelly zu heiß | Ab 75 °C Drosselung auf die Mindestleistung, ab 82 °C sanftes Abschalten, Wiedereinschalten erst unter 68 °C. |
| Neustart von Shelly oder Skript | War das Relais an, übernimmt das Skript die Steuerung (nach 3 min). Sonst wartet es auf Überschuss. |
| Relais von Hand ausgeschaltet | Nach 3 min Sperrzeit schaltet das Skript bei genug Überschuss wieder ein. Zum Pausieren das Skript stoppen. |

## Statusseite

`http://<Shelly-IP>/script/<Script-ID>/status` liefert den aktuellen Zustand als JSON. Die Script-ID steht in der Startmeldung in der Skript-Konsole. Beispiel (Werte frei erfunden):

```json
{
  "state": "RUNNING",
  "currentTargetW": 2400,
  "pvW": 4100,
  "gridExportW": 620,
  "minerW": 2380,
  "surplusW": 3000,
  "shellyTempC": 52.4,
  "froniusErrors": 0,
  "targetWritesInWindow": 3,
  "safetyStops": 0,
  "pauseFails": 0,
  "alarm": false,
  "ramFree": 61000,
  "uptimeSec": 86400,
  "lastEvent": "Hochregeln -> 2400 W"
}
```

`alarm: true` bedeutet: Der Miner lässt sich nicht pausieren oder bleibt nach der Abkühlphase über 250 W (siehe oben).

## Sicherheit

- Das Passwort steht im Klartext im Skript. Aktiviere die **Web-Authentifizierung des Shelly**, sonst kann jeder im Netzwerk Skript und Statusseite lesen.
- Verwende für Braiins OS+ ein Passwort, das du nirgends sonst nutzt.
- Mach Shelly und Miner nicht direkt aus dem Internet erreichbar.

## Fehlersuche

| Meldung oder Symptom | Mögliche Ursache |
|---|---|
| `Braiins Login fehlgeschlagen` | IP, Benutzer oder Passwort falsch, oder die REST-API ist nicht erreichbar. Mit den `curl`-Befehlen oben prüfen. |
| `Braiins API Fehler [PUT /api/v1/...]` | Pfad oder Body werden von deiner Braiins-Version nicht akzeptiert. Mit `curl` testen. |
| `Fronius-Fehler ... P_Grid ist null` | Kein Smart Meter am Netzanschlusspunkt oder nicht eingebunden. |
| Skript lässt sich nicht speichern oder starten | Je nach Firmware gibt es Größen- und Speicherlimits für Skripte (die Datei ist ca. 25 KB groß). Firmware aktualisieren. |
| Der Miner wird nach dem Einschalten erst nach einigen Minuten geregelt | Gewollt: In den ersten 3 min nach dem Einschalten (`MIN_ON_SEC`) greift die Regelung nicht ein. |

## Lizenz

[MIT](LICENSE), © 2026 `<mrleut>`

Shelly, Fronius, Bitmain/Antminer und Braiins OS+ sind Marken ihrer jeweiligen Inhaber. Dieses Projekt steht in keiner Verbindung zu diesen Firmen.
