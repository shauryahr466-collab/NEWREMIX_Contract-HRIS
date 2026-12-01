# ZKTeco Attendance Bridge — HRIS SQLite + Factory LAN

## उद्देश्य

यो Bridge ले ZKTeco Machine बाट Raw Punch पढ्छ र HRIS Backend मा सुरक्षित रूपमा पठाउँछ। HRIS Backend ले Punch तथा Device Status तपाईंको **पहिल्यै चलिरहेको मुख्य `Database.db`** मा लेख्छ। Python Bridge ले मुख्य Database फाइल आफैँ खोल्दैन। यो विशेष गरी HRIS मा SQL.js प्रयोग भइरहेको अवस्थामा महत्त्वपूर्ण छ।

## प्रस्तावित Folder

```text
AttendanceBridge_SQLite_LAN/
  zk_bridge.py
  biometric-sqljs.ts
  001_biometric_tables.sql
  devices.example.json
  .env.example
  requirements.txt
  start_bridge.bat
  data/bridge_state.json       (पहिलो पटक चल्दा आफैँ बन्छ)
```

## 1. Host Computer मा राख्ने

उदाहरणका लागि:

```text
D:\AttendanceBridge\
```

सबै फाइल त्यहाँ Copy गर्नुहोस्। `devices.example.json` को Copy बनाएर `devices.json` नाम दिनुहोस्। Device IP/Serial तपाईंको वास्तविक Device अनुसार जाँच्नुहोस्। हाल फाइलमा अघिल्लो Script का यी विवरण राखिएका छन्:

- Time Office 2 — `192.168.117.204` — Serial `BRC7233360063`
- Time Office 1 — `192.168.117.201` — Serial `BRC7233360027`
- ISTS Office — `192.168.13.103` — Serial `MFP3241900135`

Serial नमिलेमा वास्तविक ZKTeco serial पुष्टि गरेर `devices.json` सच्याउनुहोस्।

## 2. Environment तयार गर्ने

`.env.example` को Copy बनाएर `.env` नाम दिनुहोस्। त्यसपछि:

- `HRIS_IMPORT_URL`: तपाईंको HRIS को वास्तविक port र import route राख्नुहोस्।
- `HRIS_DEVICE_STATUS_URL`: Device status route राख्नुहोस्।
- `BRIDGE_SHARED_TOKEN`: लामो random secret राख्नुहोस्। यही secret HRIS Server को environment मा पनि राख्नुपर्छ।
- `STATE_FILE`: Pending Punch Queue को स्थानीय path राख्नुहोस्।

Secret बनाउन PowerShell मा:

```powershell
py -c "import secrets; print(secrets.token_urlsafe(48))"
```

यसको output `.env` र HRIS server environment मा एउटै राख्नुहोस्। यो secret Browser/Frontend मा कहिल्यै नराख्नुहोस्।

## 3. HRIS Backend मा SQL.js Integration

`biometric-sqljs.ts` लाई HRIS को `server.ts` ले import गर्न मिल्ने स्थानमा Copy गर्नुहोस्। त्यसपछि:

1. HRIS ले पहिल्यै खोलेको **उही SQL.js Database object** प्रयोग गर्नुहोस्। नयाँ SQL.js Database object नबनाउनुहोस्।
2. `ensureBiometricSchema(existingDb)` लाई HRIS startup मा चलाउनुहोस्।
3. HRIS को पहिल्यै प्रयोग भइरहेको Database persistence/save function लाई `persistDatabase` callback का रूपमा दिनुहोस्।
4. दुई server-to-server POST routes Mount गर्नुहोस्:
   - `POST /api/biometric/import`
   - `POST /api/biometric/device-status`
5. दुवै route मा `express.json({ limit: "2mb" })` वा तपाईंको framework को JSON body parser प्रयोग गर्नुहोस्।
6. HRIS को existing API server host/port अनुसार `.env` मिलाउनुहोस्।

### Express उदाहरण (server.ts मा अनुकूलन गर्नुपर्ने)

तलका `existingDb`, `persistExistingDatabase` र `app` नामहरू उदाहरण हुन्। तिनलाई तपाईंको वास्तविक `server.ts` का विद्यमान variable/function नामसँग मिलाउनुहोस्। नयाँ Database instance नबनाउनुहोस्।

```ts
import express from "express";
import {
  ensureBiometricSchema,
  createBiometricImportHandler,
  createBiometricDeviceStatusHandler,
  readBiometricDeviceStatus,
  readBiometricPunches,
} from "./biometric-sqljs";

// existingDb = HRIS ले पहिले नै चलाइरहेको SQL.js Database object
// persistExistingDatabase = यही DB लाई Database.db मा सुरक्षित गर्ने existing function
ensureBiometricSchema(existingDb);
await persistExistingDatabase();

const bridgeToken = process.env.BRIDGE_SHARED_TOKEN || "";

app.post(
  "/api/biometric/import",
  express.json({ limit: "2mb" }),
  createBiometricImportHandler({
    db: existingDb,
    persistDatabase: persistExistingDatabase,
    sharedToken: bridgeToken,
  }),
);

app.post(
  "/api/biometric/device-status",
  express.json({ limit: "2mb" }),
  createBiometricDeviceStatusHandler({
    db: existingDb,
    persistDatabase: persistExistingDatabase,
    sharedToken: bridgeToken,
  }),
);

// These are examples for existing authenticated HR/Admin GET routes.
// Add the HRIS application's normal login/role authorization middleware.
app.get("/api/biometric/devices", requireHrAdmin, (_req, res) => {
  res.json({ success: true, devices: readBiometricDeviceStatus(existingDb) });
});

app.get("/api/biometric/punches", requireHrAdmin, (req, res) => {
  const afterId = Number(req.query.after_id || 0);
  const limit = Number(req.query.limit || 1000);
  res.json({ success: true, records: readBiometricPunches(existingDb, afterId, limit) });
});
```

**महत्त्वपूर्ण:** तपाईंको `server.ts` मा Express नभई अर्को framework छ भने माथिको route mounting syntax लागू हुँदैन; तर `biometric-sqljs.ts` का handler हरूलाई सो framework को request/response adapter मार्फत चलाउन सकिन्छ। वास्तविक `server.ts` नहेरी variable names वा save function को नाम अनुमान गरिएको छैन।

## 4. Install र Start

Host Computer मा Python 3 स्थापना भएपछि Command Prompt:

```cmd
cd /d D:\AttendanceBridge
copy devices.example.json devices.json
copy .env.example .env
start_bridge.bat
```

`.env` र `devices.json` सम्पादन गरेपछि मात्र चलाउनुहोस्। HRIS पनि Host Computer मा सञ्चालनमा हुनुपर्छ। HRIS बन्द भए Bridge ले Pending Punch `data\bridge_state.json` मा राख्छ र HRIS फेरि चलेपछि retry गर्छ।

## 5. LAN Hosting

- HRIS Web Server: Factory LAN बाट पहुँच हुने Host Computer को IP र तपाईंको HRIS port मा चल्नेछ। Caddy प्रयोग भएको छ भने Factory PCs ले Caddy को LAN address खोल्नेछन्; Bridge ले भने Caddy bypass गरेर `127.0.0.1:<HRIS app port>` प्रयोग गर्नेछ।
- Python Bridge: `127.0.0.1:8000` मा मात्र सुन्नेछ। Factory Client PC लाई Port 8000 खुला गर्नुपर्दैन।
- Host Computer बाट ZKTeco devices का IP मा TCP `4370` पहुँच हुनुपर्छ।
- Windows Firewall मा HRIS Web Port लाई आवश्यक Factory LAN network बाट allow गर्नुहोस्। Bridge port 8000 लाई LAN का लागि खुला नगर्नुहोस्।
- `Database.db` Host Computer को local disk मै राख्नुहोस्; SMB/network shared folder मा राखेर धेरै PC बाट सीधै नखोल्नुहोस्।

## 6. Sync Logic र Data Safety

- First sync: Machine मा उपलब्ध सबै Punch Queue मा राखिन्छ।
- Later sync: Last saved timestamp भन्दा पछिल्लो 7 दिनको overlap फेरि scan हुन्छ, जसले ढिलो आइपुगेका/backdated punch समात्न मद्दत गर्छ।
- Idempotency: Stable SHA-256 `event_id` र HRIS DB को UNIQUE indexes ले duplicate insert रोक्छ।
- HRIS down: Queue स्थानीय atomic JSON state file मा रहन्छ। HTTP failure हुँदा Queue हटाइँदैन।
- Employee mapping: Raw punch import गर्दा biometric ID map नभए पनि raw punch सुरक्षित हुन्छ। HRIS reconciliation ले Bio ID mapping पछि प्रयोग गर्नुपर्छ।
- Nepal time: Device को naive timestamp लाई Nepal local wall-clock मानिन्छ र `Asia/Kathmandu` भनेर record गरिन्छ। `+05:30` hardcode गरिएको छैन।
- Device logs: `get_attendance()` ले धेरै firmware मा सम्पूर्ण retained log फेरि पढ्छ; यस Code ले overlap filter गरेर नयाँ data मात्र queue/import गर्छ। Device memory बाट punch delete/clear गर्दैन।

## 7. Verification

1. HRIS startup पछि `biometric_punches` र `biometric_devices` table बनेको सुनिश्चित गर्नुहोस्।
2. Host PC बाट `http://127.0.0.1:8000/health` खोल्नुहोस्।
3. Bridge log मा तीनवटै device Online/Offline र queued punch count जाँच्नुहोस्।
4. HRIS मा `biometric_devices` मा status र `biometric_punches` मा Raw Punch आएको पुष्टि गर्नुहोस्।
5. HRIS बन्द गरेर एउटा test punch गर्नुहोस्; queue बढेको जाँच्नुहोस्। HRIS पुनः चलाएपछि queue घटेको र punch DB मा पुगेको जाँच्नुहोस्।
6. HR/Admin UI मा Punch हरू Employee Bio ID अनुसार reconcile भएको पुष्टि गर्नुहोस्।

## 8. Production अघि गर्नुपर्ने अन्तिम काम

- वास्तविक `server.ts` मा माथिका route हरू सही DB object र save function मा wire गर्ने।
- HRIS को current employee table मा कुन column Bio ID हो भनेर पुष्टि गरी mapping/reconciliation query बनाउने।
- User role authorization सहित device status/punch screens बनाउने।
- Windows Task Scheduler मा bridge लाई host restart पछि स्वतः चल्ने गरी configure गर्ने।
- `data\bridge_state.json` को नियमित backup गर्ने।
- Actual device test गरेर time, punch_type/status semantics पुष्टि गर्ने।

यो package bridge र SQL.js integration layer हो; तपाईंको वास्तविक HRIS `server.ts`, DB-save lifecycle र Employee schema उपलब्ध नभएकाले ती अंशलाई अनुमान गरेर overwrite गरिएको छैन।
