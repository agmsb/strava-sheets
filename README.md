# strava-sheets

Own your Strava ride data using everyone's favorite database: Google Sheets.

`strava-sheets` is a Google Apps Script project that connects your personal Strava API application to Google Sheets with an in-sheet setup wizard (no source-code edits required), exports your rides to a `raw_data` sheet, optionally creates roll-up summary sheets, and pairs with a plug-and-play Looker Studio dashboard.

---

## Quick Start Setup

### 1. Create a Google Sheet and add the Apps Script files

1. Create a new Google Sheet.
2. Open **Extensions > Apps Script**.
3. In the Apps Script editor, open **Project Settings** (gear icon) and enable **Show "appsscript.json" manifest file in editor**.
4. Copy these three files from this repository into your Apps Script project:
   - `appsscript.json` — automatically registers the Google Apps Script OAuth2 library (`1B7FSrk5Zi6L1rSxxTDgDEUsPzlukDsi4KGuTMorsTQHhGBzBkMun4iDF`) and required OAuth scopes for Google Sheets, UI dialogs, external API requests, and time-driven triggers.
   - `oauth.js` — handles Strava OAuth2 using `PropertiesService.getUserProperties()`, `CacheService.getUserCache()`, and `LockService.getUserLock()`.
   - `code.js` — adds the `Strava` menu, setup wizard, ride/segment importers, menu-managed scheduled sync, and roll-up sheet generator.
5. Save the project and reload your Google Sheet. A **Strava** menu will appear in the toolbar.

> **Tip (`clasp` users):** You can also push directly into a bound Apps Script project using `@google/clasp`. The root `.claspignore` allowlist limits `clasp push` to `appsscript.json`, `code.js`, and `oauth.js` (excluding local test and tooling files).

### 2. Create a Strava API application

1. Go to [Strava API Settings](https://www.strava.com/settings/api) and create an application if you do not already have one.
2. Set **Authorization Callback Domain** to:
   ```text
   script.google.com
   ```
3. Note your **Client ID** and **Client Secret**.

### 3. Configure credentials in Google Sheets (no code edits)

1. In your Google Sheet, select **Strava > Setup > Configure Strava API**.
2. Enter your Strava **Client ID** and **Client Secret** in the prompts.
   - Credentials are trimmed and stored privately in `PropertiesService.getUserProperties()` (never written to the sheet or committed to code).
3. The confirmation dialog displays your exact Apps Script Redirect URI (`https://script.google.com/macros/d/<SCRIPT_ID>/usercallback`).

### 4. Authorize Strava

1. Select **Strava > Setup > Authorize Strava** (or run any import action, which automatically opens the authorization dialog if access is not yet granted).
2. Click **Authorize with Strava** (or copy the Authorization URL) in the dialog and approve `activity:read_all` access.
3. Once you see **"Success! Strava is now authorized."**, close the browser tab and return to your Google Sheet.

### 5. Create sheets and import activities

1. *(Optional)* Select **Strava > Setup > Create rides sheet** to create `raw_data` with its 14-column header schema, or **Strava > Setup > Create segment efforts sheet** to create `segment_effort_data` with its 4-column header schema. (Syncing into a blank spreadsheet also auto-creates the target sheet with frozen headers, and upgrades existing legacy sheets in place.)
2. *(Optional)* Select **Strava > Setup > Create roll-up sheets** to create `monthly_data`, `yearly_data`, `gear_data`, and `friends_data` with starter formulas.
3. Select **Strava > Setup > Get all rides** to import your full multi-sport Strava activity history into `raw_data` (existing rows are deduplicated automatically, and changed activities are updated in place across columns `A:N`).
4. Going forward, use **Strava > Update > Get new rides** to import new activities and automatically refresh recent activities from the last 7 days in place (updating edited names, gear IDs, sport types, and metrics without duplicating rows), or **Strava > Update > Get segment efforts** to import deduplicated efforts for a specific segment ID.

### 6. Enable automatic background syncing (optional)

Keep `raw_data` and connected Looker Studio dashboards fresh without opening the sheet:

1. Select **Strava > Automation > Enable hourly sync** or **Strava > Automation > Enable daily sync**.
   - Re-running either option replaces any prior ride sync trigger so only one schedule is active at a time.
   - Overlapping manual and scheduled runs are guarded by `LockService` to prevent duplicate rows.
   - Each incremental run automatically re-checks the last 7 days of activities so post-upload Strava edits (such as renaming a ride, assigning gear, or changing sport type) propagate to `raw_data`, `gear_data`, and Looker Studio automatically.
2. Select **Strava > Automation > View sync status** at any time to see the active schedule, last run timestamp, status, and imported/updated ride counts (or re-authorization instructions if your Strava token expired).
3. Select **Strava > Automation > Disable auto-sync** to pause automatic imports and remove all scheduled ride triggers.

> **Note:** Segment effort imports (**Strava > Update > Get segment efforts**) remain manual because they prompt for a segment ID.

### Resetting authorization

If you rotate your Strava Client Secret, change scopes, or encounter a `401` authorization error:
1. Select **Strava > Setup > Reset Strava authorization**.
2. Run **Strava > Setup > Configure Strava API** (if your credentials changed).
3. Run **Strava > Setup > Authorize Strava** to reconnect.

---

## `raw_data` Column Schema

`Strava > Setup > Create rides sheet` (and automatic sheet initialization) creates `raw_data` with the following 14 columns aligned with `setupRidesSheet` and `formatRideData` in `code.js`. Columns `A` through `L` remain unchanged for existing roll-up formulas and Looker Studio dashboards, while columns `M` and `N` provide stable IDs and multi-sport labels.

> **Sync & Custom Columns Note:** Canonical columns `A:N` stay synchronized with Strava as the source of truth. During incremental 7-day lookback syncs (**Get new rides** / auto-sync) and full backfills (**Get all rides**), changed activities are updated in place across columns `A:N` (manual edits directly inside `A:N` may be overwritten when a ride is re-fetched). Unchanged activities are skipped without writing, and any custom user columns added in column `O` and beyond are always preserved untouched.

| Column | Header | Description / Units |
| --- | --- | --- |
| `A` | `Date` | Local activity start timestamp (`start_date_local`) |
| `B` | `Name` | Activity title |
| `C` | `Time (min)` | Moving time in minutes (rounded to 2 decimal places) |
| `D` | `Distance (mi)` | Distance in miles (rounded to 2 decimal places) |
| `E` | `Elevation (ft)` | Total elevation gain in feet (rounded to 2 decimal places) |
| `F` | `Avg Speed (mph)` | Average speed in mph (rounded to 2 decimal places) |
| `G` | `Max Speed (mph)` | Max speed in mph (rounded to 2 decimal places) |
| `H` | `Kilojoules` | Work output in kilojoules (empty cell if unavailable) |
| `I` | `Avg Heart Rate` | Average heart rate in bpm (empty cell if unavailable) |
| `J` | `Max Heart Rate` | Max heart rate in bpm (empty cell if unavailable) |
| `K` | `Gear ID` | Strava gear identifier (e.g., `b7595586`, empty cell if unavailable) |
| `L` | `Athlete Count` | Number of athletes on the activity (empty cell if unavailable) |
| `M` | `Activity ID` | Stable Strava activity ID used for deduplication |
| `N` | `Sport Type` | Strava `sport_type` (with fallback to `type`, e.g., `Ride`, `VirtualRide`, `GravelRide`, `EBikeRide`, `Run`) |

## `segment_effort_data` Column Schema

`Strava > Setup > Create segment efforts sheet` (and automatic sheet initialization) creates `segment_effort_data` with 4 columns:

| Column | Header | Description / Units |
| --- | --- | --- |
| `A` | `Segment ID` | Strava segment identifier |
| `B` | `Date` | Local effort start timestamp (`start_date_local`) |
| `C` | `Elapsed Time (s)` | Effort elapsed time in seconds |
| `D` | `Effort ID` | Stable Strava segment effort ID used for deduplication |

---

## Optional Roll-Up Sheets & Formulas

You can create all four roll-up tabs automatically via **Strava > Setup > Create roll-up sheets**, or set them up manually using the formulas below.

### `monthly_data`

Format column `A` as **Plain text** (`Format > Number > Plain text`) so entries like `2025-01` display cleanly instead of being converted to dates, then put months formatted as `YYYY-MM` (e.g., `2025-01`) in column `A` starting at `A2`:

```excel
// Rides by month (B2)
=SUMPRODUCT(--(LEFT(TEXT(raw_data!$A$2:$A, "yyyy-mm"), 7)=LEFT(TEXT(A2, "yyyy-mm"), 7)))

// Distance in miles by month (C2)
=SUMPRODUCT(--(LEFT(TEXT(raw_data!$A$2:$A, "yyyy-mm"), 7)=LEFT(TEXT(A2, "yyyy-mm"), 7)), raw_data!$D$2:$D)

// Elevation in feet by month (D2)
=SUMPRODUCT(--(LEFT(TEXT(raw_data!$A$2:$A, "yyyy-mm"), 7)=LEFT(TEXT(A2, "yyyy-mm"), 7)), raw_data!$E$2:$E)
```

### `yearly_data`

Format column `A` as **Plain text** (`Format > Number > Plain text`) so entries like `2025` display cleanly, then put years formatted as `YYYY` (e.g., `2025`) in column `A` starting at `A2`:

```excel
// Rides by year (B2)
=SUMPRODUCT(--(LEFT(TEXT(raw_data!$A$2:$A, "yyyy"), 4)=(""&A2)))

// Distance in miles by year (C2)
=SUMPRODUCT(--(LEFT(TEXT(raw_data!$A$2:$A, "yyyy"), 4)=(""&A2)), raw_data!$D$2:$D)

// Elevation in feet by year (D2)
=SUMPRODUCT(--(LEFT(TEXT(raw_data!$A$2:$A, "yyyy"), 4)=(""&A2)), raw_data!$E$2:$E)
```

### `gear_data`

Strava assigns each bike a unique Gear ID in `raw_data!K:K` (for example, `b7595586`). Put each Gear ID in column `A` (and an optional friendly bike name in column `B`):

```excel
// Rides by gear (C2)
=COUNTIF(raw_data!K:K, A2)

// Distance in miles by gear (D2)
=SUMIF(raw_data!K:K, A2, raw_data!D:D)

// Elevation in feet by gear (E2)
=SUMIF(raw_data!K:K, A2, raw_data!E:E)
```

### `friends_data`

After adding a `Friends` column in `raw_data!M:M` with comma-separated names (`First Name Last Name`), put each friend's name in column `A` starting at `A2`:

```excel
// Rides by friend (B2)
=COUNTIF(raw_data!M:M, "*"&A2&"*")

// Distance in miles by friend (C2)
=SUMIF(raw_data!M:M, "*"&A2&"*", raw_data!D:D)
```

---

## Looker Studio Dashboard Guide

You can visualize your imported Strava data immediately by copying the example Strava dashboard in Looker Studio (formerly Google Data Studio):

- **Example Strava Dashboard:** [Open Example Looker Studio Dashboard](https://datastudio.google.com/reporting/a3e5e668-556c-47e3-855c-5f128204ec0c/page/jag5b)

### Copy and connect your Google Sheet

1. Open the [example Strava dashboard](https://datastudio.google.com/reporting/a3e5e668-556c-47e3-855c-5f128204ec0c/page/jag5b).
2. In the top-right menu, click **More options (⋮) > Make a copy**.
3. Under **New Data Source**, click the dropdown and select **Create data source** (or choose an existing Google Sheets connector).
4. Choose **Google Sheets**, select your `strava-sheets` spreadsheet, and pick the `raw_data` worksheet (keep **Use first row as headers** enabled).
5. Click **Connect** and verify the field types match the `raw_data` schema:
   - `Date` as Date / Date & Time
   - `Time (min)`, `Distance (mi)`, `Elevation (ft)`, `Avg Speed (mph)`, `Max Speed (mph)`, `Kilojoules`, `Avg Heart Rate`, `Max Heart Rate`, and `Athlete Count` as Numbers
   - `Name` and `Gear ID` as Text
6. Click **Add to Report** and then **Copy Report**.
7. *(Optional)* If you use charts backed by `monthly_data`, `yearly_data`, `gear_data`, or `friends_data`, repeat **Resource > Manage added data sources > Add a data source** for those tabs.
