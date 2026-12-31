const STRAVA_CLIENT_ID_KEY = 'STRAVA_CLIENT_ID';
const STRAVA_CLIENT_SECRET_KEY = 'STRAVA_CLIENT_SECRET';

// Reads stored Strava API credentials from the current user's private properties.
function getStravaCredentials() {
  const userProperties = PropertiesService.getUserProperties();
  const clientId = (userProperties.getProperty(STRAVA_CLIENT_ID_KEY) || '').trim();
  const clientSecret = (userProperties.getProperty(STRAVA_CLIENT_SECRET_KEY) || '').trim();
  return { clientId, clientSecret };
}

// Returns true when both Strava Client ID and Client Secret are configured.
function hasStravaCredentials() {
  const { clientId, clientSecret } = getStravaCredentials();
  return Boolean(clientId && clientSecret);
}

// Saves trimmed Strava API credentials to the current user's private properties.
function saveStravaCredentials(clientId, clientSecret) {
  const trimmedClientId = String(clientId || '').trim();
  const trimmedClientSecret = String(clientSecret || '').trim();

  if (!trimmedClientId || !trimmedClientSecret) {
    throw new Error(
      'Both Strava Client ID and Client Secret are required. Run "Strava > Setup > Configure Strava API" to enter them.'
    );
  }

  PropertiesService.getUserProperties().setProperties({
    [STRAVA_CLIENT_ID_KEY]: trimmedClientId,
    [STRAVA_CLIENT_SECRET_KEY]: trimmedClientSecret,
  });
}

// Returns the exact OAuth2 callback redirect URI for this Apps Script project.
function getStravaRedirectUri() {
  if (typeof OAuth2 !== 'undefined' && typeof OAuth2.getRedirectUri === 'function') {
    return OAuth2.getRedirectUri();
  }
  return `https://script.google.com/macros/d/${ScriptApp.getScriptId()}/usercallback`;
}

function getStravaService() {
  const { clientId, clientSecret } = getStravaCredentials();
  if (!clientId || !clientSecret) {
    throw new Error(
      'Strava API credentials are not configured. Run "Strava > Setup > Configure Strava API" first.'
    );
  }

  return OAuth2.createService('Strava')
    .setAuthorizationBaseUrl('https://www.strava.com/oauth/authorize')
    .setTokenUrl('https://www.strava.com/oauth/token')
    .setClientId(clientId)
    .setClientSecret(clientSecret)
    .setCallbackFunction('authCallback')
    .setPropertyStore(PropertiesService.getUserProperties())
    .setCache(CacheService.getUserCache())
    .setLock(LockService.getUserLock())
    .setScope('activity:read_all');
}

function authCallback(request) {
  if (!hasStravaCredentials()) {
    return HtmlService.createHtmlOutput(
      'Strava API credentials are not configured. Return to your Google Sheet and run "Strava > Setup > Configure Strava API".'
    );
  }

  const stravaService = getStravaService();
  const isAuthorized = stravaService.handleCallback(request);
  if (isAuthorized) {
    return HtmlService.createHtmlOutput(
      'Success! Strava is now authorized. You can close this tab and return to your Google Sheet to import rides.'
    );
  }
  return HtmlService.createHtmlOutput(
    'Authorization was denied. You can close this tab and run "Strava > Setup > Authorize Strava" to try again.'
  );
}
