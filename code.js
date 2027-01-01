const API_BASE_URL = 'https://www.strava.com/api/v3';
const METERS_TO_MILES = 0.000621371;
const METERS_TO_FEET = 3.28084;
const M_PER_S_TO_MPH = 2.23694;
const LAST_RIDE_UTC_EPOCH_KEY = 'LAST_RIDE_UTC_EPOCH';
const SCHEDULED_RIDE_SYNC_HANDLER = 'runScheduledRideProcessing';
const SYNC_LOCK_TIMEOUT_MS = 0;
const STRAVA_PER_PAGE = 200;
const PAGINATION_TIME_BUDGET_MS = 270000; // 4.5 minutes (buffer before 6-minute Apps Script limit)
const FETCH_MAX_RETRIES = 3;
const FETCH_BASE_BACKOFF_MS = 1000;
const FETCH_MAX_BACKOFF_MS = 10000;
const RATE_LIMIT_THROTTLE_RATIO = 0.85;
const RATE_LIMIT_THROTTLE_MS = 1000;
const ERROR_BODY_MAX_LENGTH = 200;
const PAGINATION_CURSOR_PREFIX = 'STRAVA_NEXT_PAGE_';
const RECENT_LOOKBACK_DAYS = 7;
const RECENT_LOOKBACK_SECONDS = RECENT_LOOKBACK_DAYS * 24 * 60 * 60;
const INCREMENTAL_ENDPOINT_PREFIX = '/athlete/activities?after=';
const SYNC_STATUS_KEYS = {
  LAST_RUN_AT: 'LAST_SYNC_RUN_AT',
  LAST_STATUS: 'LAST_SYNC_STATUS',
  LAST_RIDE_COUNT: 'LAST_SYNC_RIDE_COUNT',
  LAST_UPDATED_COUNT: 'LAST_SYNC_UPDATED_COUNT',
  LAST_MESSAGE: 'LAST_SYNC_MESSAGE',
  LAST_MODE: 'LAST_SYNC_MODE',
  SCHEDULE: 'SYNC_SCHEDULE',
};

const SHEET_SCHEMAS = {
  raw_data: {
    headers: [
      'Date', 'Name', 'Time (min)', 'Distance (mi)', 'Elevation (ft)', 'Avg Speed (mph)',
      'Max Speed (mph)', 'Kilojoules', 'Avg Heart Rate', 'Max Heart Rate',
      'Gear ID', 'Athlete Count', 'Activity ID', 'Sport Type',
    ],
    idColumnIndex: 12, // Column M (Activity ID)
    fallbackKeyColumns: [0, 1], // Date (A) + Name (B) for legacy rows with blank Activity ID
    upsertById: true,
  },
  segment_effort_data: {
    headers: ['Segment ID', 'Date', 'Elapsed Time (s)', 'Effort ID'],
    idColumnIndex: 3, // Column D (Effort ID)
    fallbackKeyColumns: [0, 1, 2], // Segment ID + Date + Elapsed Time (s) for legacy rows with blank Effort ID
    upsertById: false,
  },
};

// Config to dictate behavior for rides and segment efforts.
const CONFIG = {
  rides: {
    sheetName: 'raw_data',
    fetcher: () => stravaApi.fetchAthleteActivities(),
    formatter: (response) => {
      const activities = Array.isArray(response)
        ? response
        : (response && Array.isArray(response.items) ? response.items : []);
      return activities
        .filter(Boolean)
        .map(formatRideData);
    },
  },
  allRides: {
    sheetName: 'raw_data',
    fetcher: () => stravaApi.fetchAllAthleteActivities(),
    formatter: (response) => {
      const activities = Array.isArray(response)
        ? response
        : (response && Array.isArray(response.items) ? response.items : []);
      return activities
        .filter(Boolean)
        .map(formatRideData);
    },
  },
  segmentEfforts: {
    sheetName: 'segment_effort_data',
    fetcher: () => {
      const segmentId = ui.promptForSegmentId();
      return segmentId ? stravaApi.fetchSegmentEfforts(segmentId) : null;
    },
    formatter: (response) => {
      if (!response || !response.efforts) return [];
      return formatSegmentEffortData(response.efforts, response.segmentId);
    },
  },
};

// Creates menu and sub-menus for users in Google Sheets.
function onOpen() {
  const sheetUi = SpreadsheetApp.getUi();
  sheetUi
    .createMenu('Strava')
    .addSubMenu(
      sheetUi
        .createMenu('Setup')
        .addItem('Configure Strava API', 'configureStravaApi')
        .addItem('Authorize Strava', 'authorizeStrava')
        .addItem('Create rides sheet', 'setupRidesSheet')
        .addItem('Create segment efforts sheet', 'setupSegmentEffortsSheet')
        .addItem('Create roll-up sheets', 'setupRollupSheets')
        .addItem('Get all rides', 'runAllRideProcessing')
        .addSeparator()
        .addItem('Reset backfill progress', 'resetBackfillProgress')
        .addItem('Reset Strava authorization', 'resetStravaAuth')
    )
    .addSeparator()
    .addSubMenu(
      sheetUi
        .createMenu('Update')
        .addItem('Get new rides', 'runRideProcessing')
        .addItem('Get segment efforts', 'runSegmentEffortProcessing')
    )
    .addSeparator()
    .addSubMenu(
      sheetUi
        .createMenu('Automation')
        .addItem('Enable hourly sync', 'enableHourlySync')
        .addItem('Enable daily sync', 'enableDailySync')
        .addItem('Disable auto-sync', 'disableAutoSync')
        .addSeparator()
        .addItem('View sync status', 'viewSyncStatus')
    )
    .addToUi();
}

// Prompts for Strava Client ID and Client Secret and stores them in user properties.
function configureStravaApi() {
  const sheetUi = SpreadsheetApp.getUi();

  const clientIdPrompt = sheetUi.prompt(
    'Configure Strava API (1/2)',
    'Enter your Strava Client ID (from https://www.strava.com/settings/api):',
    sheetUi.ButtonSet.OK_CANCEL
  );
  if (clientIdPrompt.getSelectedButton() !== sheetUi.Button.OK) {
    return;
  }

  const clientId = clientIdPrompt.getResponseText().trim();
  if (!clientId) {
    ui.alert('Client ID cannot be empty. Run "Strava > Setup > Configure Strava API" to try again.');
    return;
  }

  const clientSecretPrompt = sheetUi.prompt(
    'Configure Strava API (2/2)',
    'Enter your Strava Client Secret (stored privately in your Google user properties):',
    sheetUi.ButtonSet.OK_CANCEL
  );
  if (clientSecretPrompt.getSelectedButton() !== sheetUi.Button.OK) {
    return;
  }

  const clientSecret = clientSecretPrompt.getResponseText().trim();
  if (!clientSecret) {
    ui.alert('Client Secret cannot be empty. Run "Strava > Setup > Configure Strava API" to try again.');
    return;
  }

  saveStravaCredentials(clientId, clientSecret);

  const redirectUri = getStravaRedirectUri();
  ui.alert(
    'Strava API credentials saved privately to your Google user properties.\n\n' +
    'In your Strava API settings, set "Authorization Callback Domain" to: script.google.com\n' +
    `Redirect URI: ${redirectUri}\n\n` +
    'Next step: run "Strava > Setup > Authorize Strava" to connect your Strava account.'
  );
}

// Starts the Strava OAuth authorization flow or reports existing access.
function authorizeStrava() {
  if (!hasStravaCredentials()) {
    ui.showMissingCredentialsDialog();
    return;
  }

  const service = getStravaService();
  if (service.hasAccess()) {
    ui.alert(
      'Strava is already authorized.\n\n' +
      'Next step: run "Strava > Setup > Create rides sheet" (if needed) and "Strava > Setup > Get all rides", ' +
      'or run "Strava > Setup > Reset Strava authorization" to reconnect.'
    );
    return;
  }

  ui.logAuthorizationUrl(service.getAuthorizationUrl());
}

// Clears stored Strava OAuth tokens and any saved backfill cursors so the user can re-authorize cleanly.
function resetStravaAuth() {
  if (!hasStravaCredentials()) {
    ui.alert(
      'No Strava API credentials are configured yet.\n\n' +
      'Next step: run "Strava > Setup > Configure Strava API" to enter your Client ID and Client Secret.'
    );
    return;
  }

  getStravaService().reset();
  clearAllPaginationCursors();
  ui.alert(
    'Strava authorization has been reset.\n\n' +
    'Next step: run "Strava > Setup > Authorize Strava" to reconnect your Strava account.'
  );
}

// Clears all saved pagination cursors so the next full backfill starts from the beginning.
function resetBackfillProgress() {
  const clearedCount = clearAllPaginationCursors();
  if (clearedCount > 0) {
    ui.alert(
      'Backfill progress has been reset.\n\n' +
      'Next step: run "Strava > Setup > Get all rides" to start a fresh import from the beginning.'
    );
    return clearedCount;
  }

  ui.alert(
    'No paused backfill progress was found.\n\n' +
    'Your next "Strava > Setup > Get all rides" run will start from the beginning.'
  );
  return 0;
}

// Ensures a known target sheet exists with frozen canonical headers and upgrades missing trailing headers in place.
function ensureSheetReady(sheetName) {
  const schema = SHEET_SCHEMAS[sheetName];
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = spreadsheet.getSheetByName(sheetName);

  if (!schema) {
    return { sheet, created: false, upgradedHeaders: [] };
  }

  const expectedHeaders = schema.headers;
  if (!sheet) {
    sheet = spreadsheet.insertSheet(sheetName);
    sheet.getRange(1, 1, 1, expectedHeaders.length).setValues([expectedHeaders]);
    sheet.setFrozenRows(1);
    return { sheet, created: true, upgradedHeaders: [] };
  }

  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, expectedHeaders.length).setValues([expectedHeaders]);
    sheet.setFrozenRows(1);
    return { sheet, created: false, upgradedHeaders: [...expectedHeaders] };
  }

  const existingHeaderRow = sheet.getRange(1, 1, 1, expectedHeaders.length).getValues()[0] || [];
  const upgradedHeaders = [];
  for (let i = 0; i < expectedHeaders.length; i++) {
    const existingValue = existingHeaderRow[i];
    if (existingValue === null || existingValue === undefined || String(existingValue).trim() === '') {
      sheet.getRange(1, i + 1, 1, 1).setValues([[expectedHeaders[i]]]);
      upgradedHeaders.push(expectedHeaders[i]);
    }
  }

  return { sheet, created: false, upgradedHeaders };
}

// Create raw_data sheet if it doesn't exist, or upgrade missing trailing headers in place.
function setupRidesSheet() {
  const sheetName = 'raw_data';
  const { created, upgradedHeaders } = ensureSheetReady(sheetName);

  if (created) {
    ui.alert(`Successfully created the "${sheetName}" sheet with headers.\n\nNext step: run "Strava > Setup > Get all rides" to import your activity history.`);
    return;
  }

  if (upgradedHeaders.length > 0) {
    ui.alert(`The sheet "${sheetName}" already exists and was upgraded with missing headers: ${upgradedHeaders.join(', ')}.\n\nNext step: run "Strava > Setup > Get all rides" or "Strava > Update > Get new rides".`);
    return;
  }

  ui.alert(`The sheet "${sheetName}" already exists. Next step: run "Strava > Setup > Get all rides" or "Strava > Update > Get new rides".`);
}

// Create segment_effort_data sheet if it doesn't exist, or upgrade missing trailing headers in place.
function setupSegmentEffortsSheet() {
  const sheetName = 'segment_effort_data';
  const { created, upgradedHeaders } = ensureSheetReady(sheetName);

  if (created) {
    ui.alert(`Successfully created the "${sheetName}" sheet with headers.\n\nNext step: run "Strava > Update > Get segment efforts" to import efforts for a Strava segment.`);
    return;
  }

  if (upgradedHeaders.length > 0) {
    ui.alert(`The sheet "${sheetName}" already exists and was upgraded with missing headers: ${upgradedHeaders.join(', ')}.\n\nNext step: run "Strava > Update > Get segment efforts".`);
    return;
  }

  ui.alert(`The sheet "${sheetName}" already exists. Next step: run "Strava > Update > Get segment efforts".`);
}

// Creates optional roll-up sheets with starter formulas referencing raw_data.
function setupRollupSheets() {
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  const rollupDefinitions = [
    {
      name: 'monthly_data',
      headers: ['Month (YYYY-MM)', 'Rides', 'Distance (mi)', 'Elevation (ft)'],
      columnANumberFormat: '@',
      starterRow: [
        '',
        '=IF(A2="", "", SUMPRODUCT(--(LEFT(TEXT(raw_data!$A$2:$A, "yyyy-mm"), 7)=LEFT(TEXT(A2, "yyyy-mm"), 7))))',
        '=IF(A2="", "", SUMPRODUCT(--(LEFT(TEXT(raw_data!$A$2:$A, "yyyy-mm"), 7)=LEFT(TEXT(A2, "yyyy-mm"), 7)), raw_data!$D$2:$D))',
        '=IF(A2="", "", SUMPRODUCT(--(LEFT(TEXT(raw_data!$A$2:$A, "yyyy-mm"), 7)=LEFT(TEXT(A2, "yyyy-mm"), 7)), raw_data!$E$2:$E))',
      ],
    },
    {
      name: 'yearly_data',
      headers: ['Year (YYYY)', 'Rides', 'Distance (mi)', 'Elevation (ft)'],
      columnANumberFormat: '@',
      starterRow: [
        '',
        '=IF(A2="", "", SUMPRODUCT(--(LEFT(TEXT(raw_data!$A$2:$A, "yyyy"), 4)=(""&A2))))',
        '=IF(A2="", "", SUMPRODUCT(--(LEFT(TEXT(raw_data!$A$2:$A, "yyyy"), 4)=(""&A2)), raw_data!$D$2:$D))',
        '=IF(A2="", "", SUMPRODUCT(--(LEFT(TEXT(raw_data!$A$2:$A, "yyyy"), 4)=(""&A2)), raw_data!$E$2:$E))',
      ],
    },
    {
      name: 'gear_data',
      headers: ['Gear ID', 'Gear Name', 'Rides', 'Distance (mi)', 'Elevation (ft)'],
      starterRow: [
        '',
        '',
        '=IF(A2="", "", COUNTIF(raw_data!K:K, A2))',
        '=IF(A2="", "", SUMIF(raw_data!K:K, A2, raw_data!D:D))',
        '=IF(A2="", "", SUMIF(raw_data!K:K, A2, raw_data!E:E))',
      ],
    },
    {
      name: 'friends_data',
      headers: ['Friend Name', 'Rides', 'Distance (mi)'],
      starterRow: [
        '',
        '=IF(A2="", "", COUNTIF(raw_data!M:M, "*"&A2&"*"))',
        '=IF(A2="", "", SUMIF(raw_data!M:M, "*"&A2&"*", raw_data!D:D))',
      ],
    },
  ];

  const created = [];
  const skipped = [];

  rollupDefinitions.forEach((def) => {
    if (spreadsheet.getSheetByName(def.name)) {
      skipped.push(def.name);
      return;
    }

    const sheet = spreadsheet.insertSheet(def.name);
    sheet.getRange(1, 1, 1, def.headers.length).setValues([def.headers]);
    sheet.getRange(2, 1, 1, def.starterRow.length).setValues([def.starterRow]);
    if (def.columnANumberFormat) {
      sheet.getRange('A2:A').setNumberFormat(def.columnANumberFormat);
    }
    sheet.setFrozenRows(1);
    created.push(def.name);
  });

  const parts = [];
  if (created.length > 0) {
    parts.push(`Created roll-up sheets: ${created.join(', ')}.`);
  }
  if (skipped.length > 0) {
    parts.push(`Skipped existing sheets: ${skipped.join(', ')}.`);
  }

  const hasRawData = Boolean(spreadsheet.getSheetByName('raw_data'));
  parts.push(
    hasRawData
      ? 'Next step: enter values in column A (e.g., 2025-01, 2025, Gear ID, or Friend Name) and copy row 2 formulas down.'
      : 'Next step: run "Strava > Setup > Create rides sheet" to create raw_data before importing rides.'
  );

  ui.alert(parts.join('\n\n'));
}

// Returns all project triggers targeting scheduled ride sync.
function getScheduledRideTriggers() {
  return ScriptApp.getProjectTriggers().filter(
    (trigger) => trigger.getHandlerFunction() === SCHEDULED_RIDE_SYNC_HANDLER
  );
}

// Deletes all existing project triggers for scheduled ride sync.
function deleteScheduledRideTriggers() {
  const triggers = getScheduledRideTriggers();
  triggers.forEach((trigger) => ScriptApp.deleteTrigger(trigger));
  return triggers.length;
}

// Enables an idempotent hourly time-driven trigger for new rides.
function enableHourlySync() {
  deleteScheduledRideTriggers();
  ScriptApp.newTrigger(SCHEDULED_RIDE_SYNC_HANDLER)
    .timeBased()
    .everyHours(1)
    .create();

  PropertiesService.getScriptProperties().setProperty(SYNC_STATUS_KEYS.SCHEDULE, 'hourly');

  const notes = [
    'Hourly auto-sync is now enabled.',
    'New Strava rides will be imported into "raw_data" every hour.',
  ];
  const setupNote = getAutomationSetupNote();
  if (setupNote) {
    notes.push(setupNote);
  }
  ui.alert(notes.join('\n\n'));
}

// Enables an idempotent daily time-driven trigger for new rides.
function enableDailySync() {
  deleteScheduledRideTriggers();
  ScriptApp.newTrigger(SCHEDULED_RIDE_SYNC_HANDLER)
    .timeBased()
    .everyDays(1)
    .create();

  PropertiesService.getScriptProperties().setProperty(SYNC_STATUS_KEYS.SCHEDULE, 'daily');

  const notes = [
    'Daily auto-sync is now enabled.',
    'New Strava rides will be imported into "raw_data" once per day.',
  ];
  const setupNote = getAutomationSetupNote();
  if (setupNote) {
    notes.push(setupNote);
  }
  ui.alert(notes.join('\n\n'));
}

// Disables automated ride syncing by removing all scheduled ride triggers.
function disableAutoSync() {
  const removedCount = deleteScheduledRideTriggers();
  PropertiesService.getScriptProperties().setProperty(SYNC_STATUS_KEYS.SCHEDULE, 'disabled');

  const message = removedCount > 0
    ? 'Auto-sync has been disabled. Scheduled ride triggers were removed.'
    : 'Auto-sync is already disabled. No scheduled ride triggers were active.';
  ui.alert(message);
}

// Displays the current automation schedule and last recorded sync status.
function viewSyncStatus() {
  const triggers = getScheduledRideTriggers();
  const props = PropertiesService.getScriptProperties();
  const schedule = props.getProperty(SYNC_STATUS_KEYS.SCHEDULE);
  const lastRunAt = props.getProperty(SYNC_STATUS_KEYS.LAST_RUN_AT);
  const lastStatus = props.getProperty(SYNC_STATUS_KEYS.LAST_STATUS);
  const lastRideCount = props.getProperty(SYNC_STATUS_KEYS.LAST_RIDE_COUNT);
  const lastUpdatedCount = props.getProperty(SYNC_STATUS_KEYS.LAST_UPDATED_COUNT);
  const lastMessage = props.getProperty(SYNC_STATUS_KEYS.LAST_MESSAGE);
  const lastMode = props.getProperty(SYNC_STATUS_KEYS.LAST_MODE);

  let scheduleLabel = 'Disabled';
  if (triggers.length > 0) {
    if (schedule === 'hourly') {
      scheduleLabel = 'Enabled (hourly)';
    } else if (schedule === 'daily') {
      scheduleLabel = 'Enabled (daily)';
    } else {
      scheduleLabel = `Enabled (${triggers.length} active trigger${triggers.length === 1 ? '' : 's'})`;
    }
  }

  const lines = [`Auto-sync: ${scheduleLabel}`];

  if (!lastRunAt) {
    lines.push('Last sync: Never');
  } else {
    lines.push(`Last run: ${lastRunAt}`);
    lines.push(`Status: ${lastStatus || 'unknown'}`);
    if (lastMode) {
      lines.push(`Mode: ${lastMode}`);
    }
    if (lastRideCount !== null && lastRideCount !== '') {
      lines.push(`Rides imported: ${lastRideCount}`);
    }
    if (lastUpdatedCount !== null && lastUpdatedCount !== '') {
      lines.push(`Rides updated: ${lastUpdatedCount}`);
    }
    if (lastMessage) {
      lines.push(`Details: ${lastMessage}`);
    }
  }

  const activeCursors = getActivePaginationCursors();
  if (activeCursors.length > 0) {
    const cursorDescriptions = activeCursors.map(
      (cursor) => `${cursor.endpoint} (${formatPaginationCursorDetails(cursor)})`
    );
    lines.push(
      `Backfill status: Paused on ${cursorDescriptions.join(', ')}. ` +
      'Run "Strava > Setup > Get all rides" to resume or "Strava > Setup > Reset backfill progress" to start over.'
    );
  }

  const setupNote = getAutomationSetupNote(lastStatus);
  if (setupNote) {
    lines.push('', setupNote);
  }

  ui.alert(lines.join('\n'));
}

// Returns an actionable setup/re-auth hint if credentials or OAuth access are missing.
function getAutomationSetupNote(lastStatus) {
  if (!hasStravaCredentials() || lastStatus === 'missing_credentials') {
    return 'Action needed: run "Strava > Setup > Configure Strava API" to enter your Client ID and Client Secret.';
  }
  if (lastStatus === 'unauthorized' || !getStravaService().hasAccess()) {
    return 'Action needed: Strava authorization is required. Run "Strava > Setup > Authorize Strava" (or "Reset Strava authorization" first) to reconnect.';
  }
  return '';
}

// Returns the UserProperties key used to store the pagination resume cursor for an endpoint.
function getPaginationCursorKey(endpoint) {
  return `${PAGINATION_CURSOR_PREFIX}${endpoint}`;
}

// Normalizes a cursor object or legacy integer page into { page, before }.
function normalizePaginationCursor(cursor) {
  if (typeof cursor === 'number') {
    const page = Number.isInteger(cursor) && cursor > 1 ? cursor : 1;
    return { page, before: null };
  }

  if (!cursor || typeof cursor !== 'object') {
    return { page: 1, before: null };
  }

  const rawPage = Number(cursor.page);
  const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;

  let before = null;
  if (cursor.before !== null && cursor.before !== undefined && cursor.before !== '') {
    const rawBefore = Number(cursor.before);
    if (Number.isFinite(rawBefore) && rawBefore > 0) {
      before = Math.floor(rawBefore);
    }
  }

  return { page, before };
}

// Parses a stored cursor string (JSON object or legacy integer) into { page, before } without throwing.
function parsePaginationCursor(raw) {
  if (raw === null || raw === undefined) {
    return { page: 1, before: null };
  }

  const trimmed = String(raw).trim();
  if (!trimmed) {
    return { page: 1, before: null };
  }

  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === 'number') {
      return normalizePaginationCursor(parsed);
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return normalizePaginationCursor(parsed);
    }
  } catch (error) {
    // Fall through to legacy integer parsing below.
  }

  if (/^\d+$/.test(trimmed)) {
    return normalizePaginationCursor(parseInt(trimmed, 10));
  }

  return { page: 1, before: null };
}

// Formats a pagination cursor into a human-readable resume description.
function formatPaginationCursorDetails(cursor) {
  const normalized = normalizePaginationCursor(cursor);
  if (normalized.before !== null) {
    const iso = new Date(normalized.before * 1000).toISOString().replace(/\.000Z$/, 'Z');
    return `before ${iso}, page ${normalized.page}`;
  }
  return `page ${normalized.page}`;
}

// Reads the saved resume cursor for an endpoint from user properties, defaulting to { page: 1, before: null }.
function getPaginationCursor(endpoint) {
  const raw = PropertiesService.getUserProperties().getProperty(getPaginationCursorKey(endpoint));
  return parsePaginationCursor(raw);
}

// Saves the next pagination cursor ({ page, before }) for an endpoint in user properties.
function setPaginationCursor(endpoint, cursor) {
  const normalized = normalizePaginationCursor(cursor);
  if (normalized.before !== null || normalized.page > 1) {
    PropertiesService.getUserProperties().setProperty(
      getPaginationCursorKey(endpoint),
      JSON.stringify(normalized)
    );
  }
}

// Clears the saved resume cursor for an endpoint from user properties.
function clearPaginationCursor(endpoint) {
  PropertiesService.getUserProperties().deleteProperty(getPaginationCursorKey(endpoint));
}

// Returns all active pagination cursors stored under STRAVA_NEXT_PAGE_* in user properties.
function getActivePaginationCursors() {
  const userProps = PropertiesService.getUserProperties();
  if (!userProps || typeof userProps.getProperties !== 'function') {
    return [];
  }

  const allProps = userProps.getProperties() || {};
  const cursors = [];
  Object.keys(allProps)
    .sort()
    .forEach((key) => {
      if (!key.startsWith(PAGINATION_CURSOR_PREFIX)) {
        return;
      }
      const parsed = parsePaginationCursor(allProps[key]);
      if (parsed.before !== null || parsed.page > 1) {
        cursors.push({
          endpoint: key.slice(PAGINATION_CURSOR_PREFIX.length),
          page: parsed.page,
          before: parsed.before,
        });
      }
    });
  return cursors;
}

// Deletes all STRAVA_NEXT_PAGE_* cursor keys from user properties and returns the number cleared.
function clearAllPaginationCursors() {
  const userProps = PropertiesService.getUserProperties();
  if (!userProps || typeof userProps.getProperties !== 'function') {
    return 0;
  }

  const allProps = userProps.getProperties() || {};
  let clearedCount = 0;
  Object.keys(allProps).forEach((key) => {
    if (key.startsWith(PAGINATION_CURSOR_PREFIX)) {
      userProps.deleteProperty(key);
      clearedCount++;
    }
  });
  return clearedCount;
}

// Deletes saved incremental /athlete/activities?after=* pagination cursors, optionally preserving one active endpoint.
function clearIncrementalPaginationCursors(keepEndpoint = null) {
  const userProps = PropertiesService.getUserProperties();
  if (!userProps || typeof userProps.getProperties !== 'function') {
    return 0;
  }

  const keepKey = keepEndpoint ? getPaginationCursorKey(keepEndpoint) : null;
  const incrementalKeyPrefix = getPaginationCursorKey(INCREMENTAL_ENDPOINT_PREFIX);
  const allProps = userProps.getProperties() || {};
  let clearedCount = 0;
  Object.keys(allProps).forEach((key) => {
    if (key.startsWith(incrementalKeyPrefix) && key !== keepKey) {
      userProps.deleteProperty(key);
      clearedCount++;
    }
  });
  return clearedCount;
}

// Records the outcome of a sync run in script properties.
function recordSyncStatus(status, rideCount, message, interactive, updatedCount = 0) {
  PropertiesService.getScriptProperties().setProperties({
    [SYNC_STATUS_KEYS.LAST_RUN_AT]: new Date().toISOString(),
    [SYNC_STATUS_KEYS.LAST_STATUS]: status,
    [SYNC_STATUS_KEYS.LAST_RIDE_COUNT]: String(rideCount),
    [SYNC_STATUS_KEYS.LAST_UPDATED_COUNT]: String(updatedCount),
    [SYNC_STATUS_KEYS.LAST_MESSAGE]: message || '',
    [SYNC_STATUS_KEYS.LAST_MODE]: interactive ? 'manual' : 'scheduled',
  });
}

// Entry for processing and writing rides data.
function runRideProcessing() {
  return processData(CONFIG.rides);
}

// Entry for scheduled (headless) processing and writing of new rides data.
function runScheduledRideProcessing() {
  return processData(CONFIG.rides, { interactive: false });
}

// Entry for processing and writing all rides data.
function runAllRideProcessing() {
  return processData(CONFIG.allRides);
}

// Entry for processing and writing segment efforts data (interactive only).
function runSegmentEffortProcessing() {
  return processData(CONFIG.segmentEfforts);
}

// Fetch, format, and write data to a sheet with concurrency locking and headless support.
function processData(config, options = {}) {
  const interactive = options.interactive !== false;
  const shouldRecordStatus = config.sheetName === 'raw_data' || !interactive;
  const lock = LockService.getScriptLock();

  if (!lock.tryLock(SYNC_LOCK_TIMEOUT_MS)) {
    const skipMessage = 'Skipped Strava sync because another sync is already in progress.';
    Logger.log(skipMessage);
    if (interactive) {
      ui.alert(skipMessage);
    }
    return { status: 'skipped_locked', rideCount: 0, updatedCount: 0 };
  }

  try {
    if (!hasStravaCredentials()) {
      const msg = 'Strava API credentials are not configured. Run "Strava > Setup > Configure Strava API".';
      Logger.log(msg);
      if (shouldRecordStatus) {
        recordSyncStatus('missing_credentials', 0, msg, interactive, 0);
      }
      if (interactive) {
        ui.showMissingCredentialsDialog();
      }
      return { status: 'missing_credentials', rideCount: 0, updatedCount: 0 };
    }

    const service = getStravaService();
    if (!service.hasAccess()) {
      const msg = 'Strava OAuth access is expired or not authorized. Run "Strava > Setup > Authorize Strava" to reconnect.';
      Logger.log(msg);
      if (shouldRecordStatus) {
        recordSyncStatus('unauthorized', 0, msg, interactive, 0);
      }
      if (interactive) {
        return ui.logAuthorizationUrl(service.getAuthorizationUrl());
      }
      return { status: 'unauthorized', rideCount: 0, updatedCount: 0 };
    }

    if (!SHEET_SCHEMAS[config.sheetName]) {
      const targetSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(config.sheetName);
      if (!targetSheet) {
        const msg = `Target sheet "${config.sheetName}" does not exist.`;
        Logger.log(msg);
        if (shouldRecordStatus) {
          recordSyncStatus('missing_sheet', 0, msg, interactive, 0);
        }
        if (interactive) {
          ui.alert(
            `The "${config.sheetName}" sheet does not exist yet.\n\n` +
            `Next step: create a sheet named "${config.sheetName}" and then re-run this menu item.`
          );
        }
        return { status: 'missing_sheet', rideCount: 0, updatedCount: 0 };
      }
    }

    const rawData = config.fetcher();
    if (!rawData) {
      Logger.log('No new data to process.');
      if (shouldRecordStatus) {
        recordSyncStatus('success', 0, 'No new or updated rides.', interactive, 0);
      }
      return { status: 'success', rideCount: 0, updatedCount: 0 };
    }

    ensureSheetReady(config.sheetName);

    if (Array.isArray(rawData) && rawData.length === 0) {
      Logger.log('No new data to process.');
      if (shouldRecordStatus) {
        recordSyncStatus('success', 0, 'No new or updated rides.', interactive, 0);
      }
      return { status: 'success', rideCount: 0, updatedCount: 0 };
    }

    const isPaginated = Boolean(
      !Array.isArray(rawData) &&
      typeof rawData.completed === 'boolean' &&
      rawData.endpoint
    );

    const formattedData = config.formatter(rawData);
    const writeResult = formattedData.length > 0
      ? writeDataToSheet(config.sheetName, formattedData, interactive)
      : { appendedCount: 0, updatedCount: 0 };
    const writtenCount = writeResult.appendedCount;
    const updatedCount = writeResult.updatedCount;

    if (config.sheetName === 'raw_data') {
      const fetchedActivities = Array.isArray(rawData)
        ? rawData
        : (rawData && Array.isArray(rawData.items) ? rawData.items : []);
      const shouldUpdateUtcCursor = !isPaginated || rawData.completed || rawData.endpoint === '/athlete/activities';
      if (shouldUpdateUtcCursor) {
        const maxUtcEpoch = getMaxActivityUtcEpoch(fetchedActivities);
        if (maxUtcEpoch > 0) {
          saveLastRideEpoch(maxUtcEpoch);
        }
      }
    }

    if (isPaginated) {
      if (rawData.completed) {
        clearPaginationCursor(rawData.endpoint);
        if (
          rawData.endpoint.startsWith(INCREMENTAL_ENDPOINT_PREFIX) ||
          rawData.endpoint === '/athlete/activities'
        ) {
          clearIncrementalPaginationCursors();
        }
      } else {
        const nextCursor = rawData.nextCursor
          ? normalizePaginationCursor(rawData.nextCursor)
          : (rawData.nextPage ? normalizePaginationCursor(rawData.nextPage) : null);
        if (nextCursor && (nextCursor.before !== null || nextCursor.page > 1)) {
          if (rawData.endpoint.startsWith(INCREMENTAL_ENDPOINT_PREFIX)) {
            clearIncrementalPaginationCursors(rawData.endpoint);
          }
          setPaginationCursor(rawData.endpoint, nextCursor);
          const itemLabel = config.sheetName === 'raw_data' ? 'ride' : 'row';
          const resumeDescription = formatPaginationCursorDetails(nextCursor);
          const updateSuffix = updatedCount > 0
            ? ` and updated ${updatedCount} ${itemLabel}${updatedCount === 1 ? '' : 's'}`
            : '';
          const partialMsg =
            `Imported ${writtenCount} ${itemLabel}${writtenCount === 1 ? '' : 's'}${updateSuffix} ` +
            `before pausing (${rawData.stopReason}). Re-run to resume from ${resumeDescription}.`;
          Logger.log(partialMsg);
          if (shouldRecordStatus) {
            recordSyncStatus('partial', writtenCount, partialMsg, interactive, updatedCount);
          }
          if (interactive) {
            ui.alert(partialMsg);
          }
          return {
            status: 'partial',
            rideCount: writtenCount,
            updatedCount,
            nextPage: nextCursor.page,
            nextCursor,
            stopReason: rawData.stopReason,
          };
        }
      }
    }

    if (writtenCount > 0 || updatedCount > 0) {
      let msg;
      if (writtenCount > 0 && updatedCount > 0) {
        msg = `Imported ${writtenCount} new ride${writtenCount === 1 ? '' : 's'} and updated ${updatedCount} existing ride${updatedCount === 1 ? '' : 's'}.`;
      } else if (writtenCount > 0) {
        msg = `Imported ${writtenCount} new ride${writtenCount === 1 ? '' : 's'}.`;
      } else {
        msg = `Updated ${updatedCount} existing ride${updatedCount === 1 ? '' : 's'}.`;
      }
      Logger.log(msg);
      if (shouldRecordStatus) {
        recordSyncStatus('success', writtenCount, msg, interactive, updatedCount);
      }
      return { status: 'success', rideCount: writtenCount, updatedCount };
    }

    Logger.log('No new or updated data left to write.');
    if (shouldRecordStatus) {
      recordSyncStatus('success', 0, 'No new or updated rides.', interactive, 0);
    }
    return { status: 'success', rideCount: 0, updatedCount: 0 };
  } catch (error) {
    if (error && error.code === 'UNAUTHORIZED') {
      const msg = 'Strava rejected the current authorization token (HTTP 401). Run "Strava > Setup > Reset Strava authorization" and "Strava > Setup > Authorize Strava".';
      Logger.log(`${msg}${error.body ? ` Details: ${error.body}` : ''}`);
      if (shouldRecordStatus) {
        recordSyncStatus('unauthorized', 0, msg, interactive, 0);
      }
      if (interactive) {
        ui.alert(
          'Strava rejected the current authorization token (HTTP 401).\n\n' +
          'Next step: run "Strava > Setup > Reset Strava authorization" and then "Strava > Setup > Authorize Strava".'
        );
      }
      return { status: 'unauthorized', rideCount: 0, updatedCount: 0 };
    }

    const errorMessage = error && error.message ? error.message : String(error);
    const errorStatus = error && error.code === 'RATE_LIMIT' ? 'rate_limited' : 'error';
    Logger.log(`Sync failed (${errorStatus}): ${errorMessage}`);
    if (shouldRecordStatus) {
      recordSyncStatus(errorStatus, 0, errorMessage, interactive, 0);
    }
    if (interactive) {
      ui.alert(`Strava sync failed: ${errorMessage}`);
    }
    return { status: errorStatus, rideCount: 0, updatedCount: 0, error: errorMessage };
  } finally {
    lock.releaseLock();
  }
}

// Normalizes optional Strava fields so null/undefined become empty strings while preserving 0 and other values.
function normalizeOptionalField(value) {
  return value === null || value === undefined ? '' : value;
}

// Rounds converted numeric metrics to 2 decimal places, returning "" for missing or non-finite inputs.
function roundToTwoDecimals(value) {
  if (value === null || value === undefined || value === '') {
    return '';
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return '';
  }
  const rounded = Math.round((numeric + Number.EPSILON) * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

// Converts an activity into the 14-column raw_data row schema (A-L preserved, M=Activity ID, N=Sport Type).
function formatRideData(activity) {
  const sportType = activity.sport_type || activity.type;
  return [
    normalizeOptionalField(activity.start_date_local),
    normalizeOptionalField(activity.name),
    activity.moving_time !== null && activity.moving_time !== undefined
      ? roundToTwoDecimals(activity.moving_time / 60)
      : '',
    activity.distance !== null && activity.distance !== undefined
      ? roundToTwoDecimals(activity.distance * METERS_TO_MILES)
      : '',
    activity.total_elevation_gain !== null && activity.total_elevation_gain !== undefined
      ? roundToTwoDecimals(activity.total_elevation_gain * METERS_TO_FEET)
      : '',
    activity.average_speed !== null && activity.average_speed !== undefined
      ? roundToTwoDecimals(activity.average_speed * M_PER_S_TO_MPH)
      : '',
    activity.max_speed !== null && activity.max_speed !== undefined
      ? roundToTwoDecimals(activity.max_speed * M_PER_S_TO_MPH)
      : '',
    normalizeOptionalField(activity.kilojoules),
    normalizeOptionalField(activity.average_heartrate),
    normalizeOptionalField(activity.max_heartrate),
    normalizeOptionalField(activity.gear_id),
    normalizeOptionalField(activity.athlete_count),
    normalizeOptionalField(activity.id),
    normalizeOptionalField(sportType),
  ];
}

// Formats segment efforts data into the 4-column segment_effort_data schema.
function formatSegmentEffortData(efforts, segmentId) {
  return efforts.map(effort => [
    normalizeOptionalField(segmentId),
    normalizeOptionalField(effort.start_date_local),
    normalizeOptionalField(effort.elapsed_time),
    normalizeOptionalField(effort.id),
  ]);
}

// Returns true when value is a valid Date-like object across JS realms.
function isDateObject(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value.toISOString === 'function' &&
    typeof value.getTime === 'function' &&
    !isNaN(value.getTime())
  );
}

// Normalizes cell values for deduplication keys and comparisons (handles Date objects, numbers, and ISO strings consistently).
function normalizeDedupeValue(value) {
  if (value === null || value === undefined) {
    return '';
  }
  if (isDateObject(value)) {
    return value.toISOString().replace(/\.000Z$/, 'Z');
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return '';
    }
    return String(Object.is(value, -0) ? 0 : value);
  }
  return String(value).trim().replace(/\.000Z$/, 'Z');
}

// Compares an existing sheet cell value with an incoming canonical value across Date objects, numbers, and strings.
function areCellValuesEqual(existingValue, incomingValue) {
  const normalizedExisting = normalizeDedupeValue(existingValue);
  const normalizedIncoming = normalizeDedupeValue(incomingValue);

  if (normalizedExisting === normalizedIncoming) {
    return true;
  }

  if (normalizedExisting === '' || normalizedIncoming === '') {
    return false;
  }

  if (typeof existingValue === 'number' || typeof incomingValue === 'number') {
    const existingNum = Number(normalizedExisting);
    const incomingNum = Number(normalizedIncoming);
    if (Number.isFinite(existingNum) && Number.isFinite(incomingNum)) {
      return Math.abs(existingNum - incomingNum) < 1e-9;
    }
  }

  return false;
}

// Compares two rows across the first columnCount canonical columns.
function areRowsEqual(existingRow, incomingRow, columnCount) {
  for (let col = 0; col < columnCount; col++) {
    if (!areCellValuesEqual(existingRow[col], incomingRow[col])) {
      return false;
    }
  }
  return true;
}

// Builds a composite fallback key from the specified column indices for legacy rows without an ID.
function buildFallbackKey(row, columnIndices) {
  if (!Array.isArray(columnIndices) || columnIndices.length === 0) {
    return '';
  }
  const parts = columnIndices.map((idx) => normalizeDedupeValue(row[idx]));
  return parts.some((part) => part !== '') ? parts.join('||') : '';
}

// Writes deduplicated data to sheet (updating changed canonical rows in place when upsertById is enabled).
function writeDataToSheet(sheetName, data, interactive = true) {
  const { sheet } = ensureSheetReady(sheetName);
  if (!sheet) {
    const nextStep = sheetName === 'raw_data'
      ? 'run "Strava > Setup > Create rides sheet"'
      : `create a sheet named "${sheetName}"`;
    const message = `Cannot write data because the "${sheetName}" sheet is missing.\n\nNext step: ${nextStep} and try again.`;
    Logger.log(message);
    if (interactive) {
      ui.alert(message);
    }
    return { appendedCount: 0, updatedCount: 0 };
  }

  if (!Array.isArray(data) || data.length === 0) {
    return { appendedCount: 0, updatedCount: 0 };
  }

  const schema = SHEET_SCHEMAS[sheetName];
  let rowsToAppend = data;
  const updatedRowNumbers = new Set();

  if (schema) {
    const canonicalColCount = schema.headers.length;
    const existingById = new Map();
    const existingFallbackKeys = new Set();
    const lastRow = sheet.getLastRow();

    if (lastRow > 1) {
      const existingRows = sheet.getRange(2, 1, lastRow - 1, canonicalColCount).getValues();
      for (let i = 0; i < existingRows.length; i++) {
        const existingRow = existingRows[i];
        const existingId = normalizeDedupeValue(existingRow[schema.idColumnIndex]);
        if (existingId) {
          if (!existingById.has(existingId)) {
            existingById.set(existingId, { rowNumber: i + 2, values: existingRow });
          }
        } else {
          const fallbackKey = buildFallbackKey(existingRow, schema.fallbackKeyColumns);
          if (fallbackKey) {
            existingFallbackKeys.add(fallbackKey);
          }
        }
      }
    }

    rowsToAppend = [];
    const pendingAppendIndexById = new Map();

    for (let i = 0; i < data.length; i++) {
      const row = data[i].slice(0, canonicalColCount);
      const rowId = normalizeDedupeValue(row[schema.idColumnIndex]);
      const fallbackKey = buildFallbackKey(row, schema.fallbackKeyColumns);

      if (rowId && existingById.has(rowId)) {
        if (schema.upsertById) {
          const existingEntry = existingById.get(rowId);
          if (!areRowsEqual(existingEntry.values, row, canonicalColCount)) {
            sheet.getRange(existingEntry.rowNumber, 1, 1, canonicalColCount).setValues([row]);
            existingEntry.values = row;
            updatedRowNumbers.add(existingEntry.rowNumber);
          }
        }
        continue;
      }

      if (rowId && pendingAppendIndexById.has(rowId)) {
        if (schema.upsertById) {
          rowsToAppend[pendingAppendIndexById.get(rowId)] = row;
        }
        continue;
      }

      if (fallbackKey && existingFallbackKeys.has(fallbackKey)) {
        continue;
      }

      const appendIndex = rowsToAppend.length;
      rowsToAppend.push(row);
      if (rowId) {
        pendingAppendIndexById.set(rowId, appendIndex);
      } else if (fallbackKey) {
        existingFallbackKeys.add(fallbackKey);
      }
    }
  }

  if (rowsToAppend.length > 0) {
    sheet.getRange(sheet.getLastRow() + 1, 1, rowsToAppend.length, rowsToAppend[0].length).setValues(rowsToAppend);
  }

  return {
    appendedCount: rowsToAppend.length,
    updatedCount: updatedRowNumbers.size,
  };
}

// Reads the stored maximum synced UTC ride epoch from document properties, or null if unset/invalid.
function getStoredLastRideEpoch() {
  const raw = PropertiesService.getDocumentProperties().getProperty(LAST_RIDE_UTC_EPOCH_KEY);
  if (raw === null || raw === undefined || String(raw).trim() === '') {
    return null;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
}

// Saves a newer maximum synced UTC ride epoch to document properties without moving backward.
function saveLastRideEpoch(epochSeconds) {
  const numeric = Number(epochSeconds);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return;
  }
  const normalized = Math.floor(numeric);
  const existing = getStoredLastRideEpoch();
  if (existing !== null && normalized <= existing) {
    return;
  }
  PropertiesService.getDocumentProperties().setProperty(LAST_RIDE_UTC_EPOCH_KEY, String(normalized));
}

// Computes the maximum valid UTC start_date epoch (in seconds) across a list of Strava activities.
function getMaxActivityUtcEpoch(activities) {
  if (!Array.isArray(activities) || activities.length === 0) {
    return 0;
  }
  let maxEpoch = 0;
  for (let i = 0; i < activities.length; i++) {
    const activity = activities[i];
    if (!activity || !activity.start_date) {
      continue;
    }
    const epoch = convertToEpoch(activity.start_date);
    if (epoch > maxEpoch) {
      maxEpoch = epoch;
    }
  }
  return maxEpoch;
}

// Returns a new array of activities stably sorted ascending (oldest-first) by UTC start_date.
function sortActivitiesByUtcStartDateAsc(activities) {
  if (!Array.isArray(activities) || activities.length <= 1) {
    return Array.isArray(activities) ? [...activities] : [];
  }
  return activities
    .map((activity, index) => ({
      activity,
      index,
      epoch: activity ? convertToEpoch(activity.start_date || activity.start_date_local) : 0,
    }))
    .sort((a, b) => {
      if (a.epoch !== b.epoch) {
        return a.epoch - b.epoch;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.activity);
}

// Fetches the UTC epoch time (seconds) from the stored cursor or falls back to scanning column A of raw_data.
function getLastRideEpoch() {
  const storedEpoch = getStoredLastRideEpoch();
  if (storedEpoch !== null) {
    return storedEpoch;
  }

  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('raw_data');

  // If sheet doesn't exist or has only a header, fetch all activities.
  if (!sheet || sheet.getLastRow() <= 1) {
    Logger.log('No activities found. Defaulting to fetch all activities.');
    return 0;
  }

  const dateValues = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues();
  let maxEpoch = 0;
  for (let i = 0; i < dateValues.length; i++) {
    const epoch = convertToEpoch(dateValues[i][0]);
    if (epoch > maxEpoch) {
      maxEpoch = epoch;
    }
  }

  return maxEpoch;
}

// Computes the incremental /athlete/activities `after` epoch by subtracting a bounded lookback window (clamped at 0).
function getIncrementalAfterEpoch(lastRideEpoch, lookbackSeconds = RECENT_LOOKBACK_SECONDS) {
  const numericEpoch = Number(lastRideEpoch);
  if (!Number.isFinite(numericEpoch) || numericEpoch <= 0) {
    return 0;
  }
  const numericLookback = Number(lookbackSeconds);
  const boundedLookback = Number.isFinite(numericLookback) && numericLookback > 0
    ? Math.floor(numericLookback)
    : 0;
  return Math.max(0, Math.floor(numericEpoch) - boundedLookback);
}

// Converts a Date object or date string to UTC epoch time in whole seconds.
function convertToEpoch(dateValue) {
  if (!dateValue) return 0;

  let milliseconds;
  if (isDateObject(dateValue)) {
    milliseconds = dateValue.getTime();
  } else {
    milliseconds = Date.parse(dateValue);
  }

  // Return epoch in seconds, or 0 if parsing fails.
  return Number.isFinite(milliseconds) && milliseconds > 0 ? Math.floor(milliseconds / 1000) : 0;
}

const stravaApi = {
  _lastRateLimit: null,

  // Fetches recent and new activities using a bounded lookback window before the last recorded activity.
  fetchAthleteActivities(options = {}) {
    const lastRideEpoch = getLastRideEpoch();
    const afterEpoch = getIncrementalAfterEpoch(lastRideEpoch, options.lookbackSeconds);
    const baseEndpoint = `${INCREMENTAL_ENDPOINT_PREFIX}${afterEpoch}`;
    const result = this._fetchAllPages(baseEndpoint, options);
    const sortedItems = sortActivitiesByUtcStartDateAsc(result.items);
    Logger.log(
      `Finished fetching ${baseEndpoint}. Activities fetched: ${sortedItems.length} ` +
      `(completed: ${result.completed}, stopReason: ${result.stopReason}` +
      `${result.nextPage ? `, nextPage: ${result.nextPage}` : ''})`
    );
    return {
      ...result,
      items: sortedItems,
      endpoint: baseEndpoint,
    };
  },

  // Fetches all activities from the user's Strava history using the checkpointed paginated fetcher.
  fetchAllAthleteActivities(options = {}) {
    const baseEndpoint = '/athlete/activities';
    const result = this._fetchAllPages(baseEndpoint, { ...options, useBeforeCursor: true });
    const sortedItems = sortActivitiesByUtcStartDateAsc(result.items);
    Logger.log(
      `Finished fetching ${baseEndpoint}. Activities fetched: ${sortedItems.length} ` +
      `(completed: ${result.completed}, stopReason: ${result.stopReason}` +
      `${result.nextCursor ? `, nextCursor: ${JSON.stringify(result.nextCursor)}` : ''})`
    );
    return {
      ...result,
      items: sortedItems,
      endpoint: baseEndpoint,
    };
  },

  // Fetches all efforts for a given segment using the checkpointed paginated fetcher.
  fetchSegmentEfforts(segmentId, options = {}) {
    const baseEndpoint = `/segments/${segmentId}/all_efforts`;
    const result = this._fetchAllPages(baseEndpoint, options);
    Logger.log(
      `Finished fetching segment ${segmentId}. Efforts fetched: ${result.items.length} ` +
      `(completed: ${result.completed}, stopReason: ${result.stopReason}` +
      `${result.nextPage ? `, nextPage: ${result.nextPage}` : ''})`
    );

    return {
      ...result,
      endpoint: baseEndpoint,
      efforts: result.items,
      segmentId,
    };
  },

  // Computes the oldest and newest valid activity epoch (seconds) on a page.
  _getPageTimestampBounds(items) {
    let oldestEpoch = Infinity;
    let newestEpoch = 0;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item) {
        continue;
      }
      const epoch = convertToEpoch(item.start_date || item.start_date_local);
      if (epoch > 0) {
        if (epoch < oldestEpoch) {
          oldestEpoch = epoch;
        }
        if (epoch > newestEpoch) {
          newestEpoch = epoch;
        }
      }
    }
    return {
      oldestEpoch: oldestEpoch === Infinity ? 0 : oldestEpoch,
      newestEpoch,
    };
  },

  // Utility for fetching paginated endpoints with early stop, rate-limit guards, and a 4.5-minute time budget.
  _fetchAllPages(baseEndpoint, options = {}) {
    const perPage = options.perPage || STRAVA_PER_PAGE;
    const timeBudgetMs = options.timeBudgetMs !== undefined ? options.timeBudgetMs : PAGINATION_TIME_BUDGET_MS;
    const useBeforeCursor = options.useBeforeCursor !== undefined
      ? Boolean(options.useBeforeCursor)
      : baseEndpoint === '/athlete/activities';
    const startTime = Date.now();
    const savedCursor = getPaginationCursor(baseEndpoint);
    let page = options.startPage !== undefined ? options.startPage : savedCursor.page;
    let before = options.before !== undefined
      ? options.before
      : (useBeforeCursor ? savedCursor.before : null);
    let allItems = [];
    let pagesFetched = 0;

    while (true) {
      if (pagesFetched > 0 && Date.now() - startTime >= timeBudgetMs) {
        const nextCursor = { page, before: useBeforeCursor ? before : null };
        Logger.log(
          `Stopping pagination for ${baseEndpoint} before ${formatPaginationCursorDetails(nextCursor)}: ` +
          `time budget (${timeBudgetMs} ms) reached.`
        );
        return {
          items: allItems,
          nextPage: page,
          nextCursor,
          completed: false,
          stopReason: 'time_budget',
        };
      }

      const queryParams = [];
      if (useBeforeCursor && before !== null) {
        queryParams.push(`before=${before}`);
      }
      queryParams.push(`page=${page}`, `per_page=${perPage}`);
      const separator = baseEndpoint.includes('?') ? '&' : '?';
      const endpoint = `${baseEndpoint}${separator}${queryParams.join('&')}`;
      Logger.log(`Fetching ${formatPaginationCursorDetails({ page, before: useBeforeCursor ? before : null })} for ${baseEndpoint}...`);

      let items;
      try {
        items = this._fetch(endpoint);
      } catch (error) {
        if (error && error.code === 'RATE_LIMIT' && pagesFetched > 0) {
          const nextCursor = { page, before: useBeforeCursor ? before : null };
          Logger.log(
            `Stopping pagination for ${baseEndpoint} at ${formatPaginationCursorDetails(nextCursor)} ` +
            `due to rate limit: ${error.message}`
          );
          return {
            items: allItems,
            nextPage: page,
            nextCursor,
            completed: false,
            stopReason: 'rate_limit',
          };
        }
        throw error;
      }

      pagesFetched++;

      if (!Array.isArray(items) || items.length === 0) {
        return {
          items: allItems,
          nextPage: null,
          nextCursor: null,
          completed: true,
          stopReason: 'completed',
        };
      }

      allItems = allItems.concat(items);

      // Stop immediately on a partial final page to skip an unnecessary trailing request.
      if (items.length < perPage) {
        return {
          items: allItems,
          nextPage: null,
          nextCursor: null,
          completed: true,
          stopReason: 'completed',
        };
      }

      if (useBeforeCursor) {
        const { oldestEpoch, newestEpoch } = this._getPageTimestampBounds(items);
        if (
          oldestEpoch > 0 &&
          oldestEpoch < newestEpoch &&
          (before === null || oldestEpoch < before)
        ) {
          before = oldestEpoch;
          page = 1;
        } else {
          page++;
        }
      } else {
        page++;
      }

      if (this._lastRateLimit && this._lastRateLimit.quotaFull) {
        const nextCursor = { page, before: useBeforeCursor ? before : null };
        Logger.log(
          `Stopping pagination for ${baseEndpoint} before ${formatPaginationCursorDetails(nextCursor)}: ` +
          `Strava rate limit quota reached ` +
          `(15m: ${this._lastRateLimit.shortUsage}/${this._lastRateLimit.shortLimit}, ` +
          `daily: ${this._lastRateLimit.dailyUsage}/${this._lastRateLimit.dailyLimit}).`
        );
        return {
          items: allItems,
          nextPage: page,
          nextCursor,
          completed: false,
          stopReason: 'rate_limit',
        };
      }

      if (Date.now() - startTime >= timeBudgetMs) {
        const nextCursor = { page, before: useBeforeCursor ? before : null };
        Logger.log(
          `Stopping pagination for ${baseEndpoint} before ${formatPaginationCursorDetails(nextCursor)}: ` +
          `time budget (${timeBudgetMs} ms) reached.`
        );
        return {
          items: allItems,
          nextPage: page,
          nextCursor,
          completed: false,
          stopReason: 'time_budget',
        };
      }
    }
  },

  // Truncates response bodies for readable error messages and logs.
  _truncateBody(text, maxLength = ERROR_BODY_MAX_LENGTH) {
    const normalized = String(text === null || text === undefined ? '' : text).trim();
    if (normalized.length <= maxLength) {
      return normalized;
    }
    return `${normalized.slice(0, maxLength)}...`;
  },

  // Looks up an HTTP response header case-insensitively.
  _getHeader(headers, targetName) {
    if (!headers || typeof headers !== 'object') {
      return null;
    }
    const targetLower = targetName.toLowerCase();
    const keys = Object.keys(headers);
    for (let i = 0; i < keys.length; i++) {
      if (keys[i].toLowerCase() === targetLower) {
        const value = headers[keys[i]];
        return Array.isArray(value) ? value[0] : value;
      }
    }
    return null;
  },

  // Parses Strava X-RateLimit-Usage and X-RateLimit-Limit headers safely.
  _parseRateLimitHeaders(response) {
    if (!response) {
      return null;
    }
    let headers = null;
    if (typeof response.getHeaders === 'function') {
      headers = response.getHeaders();
    } else if (typeof response.getAllHeaders === 'function') {
      headers = response.getAllHeaders();
    }
    if (!headers || typeof headers !== 'object') {
      return null;
    }

    const usageHeader = this._getHeader(headers, 'X-RateLimit-Usage');
    const limitHeader = this._getHeader(headers, 'X-RateLimit-Limit');
    if (typeof usageHeader !== 'string' || typeof limitHeader !== 'string') {
      return null;
    }

    const parsePair = (raw) => {
      const parts = raw.split(',');
      if (parts.length !== 2) {
        return null;
      }
      const firstStr = parts[0].trim();
      const secondStr = parts[1].trim();
      if (!firstStr || !secondStr) {
        return null;
      }
      const first = Number(firstStr);
      const second = Number(secondStr);
      if (!Number.isFinite(first) || !Number.isFinite(second) || first < 0 || second < 0) {
        return null;
      }
      return [first, second];
    };

    const usage = parsePair(usageHeader);
    const limit = parsePair(limitHeader);
    if (!usage || !limit || limit[0] <= 0 || limit[1] <= 0) {
      return null;
    }

    const [shortUsage, dailyUsage] = usage;
    const [shortLimit, dailyLimit] = limit;

    return {
      shortUsage,
      dailyUsage,
      shortLimit,
      dailyLimit,
      shortExceeded: shortUsage >= shortLimit,
      dailyExceeded: dailyUsage >= dailyLimit,
      quotaFull: shortUsage >= shortLimit || dailyUsage >= dailyLimit,
      shortRatio: shortUsage / shortLimit,
      dailyRatio: dailyUsage / dailyLimit,
    };
  },

  // Builds a structured HTTP Error containing status, endpoint, and truncated response body.
  _createHttpError(status, endpoint, rawBody, code, rateLimit) {
    const truncatedBody = this._truncateBody(rawBody);
    const message = truncatedBody
      ? `Strava API request failed with HTTP ${status} for ${endpoint}: ${truncatedBody}`
      : `Strava API request failed with HTTP ${status} for ${endpoint}`;
    const error = new Error(message);
    error.code = code;
    error.status = status;
    error.endpoint = endpoint;
    error.body = truncatedBody;
    if (rateLimit) {
      error.rateLimit = rateLimit;
    }
    return error;
  },

  // Utility for fetching a page from the Strava API with structured errors, rate-limit guards, and bounded retries.
  _fetch(endpoint) {
    const service = getStravaService();
    const options = {
      headers: {
        Authorization: `Bearer ${service.getAccessToken()}`
      },
      muteHttpExceptions: true,
    };

    for (let attempt = 0; attempt <= FETCH_MAX_RETRIES; attempt++) {
      const response = UrlFetchApp.fetch(`${API_BASE_URL}${endpoint}`, options);
      const responseCode = response.getResponseCode();
      const rawBody = typeof response.getContentText === 'function' ? response.getContentText() : '';
      const rateLimit = this._parseRateLimitHeaders(response);
      this._lastRateLimit = rateLimit;

      if (responseCode === 200) {
        const data = JSON.parse(rawBody);
        if (
          rateLimit &&
          !rateLimit.quotaFull &&
          (rateLimit.shortRatio >= RATE_LIMIT_THROTTLE_RATIO || rateLimit.dailyRatio >= RATE_LIMIT_THROTTLE_RATIO)
        ) {
          Logger.log(
            `Approaching Strava rate limit (15m: ${rateLimit.shortUsage}/${rateLimit.shortLimit}, ` +
            `daily: ${rateLimit.dailyUsage}/${rateLimit.dailyLimit}); throttling for ${RATE_LIMIT_THROTTLE_MS} ms.`
          );
          Utilities.sleep(RATE_LIMIT_THROTTLE_MS);
        }
        return data;
      }

      const truncatedBody = this._truncateBody(rawBody);
      Logger.log(
        `API request failed for ${endpoint} with status ${responseCode} ` +
        `(attempt ${attempt + 1}/${FETCH_MAX_RETRIES + 1}): ${truncatedBody}`
      );

      if (responseCode === 401) {
        throw this._createHttpError(401, endpoint, rawBody, 'UNAUTHORIZED', rateLimit);
      }

      const isTransient = responseCode === 429 || (responseCode >= 500 && responseCode < 600);
      if (responseCode === 429 && rateLimit && rateLimit.quotaFull) {
        Logger.log(
          `Strava rate limit quota full (15m: ${rateLimit.shortUsage}/${rateLimit.shortLimit}, ` +
          `daily: ${rateLimit.dailyUsage}/${rateLimit.dailyLimit}); aborting ${endpoint}.`
        );
        throw this._createHttpError(429, endpoint, rawBody, 'RATE_LIMIT', rateLimit);
      }

      if (isTransient && attempt < FETCH_MAX_RETRIES) {
        const delayMs = Math.min(FETCH_BASE_BACKOFF_MS * Math.pow(2, attempt), FETCH_MAX_BACKOFF_MS);
        Logger.log(`Retrying ${endpoint} after HTTP ${responseCode} in ${delayMs} ms...`);
        Utilities.sleep(delayMs);
        continue;
      }

      const errorCode = responseCode === 429 ? 'RATE_LIMIT' : 'API_ERROR';
      throw this._createHttpError(responseCode, endpoint, rawBody, errorCode, rateLimit);
    }
  }
};

const ui = {
  // Prompt users for a segment ID when getting segment efforts.
  promptForSegmentId() {
    const sheetUi = SpreadsheetApp.getUi();
    const result = sheetUi.prompt(
      'Enter a Strava segment ID',
      'You can get a segment ID by looking at its Strava URL: https://strava.com/segments/{segmentId}',
      sheetUi.ButtonSet.OK_CANCEL
    );
    const button = result.getSelectedButton();
    const segmentId = result.getResponseText().trim();

    return (button === sheetUi.Button.OK && segmentId) ? segmentId : null;
  },

  // Shows a pop-up alert box in the spreadsheet, guarded for headless trigger contexts.
  alert(message) {
    try {
      SpreadsheetApp.getUi().alert(message);
    } catch (error) {
      Logger.log(`Skipped UI alert (no active UI context): ${message}`);
    }
  },

  // Guides users to configure Strava API credentials before syncing or authorizing.
  showMissingCredentialsDialog() {
    this.alert(
      'Strava API credentials are not configured yet.\n\n' +
      'Next step: open "Strava > Setup > Configure Strava API" to enter your Strava Client ID and Client Secret.'
    );
  },

  // Displays the Apps Script redirect URI and Strava authorization URL in a modal dialog.
  logAuthorizationUrl(url) {
    const redirectUri = getStravaRedirectUri();
    Logger.log(`App has no access. Redirect URI: ${redirectUri}`);
    Logger.log(`Please authorize here: ${url}`);

    const safeUrl = this._escapeHtml(url);
    const safeRedirectUri = this._escapeHtml(redirectUri);

    const html = HtmlService.createHtmlOutput(
      '<div style="font-family: Arial, sans-serif; font-size: 13px; line-height: 1.5; padding: 4px;">' +
        '<p><strong>Step 1:</strong> In your <a href="https://www.strava.com/settings/api" target="_blank" rel="noopener noreferrer">Strava API Settings</a>, make sure <strong>Authorization Callback Domain</strong> is set to <code>script.google.com</code>.</p>' +
        '<p><strong>Apps Script Redirect URI:</strong><br>' +
        `<input type="text" readonly value="${safeRedirectUri}" style="width: 100%; box-sizing: border-box; padding: 6px; font-family: monospace; font-size: 12px;" onclick="this.select()"></p>` +
        '<p><strong>Step 2:</strong> Authorize Strava access:<br>' +
        `<a href="${safeUrl}" target="_blank" rel="noopener noreferrer" style="display: inline-block; margin: 6px 0; padding: 8px 14px; background: #fc4c02; color: #ffffff; text-decoration: none; border-radius: 4px; font-weight: bold;">Authorize with Strava</a></p>` +
        '<p>Or copy and paste this Authorization URL:<br>' +
        `<input type="text" readonly value="${safeUrl}" style="width: 100%; box-sizing: border-box; padding: 6px; font-family: monospace; font-size: 12px;" onclick="this.select()"></p>` +
        '<p><strong>Step 3:</strong> After Strava confirms authorization, close that tab and run <strong>Strava &gt; Setup &gt; Get all rides</strong> (or <strong>Strava &gt; Update &gt; Get new rides</strong>).</p>' +
      '</div>'
    )
      .setWidth(520)
      .setHeight(330);

    SpreadsheetApp.getUi().showModalDialog(html, 'Authorize Strava');
  },

  _escapeHtml(value) {
    return String(value || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  },
};
