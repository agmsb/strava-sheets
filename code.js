const API_BASE_URL = 'https://www.strava.com/api/v3';
const METERS_TO_MILES = 0.000621371;
const METERS_TO_FEET = 3.28084;
const M_PER_S_TO_MPH = 2.23694;
const PT_OFFSET_SECONDS = 25200;
const SCHEDULED_RIDE_SYNC_HANDLER = 'runScheduledRideProcessing';
const SYNC_LOCK_TIMEOUT_MS = 0;
const SYNC_STATUS_KEYS = {
  LAST_RUN_AT: 'LAST_SYNC_RUN_AT',
  LAST_STATUS: 'LAST_SYNC_STATUS',
  LAST_RIDE_COUNT: 'LAST_SYNC_RIDE_COUNT',
  LAST_MESSAGE: 'LAST_SYNC_MESSAGE',
  LAST_MODE: 'LAST_SYNC_MODE',
  SCHEDULE: 'SYNC_SCHEDULE',
};

// Config to dictate behavior for rides and segment efforts.
const CONFIG = {
  rides: {
    sheetName: 'raw_data',
    fetcher: () => stravaApi.fetchAthleteActivities(),
    formatter: (activities) => activities
      .filter(act => act.type === "Ride")
      .map(formatRideData),
  },
  allRides: {
    sheetName: 'raw_data',
    fetcher: () => stravaApi.fetchAllAthleteActivities(),
    formatter: (activities) => activities
      .filter(act => act.type === "Ride")
      .map(formatRideData),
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
        .addItem('Create roll-up sheets', 'setupRollupSheets')
        .addItem('Get all rides', 'runAllRideProcessing')
        .addSeparator()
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

// Clears stored Strava OAuth tokens so the user can re-authorize cleanly.
function resetStravaAuth() {
  if (!hasStravaCredentials()) {
    ui.alert(
      'No Strava API credentials are configured yet.\n\n' +
      'Next step: run "Strava > Setup > Configure Strava API" to enter your Client ID and Client Secret.'
    );
    return;
  }

  getStravaService().reset();
  ui.alert(
    'Strava authorization has been reset.\n\n' +
    'Next step: run "Strava > Setup > Authorize Strava" to reconnect your Strava account.'
  );
}

// Create raw_data sheet if it doesn't exist.
function setupRidesSheet() {
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  const sheetName = 'raw_data';

  if (spreadsheet.getSheetByName(sheetName)) {
    ui.alert(`The sheet "${sheetName}" already exists. Next step: run "Strava > Setup > Get all rides" or "Strava > Update > Get new rides".`);
    return;
  }

  const headers = [[
    'Date', 'Name', 'Time (min)', 'Distance (mi)', 'Elevation (ft)', 'Avg Speed (mph)',
    'Max Speed (mph)', 'Kilojoules', 'Avg Heart Rate', 'Max Heart Rate',
    'Gear ID', 'Athlete Count'
  ]];
  
  const sheet = spreadsheet.insertSheet(sheetName);
  sheet.getRange(1, 1, headers.length, headers[0].length).setValues(headers);
  sheet.setFrozenRows(1); // Freeze the header row for better usability

  ui.alert(`Successfully created the "${sheetName}" sheet with headers.\n\nNext step: run "Strava > Setup > Get all rides" to import your ride history.`);
}

// Creates optional roll-up sheets with starter formulas referencing raw_data.
function setupRollupSheets() {
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  const rollupDefinitions = [
    {
      name: 'monthly_data',
      headers: ['Month (YYYY-MM)', 'Rides', 'Distance (mi)', 'Elevation (ft)'],
      starterRow: [
        '',
        '=IF(A2="", "", COUNTIF(raw_data!A:A, "*"&A2&"*"))',
        '=IF(A2="", "", SUMIF(raw_data!A:A, "*"&A2&"*", raw_data!D:D))',
        '=IF(A2="", "", SUMIF(raw_data!A:A, "*"&A2&"*", raw_data!E:E))',
      ],
    },
    {
      name: 'yearly_data',
      headers: ['Year (YYYY)', 'Rides', 'Distance (mi)', 'Elevation (ft)'],
      starterRow: [
        '',
        '=IF(A2="", "", COUNTIF(raw_data!A:A, "*"&A2&"*"))',
        '=IF(A2="", "", SUMIF(raw_data!A:A, "*"&A2&"*", raw_data!D:D))',
        '=IF(A2="", "", SUMIF(raw_data!A:A, "*"&A2&"*", raw_data!E:E))',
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
    if (lastMessage) {
      lines.push(`Details: ${lastMessage}`);
    }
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

// Records the outcome of a sync run in script properties.
function recordSyncStatus(status, rideCount, message, interactive) {
  PropertiesService.getScriptProperties().setProperties({
    [SYNC_STATUS_KEYS.LAST_RUN_AT]: new Date().toISOString(),
    [SYNC_STATUS_KEYS.LAST_STATUS]: status,
    [SYNC_STATUS_KEYS.LAST_RIDE_COUNT]: String(rideCount),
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
    return { status: 'skipped_locked', rideCount: 0 };
  }

  try {
    if (!hasStravaCredentials()) {
      const msg = 'Strava API credentials are not configured. Run "Strava > Setup > Configure Strava API".';
      Logger.log(msg);
      if (shouldRecordStatus) {
        recordSyncStatus('missing_credentials', 0, msg, interactive);
      }
      if (interactive) {
        ui.showMissingCredentialsDialog();
      }
      return { status: 'missing_credentials', rideCount: 0 };
    }

    const service = getStravaService();
    if (!service.hasAccess()) {
      const msg = 'Strava OAuth access is expired or not authorized. Run "Strava > Setup > Authorize Strava" to reconnect.';
      Logger.log(msg);
      if (shouldRecordStatus) {
        recordSyncStatus('unauthorized', 0, msg, interactive);
      }
      if (interactive) {
        return ui.logAuthorizationUrl(service.getAuthorizationUrl());
      }
      return { status: 'unauthorized', rideCount: 0 };
    }

    const targetSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(config.sheetName);
    if (!targetSheet) {
      const msg = `Target sheet "${config.sheetName}" does not exist.`;
      Logger.log(msg);
      if (shouldRecordStatus) {
        recordSyncStatus('missing_sheet', 0, msg, interactive);
      }
      if (interactive) {
        if (config.sheetName === 'raw_data') {
          ui.alert(
            'The "raw_data" sheet does not exist yet.\n\n' +
            'Next step: run "Strava > Setup > Create rides sheet" before importing rides.'
          );
        } else {
          ui.alert(
            `The "${config.sheetName}" sheet does not exist yet.\n\n` +
            `Next step: create a sheet named "${config.sheetName}" and then re-run this menu item.`
          );
        }
      }
      return { status: 'missing_sheet', rideCount: 0 };
    }

    const rawData = config.fetcher();
    if (!rawData || (Array.isArray(rawData) && rawData.length === 0)) {
      Logger.log('No new data to process.');
      if (shouldRecordStatus) {
        recordSyncStatus('success', 0, 'No new rides to import.', interactive);
      }
      return { status: 'success', rideCount: 0 };
    }

    const formattedData = config.formatter(rawData);
    if (formattedData.length > 0) {
      writeDataToSheet(config.sheetName, formattedData, interactive);
      const msg = `Imported ${formattedData.length} new ride${formattedData.length === 1 ? '' : 's'}.`;
      Logger.log(msg);
      if (shouldRecordStatus) {
        recordSyncStatus('success', formattedData.length, msg, interactive);
      }
      return { status: 'success', rideCount: formattedData.length };
    }

    Logger.log('No data left after formatting.');
    if (shouldRecordStatus) {
      recordSyncStatus('success', 0, 'No new rides to import.', interactive);
    }
    return { status: 'success', rideCount: 0 };
  } catch (error) {
    if (error && error.code === 'UNAUTHORIZED') {
      const msg = 'Strava rejected the current authorization token (HTTP 401). Run "Strava > Setup > Reset Strava authorization" and "Strava > Setup > Authorize Strava".';
      Logger.log(msg);
      if (shouldRecordStatus) {
        recordSyncStatus('unauthorized', 0, msg, interactive);
      }
      if (interactive) {
        ui.alert(
          'Strava rejected the current authorization token (HTTP 401).\n\n' +
          'Next step: run "Strava > Setup > Reset Strava authorization" and then "Strava > Setup > Authorize Strava".'
        );
      }
      return { status: 'unauthorized', rideCount: 0 };
    }

    const errorMessage = error && error.message ? error.message : String(error);
    Logger.log(`Sync failed: ${errorMessage}`);
    if (shouldRecordStatus) {
      recordSyncStatus('error', 0, errorMessage, interactive);
    }
    if (interactive) {
      ui.alert(`Strava sync failed: ${errorMessage}`);
    }
    return { status: 'error', rideCount: 0, error: errorMessage };
  } finally {
    lock.releaseLock();
  }
}

// Converts rides data default metrics into desired format.
function formatRideData(activity) {
  return [
    activity.start_date_local,
    activity.name,
    activity.moving_time / 60, // to minutes
    activity.distance * METERS_TO_MILES,
    activity.total_elevation_gain * METERS_TO_FEET,
    activity.average_speed * M_PER_S_TO_MPH,
    activity.max_speed * M_PER_S_TO_MPH,
    activity.kilojoules,
    activity.average_heartrate,
    activity.max_heartrate,
    activity.gear_id,
    activity.athlete_count,
  ];
}

// Formats segment efforts data.
function formatSegmentEffortData(efforts, segmentId) {
  return efforts.map(effort => [
    segmentId,
    effort.start_date_local,
    effort.elapsed_time,
  ]);
}

// Writes data to sheet.
function writeDataToSheet(sheetName, data, interactive = true) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);
  if (!sheet) {
    const nextStep = sheetName === 'raw_data'
      ? 'run "Strava > Setup > Create rides sheet"'
      : `create a sheet named "${sheetName}"`;
    const message = `Cannot write data because the "${sheetName}" sheet is missing.\n\nNext step: ${nextStep} and try again.`;
    Logger.log(message);
    if (interactive) {
      ui.alert(message);
    }
    return;
  }
  sheet.getRange(sheet.getLastRow() + 1, 1, data.length, data[0].length).setValues(data);
}

// Fetches the epoch time from your last ride.
function getLastRideEpoch() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('raw_data');
  
  // If sheet doesn't exist or has only a header, fetch all activities.
  if (!sheet || sheet.getLastRow() <= 1) {
    Logger.log('No activities found. Defaulting to fetch all activities.');
    return 0;
  }

  const lastRow = sheet.getLastRow();
  const lastDateString = sheet.getRange(lastRow, 1).getValue();
  const lastEpoch = convertToEpoch(lastDateString);

  // Adjust for PT.
  return lastEpoch + PT_OFFSET_SECONDS
;
}

// Converts a date string to epoch time.
function convertToEpoch(dateString) {
  if (!dateString) return 0;
  
  const milliseconds = Date.parse(dateString);

  // Return epoch in seconds, or 0 if parsing fails.
  return isNaN(milliseconds) ? 0 : milliseconds / 1000;
}

const stravaApi = {
  // Fetches any activities after the last recorded activity.
  fetchAthleteActivities() {
    const lastRideEpoch = getLastRideEpoch();
    const endpoint = `/athlete/activities?after=${lastRideEpoch}&per_page=200`;
    return this._fetch(endpoint);
  },

  // Fetches all activities from the user's Strava history using the paginated fetcher.
  fetchAllAthleteActivities() {
    const baseEndpoint = '/athlete/activities';
    const allActivities = this._fetchAllPages(baseEndpoint);
    Logger.log(`Finished fetching. Total activities found: ${allActivities.length}`);
    return allActivities;
  },

  // Fetches all efforts for a given segment using the paginated fetcher.
  fetchSegmentEfforts(segmentId) {
    const baseEndpoint = `/segments/${segmentId}/all_efforts`;
    const allEfforts = this._fetchAllPages(baseEndpoint);
    Logger.log(`Finished fetching. Total efforts found for segment ${segmentId}: ${allEfforts.length}`);

    // Attach segmentId to the response for later use in the formatter.
    return allEfforts.length > 0 ? {
      efforts: allEfforts,
      segmentId
    } : null;
  },

  // Utility for fetching all pages for an endpoint from the Strava API.
  _fetchAllPages(baseEndpoint) {
    let allItems = [];
    let page = 1;
    let moreData = true;

    while (moreData) {
      const endpoint = `${baseEndpoint}?page=${page}&per_page=200`;
      Logger.log(`Fetching page ${page} for ${baseEndpoint}...`);
      const items = this._fetch(endpoint);

      if (items && items.length > 0) {
        allItems = allItems.concat(items);
        page++;
      } else {
        moreData = false;
      }
    }
    return allItems;
  },

  // Utility for fetching a page from the Strava API.
  _fetch(endpoint) {
    const service = getStravaService();
    const options = {
      headers: {
        Authorization: `Bearer ${service.getAccessToken()}`
      },
      muteHttpExceptions: true,
    };
    const response = UrlFetchApp.fetch(`${API_BASE_URL}${endpoint}`, options);
    const responseCode = response.getResponseCode();

    if (responseCode === 200) {
      return JSON.parse(response.getContentText());
    }

    Logger.log(`API request failed for ${endpoint} with status ${responseCode}: ${response.getContentText()}`);
    if (responseCode === 401) {
      const authError = new Error(`Strava API returned HTTP 401 for ${endpoint}`);
      authError.code = 'UNAUTHORIZED';
      throw authError;
    }
    const apiError = new Error(`Strava API request failed with HTTP ${responseCode} for ${endpoint}`);
    apiError.code = 'API_ERROR';
    throw apiError;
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

  // Shows a pop-up alert box in the spreadsheet.
  alert(message) {
    SpreadsheetApp.getUi().alert(message);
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
