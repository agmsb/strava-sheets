import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, it, expect, vi } from 'vitest';

const CODE_PATH = path.resolve(process.cwd(), 'code.js');
const OAUTH_PATH = path.resolve(process.cwd(), 'oauth.js');
const CODE_SOURCE = fs.readFileSync(CODE_PATH, 'utf8');
const OAUTH_SOURCE = fs.readFileSync(OAUTH_PATH, 'utf8');

function createUiTestEnv(options = {}) {
  const logs = [];
  const alerts = [];
  let lastHtmlOutput = null;

  const promptResponse = options.promptResponse || {
    getSelectedButton: () => 'OK',
    getResponseText: () => '229781',
  };

  const mockUi = {
    Button: { OK: 'OK', CANCEL: 'CANCEL', CLOSE: 'CLOSE' },
    ButtonSet: { OK_CANCEL: 'OK_CANCEL' },
    alert: vi.fn((message) => alerts.push(message)),
    prompt: vi.fn(() => promptResponse),
    showModalDialog: vi.fn(),
  };

  const createHtmlOutput = vi.fn((html) => {
    const output = {
      html,
      width: null,
      height: null,
      setWidth: vi.fn(function (width) {
        this.width = width;
        return this;
      }),
      setHeight: vi.fn(function (height) {
        this.height = height;
        return this;
      }),
    };
    lastHtmlOutput = output;
    return output;
  });

  const userPropsStore = {
    STRAVA_CLIENT_ID: 'client-id',
    STRAVA_CLIENT_SECRET: 'client-secret',
  };
  const userProps = {
    getProperty: vi.fn((key) => (Object.prototype.hasOwnProperty.call(userPropsStore, key) ? userPropsStore[key] : null)),
    setProperty: vi.fn(),
    setProperties: vi.fn(),
    deleteProperty: vi.fn(),
  };
  const scriptProps = {
    getProperty: vi.fn(() => null),
    setProperty: vi.fn(),
    setProperties: vi.fn(),
    deleteProperty: vi.fn(),
  };
  const docProps = {
    getProperty: vi.fn(() => null),
    setProperty: vi.fn(),
    setProperties: vi.fn(),
    deleteProperty: vi.fn(),
  };

  const oauthService = {
    hasAccess: vi.fn(() => true),
    getAccessToken: vi.fn(() => 'test-token'),
    getAuthorizationUrl: vi.fn(() => 'https://www.strava.com/oauth/authorize?client_id=123'),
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

  const fetchMock = vi.fn();

  const sandbox = {
    SpreadsheetApp: {
      getUi: vi.fn(() => {
        if (options.headless) {
          throw new Error('Cannot call SpreadsheetApp.getUi() from this context.');
        }
        return mockUi;
      }),
      getActiveSpreadsheet: vi.fn(() => ({
        getSheetByName: vi.fn(() => null),
        insertSheet: vi.fn(),
      })),
    },
    HtmlService: {
      createHtmlOutput,
    },
    Logger: {
      log: vi.fn((msg) => logs.push(String(msg))),
    },
    PropertiesService: {
      getUserProperties: vi.fn(() => userProps),
      getScriptProperties: vi.fn(() => scriptProps),
      getDocumentProperties: vi.fn(() => docProps),
    },
    LockService: {
      getScriptLock: vi.fn(() => lock),
      getUserLock: vi.fn(() => lock),
    },
    CacheService: {
      getUserCache: vi.fn(() => ({})),
    },
    ScriptApp: {
      getScriptId: vi.fn(() => 'script-abc'),
      getProjectTriggers: vi.fn(() => []),
      deleteTrigger: vi.fn(),
      newTrigger: vi.fn(),
    },
    OAuth2: {
      createService: vi.fn(() => serviceBuilder),
      getRedirectUri: vi.fn(() => 'https://script.google.com/macros/d/script-abc/usercallback'),
    },
    UrlFetchApp: {
      fetch: fetchMock,
    },
    Utilities: {
      sleep: vi.fn(),
    },
    console,
  };

  const context = vm.createContext(sandbox);
  vm.runInContext(OAUTH_SOURCE, context, { filename: 'oauth.js' });
  vm.runInContext(CODE_SOURCE, context, { filename: 'code.js' });

  return {
    context,
    ui: vm.runInContext('ui', context),
    CONFIG: vm.runInContext('CONFIG', context),
    mockUi,
    logs,
    alerts,
    fetchMock,
    createHtmlOutput,
    getLastHtmlOutput: () => lastHtmlOutput,
  };
}

describe('ui helper', () => {
  describe('_getUi', () => {
    it('returns the Spreadsheet UI object in interactive contexts', () => {
      const env = createUiTestEnv();
      expect(env.ui._getUi()).toBe(env.mockUi);
    });

    it('returns null without throwing in headless contexts', () => {
      const env = createUiTestEnv({ headless: true });
      expect(env.ui._getUi()).toBeNull();
    });
  });

  describe('alert', () => {
    it('displays a spreadsheet alert when UI is available', () => {
      const env = createUiTestEnv();
      env.ui.alert('Sheet created successfully.');

      expect(env.mockUi.alert).toHaveBeenCalledTimes(1);
      expect(env.mockUi.alert).toHaveBeenCalledWith('Sheet created successfully.');
      expect(env.logs).toEqual([]);
    });

    it('falls back to Logger.log without throwing when headless', () => {
      const env = createUiTestEnv({ headless: true });

      expect(() => env.ui.alert('Headless warning')).not.toThrow();
      expect(env.mockUi.alert).not.toHaveBeenCalled();
      expect(env.logs.some((entry) => entry.includes('Headless warning'))).toBe(true);
    });
  });

  describe('logAuthorizationUrl', () => {
    it('logs the URL and displays a modal dialog with a clickable new-tab link when UI is available', () => {
      const env = createUiTestEnv();
      const authUrl = 'https://www.strava.com/oauth/authorize?client_id=123&scope=activity:read_all';

      env.ui.logAuthorizationUrl(authUrl);

      expect(env.logs.some((entry) => entry.includes(authUrl))).toBe(true);
      expect(env.createHtmlOutput).toHaveBeenCalledTimes(1);

      const htmlOutput = env.getLastHtmlOutput();
      expect(htmlOutput.html).toContain('target="_blank"');
      expect(htmlOutput.html).toContain(
        'href="https://www.strava.com/oauth/authorize?client_id=123&amp;scope=activity:read_all"'
      );
      expect(env.mockUi.showModalDialog).toHaveBeenCalledTimes(1);
      expect(env.mockUi.showModalDialog).toHaveBeenCalledWith(htmlOutput, 'Authorize Strava');
    });

    it('logs the URL and skips the modal dialog without throwing when headless', () => {
      const env = createUiTestEnv({ headless: true });
      const authUrl = 'https://www.strava.com/oauth/authorize?client_id=123&state=xyz';

      expect(() => env.ui.logAuthorizationUrl(authUrl)).not.toThrow();
      expect(env.logs.some((entry) => entry.includes(authUrl))).toBe(true);
      expect(env.createHtmlOutput).not.toHaveBeenCalled();
      expect(env.mockUi.showModalDialog).not.toHaveBeenCalled();
    });
  });

  describe('promptForSegmentId', () => {
    it('prompts with OK_CANCEL and returns the trimmed numeric segment ID on valid input', () => {
      const env = createUiTestEnv({
        promptResponse: {
          getSelectedButton: () => 'OK',
          getResponseText: () => '  229781  ',
        },
      });

      const segmentId = env.ui.promptForSegmentId();

      expect(segmentId).toBe('229781');
      expect(env.mockUi.prompt).toHaveBeenCalledTimes(1);
      expect(env.mockUi.prompt).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        env.mockUi.ButtonSet.OK_CANCEL
      );
      expect(env.mockUi.alert).not.toHaveBeenCalled();
    });

    it('returns null without alerting when the user cancels the prompt', () => {
      const env = createUiTestEnv({
        promptResponse: {
          getSelectedButton: () => 'CANCEL',
          getResponseText: () => '229781',
        },
      });

      expect(env.ui.promptForSegmentId()).toBeNull();
      expect(env.mockUi.alert).not.toHaveBeenCalled();
    });

    it('returns null without alerting when the user closes the prompt dialog', () => {
      const env = createUiTestEnv({
        promptResponse: {
          getSelectedButton: () => 'CLOSE',
          getResponseText: () => '',
        },
      });

      expect(env.ui.promptForSegmentId()).toBeNull();
      expect(env.mockUi.alert).not.toHaveBeenCalled();
    });

    it.each([
      ['blank input', ''],
      ['whitespace only', '   '],
      ['letters', 'abc'],
      ['alphanumeric', '123abc'],
      ['negative number', '-229781'],
      ['decimal number', '229.781'],
      ['path traversal', '229781/../athlete'],
      ['full URL instead of ID', 'https://strava.com/segments/229781'],
    ])('alerts the user and returns null for invalid segment ID (%s)', (_label, badInput) => {
      const env = createUiTestEnv({
        promptResponse: {
          getSelectedButton: () => 'OK',
          getResponseText: () => badInput,
        },
      });

      expect(env.ui.promptForSegmentId()).toBeNull();
      expect(env.mockUi.alert).toHaveBeenCalledTimes(1);
      expect(env.alerts[0]).toMatch(/invalid/i);
    });

    it('logs a message and returns null without throwing when headless', () => {
      const env = createUiTestEnv({ headless: true });

      expect(env.ui.promptForSegmentId()).toBeNull();
      expect(env.mockUi.prompt).not.toHaveBeenCalled();
      expect(env.mockUi.alert).not.toHaveBeenCalled();
      expect(env.logs.length).toBeGreaterThan(0);
    });

    it('prevents stravaApi.fetchSegmentEfforts from being called on invalid segment ID', () => {
      const env = createUiTestEnv({
        promptResponse: {
          getSelectedButton: () => 'OK',
          getResponseText: () => 'not-a-number',
        },
      });

      const result = env.context.runSegmentEffortProcessing();

      expect(result).toEqual({ status: 'success', rideCount: 0 });
      expect(env.mockUi.alert).toHaveBeenCalledTimes(1);
      expect(env.fetchMock).not.toHaveBeenCalled();
    });
  });
});
