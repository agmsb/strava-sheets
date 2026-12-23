import { describe, it, expect } from 'vitest';
import {
  metersToMiles,
  metersToFeet,
  mpsToMph,
  secondsToMinutes,
  formatDuration,
  formatRideData,
  formatSegmentEffortData,
  computeDashboardStats,
  aggregateMonthlyStats,
  aggregateWeeklyVolume,
  aggregateRidePerformance,
  MOCK_ACTIVITIES,
} from '../strava';
import type { StravaActivity } from '@/types/strava';
import { activitiesToCsv, RAW_DATA_HEADERS } from '../export';

describe('Unit Conversions & Math', () => {
  it('converts metrics correctly', () => {
    expect(metersToMiles(1609.344)).toBeCloseTo(1.0, 3);
    expect(metersToFeet(100)).toBeCloseTo(328.084, 3);
    expect(mpsToMph(10)).toBeCloseTo(22.3694, 3);
    expect(secondsToMinutes(3600)).toBe(60);
  });

  it('formats duration string correctly', () => {
    expect(formatDuration(5400)).toBe('1h 30m');
    expect(formatDuration(2700)).toBe('45m 0s');
    expect(formatDuration(45)).toBe('45s');
  });
});

describe('Data Formatting & Transformation', () => {
  it('formats ride activity row matching raw_data schema', () => {
    const activity = MOCK_ACTIVITIES[0];
    const row = formatRideData(activity);

    expect(row).toHaveLength(12);
    expect(row[0]).toBe('2026-10-01T08:30:00Z');
    expect(row[1]).toBe('Morning Coastal Loop');
    expect(row[2]).toBe(90);
    expect(row[3]).toBeCloseTo(30, 0);
  });

  it('formats segment effort data correctly', () => {
    const efforts = [
      {
        id: 1,
        segment_id: 284832,
        start_date_local: '2026-10-01T10:00:00Z',
        elapsed_time: 1200,
      },
    ];
    const formatted = formatSegmentEffortData(efforts, '284832');
    expect(formatted).toEqual([['284832', '2026-10-01T10:00:00Z', 1200]]);
  });
});

describe('Dashboard Aggregations', () => {
  it('computes aggregated dashboard stats for ride activities', () => {
    const stats = computeDashboardStats(MOCK_ACTIVITIES);
    expect(stats.totalRides).toBe(5);
    expect(stats.totalDistanceMiles).toBeGreaterThan(160);
    expect(stats.totalElevationFeet).toBeGreaterThan(9000);
    expect(stats.totalMovingTimeSeconds).toBe(33800);
    expect(stats.avgSpeedMph).toBeGreaterThan(17);
  });
});

describe('Google Sheets Export', () => {
  it('generates CSV with matching raw_data headers', () => {
    const csv = activitiesToCsv(MOCK_ACTIVITIES);
    const lines = csv.split('\n');

    expect(lines[0]).toBe(RAW_DATA_HEADERS.join(','));
    expect(lines).toHaveLength(MOCK_ACTIVITIES.length + 1);
    expect(lines[1]).toContain('Morning Coastal Loop');
  });
});

describe('Chart Data Aggregations', () => {
  const multiMonthActivities: StravaActivity[] = [
    {
      id: 1,
      name: 'August Endurance',
      type: 'Ride',
      distance: 16093.44, // 10 mi
      moving_time: 3600, // 1h
      elapsed_time: 3700,
      total_elevation_gain: 304.8, // 1000 ft
      start_date_local: '2026-08-31T08:00:00Z', // Monday
      average_speed: 4.47,
      max_speed: 8.94,
      athlete_count: 1,
    },
    {
      id: 2,
      name: 'September Climb',
      type: 'Ride',
      distance: 32186.88, // 20 mi
      moving_time: 5400, // 1.5h
      elapsed_time: 5600,
      total_elevation_gain: 609.6, // 2000 ft
      start_date_local: '2026-09-02T09:00:00Z', // Wednesday (same ISO week as Aug 31)
      average_speed: 5.96,
      max_speed: 11.17,
      athlete_count: 2,
    },
    {
      id: 3,
      name: 'Morning Run (ignored)',
      type: 'Run',
      distance: 8046.72,
      moving_time: 2400,
      elapsed_time: 2400,
      total_elevation_gain: 100,
      start_date_local: '2026-09-03T07:00:00Z',
      average_speed: 3.35,
      max_speed: 4.0,
      athlete_count: 1,
    },
    {
      id: 4,
      name: 'September Fast Loop',
      type: 'Ride',
      distance: 48280.32, // 30 mi
      moving_time: 7200, // 2h
      elapsed_time: 7500,
      total_elevation_gain: 152.4, // 500 ft
      start_date_local: '2026-09-10T10:00:00Z', // Next ISO week (Mon Sep 7)
      average_speed: 6.7,
      max_speed: 12.0,
      athlete_count: 1,
    },
  ];

  it('aggregates monthly distance, elevation, moving time, and activity count chronologically', () => {
    const monthly = aggregateMonthlyStats(multiMonthActivities);
    expect(monthly).toHaveLength(2);

    expect(monthly[0].monthKey).toBe('2026-08');
    expect(monthly[0].label).toBe('Aug 2026');
    expect(monthly[0].distanceMiles).toBeCloseTo(10, 2);
    expect(monthly[0].elevationFeet).toBeCloseTo(1000, 1);
    expect(monthly[0].movingTimeSeconds).toBe(3600);
    expect(monthly[0].activityCount).toBe(1);

    expect(monthly[1].monthKey).toBe('2026-09');
    expect(monthly[1].label).toBe('Sep 2026');
    expect(monthly[1].distanceMiles).toBeCloseTo(50, 2);
    expect(monthly[1].elevationFeet).toBeCloseTo(2500, 1);
    expect(monthly[1].movingTimeSeconds).toBe(12600);
    expect(monthly[1].activityCount).toBe(2);
  });

  it('aggregates weekly moving time volume across month boundaries by ISO week', () => {
    const weekly = aggregateWeeklyVolume(multiMonthActivities);
    expect(weekly).toHaveLength(2);

    // Week of Mon Aug 31 includes Aug 31 (1h) + Sep 2 (1.5h) = 2.5h
    expect(weekly[0].weekKey).toBe('2026-08-31');
    expect(weekly[0].label).toBe('Aug 31');
    expect(weekly[0].movingTimeSeconds).toBe(9000);
    expect(weekly[0].movingTimeHours).toBeCloseTo(2.5, 3);
    expect(weekly[0].distanceMiles).toBeCloseTo(30, 2);
    expect(weekly[0].elevationFeet).toBeCloseTo(3000, 1);
    expect(weekly[0].activityCount).toBe(2);

    // Week of Mon Sep 7 includes Sep 10 (2h)
    expect(weekly[1].weekKey).toBe('2026-09-07');
    expect(weekly[1].label).toBe('Sep 7');
    expect(weekly[1].movingTimeSeconds).toBe(7200);
    expect(weekly[1].movingTimeHours).toBeCloseTo(2.0, 3);
    expect(weekly[1].activityCount).toBe(1);
  });

  it('handles MOCK_ACTIVITIES into weekly buckets and ride performance points', () => {
    const monthly = aggregateMonthlyStats(MOCK_ACTIVITIES);
    expect(monthly).toHaveLength(1);
    expect(monthly[0].monthKey).toBe('2026-10');
    expect(monthly[0].activityCount).toBe(5);

    const weekly = aggregateWeeklyVolume(MOCK_ACTIVITIES);
    expect(weekly).toHaveLength(2);
    expect(weekly[0].weekKey).toBe('2026-09-28');
    expect(weekly[0].activityCount).toBe(2);
    expect(weekly[1].weekKey).toBe('2026-10-05');
    expect(weekly[1].activityCount).toBe(3);

    const performance = aggregateRidePerformance(MOCK_ACTIVITIES);
    expect(performance).toHaveLength(5);
    expect(performance[0].name).toBe('Morning Coastal Loop');
    expect(performance[0].avgSpeedMph).toBeCloseTo(20, 0);
    expect(performance[0].elevationFeet).toBeCloseTo(1500, 0);
  });

  it('returns empty arrays gracefully when given empty or non-ride activities', () => {
    expect(aggregateMonthlyStats([])).toEqual([]);
    expect(aggregateWeeklyVolume([])).toEqual([]);
    expect(aggregateRidePerformance([])).toEqual([]);

    const runsOnly = multiMonthActivities.filter((a) => a.type !== 'Ride');
    expect(aggregateMonthlyStats(runsOnly)).toEqual([]);
    expect(aggregateWeeklyVolume(runsOnly)).toEqual([]);
    expect(aggregateRidePerformance(runsOnly)).toEqual([]);
  });
});
