import fs from 'node:fs';
import path from 'node:path';
import { types } from 'node:util';
import vm from 'node:vm';
import { describe, it, expect, vi } from 'vitest';

const CODE_PATH = path.resolve(process.cwd(), 'code.js');
const OAUTH_PATH = path.resolve(process.cwd(), 'oauth.js');
const CODE_SOURCE = fs.readFileSync(CODE_PATH, 'utf8');
const OAUTH_SOURCE = fs.readFileSync(OAUTH_PATH, 'utf8');

function createPropertiesStore(initial = {}) {
  const store = { ...initial };
  return {
    store,
    getProperty: vi.fn((key) => (Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null)),
    setProperty: vi.fn((key, value) => {
      store[key] = String(value);
    }),
    setProperties: vi.fn((props) => {
      Object.entries(props).forEach(([k, v]) => {
        store[k] = String(v);
      });
    }),
    deleteProperty: vi.fn((key) => {
      delete store[key];
    }),
  };
}

function createMockSheet(name, initialRows = [['Date', 'Name', 'Time (min)', 'Distance (mi)', 'Elevation (ft)', 'Avg Speed (mph)', 'Max Speed (mph)', 'Kilojoules', 'Avg Heart Rate', 'Max Heart Rate', 'Gear ID', 'Athlete Count']]) {
  const rows = initialRows.map((r) => [...r]);
  return {
    name,
    rows,
    getLastRow: vi.fn(() => rows.length),
    getRange: vi.fn((row, col, numRows = 1, numCols = 1) => ({
      getValue: vi.fn(() => (rows[row - 1] ? rows[row - 1][col - 1] : '')),
      setValues: vi.fn((values) => {
        for (let i = 0; i < values.length; i++) {
          rows[row - 1 + i] = [...values[i]];
        }
      }),
    })),
    setFrozenRows: vi.fn(),
  };
}

function createHttpResponse(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    getResponseCode: () => status,
    getContentText: () => text,
    getHeaders: () => headers,
  };
}

function makeRide(id, type = 'Ride') {
  return {
    id,
    type,
    start_date_local: `2025-01-01T08:00:00Z`,
    name: `Activity ${id}`,
    moving_time: 3600,
    distance: 16093.4,
    total_elevation_gain: 304.8,
    average_speed: 5,
    max_speed: 10,
    kilojoules: 500,
    average_heartrate: 145,
    max_heartrate: 175,
    gear_id: 'b123',
    athlete_count: 1,
  };
}

function makeEffort(id) {
  return {
    id,
    start_date_local: `2025-01-02T09:00:00Z`,
    elapsed_time: 120 + id,
  };
}

function createAppsScriptEnv(options = {}) {
  const userProps = createPropertiesStore({
    STRAVA_CLIENT_ID: 'client-id',
    STRAVA_CLIENT_SECRET: 'client-secret',
    ...(options.userProperties || {}),
  });
  const scriptProps = createPropertiesStore(options.scriptProperties || {});

  const rawDataSheet = options.rawDataSheet !== undefined
    ? options.rawDataSheet
    : createMockSheet('raw_data');
  const segmentSheet = options.segmentSheet !== undefined
    ? options.segmentSheet
    : createMockSheet('segment_effort_data', [['Segment ID', 'Date', 'Elapsed Time']]);

  const sheets = {};
  if (rawDataSheet) sheets.raw_data = rawDataSheet;
  if (segmentSheet) sheets.segment_effort_data = segmentSheet;

  const uiAlerts = [];
  const uiPromptResult = options.uiPromptResult || {
    getSelectedButton: () => 'OK',
    getResponseText: () => '99999',
  };

  const mockUi = {
    Button: { OK: 'OK', CANCEL: 'CANCEL' },
    ButtonSet: { OK_CANCEL: 'OK_CANCEL' },
    alert: vi.fn((msg) => uiAlerts.push(msg)),
    prompt: vi.fn(() => uiPromptResult),
    showModalDialog: vi.fn(),
  };

  const logs = [];
  const sleepCalls = [];
  const fetchMock = vi.fn(options.fetchImpl || (() => createHttpResponse(200, [])));
  let currentTime = options.initialTime !== undefined ? options.initialTime : 1_000_000;

  const RealDate = Date;
  class MockDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) {
        super(currentTime);
      } else {
        super(...args);
      }
    }
    static now() {
      return currentTime;
    }
  }

  const oauthService = {
    hasAccess: vi.fn(() => options.hasAccess !== false),
    getAccessToken: vi.fn(() => 'test-access-token'),
    getAuthorizationUrl: vi.fn(() => 'https://www.strava.com/oauth/authorize?test=1'),
    reset: vi.fn(),
    handleCallback: vi.fn(() => true),
  };

  const serviceBuilder = {
    setAuthorizationBaseUrl() { return this; },
    setTokenUrl() { return this; },
    setClientId() { return this; },
    setClientSecret() { return this; },
    setCallbackFunction() { return this; },
    setPropertyStore() { return this; },
    setCache() { return this; },
    setLock() { return this; },
    setScope() { return oauthService; },
  };

  const lock = {
    tryLock: vi.fn(() => true),
    releaseLock: vi.fn(),
  };

  const sandbox = {
    Date: MockDate,
    UrlFetchApp: { fetch: fetchMock },
    Utilities: {
      sleep: vi.fn((ms) => {
        sleepCalls.push(ms);
        if (options.advanceTimeOnSleep) {
          currentTime += ms;
        }
      }),
    },
    Logger: {
      log: vi.fn((msg) => logs.push(String(msg))),
    },
    PropertiesService: {
      getUserProperties: vi.fn(() => userProps),
      getScriptProperties: vi.fn(() => scriptProps),
    },
    SpreadsheetApp: {
      getActiveSpreadsheet: vi.fn(() => ({
        getSheetByName: vi.fn((name) => sheets[name] || null),
        insertSheet: vi.fn((name) => {
          const s = createMockSheet(name, []);
          sheets[name] = s;
          return s;
        }),
      })),
      getUi: vi.fn(() => {
        if (options.throwOnGetUi) {
          throw new Error('Cannot call SpreadsheetApp.getUi() from this context.');
        }
        return mockUi;
      }),
    },
    LockService: {
      getScriptLock: vi.fn(() => lock),
      getUserLock: vi.fn(() => lock),
    },
    CacheService: {
      getUserCache: vi.fn(() => ({})),
    },
    ScriptApp: {
      getScriptId: vi.fn(() => 'script-123'),
      getProjectTriggers: vi.fn(() => []),
      deleteTrigger: vi.fn(),
      newTrigger: vi.fn(),
    },
    HtmlService: {
      createHtmlOutput: vi.fn(() => ({
        setWidth() { return this; },
        setHeight() { return this; },
      })),
    },
    OAuth2: {
      createService: vi.fn(() => serviceBuilder),
      getRedirectUri: vi.fn(() => 'https://script.google.com/macros/d/script-123/usercallback'),
    },
    console,
  };

  const context = vm.createContext(sandbox);
  vm.runInContext(OAUTH_SOURCE, context, { filename: 'oauth.js' });
  vm.runInContext(CODE_SOURCE, context, { filename: 'code.js' });

  return {
    context,
    stravaApi: vm.runInContext('stravaApi', context),
    ui: vm.runInContext('ui', context),
    CONFIG: vm.runInContext('CONFIG', context),
    fetchMock,
    sleepCalls,
    logs,
    userProps,
    scriptProps,
    rawDataSheet,
    segmentSheet,
    uiAlerts,
    mockUi,
    setTime(ms) {
      currentTime = ms;
    },
    advanceTime(ms) {
      currentTime += ms;
    },
  };
}

describe('stravaApi._fetch structured HTTP errors and rate limits', () => {
  it('throws a structured UNAUTHORIZED error with status, endpoint, and truncated body on HTTP 401 without retrying', () => {
    const longBody = 'unauthorized-' + 'x'.repeat(300);
    const env = createAppsScriptEnv({
      fetchImpl: () => createHttpResponse(401, longBody),
    });

    let caught;
    try {
      env.stravaApi._fetch('/athlete/activities?page=1&per_page=200');
    } catch (err) {
      caught = err;
    }

    expect(types.isNativeError(caught)).toBe(true);
    expect(caught.code).toBe('UNAUTHORIZED');
    expect(caught.status).toBe(401);
    expect(caught.endpoint).toBe('/athlete/activities?page=1&per_page=200');
    expect(caught.body.length).toBeLessThanOrEqual(203);
    expect(caught.body.endsWith('...')).toBe(true);
    expect(caught.message).toContain('401');
    expect(caught.message).toContain('/athlete/activities?page=1&per_page=200');
    expect(env.fetchMock).toHaveBeenCalledTimes(1);
    expect(env.sleepCalls).toEqual([]);
  });

  it('throws a structured API_ERROR on non-retryable 4xx responses (e.g., 404)', () => {
    const env = createAppsScriptEnv({
      fetchImpl: () => createHttpResponse(404, '{"message":"Resource Not Found"}'),
    });

    let caught;
    try {
      env.stravaApi._fetch('/segments/123/all_efforts');
    } catch (err) {
      caught = err;
    }

    expect(types.isNativeError(caught)).toBe(true);
    expect(caught.code).toBe('API_ERROR');
    expect(caught.status).toBe(404);
    expect(caught.endpoint).toBe('/segments/123/all_efforts');
    expect(caught.body).toContain('Resource Not Found');
    expect(env.fetchMock).toHaveBeenCalledTimes(1);
    expect(env.sleepCalls).toEqual([]);
  });

  it('retries transient 5xx responses with bounded exponential backoff and succeeds on recovery', () => {
    let callCount = 0;
    const env = createAppsScriptEnv({
      fetchImpl: () => {
        callCount++;
        if (callCount <= 2) {
          return createHttpResponse(503, 'Service Unavailable');
        }
        return createHttpResponse(200, [makeRide(1)], {
          'X-RateLimit-Usage': '10,100',
          'X-RateLimit-Limit': '100,1000',
        });
      },
    });

    const data = env.stravaApi._fetch('/athlete/activities?page=1&per_page=200');
    expect(data).toHaveLength(1);
    expect(env.fetchMock).toHaveBeenCalledTimes(3);
    expect(env.sleepCalls).toEqual([1000, 2000]);
  });

  it('throws structured API_ERROR after exhausting bounded retries on persistent 500', () => {
    const env = createAppsScriptEnv({
      fetchImpl: () => createHttpResponse(500, 'Internal Server Error'),
    });

    let caught;
    try {
      env.stravaApi._fetch('/athlete/activities');
    } catch (err) {
      caught = err;
    }

    expect(caught.code).toBe('API_ERROR');
    expect(caught.status).toBe(500);
    expect(caught.endpoint).toBe('/athlete/activities');
    expect(env.fetchMock).toHaveBeenCalledTimes(4); // 1 initial + 3 retries
    expect(env.sleepCalls).toEqual([1000, 2000, 4000]);
  });

  it('aborts immediately on HTTP 429 when X-RateLimit-Usage indicates quota is full', () => {
    const env = createAppsScriptEnv({
      fetchImpl: () => createHttpResponse(429, '{"message":"Rate Limit Exceeded"}', {
        'X-RateLimit-Usage': '100,500',
        'X-RateLimit-Limit': '100,1000',
      }),
    });

    let caught;
    try {
      env.stravaApi._fetch('/athlete/activities');
    } catch (err) {
      caught = err;
    }

    expect(caught.code).toBe('RATE_LIMIT');
    expect(caught.status).toBe(429);
    expect(caught.rateLimit.quotaFull).toBe(true);
    expect(env.fetchMock).toHaveBeenCalledTimes(1);
    expect(env.sleepCalls).toEqual([]);
  });

  it('retries transient HTTP 429 with bounded backoff when quota headers are not full', () => {
    let calls = 0;
    const env = createAppsScriptEnv({
      fetchImpl: () => {
        calls++;
        if (calls === 1) {
          return createHttpResponse(429, 'Too Many Requests', {
            'X-RateLimit-Usage': '40,200',
            'X-RateLimit-Limit': '100,1000',
          });
        }
        return createHttpResponse(200, [makeRide(7)], {
          'X-RateLimit-Usage': '41,201',
          'X-RateLimit-Limit': '100,1000',
        });
      },
    });

    const result = env.stravaApi._fetch('/athlete/activities');
    expect(result).toHaveLength(1);
    expect(env.fetchMock).toHaveBeenCalledTimes(2);
    expect(env.sleepCalls).toEqual([1000]);
  });

  it('throttles via Utilities.sleep when X-RateLimit-Usage approaches limit on HTTP 200', () => {
    const env = createAppsScriptEnv({
      fetchImpl: () => createHttpResponse(200, [makeRide(1)], {
        'x-ratelimit-usage': '90, 500',
        'x-ratelimit-limit': '100, 1000',
      }),
    });

    const result = env.stravaApi._fetch('/athlete/activities');
    expect(result).toHaveLength(1);
    expect(env.sleepCalls).toEqual([1000]);
  });

  it('handles missing or malformed X-RateLimit headers safely without crashing', () => {
    const malformedCases = [
      {},
      { 'X-RateLimit-Usage': 'bad-value', 'X-RateLimit-Limit': '100,1000' },
      { 'X-RateLimit-Usage': '10', 'X-RateLimit-Limit': '100,1000' },
      { 'X-RateLimit-Usage': '10,20', 'X-RateLimit-Limit': '0,1000' },
      { 'X-RateLimit-Usage': 'NaN,20', 'X-RateLimit-Limit': '100,1000' },
    ];

    malformedCases.forEach((headers) => {
      const env = createAppsScriptEnv({
        fetchImpl: () => createHttpResponse(200, [makeRide(1)], headers),
      });
      const result = env.stravaApi._fetch('/athlete/activities');
      expect(result).toHaveLength(1);
      expect(env.stravaApi._lastRateLimit).toBeNull();
    });
  });
});

describe('stravaApi._fetchAllPages early stop, rate-limit pause, and time budget', () => {
  it('stops immediately on a partial final page (< 200 items) without sending a trailing request', () => {
    const page1 = Array.from({ length: 200 }, (_, i) => makeRide(i + 1));
    const page2 = Array.from({ length: 42 }, (_, i) => makeRide(201 + i));

    const env = createAppsScriptEnv({
      fetchImpl: (url) => {
        if (url.includes('?page=1&')) return createHttpResponse(200, page1);
        if (url.includes('?page=2&')) return createHttpResponse(200, page2);
        throw new Error(`Unexpected extra request: ${url}`);
      },
    });

    const result = env.stravaApi._fetchAllPages('/athlete/activities');
    expect(result.items).toHaveLength(242);
    expect(result.completed).toBe(true);
    expect(result.nextPage).toBeNull();
    expect(result.stopReason).toBe('completed');
    expect(env.fetchMock).toHaveBeenCalledTimes(2);
  });

  it('pauses pagination with stopReason=rate_limit when response reports full quota', () => {
    const page1 = Array.from({ length: 200 }, (_, i) => makeRide(i + 1));

    const env = createAppsScriptEnv({
      fetchImpl: (url) => {
        if (url.includes('?page=1&')) {
          return createHttpResponse(200, page1, {
            'X-RateLimit-Usage': '100,500',
            'X-RateLimit-Limit': '100,1000',
          });
        }
        throw new Error(`Should not fetch page 2 when quota is full: ${url}`);
      },
    });

    const result = env.stravaApi._fetchAllPages('/athlete/activities');
    expect(result.items).toHaveLength(200);
    expect(result.completed).toBe(false);
    expect(result.nextPage).toBe(2);
    expect(result.stopReason).toBe('rate_limit');
    expect(env.fetchMock).toHaveBeenCalledTimes(1);
  });

  it('pauses pagination and flushes partial rows when 4.5-minute (270000 ms) time budget is reached, then resumes cleanly on next run', () => {
    const page1 = Array.from({ length: 200 }, (_, i) => makeRide(i + 1));
    const page2 = Array.from({ length: 200 }, (_, i) => makeRide(201 + i));
    const page3 = Array.from({ length: 15 }, (_, i) => makeRide(401 + i));

    let env;
    env = createAppsScriptEnv({
      initialTime: 0,
      fetchImpl: (url) => {
        if (url.includes('?page=1&')) {
          env.advanceTime(120000); // 2.0 min
          return createHttpResponse(200, page1);
        }
        if (url.includes('?page=2&')) {
          env.advanceTime(150000); // 4.5 min total (270000 ms)
          return createHttpResponse(200, page2);
        }
        if (url.includes('?page=3&')) {
          env.advanceTime(5000);
          return createHttpResponse(200, page3);
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    // First run hits 270000 ms budget after page 2.
    const firstRun = env.context.runAllRideProcessing();
    expect(firstRun.status).toBe('partial');
    expect(firstRun.rideCount).toBe(400);
    expect(firstRun.nextPage).toBe(3);
    expect(firstRun.stopReason).toBe('time_budget');
    expect(env.fetchMock).toHaveBeenCalledTimes(2);
    // 1 header row + 400 flushed rows written before pausing.
    expect(env.rawDataSheet.rows).toHaveLength(401);
    expect(env.userProps.store['STRAVA_NEXT_PAGE_/athlete/activities']).toBe('3');

    // Second run resumes cleanly from page 3 and clears cursor on completion.
    env.setTime(0);
    const secondRun = env.context.runAllRideProcessing();
    expect(secondRun.status).toBe('success');
    expect(secondRun.rideCount).toBe(15);
    expect(env.fetchMock).toHaveBeenCalledTimes(3);
    expect(env.fetchMock.mock.calls[2][0]).toContain('page=3&per_page=200');
    expect(env.rawDataSheet.rows).toHaveLength(416);
    expect(env.userProps.store['STRAVA_NEXT_PAGE_/athlete/activities']).toBeUndefined();
  });

  it('flushes page 1 and saves cursor when page 2 fails with HTTP 429 rate limit', () => {
    const page1 = Array.from({ length: 200 }, (_, i) => makeRide(i + 1));
    const env = createAppsScriptEnv({
      fetchImpl: (url) => {
        if (url.includes('?page=1&')) return createHttpResponse(200, page1);
        return createHttpResponse(429, '{"message":"Rate Limit Exceeded"}', {
          'X-RateLimit-Usage': '100,1000',
          'X-RateLimit-Limit': '100,1000',
        });
      },
    });

    const result = env.context.runAllRideProcessing();
    expect(result.status).toBe('partial');
    expect(result.rideCount).toBe(200);
    expect(result.nextPage).toBe(2);
    expect(result.stopReason).toBe('rate_limit');
    expect(env.rawDataSheet.rows).toHaveLength(201);
    expect(env.userProps.store['STRAVA_NEXT_PAGE_/athlete/activities']).toBe('2');
  });
});

describe('processData error handling, segment efforts, and headless UI guards', () => {
  it('does not treat API errors as empty data and does not save a resume cursor when zero pages succeed', () => {
    const env = createAppsScriptEnv({
      fetchImpl: () => createHttpResponse(500, 'Upstream failure'),
    });

    const result = env.context.runAllRideProcessing();
    expect(result.status).toBe('error');
    expect(result.rideCount).toBe(0);
    expect(result.error).toContain('HTTP 500');
    expect(env.rawDataSheet.rows).toHaveLength(1); // Header only
    expect(env.userProps.store['STRAVA_NEXT_PAGE_/athlete/activities']).toBeUndefined();
    expect(env.scriptProps.store.LAST_SYNC_STATUS).toBe('error');
    expect(env.uiAlerts.some((msg) => msg.includes('HTTP 500'))).toBe(true);
  });

  it('does not save a cursor or fetch when user cancels the segment ID prompt', () => {
    const env = createAppsScriptEnv({
      uiPromptResult: {
        getSelectedButton: () => 'CANCEL',
        getResponseText: () => '',
      },
    });

    const result = env.context.runSegmentEffortProcessing();
    expect(result.status).toBe('success');
    expect(result.rideCount).toBe(0);
    expect(env.fetchMock).not.toHaveBeenCalled();
    expect(Object.keys(env.userProps.store).filter((k) => k.startsWith('STRAVA_NEXT_PAGE_'))).toEqual([]);
  });

  it('formats and writes segment efforts to segment_effort_data with existing 3-column layout', () => {
    const env = createAppsScriptEnv({
      uiPromptResult: {
        getSelectedButton: () => 'OK',
        getResponseText: () => '4242',
      },
      fetchImpl: () => createHttpResponse(200, [makeEffort(1), makeEffort(2)]),
    });

    const result = env.context.runSegmentEffortProcessing();
    expect(result.status).toBe('success');
    expect(result.rideCount).toBe(2);
    expect(env.segmentSheet.rows).toHaveLength(3);
    expect(env.segmentSheet.rows[1]).toEqual(['4242', '2025-01-02T09:00:00Z', 121]);
    expect(env.segmentSheet.rows[2]).toEqual(['4242', '2025-01-02T09:00:00Z', 122]);
    expect(env.userProps.store['STRAVA_NEXT_PAGE_/segments/4242/all_efforts']).toBeUndefined();
  });

  it('preserves single-page Get new rides behavior and guards UI alerts in headless scheduled runs', () => {
    const env = createAppsScriptEnv({
      throwOnGetUi: true,
      fetchImpl: () => createHttpResponse(500, 'Server down'),
    });

    // Headless scheduled run must not crash even though SpreadsheetApp.getUi() throws.
    const result = env.context.runScheduledRideProcessing();
    expect(result.status).toBe('error');
    expect(env.scriptProps.store.LAST_SYNC_STATUS).toBe('error');
    expect(env.scriptProps.store.LAST_SYNC_MODE).toBe('scheduled');

    // Direct ui.alert call also safely logs instead of throwing when UI context is unavailable.
    expect(() => env.ui.alert('Background warning')).not.toThrow();
    expect(env.logs.some((line) => line.includes('Skipped UI alert'))).toBe(true);
  });

  it('preserves raw_data 12-column formatting for single-page Get new rides', () => {
    const env = createAppsScriptEnv({
      fetchImpl: () => createHttpResponse(200, [makeRide(10, 'Ride'), makeRide(11, 'Run')]),
    });

    const result = env.context.runRideProcessing();
    expect(result.status).toBe('success');
    expect(result.rideCount).toBe(1);
    expect(env.rawDataSheet.rows).toHaveLength(2);
    expect(env.rawDataSheet.rows[1]).toHaveLength(12);
    expect(env.rawDataSheet.rows[1][1]).toBe('Activity 10');
    expect(env.rawDataSheet.rows[1][2]).toBe(60); // 3600s -> 60 min
  });
});
