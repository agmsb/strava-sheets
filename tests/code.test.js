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
    getProperties: vi.fn(() => ({ ...store })),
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
  const numberFormats = [];
  return {
    name,
    rows,
    numberFormats,
    getLastRow: vi.fn(() => rows.length),
    getLastColumn: vi.fn(() => rows.reduce((max, r) => Math.max(max, r.length), 0)),
    getRange: vi.fn((row, col, numRows = 1, numCols = 1) => {
      const range = {
        getValue: vi.fn(() => (rows[row - 1] && rows[row - 1][col - 1] !== undefined ? rows[row - 1][col - 1] : '')),
        getValues: vi.fn(() => {
          const result = [];
          for (let i = 0; i < numRows; i++) {
            const sourceRow = rows[row - 1 + i] || [];
            const outRow = [];
            for (let j = 0; j < numCols; j++) {
              const val = sourceRow[col - 1 + j];
              outRow.push(val === undefined ? '' : val);
            }
            result.push(outRow);
          }
          return result;
        }),
        setValues: vi.fn((values) => {
          for (let i = 0; i < values.length; i++) {
            const rowIdx = row - 1 + i;
            if (!rows[rowIdx]) {
              rows[rowIdx] = [];
            }
            for (let j = 0; j < values[i].length; j++) {
              rows[rowIdx][col - 1 + j] = values[i][j];
            }
            for (let k = 0; k < rows[rowIdx].length; k++) {
              if (rows[rowIdx][k] === undefined) {
                rows[rowIdx][k] = '';
              }
            }
          }
        }),
        setNumberFormat: vi.fn((format) => {
          numberFormats.push({
            range: typeof row === 'string' ? row : { row, col, numRows, numCols },
            format,
          });
          return range;
        }),
      };
      return range;
    }),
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
  const docProps = createPropertiesStore(options.documentProperties || {});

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

  const menuItems = [];
  const createMenuBuilder = (title) => ({
    title,
    addItem: vi.fn(function (caption, fnName) {
      menuItems.push({ menu: title, caption, fnName });
      return this;
    }),
    addSubMenu: vi.fn(function () { return this; }),
    addSeparator: vi.fn(function () { return this; }),
    addToUi: vi.fn(function () { return this; }),
  });

  const mockUi = {
    Button: { OK: 'OK', CANCEL: 'CANCEL' },
    ButtonSet: { OK_CANCEL: 'OK_CANCEL' },
    alert: vi.fn((msg) => uiAlerts.push(msg)),
    prompt: vi.fn(() => uiPromptResult),
    showModalDialog: vi.fn(),
    createMenu: vi.fn((title) => createMenuBuilder(title)),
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
      getDocumentProperties: vi.fn(() => docProps),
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
    docProps,
    rawDataSheet,
    segmentSheet,
    sheets,
    uiAlerts,
    mockUi,
    menuItems,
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
    expect(env.userProps.store['STRAVA_NEXT_PAGE_/athlete/activities']).toBe(
      JSON.stringify({ page: 3, before: null })
    );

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
    expect(env.userProps.store['STRAVA_NEXT_PAGE_/athlete/activities']).toBe(
      JSON.stringify({ page: 2, before: null })
    );
  });

  it('uses before timestamp cursors for /athlete/activities so uploads and deletions between paused runs do not duplicate or skip rides', () => {
    const baseEpoch = Math.floor(Date.parse('2025-01-01T00:00:00Z') / 1000);
    const makeChronologicalRide = (id, epochOffsetSeconds) => {
      const iso = new Date((baseEpoch + epochOffsetSeconds) * 1000).toISOString().replace(/\.000Z$/, 'Z');
      return {
        ...makeRide(id),
        start_date: iso,
        start_date_local: iso,
      };
    };

    // 415 activities ordered newest-first (IDs 415 down to 1, spaced 1 hour apart).
    let remoteActivities = Array.from({ length: 415 }, (_, idx) => {
      const id = 415 - idx;
      return makeChronologicalRide(id, id * 3600);
    });

    const requestedUrls = [];
    let env;
    env = createAppsScriptEnv({
      rawDataSheet: null,
      initialTime: 0,
      fetchImpl: (url) => {
        requestedUrls.push(url);
        const parsed = new URL(url);
        const beforeParam = parsed.searchParams.get('before');
        const page = Number(parsed.searchParams.get('page') || 1);
        const perPage = Number(parsed.searchParams.get('per_page') || 200);

        let filtered = remoteActivities;
        if (beforeParam !== null) {
          const beforeEpoch = Number(beforeParam);
          filtered = filtered.filter((a) => Math.floor(Date.parse(a.start_date) / 1000) < beforeEpoch);
        }

        const start = (page - 1) * perPage;
        const slice = filtered.slice(start, start + perPage);
        env.advanceTime(150000); // 2.5 min per page -> hits 270000 ms budget after 2 pages
        return createHttpResponse(200, slice);
      },
    });

    // Run 1: fetches page 1 (IDs 415..216) and page 2 using before=epoch(216) (IDs 215..16), then pauses.
    const firstRun = env.context.runAllRideProcessing();
    const expectedAfterPage1Before = baseEpoch + 216 * 3600;
    const expectedPausedBefore = baseEpoch + 16 * 3600;

    expect(firstRun.status).toBe('partial');
    expect(firstRun.rideCount).toBe(400);
    expect(firstRun.nextPage).toBe(1);
    expect(firstRun.nextCursor).toEqual({ page: 1, before: expectedPausedBefore });
    expect(requestedUrls).toEqual([
      'https://www.strava.com/api/v3/athlete/activities?page=1&per_page=200',
      `https://www.strava.com/api/v3/athlete/activities?before=${expectedAfterPage1Before}&page=1&per_page=200`,
    ]);
    expect(env.userProps.store['STRAVA_NEXT_PAGE_/athlete/activities']).toBe(
      JSON.stringify({ page: 1, before: expectedPausedBefore })
    );

    // Mutate Strava history between paused runs: upload 3 brand-new rides and delete 5 already-synced rides.
    const newlyUploaded = [
      makeChronologicalRide(503, 503 * 3600),
      makeChronologicalRide(502, 502 * 3600),
      makeChronologicalRide(501, 501 * 3600),
    ];
    remoteActivities = [
      ...newlyUploaded,
      ...remoteActivities.filter((a) => ![410, 405, 350, 250, 200].includes(a.id)),
    ];

    // Run 2: resumes with before=epoch(16)&page=1 and fetches exact remaining 15 rides (IDs 15..1).
    env.setTime(0);
    const secondRun = env.context.runAllRideProcessing();
    expect(secondRun.status).toBe('success');
    expect(secondRun.rideCount).toBe(15);
    expect(requestedUrls[2]).toBe(
      `https://www.strava.com/api/v3/athlete/activities?before=${expectedPausedBefore}&page=1&per_page=200`
    );
    expect(env.userProps.store['STRAVA_NEXT_PAGE_/athlete/activities']).toBeUndefined();

    // All 415 original rides were written exactly once (no duplicates, no skipped rides).
    const writtenIds = env.sheets.raw_data.rows.slice(1).map((r) => r[12]);
    expect(writtenIds).toHaveLength(415);
    expect(new Set(writtenIds).size).toBe(415);
    for (let id = 1; id <= 415; id++) {
      expect(writtenIds).toContain(id);
    }
  });

  it('increments page under the same before anchor when all items on a full page share identical timestamps, then advances before when older items appear', () => {
    const tNew = Math.floor(Date.parse('2025-02-01T10:00:00Z') / 1000);
    const tSame = Math.floor(Date.parse('2025-01-15T10:00:00Z') / 1000);
    const tOld = Math.floor(Date.parse('2025-01-01T10:00:00Z') / 1000);

    const makeAtEpoch = (id, epoch) => {
      const iso = new Date(epoch * 1000).toISOString().replace(/\.000Z$/, 'Z');
      return { ...makeRide(id), start_date: iso, start_date_local: iso };
    };

    // Page 1: distinct timestamps from tNew down to tSame + 3600 -> advances before to tSame + 3600, page=1.
    const anchor1 = tSame + 3600;
    const page1 = Array.from({ length: 200 }, (_, i) =>
      makeAtEpoch(1000 - i, i === 199 ? anchor1 : tNew - i)
    );
    // Page 2 (before=anchor1, page=1): 200 items all at tSame -> keeps before=anchor1, increments page to 2.
    const page2 = Array.from({ length: 200 }, (_, i) => makeAtEpoch(800 - i, tSame));
    // Page 3 (before=anchor1, page=2): 200 items from tSame down to tOld -> advances before to tOld, page=1.
    const page3 = Array.from({ length: 200 }, (_, i) =>
      makeAtEpoch(600 - i, i === 199 ? tOld : tSame)
    );
    // Page 4 (before=tOld, page=1): 5 final items.
    const page4 = Array.from({ length: 5 }, (_, i) => makeAtEpoch(400 - i, tOld - (i + 1) * 60));

    const urls = [];
    const env = createAppsScriptEnv({
      fetchImpl: (url) => {
        urls.push(url);
        if (url === 'https://www.strava.com/api/v3/athlete/activities?page=1&per_page=200') {
          return createHttpResponse(200, page1);
        }
        if (url === `https://www.strava.com/api/v3/athlete/activities?before=${anchor1}&page=1&per_page=200`) {
          return createHttpResponse(200, page2);
        }
        if (url === `https://www.strava.com/api/v3/athlete/activities?before=${anchor1}&page=2&per_page=200`) {
          return createHttpResponse(200, page3);
        }
        if (url === `https://www.strava.com/api/v3/athlete/activities?before=${tOld}&page=1&per_page=200`) {
          return createHttpResponse(200, page4);
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    const result = env.stravaApi.fetchAllAthleteActivities();
    expect(result.completed).toBe(true);
    expect(result.items).toHaveLength(605);
    expect(urls).toEqual([
      'https://www.strava.com/api/v3/athlete/activities?page=1&per_page=200',
      `https://www.strava.com/api/v3/athlete/activities?before=${anchor1}&page=1&per_page=200`,
      `https://www.strava.com/api/v3/athlete/activities?before=${anchor1}&page=2&per_page=200`,
      `https://www.strava.com/api/v3/athlete/activities?before=${tOld}&page=1&per_page=200`,
    ]);
  });

  it('migrates legacy integer cursors and handles malformed cursor values without throwing', () => {
    const env = createAppsScriptEnv({
      userProperties: {
        'STRAVA_NEXT_PAGE_/athlete/activities': '3',
        'STRAVA_NEXT_PAGE_/segments/123/all_efforts': '{not-valid-json',
      },
      fetchImpl: (url) => {
        if (url === 'https://www.strava.com/api/v3/athlete/activities?page=3&per_page=200') {
          return createHttpResponse(200, [makeRide(301)]);
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    expect(env.context.getPaginationCursor('/athlete/activities')).toEqual({ page: 3, before: null });
    expect(env.context.getPaginationCursor('/segments/123/all_efforts')).toEqual({ page: 1, before: null });

    const result = env.context.runAllRideProcessing();
    expect(result.status).toBe('success');
    expect(result.rideCount).toBe(1);
    expect(env.userProps.store['STRAVA_NEXT_PAGE_/athlete/activities']).toBeUndefined();
  });

  it('keeps segment efforts page-based without a before parameter when paused', () => {
    const page1 = Array.from({ length: 200 }, (_, i) => ({
      ...makeEffort(i + 1),
      start_date_local: new Date((1700000000 - i * 3600) * 1000).toISOString().replace(/\.000Z$/, 'Z'),
    }));

    const env = createAppsScriptEnv({
      uiPromptResult: {
        getSelectedButton: () => 'OK',
        getResponseText: () => '4242',
      },
      fetchImpl: (url) => {
        if (url === 'https://www.strava.com/api/v3/segments/4242/all_efforts?page=1&per_page=200') {
          return createHttpResponse(200, page1, {
            'X-RateLimit-Usage': '100,500',
            'X-RateLimit-Limit': '100,1000',
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    const result = env.context.runSegmentEffortProcessing();
    expect(result.status).toBe('partial');
    expect(result.nextCursor).toEqual({ page: 2, before: null });
    expect(env.userProps.store['STRAVA_NEXT_PAGE_/segments/4242/all_efforts']).toBe(
      JSON.stringify({ page: 2, before: null })
    );
  });
});

describe('backfill cursor reset, auth reset cleanup, and viewSyncStatus visibility', () => {
  it('registers Reset backfill progress under Strava > Setup and clears all saved cursors with confirmation alert', () => {
    const env = createAppsScriptEnv({
      userProperties: {
        'STRAVA_NEXT_PAGE_/athlete/activities': JSON.stringify({ page: 1, before: 1700000000 }),
        'STRAVA_NEXT_PAGE_/segments/4242/all_efforts': JSON.stringify({ page: 2, before: null }),
      },
    });

    env.context.onOpen();
    expect(env.menuItems).toContainEqual({
      menu: 'Setup',
      caption: 'Reset backfill progress',
      fnName: 'resetBackfillProgress',
    });

    const cleared = env.context.resetBackfillProgress();
    expect(cleared).toBe(2);
    expect(env.userProps.store['STRAVA_NEXT_PAGE_/athlete/activities']).toBeUndefined();
    expect(env.userProps.store['STRAVA_NEXT_PAGE_/segments/4242/all_efforts']).toBeUndefined();
    // Preserves non-cursor user properties.
    expect(env.userProps.store.STRAVA_CLIENT_ID).toBe('client-id');
    expect(env.uiAlerts[0]).toContain('Backfill progress has been reset.');

    // Calling again when no cursors remain reports cleanly.
    const clearedAgain = env.context.resetBackfillProgress();
    expect(clearedAgain).toBe(0);
    expect(env.uiAlerts[1]).toContain('No paused backfill progress was found.');
  });

  it('clears saved pagination cursors during resetStravaAuth', () => {
    const env = createAppsScriptEnv({
      userProperties: {
        'STRAVA_NEXT_PAGE_/athlete/activities': JSON.stringify({ page: 1, before: 1700000000 }),
        'STRAVA_NEXT_PAGE_/segments/99/all_efforts': '4',
      },
    });

    env.context.resetStravaAuth();
    expect(env.userProps.store['STRAVA_NEXT_PAGE_/athlete/activities']).toBeUndefined();
    expect(env.userProps.store['STRAVA_NEXT_PAGE_/segments/99/all_efforts']).toBeUndefined();
    expect(env.userProps.store.STRAVA_CLIENT_ID).toBe('client-id');
    expect(env.uiAlerts[0]).toContain('Strava authorization has been reset.');
  });

  it('shows pending backfill status in viewSyncStatus even after runScheduledRideProcessing overwrites LAST_SYNC_STATUS to success', () => {
    const baseEpoch = Math.floor(Date.parse('2025-05-01T00:00:00Z') / 1000);
    const page1 = Array.from({ length: 200 }, (_, i) => {
      const iso = new Date((baseEpoch - i * 3600) * 1000).toISOString().replace(/\.000Z$/, 'Z');
      return { ...makeRide(1000 - i), start_date: iso, start_date_local: iso };
    });

    const env = createAppsScriptEnv({
      rawDataSheet: null,
      fetchImpl: (url) => {
        if (url === 'https://www.strava.com/api/v3/athlete/activities?page=1&per_page=200') {
          return createHttpResponse(200, page1, {
            'X-RateLimit-Usage': '100,500',
            'X-RateLimit-Limit': '100,1000',
          });
        }
        if (url.includes('?after=')) {
          return createHttpResponse(200, []);
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    // 1. Backfill pauses and saves a timestamp cursor.
    const backfillResult = env.context.runAllRideProcessing();
    expect(backfillResult.status).toBe('partial');
    expect(env.scriptProps.store.LAST_SYNC_STATUS).toBe('partial');

    // 2. Scheduled incremental sync runs and overwrites ScriptProperties LAST_SYNC_STATUS to 'success'.
    const scheduledResult = env.context.runScheduledRideProcessing();
    expect(scheduledResult.status).toBe('success');
    expect(env.scriptProps.store.LAST_SYNC_STATUS).toBe('success');
    expect(env.scriptProps.store.LAST_SYNC_MODE).toBe('scheduled');

    // 3. viewSyncStatus still surfaces the unfinished backfill from UserProperties.
    env.context.viewSyncStatus();
    const statusMessage = env.uiAlerts[env.uiAlerts.length - 1];
    expect(statusMessage).toContain('Status: success');
    expect(statusMessage).toContain('Backfill status: Paused on /athlete/activities');
    expect(statusMessage).toContain('Strava > Setup > Get all rides');
    expect(statusMessage).toContain('Strava > Setup > Reset backfill progress');

    // 4. After resetting backfill progress, viewSyncStatus no longer shows Backfill status.
    env.context.resetBackfillProgress();
    env.context.viewSyncStatus();
    const clearedStatusMessage = env.uiAlerts[env.uiAlerts.length - 1];
    expect(clearedStatusMessage).not.toContain('Backfill status:');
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

  it('formats and writes segment efforts to segment_effort_data with 4-column layout including Effort ID', () => {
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
    expect(env.segmentSheet.rows[0]).toEqual(['Segment ID', 'Date', 'Elapsed Time', 'Effort ID']);
    expect(env.segmentSheet.rows[1]).toEqual(['4242', '2025-01-02T09:00:00Z', 121, 1]);
    expect(env.segmentSheet.rows[2]).toEqual(['4242', '2025-01-02T09:00:00Z', 122, 2]);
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

  it('writes 14-column raw_data rows for multi-sport activities on single-page Get new rides', () => {
    const env = createAppsScriptEnv({
      fetchImpl: () => createHttpResponse(200, [makeRide(10, 'Ride'), makeRide(11, 'Run')]),
    });

    const result = env.context.runRideProcessing();
    expect(result.status).toBe('success');
    expect(result.rideCount).toBe(2);
    expect(env.rawDataSheet.rows).toHaveLength(3);
    expect(env.rawDataSheet.rows[1]).toHaveLength(14);
    expect(env.rawDataSheet.rows[1][1]).toBe('Activity 10');
    expect(env.rawDataSheet.rows[1][2]).toBe(60); // 3600s -> 60 min
    expect(env.rawDataSheet.rows[1][12]).toBe(10); // Activity ID
    expect(env.rawDataSheet.rows[1][13]).toBe('Ride'); // Sport Type
    expect(env.rawDataSheet.rows[2][12]).toBe(11);
    expect(env.rawDataSheet.rows[2][13]).toBe('Run');
  });
});

describe('sheet auto-initialization, schema upgrades, multi-sport, normalization, and deduplication', () => {
  it('auto-initializes raw_data with frozen 14-column headers on a blank spreadsheet without throwing', () => {
    const env = createAppsScriptEnv({
      rawDataSheet: null,
      fetchImpl: () => createHttpResponse(200, [makeRide(101, 'Ride')]),
    });

    const result = env.context.runAllRideProcessing();
    expect(result.status).toBe('success');
    expect(result.rideCount).toBe(1);
    expect(env.sheets.raw_data).toBeDefined();
    expect(env.sheets.raw_data.setFrozenRows).toHaveBeenCalledWith(1);
    expect(env.sheets.raw_data.rows[0]).toEqual([
      'Date', 'Name', 'Time (min)', 'Distance (mi)', 'Elevation (ft)', 'Avg Speed (mph)',
      'Max Speed (mph)', 'Kilojoules', 'Avg Heart Rate', 'Max Heart Rate',
      'Gear ID', 'Athlete Count', 'Activity ID', 'Sport Type',
    ]);
    expect(env.sheets.raw_data.rows).toHaveLength(2);
    expect(env.sheets.raw_data.rows[1][12]).toBe(101);
    expect(env.sheets.raw_data.rows[1][13]).toBe('Ride');
  });

  it('auto-initializes segment_effort_data with frozen 4-column headers on a blank spreadsheet without throwing', () => {
    const env = createAppsScriptEnv({
      segmentSheet: null,
      uiPromptResult: {
        getSelectedButton: () => 'OK',
        getResponseText: () => '7777',
      },
      fetchImpl: () => createHttpResponse(200, [makeEffort(501), makeEffort(502)]),
    });

    const result = env.context.runSegmentEffortProcessing();
    expect(result.status).toBe('success');
    expect(result.rideCount).toBe(2);
    expect(env.sheets.segment_effort_data).toBeDefined();
    expect(env.sheets.segment_effort_data.setFrozenRows).toHaveBeenCalledWith(1);
    expect(env.sheets.segment_effort_data.rows[0]).toEqual([
      'Segment ID', 'Date', 'Elapsed Time (s)', 'Effort ID',
    ]);
    expect(env.sheets.segment_effort_data.rows).toHaveLength(3);
    expect(env.sheets.segment_effort_data.rows[1]).toEqual(['7777', '2025-01-02T09:00:00Z', 621, 501]);
    expect(env.sheets.segment_effort_data.rows[2]).toEqual(['7777', '2025-01-02T09:00:00Z', 622, 502]);
  });

  it('deduplicates rows when runAllRideProcessing is executed twice in a row', () => {
    const activities = [makeRide(1, 'Ride'), makeRide(2, 'Ride'), makeRide(3, 'Run')];
    const env = createAppsScriptEnv({
      rawDataSheet: null,
      fetchImpl: () => createHttpResponse(200, activities),
    });

    const firstRun = env.context.runAllRideProcessing();
    expect(firstRun.status).toBe('success');
    expect(firstRun.rideCount).toBe(3);
    expect(env.sheets.raw_data.rows).toHaveLength(4); // 1 header + 3 rows

    const secondRun = env.context.runAllRideProcessing();
    expect(secondRun.status).toBe('success');
    expect(secondRun.rideCount).toBe(0);
    expect(env.sheets.raw_data.rows).toHaveLength(4); // zero duplicates
  });

  it('deduplicates rows when runSegmentEffortProcessing is executed twice for the same segment ID', () => {
    const env = createAppsScriptEnv({
      segmentSheet: null,
      uiPromptResult: {
        getSelectedButton: () => 'OK',
        getResponseText: () => '8888',
      },
      fetchImpl: () => createHttpResponse(200, [makeEffort(9001), makeEffort(9002)]),
    });

    const firstRun = env.context.runSegmentEffortProcessing();
    expect(firstRun.status).toBe('success');
    expect(firstRun.rideCount).toBe(2);
    expect(env.sheets.segment_effort_data.rows).toHaveLength(3);

    const secondRun = env.context.runSegmentEffortProcessing();
    expect(secondRun.status).toBe('success');
    expect(secondRun.rideCount).toBe(0);
    expect(env.sheets.segment_effort_data.rows).toHaveLength(3); // zero duplicate Effort IDs
  });

  it('exports VirtualRide, GravelRide, EBikeRide, and Run with sport_type fallback to type', () => {
    const activities = [
      { ...makeRide(201, 'Ride'), sport_type: 'VirtualRide' },
      { ...makeRide(202, 'Ride'), sport_type: 'GravelRide' },
      { ...makeRide(203, 'Ride'), sport_type: 'EBikeRide' },
      { ...makeRide(204, 'Run'), sport_type: 'Run' },
      { ...makeRide(205, 'Swim') }, // no sport_type -> falls back to type
    ];

    const env = createAppsScriptEnv({
      rawDataSheet: null,
      fetchImpl: () => createHttpResponse(200, activities),
    });

    const result = env.context.runAllRideProcessing();
    expect(result.status).toBe('success');
    expect(result.rideCount).toBe(5);

    const exported = env.sheets.raw_data.rows.slice(1).map((r) => ({ id: r[12], sport: r[13] }));
    expect(exported).toEqual([
      { id: 201, sport: 'VirtualRide' },
      { id: 202, sport: 'GravelRide' },
      { id: 203, sport: 'EBikeRide' },
      { id: 204, sport: 'Run' },
      { id: 205, sport: 'Swim' },
    ]);
  });

  it('normalizes missing optional fields to empty strings and rounds converted numeric metrics to 2 decimal places', () => {
    const activity = {
      id: 301,
      type: 'Ride',
      sport_type: 'GravelRide',
      start_date_local: '2025-03-10T07:15:00Z',
      name: 'Morning Gravel',
      moving_time: 5000, // 83.3333... min -> 83.33
      distance: 12345, // 7.67082... mi -> 7.67
      total_elevation_gain: 123.45, // 405.019698 ft -> 405.02
      average_speed: 6.789, // 15.18658... mph -> 15.19
      max_speed: 12.345, // 27.61502... mph -> 27.62
      kilojoules: undefined,
      average_heartrate: null,
      max_heartrate: undefined,
      gear_id: null,
      athlete_count: undefined,
    };

    const env = createAppsScriptEnv({
      rawDataSheet: null,
      fetchImpl: () => createHttpResponse(200, [activity]),
    });

    env.context.runAllRideProcessing();
    const row = env.sheets.raw_data.rows[1];
    expect(row).toEqual([
      '2025-03-10T07:15:00Z',
      'Morning Gravel',
      83.33,
      7.67,
      405.02,
      15.19,
      27.62,
      '',
      '',
      '',
      '',
      '',
      301,
      'GravelRide',
    ]);
  });

  it('upgrades a 12-column legacy raw_data sheet in place without shifting A-L and deduplicates historical rows via Date+Name fallback', () => {
    const legacyHeaders = [
      'Date', 'Name', 'Time (min)', 'Distance (mi)', 'Elevation (ft)', 'Avg Speed (mph)',
      'Max Speed (mph)', 'Kilojoules', 'Avg Heart Rate', 'Max Heart Rate',
      'Gear ID', 'Athlete Count',
    ];
    const legacyRow = [
      new Date('2025-01-01T08:00:00Z'), // Date object as Google Sheets often returns
      'Activity 10',
      60,
      10,
      1000,
      11.18,
      22.37,
      500,
      145,
      175,
      'b123',
      1,
    ];
    const legacySheet = createMockSheet('raw_data', [legacyHeaders, legacyRow]);

    const env = createAppsScriptEnv({
      rawDataSheet: legacySheet,
      fetchImpl: () => createHttpResponse(200, [
        makeRide(10, 'Ride'), // matches legacy row via Date + Name fallback
        makeRide(11, 'VirtualRide'), // new activity
      ]),
    });

    const result = env.context.runAllRideProcessing();
    expect(result.status).toBe('success');
    expect(result.rideCount).toBe(1);

    // Header row upgraded in place: A-L preserved, M and N appended.
    expect(legacySheet.rows[0].slice(0, 12)).toEqual(legacyHeaders);
    expect(legacySheet.rows[0][12]).toBe('Activity ID');
    expect(legacySheet.rows[0][13]).toBe('Sport Type');

    // Legacy row in A-L is untouched and not duplicated; only Activity 11 is appended.
    expect(legacySheet.rows).toHaveLength(3);
    expect(legacySheet.rows[1][1]).toBe('Activity 10');
    expect(legacySheet.rows[2][1]).toBe('Activity 11');
    expect(legacySheet.rows[2][12]).toBe(11);
    expect(legacySheet.rows[2][13]).toBe('VirtualRide');
  });

  it('exposes setupSegmentEffortsSheet in onOpen menu and creates segment_effort_data with frozen 4-column headers', () => {
    const env = createAppsScriptEnv({ segmentSheet: null });

    env.context.onOpen();
    expect(env.menuItems).toContainEqual({
      menu: 'Setup',
      caption: 'Create rides sheet',
      fnName: 'setupRidesSheet',
    });
    expect(env.menuItems).toContainEqual({
      menu: 'Setup',
      caption: 'Create segment efforts sheet',
      fnName: 'setupSegmentEffortsSheet',
    });

    env.context.setupSegmentEffortsSheet();
    expect(env.sheets.segment_effort_data).toBeDefined();
    expect(env.sheets.segment_effort_data.setFrozenRows).toHaveBeenCalledWith(1);
    expect(env.sheets.segment_effort_data.rows[0]).toEqual([
      'Segment ID', 'Date', 'Elapsed Time (s)', 'Effort ID',
    ]);
  });
});

describe('UTC sync cursor, fallback scan, chronological backfill sorting, and incremental pagination', () => {
  it('stores the maximum UTC start_date epoch in DocumentProperties without PT offset while keeping start_date_local in column A', () => {
    // Athlete in Tokyo (UTC+9): local time is 9 hours ahead of UTC start_date.
    const tokyoRide1 = {
      ...makeRide(1001, 'Ride'),
      start_date: '2025-07-10T22:30:00Z',
      start_date_local: '2025-07-11T07:30:00Z',
    };
    const tokyoRide2 = {
      ...makeRide(1002, 'Ride'),
      start_date: '2025-07-12T00:15:00Z',
      start_date_local: '2025-07-12T09:15:00Z',
    };

    const env = createAppsScriptEnv({
      rawDataSheet: null,
      fetchImpl: () => createHttpResponse(200, [tokyoRide2, tokyoRide1]),
    });

    const result = env.context.runRideProcessing();
    expect(result.status).toBe('success');
    expect(result.rideCount).toBe(2);

    const expectedUtcEpoch = Math.floor(Date.parse('2025-07-12T00:15:00Z') / 1000);
    expect(env.docProps.store.LAST_RIDE_UTC_EPOCH).toBe(String(expectedUtcEpoch));
    expect(env.context.getLastRideEpoch()).toBe(expectedUtcEpoch);

    // Column A schema still stores start_date_local, ordered oldest-first.
    expect(env.sheets.raw_data.rows[1][0]).toBe('2025-07-11T07:30:00Z');
    expect(env.sheets.raw_data.rows[2][0]).toBe('2025-07-12T09:15:00Z');

    // Subsequent incremental sync queries Strava with the stored UTC epoch minus the 7-day lookback window (no +25200s PT offset).
    const expectedLookbackEpoch = expectedUtcEpoch - 7 * 24 * 60 * 60;
    env.context.runRideProcessing();
    expect(env.fetchMock.mock.calls[1][0]).toBe(
      `https://www.strava.com/api/v3/athlete/activities?after=${expectedLookbackEpoch}&page=1&per_page=200`
    );
  });

  it('prefers stored DocumentProperties UTC cursor over raw_data column A values', () => {
    const storedEpoch = Math.floor(Date.parse('2025-06-01T12:00:00Z') / 1000);
    const sheet = createMockSheet('raw_data', [
      ['Date', 'Name'],
      ['2025-06-01T19:00:00Z', 'Different local timestamp'],
    ]);
    const env = createAppsScriptEnv({
      rawDataSheet: sheet,
      documentProperties: { LAST_RIDE_UTC_EPOCH: String(storedEpoch) },
    });

    expect(env.context.getLastRideEpoch()).toBe(storedEpoch);
  });

  it('falls back to scanning all rows in column A of raw_data when no DocumentProperties cursor exists', () => {
    const sheet = createMockSheet('raw_data', [
      ['Date', 'Name'],
      ['2025-05-20T09:00:00Z', 'Newest ride at top (legacy newest-first backfill)'],
      ['', 'Blank date row'],
      ['not-a-valid-date', 'Invalid date row'],
      [new Date('2025-05-15T14:30:00Z'), 'Date object row'],
      ['2025-05-01T07:00:00Z', 'Oldest ride at bottom'],
    ]);
    const env = createAppsScriptEnv({ rawDataSheet: sheet });

    const expectedMaxEpoch = Math.floor(Date.parse('2025-05-20T09:00:00Z') / 1000);
    expect(env.context.getLastRideEpoch()).toBe(expectedMaxEpoch);
  });

  it('returns 0 from getLastRideEpoch when raw_data is missing, empty, or contains only blank/invalid dates', () => {
    const missingEnv = createAppsScriptEnv({ rawDataSheet: null });
    expect(missingEnv.context.getLastRideEpoch()).toBe(0);

    const headerOnlyEnv = createAppsScriptEnv({
      rawDataSheet: createMockSheet('raw_data', [['Date', 'Name']]),
    });
    expect(headerOnlyEnv.context.getLastRideEpoch()).toBe(0);

    const blankDatesEnv = createAppsScriptEnv({
      rawDataSheet: createMockSheet('raw_data', [
        ['Date', 'Name'],
        ['', 'Blank'],
        [null, 'Null'],
        ['invalid', 'Bad'],
      ]),
    });
    expect(blankDatesEnv.context.getLastRideEpoch()).toBe(0);
  });

  it('does not overwrite the stored UTC cursor when writeDataToSheet throws, API fails, or API returns empty results', () => {
    const initialEpoch = Math.floor(Date.parse('2025-04-01T10:00:00Z') / 1000);

    // 1. writeDataToSheet throws (simulated via setValues throwing)
    const failingSheet = createMockSheet('raw_data');
    const origGetRange = failingSheet.getRange;
    failingSheet.getRange = vi.fn((row, col, numRows, numCols) => {
      const range = origGetRange(row, col, numRows, numCols);
      if (row > 1) {
        range.setValues = vi.fn(() => {
          throw new Error('Spreadsheet write failed');
        });
      }
      return range;
    });

    const writeFailEnv = createAppsScriptEnv({
      rawDataSheet: failingSheet,
      documentProperties: { LAST_RIDE_UTC_EPOCH: String(initialEpoch) },
      fetchImpl: () => createHttpResponse(200, [{
        ...makeRide(501),
        start_date: '2025-04-10T10:00:00Z',
        start_date_local: '2025-04-10T10:00:00Z',
      }]),
    });

    const writeFailResult = writeFailEnv.context.runRideProcessing();
    expect(writeFailResult.status).toBe('error');
    expect(writeFailEnv.docProps.store.LAST_RIDE_UTC_EPOCH).toBe(String(initialEpoch));

    // 2. API fails with HTTP 500
    const apiFailEnv = createAppsScriptEnv({
      documentProperties: { LAST_RIDE_UTC_EPOCH: String(initialEpoch) },
      fetchImpl: () => createHttpResponse(500, 'Upstream error'),
    });
    const apiFailResult = apiFailEnv.context.runRideProcessing();
    expect(apiFailResult.status).toBe('error');
    expect(apiFailEnv.docProps.store.LAST_RIDE_UTC_EPOCH).toBe(String(initialEpoch));

    // 3. API returns empty array
    const emptyEnv = createAppsScriptEnv({
      documentProperties: { LAST_RIDE_UTC_EPOCH: String(initialEpoch) },
      fetchImpl: () => createHttpResponse(200, []),
    });
    const emptyResult = emptyEnv.context.runRideProcessing();
    expect(emptyResult.status).toBe('success');
    expect(emptyResult.rideCount).toBe(0);
    expect(emptyEnv.docProps.store.LAST_RIDE_UTC_EPOCH).toBe(String(initialEpoch));
  });

  it('never moves the stored UTC cursor backward when syncing older rides', () => {
    const newerEpoch = Math.floor(Date.parse('2025-08-01T12:00:00Z') / 1000);
    const env = createAppsScriptEnv({
      rawDataSheet: null,
      documentProperties: { LAST_RIDE_UTC_EPOCH: String(newerEpoch) },
      fetchImpl: () => createHttpResponse(200, [{
        ...makeRide(601),
        start_date: '2025-07-01T12:00:00Z',
        start_date_local: '2025-07-01T12:00:00Z',
      }]),
    });

    const result = env.context.runAllRideProcessing();
    expect(result.status).toBe('success');
    expect(env.docProps.store.LAST_RIDE_UTC_EPOCH).toBe(String(newerEpoch));
  });

  it('sorts backfilled activities oldest-first by UTC start_date in fetchAllAthleteActivities and saves max UTC cursor', () => {
    const newest = {
      ...makeRide(303),
      start_date: '2025-03-03T18:00:00Z',
      start_date_local: '2025-03-03T10:00:00Z',
    };
    const middle = {
      ...makeRide(302),
      start_date: '2025-03-02T18:00:00Z',
      start_date_local: '2025-03-02T10:00:00Z',
    };
    const oldest = {
      ...makeRide(301),
      start_date: '2025-03-01T18:00:00Z',
      start_date_local: '2025-03-01T10:00:00Z',
    };

    // Strava returns newest-first when omitting `after`.
    const env = createAppsScriptEnv({
      rawDataSheet: null,
      fetchImpl: () => createHttpResponse(200, [newest, middle, oldest]),
    });

    const result = env.context.runAllRideProcessing();
    expect(result.status).toBe('success');
    expect(result.rideCount).toBe(3);

    const writtenIds = env.sheets.raw_data.rows.slice(1).map((r) => r[12]);
    expect(writtenIds).toEqual([301, 302, 303]);

    const expectedMaxEpoch = Math.floor(Date.parse('2025-03-03T18:00:00Z') / 1000);
    expect(env.docProps.store.LAST_RIDE_UTC_EPOCH).toBe(String(expectedMaxEpoch));
  });

  it('uses & instead of ? in _fetchAllPages when baseEndpoint already contains query parameters', () => {
    const env = createAppsScriptEnv({
      fetchImpl: () => createHttpResponse(200, [makeRide(1)]),
    });

    const result = env.stravaApi._fetchAllPages('/athlete/activities?after=1700000000');
    expect(result.items).toHaveLength(1);
    expect(result.completed).toBe(true);
    expect(env.fetchMock).toHaveBeenCalledTimes(1);
    expect(env.fetchMock.mock.calls[0][0]).toBe(
      'https://www.strava.com/api/v3/athlete/activities?after=1700000000&page=1&per_page=200'
    );
  });

  it('paginates incremental fetchAthleteActivities across multiple pages and stops when a page returns fewer than 200 items', () => {
    const baseEpoch = Math.floor(Date.parse('2025-01-01T00:00:00Z') / 1000);
    const makeTimedRide = (index) => {
      const iso = new Date((baseEpoch + index * 3600) * 1000).toISOString().replace(/\.000Z$/, 'Z');
      return {
        ...makeRide(index),
        start_date: iso,
        start_date_local: iso,
      };
    };

    const page1 = Array.from({ length: 200 }, (_, i) => makeTimedRide(i + 1));
    const page2 = Array.from({ length: 200 }, (_, i) => makeTimedRide(201 + i));
    const page3 = Array.from({ length: 25 }, (_, i) => makeTimedRide(401 + i));

    const expectedLookbackEpoch = baseEpoch - 7 * 24 * 60 * 60;
    const env = createAppsScriptEnv({
      rawDataSheet: null,
      documentProperties: { LAST_RIDE_UTC_EPOCH: String(baseEpoch) },
      fetchImpl: (url) => {
        if (url === `https://www.strava.com/api/v3/athlete/activities?after=${expectedLookbackEpoch}&page=1&per_page=200`) {
          return createHttpResponse(200, page1);
        }
        if (url === `https://www.strava.com/api/v3/athlete/activities?after=${expectedLookbackEpoch}&page=2&per_page=200`) {
          return createHttpResponse(200, page2);
        }
        if (url === `https://www.strava.com/api/v3/athlete/activities?after=${expectedLookbackEpoch}&page=3&per_page=200`) {
          return createHttpResponse(200, page3);
        }
        throw new Error(`Unexpected request URL: ${url}`);
      },
    });

    const result = env.context.runRideProcessing();
    expect(result.status).toBe('success');
    expect(result.rideCount).toBe(425);
    expect(env.fetchMock).toHaveBeenCalledTimes(3);
    expect(env.sheets.raw_data.rows).toHaveLength(426); // 1 header + 425 rides
    expect(env.sheets.raw_data.rows[1][12]).toBe(1);
    expect(env.sheets.raw_data.rows[425][12]).toBe(425);

    const expectedFinalEpoch = baseEpoch + 425 * 3600;
    expect(env.docProps.store.LAST_RIDE_UTC_EPOCH).toBe(String(expectedFinalEpoch));
  });
});

describe('setupRollupSheets date-safe formulas and text formatting', () => {
  it('creates monthly_data and yearly_data with date-safe SUMPRODUCT formulas and plain text column A formatting', () => {
    const env = createAppsScriptEnv();

    env.context.setupRollupSheets();

    const monthly = env.sheets.monthly_data;
    expect(monthly).toBeDefined();
    expect(monthly.rows).toEqual([
      ['Month (YYYY-MM)', 'Rides', 'Distance (mi)', 'Elevation (ft)'],
      [
        '',
        '=IF(A2="", "", SUMPRODUCT(--(LEFT(TEXT(raw_data!$A$2:$A, "yyyy-mm"), 7)=LEFT(TEXT(A2, "yyyy-mm"), 7))))',
        '=IF(A2="", "", SUMPRODUCT(--(LEFT(TEXT(raw_data!$A$2:$A, "yyyy-mm"), 7)=LEFT(TEXT(A2, "yyyy-mm"), 7)), raw_data!$D$2:$D))',
        '=IF(A2="", "", SUMPRODUCT(--(LEFT(TEXT(raw_data!$A$2:$A, "yyyy-mm"), 7)=LEFT(TEXT(A2, "yyyy-mm"), 7)), raw_data!$E$2:$E))',
      ],
    ]);
    expect(monthly.numberFormats).toEqual([{ range: 'A2:A', format: '@' }]);
    expect(monthly.setFrozenRows).toHaveBeenCalledWith(1);

    const yearly = env.sheets.yearly_data;
    expect(yearly).toBeDefined();
    expect(yearly.rows).toEqual([
      ['Year (YYYY)', 'Rides', 'Distance (mi)', 'Elevation (ft)'],
      [
        '',
        '=IF(A2="", "", SUMPRODUCT(--(LEFT(TEXT(raw_data!$A$2:$A, "yyyy"), 4)=(""&A2))))',
        '=IF(A2="", "", SUMPRODUCT(--(LEFT(TEXT(raw_data!$A$2:$A, "yyyy"), 4)=(""&A2)), raw_data!$D$2:$D))',
        '=IF(A2="", "", SUMPRODUCT(--(LEFT(TEXT(raw_data!$A$2:$A, "yyyy"), 4)=(""&A2)), raw_data!$E$2:$E))',
      ],
    ]);
    expect(yearly.numberFormats).toEqual([{ range: 'A2:A', format: '@' }]);
    expect(yearly.setFrozenRows).toHaveBeenCalledWith(1);
  });

  it('keeps gear_data and friends_data formulas unchanged without applying @ number format', () => {
    const env = createAppsScriptEnv();

    env.context.setupRollupSheets();

    const gear = env.sheets.gear_data;
    expect(gear).toBeDefined();
    expect(gear.rows).toEqual([
      ['Gear ID', 'Gear Name', 'Rides', 'Distance (mi)', 'Elevation (ft)'],
      [
        '',
        '',
        '=IF(A2="", "", COUNTIF(raw_data!K:K, A2))',
        '=IF(A2="", "", SUMIF(raw_data!K:K, A2, raw_data!D:D))',
        '=IF(A2="", "", SUMIF(raw_data!K:K, A2, raw_data!E:E))',
      ],
    ]);
    expect(gear.numberFormats).toEqual([]);
    expect(gear.setFrozenRows).toHaveBeenCalledWith(1);

    const friends = env.sheets.friends_data;
    expect(friends).toBeDefined();
    expect(friends.rows).toEqual([
      ['Friend Name', 'Rides', 'Distance (mi)'],
      [
        '',
        '=IF(A2="", "", COUNTIF(raw_data!M:M, "*"&A2&"*"))',
        '=IF(A2="", "", SUMIF(raw_data!M:M, "*"&A2&"*", raw_data!D:D))',
      ],
    ]);
    expect(friends.numberFormats).toEqual([]);
    expect(friends.setFrozenRows).toHaveBeenCalledWith(1);
  });

  it('skips existing roll-up tabs without overwriting them and reports created and skipped tabs', () => {
    const env = createAppsScriptEnv();
    const existingMonthly = createMockSheet('monthly_data', [['Custom Month Header'], ['2025-01', 10]]);
    const existingGear = createMockSheet('gear_data', [['Custom Gear Header']]);
    env.sheets.monthly_data = existingMonthly;
    env.sheets.gear_data = existingGear;

    env.context.setupRollupSheets();

    expect(existingMonthly.rows).toEqual([['Custom Month Header'], ['2025-01', 10]]);
    expect(existingMonthly.numberFormats).toEqual([]);
    expect(existingMonthly.setFrozenRows).not.toHaveBeenCalled();

    expect(existingGear.rows).toEqual([['Custom Gear Header']]);
    expect(existingGear.numberFormats).toEqual([]);

    expect(env.sheets.yearly_data).toBeDefined();
    expect(env.sheets.yearly_data.numberFormats).toEqual([{ range: 'A2:A', format: '@' }]);
    expect(env.sheets.friends_data).toBeDefined();

    expect(env.uiAlerts).toHaveLength(1);
    expect(env.uiAlerts[0]).toContain('Created roll-up sheets: yearly_data, friends_data.');
    expect(env.uiAlerts[0]).toContain('Skipped existing sheets: monthly_data, gear_data.');
  });
});

describe('automatic recent lookback, in-place canonical upsert, custom column preservation, and status reporting', () => {
  const SEVEN_DAYS_SECONDS = 7 * 24 * 60 * 60;

  it('computes bounded 7-day lookback epoch and clamps at 0 for small or empty cursors', () => {
    const env = createAppsScriptEnv();
    const baseEpoch = Math.floor(Date.parse('2025-07-15T12:00:00Z') / 1000);

    expect(env.context.getIncrementalAfterEpoch(baseEpoch)).toBe(baseEpoch - SEVEN_DAYS_SECONDS);
    expect(env.context.getIncrementalAfterEpoch(1000)).toBe(0);
    expect(env.context.getIncrementalAfterEpoch(0)).toBe(0);
    expect(env.context.getIncrementalAfterEpoch(null)).toBe(0);
    expect(env.context.getIncrementalAfterEpoch(baseEpoch, 86400)).toBe(baseEpoch - 86400);
  });

  it('updates Name, Gear ID, and Sport Type in place during incremental sync without duplicates while keeping LAST_RIDE_UTC_EPOCH monotonic', () => {
    const ride1Epoch = Math.floor(Date.parse('2025-07-10T08:00:00Z') / 1000);
    const ride2Epoch = Math.floor(Date.parse('2025-07-12T08:00:00Z') / 1000);
    const ride1Initial = {
      ...makeRide(701, 'Ride'),
      sport_type: 'Ride',
      name: 'Morning Ride',
      gear_id: '',
      start_date: '2025-07-10T08:00:00Z',
      start_date_local: '2025-07-10T08:00:00Z',
    };
    const ride2Initial = {
      ...makeRide(702, 'Ride'),
      sport_type: 'Ride',
      name: 'Afternoon Ride',
      gear_id: 'b100',
      start_date: '2025-07-12T08:00:00Z',
      start_date_local: '2025-07-12T08:00:00Z',
    };

    const ride1Edited = {
      ...ride1Initial,
      name: 'Marin Headlands Gravel Loop',
      gear_id: 'b7595586',
      sport_type: 'GravelRide',
    };

    let syncRound = 0;
    const requestedUrls = [];
    const env = createAppsScriptEnv({
      rawDataSheet: null,
      fetchImpl: (url) => {
        requestedUrls.push(url);
        syncRound++;
        if (syncRound === 1) {
          return createHttpResponse(200, [ride1Initial, ride2Initial]);
        }
        // Second incremental run returns only the older edited ride inside the 7-day lookback window.
        return createHttpResponse(200, [ride1Edited]);
      },
    });

    const firstRun = env.context.runRideProcessing();
    expect(firstRun).toEqual({ status: 'success', rideCount: 2, updatedCount: 0 });
    expect(env.docProps.store.LAST_RIDE_UTC_EPOCH).toBe(String(ride2Epoch));
    expect(env.sheets.raw_data.rows).toHaveLength(3);

    // Next scheduled hourly sync queries with 7-day lookback from ride2Epoch.
    const secondRun = env.context.runScheduledRideProcessing();
    expect(secondRun).toEqual({ status: 'success', rideCount: 0, updatedCount: 1 });
    expect(requestedUrls[1]).toBe(
      `https://www.strava.com/api/v3/athlete/activities?after=${ride2Epoch - SEVEN_DAYS_SECONDS}&page=1&per_page=200`
    );

    // High-water mark stays monotonic at ride2Epoch (never moves back to ride1Epoch).
    expect(env.docProps.store.LAST_RIDE_UTC_EPOCH).toBe(String(ride2Epoch));
    expect(ride1Epoch).toBeLessThan(ride2Epoch);

    // Row 1 (index 1) was updated in place without creating duplicates; Row 2 is untouched.
    expect(env.sheets.raw_data.rows).toHaveLength(3);
    expect(env.sheets.raw_data.rows[1][1]).toBe('Marin Headlands Gravel Loop');
    expect(env.sheets.raw_data.rows[1][10]).toBe('b7595586');
    expect(env.sheets.raw_data.rows[1][12]).toBe(701);
    expect(env.sheets.raw_data.rows[1][13]).toBe('GravelRide');
    expect(env.sheets.raw_data.rows[2][1]).toBe('Afternoon Ride');
    expect(env.sheets.raw_data.rows[2][12]).toBe(702);
  });

  it('performs zero sheet writes and reports no changes when activities inside the lookback window are unchanged across Date, numeric string, and empty cell representations', () => {
    const fullHeaders = [
      'Date', 'Name', 'Time (min)', 'Distance (mi)', 'Elevation (ft)', 'Avg Speed (mph)',
      'Max Speed (mph)', 'Kilojoules', 'Avg Heart Rate', 'Max Heart Rate',
      'Gear ID', 'Athlete Count', 'Activity ID', 'Sport Type',
    ];
    // Existing row uses host Date object, formatted numeric strings, and null for optional blank fields.
    const existingRow = [
      new Date('2025-07-10T08:00:00.000Z'),
      'Steady Ride',
      '60.00',
      10,
      '1000.00',
      11.18,
      22.37,
      null,
      '',
      undefined,
      'b123',
      '1',
      '801',
      'Ride',
    ];
    const sheet = createMockSheet('raw_data', [fullHeaders, existingRow]);
    const setValuesCalls = [];
    const origGetRange = sheet.getRange;
    sheet.getRange = vi.fn((row, col, numRows, numCols) => {
      const range = origGetRange(row, col, numRows, numCols);
      const origSetValues = range.setValues;
      range.setValues = vi.fn((values) => {
        setValuesCalls.push({ row, col, numRows, numCols, values });
        return origSetValues(values);
      });
      return range;
    });

    const unchangedActivity = {
      ...makeRide(801, 'Ride'),
      sport_type: 'Ride',
      name: 'Steady Ride',
      start_date: '2025-07-10T08:00:00Z',
      start_date_local: '2025-07-10T08:00:00Z',
      kilojoules: null,
      average_heartrate: null,
      max_heartrate: undefined,
    };

    const storedEpoch = Math.floor(Date.parse('2025-07-10T08:00:00Z') / 1000);
    const env = createAppsScriptEnv({
      rawDataSheet: sheet,
      documentProperties: { LAST_RIDE_UTC_EPOCH: String(storedEpoch) },
      fetchImpl: () => createHttpResponse(200, [unchangedActivity]),
    });

    const result = env.context.runScheduledRideProcessing();
    expect(result).toEqual({ status: 'success', rideCount: 0, updatedCount: 0 });
    expect(setValuesCalls).toEqual([]);
    expect(env.scriptProps.store.LAST_SYNC_RIDE_COUNT).toBe('0');
    expect(env.scriptProps.store.LAST_SYNC_UPDATED_COUNT).toBe('0');
    expect(env.scriptProps.store.LAST_SYNC_MESSAGE).toBe('No new or updated rides.');
  });

  it('preserves user-added columns O and beyond during both incremental in-place updates and full backfills', () => {
    const headersWithCustom = [
      'Date', 'Name', 'Time (min)', 'Distance (mi)', 'Elevation (ft)', 'Avg Speed (mph)',
      'Max Speed (mph)', 'Kilojoules', 'Avg Heart Rate', 'Max Heart Rate',
      'Gear ID', 'Athlete Count', 'Activity ID', 'Sport Type',
      'Custom Notes', 'Riding Group',
    ];
    const existingRow1 = [
      '2025-01-01T08:00:00Z', 'Old Historical Name', 60, 10, 1000, 11.18, 22.37,
      500, 145, 175, 'b100', 1, 901, 'Ride',
      'Keep my historical note', 'Weekend Crew',
    ];
    const existingRow2 = [
      '2025-07-12T08:00:00Z', 'Recent Default Name', 60, 10, 1000, 11.18, 22.37,
      500, 145, 175, '', 1, 902, 'Ride',
      'Keep my recent note', 'Solo',
    ];
    const sheet = createMockSheet('raw_data', [headersWithCustom, existingRow1, existingRow2]);

    const recentEdited = {
      ...makeRide(902, 'Ride'),
      start_date: '2025-07-12T08:00:00Z',
      start_date_local: '2025-07-12T08:00:00Z',
      name: 'Recent Renamed Ride',
      gear_id: 'b999',
      sport_type: 'GravelRide',
    };
    const historicalEdited = {
      ...makeRide(901, 'Ride'),
      start_date: '2025-01-01T08:00:00Z',
      start_date_local: '2025-01-01T08:00:00Z',
      name: 'Updated Historical Name',
      gear_id: 'b200',
      sport_type: 'VirtualRide',
    };
    const brandNewRide = {
      ...makeRide(903, 'Run'),
      start_date: '2025-07-13T08:00:00Z',
      start_date_local: '2025-07-13T08:00:00Z',
      name: 'Sunday Trail Run',
      gear_id: 'g555',
      sport_type: 'TrailRun',
    };

    const env = createAppsScriptEnv({
      rawDataSheet: sheet,
      documentProperties: {
        LAST_RIDE_UTC_EPOCH: String(Math.floor(Date.parse('2025-07-12T08:00:00Z') / 1000)),
      },
      fetchImpl: (url) => {
        if (url.includes('?after=')) {
          return createHttpResponse(200, [recentEdited]);
        }
        return createHttpResponse(200, [brandNewRide, recentEdited, historicalEdited]);
      },
    });

    // 1. Incremental sync updates row 2 (ID 902) in place and leaves columns O & P intact.
    const incResult = env.context.runRideProcessing();
    expect(incResult).toEqual({ status: 'success', rideCount: 0, updatedCount: 1 });
    expect(sheet.rows[2][1]).toBe('Recent Renamed Ride');
    expect(sheet.rows[2][10]).toBe('b999');
    expect(sheet.rows[2][13]).toBe('GravelRide');
    expect(sheet.rows[2][14]).toBe('Keep my recent note');
    expect(sheet.rows[2][15]).toBe('Solo');

    // 2. Full backfill updates historical row 1 (ID 901), skips unchanged row 2 (ID 902), and appends new ride (ID 903).
    const backfillResult = env.context.runAllRideProcessing();
    expect(backfillResult).toEqual({ status: 'success', rideCount: 1, updatedCount: 1 });
    expect(sheet.rows).toHaveLength(4);
    expect(sheet.rows[1][1]).toBe('Updated Historical Name');
    expect(sheet.rows[1][10]).toBe('b200');
    expect(sheet.rows[1][13]).toBe('VirtualRide');
    expect(sheet.rows[1][14]).toBe('Keep my historical note');
    expect(sheet.rows[1][15]).toBe('Weekend Crew');
    expect(sheet.rows[2][14]).toBe('Keep my recent note');
    expect(sheet.rows[2][15]).toBe('Solo');
    expect(sheet.rows[3][12]).toBe(903);
    expect(sheet.rows[3][13]).toBe('TrailRun');
  });

  it('keeps segment_effort_data strictly append-only even if an existing Effort ID is returned with different data', () => {
    const segSheet = createMockSheet('segment_effort_data', [
      ['Segment ID', 'Date', 'Elapsed Time (s)', 'Effort ID'],
      ['4242', '2025-01-02T09:00:00Z', 121, 501],
    ]);

    const env = createAppsScriptEnv({
      segmentSheet: segSheet,
      uiPromptResult: {
        getSelectedButton: () => 'OK',
        getResponseText: () => '4242',
      },
      fetchImpl: () => createHttpResponse(200, [
        { id: 501, start_date_local: '2025-01-02T09:00:00Z', elapsed_time: 999 },
        { id: 502, start_date_local: '2025-01-03T09:00:00Z', elapsed_time: 130 },
      ]),
    });

    const result = env.context.runSegmentEffortProcessing();
    expect(result).toEqual({ status: 'success', rideCount: 1, updatedCount: 0 });
    expect(segSheet.rows).toHaveLength(3);
    expect(segSheet.rows[1][2]).toBe(121); // Existing effort was NOT overwritten
    expect(segSheet.rows[2]).toEqual(['4242', '2025-01-03T09:00:00Z', 130, 502]);
  });

  it('reports imported and updated ride counts in recordSyncStatus and viewSyncStatus for manual and scheduled runs', () => {
    const initialRide = {
      ...makeRide(950, 'Ride'),
      name: 'Original Name',
      start_date: '2025-07-10T08:00:00Z',
      start_date_local: '2025-07-10T08:00:00Z',
    };
    const editedRide = {
      ...initialRide,
      name: 'Edited Name',
    };
    const newRide = {
      ...makeRide(951, 'GravelRide'),
      sport_type: 'GravelRide',
      name: 'New Gravel Ride',
      start_date: '2025-07-11T08:00:00Z',
      start_date_local: '2025-07-11T08:00:00Z',
    };

    let call = 0;
    const env = createAppsScriptEnv({
      rawDataSheet: null,
      fetchImpl: () => {
        call++;
        if (call === 1) return createHttpResponse(200, [initialRide]);
        if (call === 2) return createHttpResponse(200, [editedRide, newRide]);
        return createHttpResponse(200, [{ ...newRide, gear_id: 'b888' }]);
      },
    });

    // Manual run 1: 1 imported, 0 updated
    env.context.runRideProcessing();
    env.context.viewSyncStatus();
    let statusAlert = env.uiAlerts[env.uiAlerts.length - 1];
    expect(statusAlert).toContain('Mode: manual');
    expect(statusAlert).toContain('Rides imported: 1');
    expect(statusAlert).toContain('Rides updated: 0');
    expect(statusAlert).toContain('Details: Imported 1 new ride.');

    // Scheduled run 2: 1 imported, 1 updated
    env.context.runScheduledRideProcessing();
    env.context.viewSyncStatus();
    statusAlert = env.uiAlerts[env.uiAlerts.length - 1];
    expect(statusAlert).toContain('Mode: scheduled');
    expect(statusAlert).toContain('Rides imported: 1');
    expect(statusAlert).toContain('Rides updated: 1');
    expect(statusAlert).toContain('Details: Imported 1 new ride and updated 1 existing ride.');

    // Manual run 3: 0 imported, 1 updated
    env.context.runRideProcessing();
    env.context.viewSyncStatus();
    statusAlert = env.uiAlerts[env.uiAlerts.length - 1];
    expect(statusAlert).toContain('Mode: manual');
    expect(statusAlert).toContain('Rides imported: 0');
    expect(statusAlert).toContain('Rides updated: 1');
    expect(statusAlert).toContain('Details: Updated 1 existing ride.');
  });

  it('cleans up stale lookback pagination cursors without disturbing a paused full backfill cursor', () => {
    const storedEpoch = Math.floor(Date.parse('2025-07-15T12:00:00Z') / 1000);
    const env = createAppsScriptEnv({
      rawDataSheet: null,
      documentProperties: { LAST_RIDE_UTC_EPOCH: String(storedEpoch) },
      userProperties: {
        'STRAVA_NEXT_PAGE_/athlete/activities': JSON.stringify({ page: 1, before: 1700000000 }),
        'STRAVA_NEXT_PAGE_/athlete/activities?after=1750000000': JSON.stringify({ page: 2, before: null }),
      },
      fetchImpl: () => createHttpResponse(200, []),
    });

    const result = env.context.runScheduledRideProcessing();
    expect(result).toEqual({ status: 'success', rideCount: 0, updatedCount: 0 });
    // Orphaned lookback cursor is cleaned up.
    expect(env.userProps.store['STRAVA_NEXT_PAGE_/athlete/activities?after=1750000000']).toBeUndefined();
    // Paused full backfill cursor is preserved.
    expect(env.userProps.store['STRAVA_NEXT_PAGE_/athlete/activities']).toBe(
      JSON.stringify({ page: 1, before: 1700000000 })
    );
  });
});
