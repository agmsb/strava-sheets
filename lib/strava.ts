import {
  StravaActivity,
  StravaSegmentEffort,
  RawRideRow,
  RawSegmentEffortRow,
  DashboardStats,
  MonthlyStatsPoint,
  WeeklyVolumePoint,
  RidePerformancePoint,
} from '@/types/strava';

const SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

export const METERS_TO_MILES = 0.000621371;
export const METERS_TO_FEET = 3.28084;
export const M_PER_S_TO_MPH = 2.23694;

export function metersToMiles(meters: number): number {
  return meters * METERS_TO_MILES;
}

export function metersToFeet(meters: number): number {
  return meters * METERS_TO_FEET;
}

export function mpsToMph(mps: number): number {
  return mps * M_PER_S_TO_MPH;
}

export function secondsToMinutes(seconds: number): number {
  return seconds / 60;
}

export function formatDuration(seconds: number): string {
  if (!seconds || isNaN(seconds)) return '0m';
  const hours = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);

  if (hours > 0) {
    return `${hours}h ${mins}m`;
  }
  if (mins > 0) {
    return `${mins}m ${secs}s`;
  }
  return `${secs}s`;
}

export function formatRideData(activity: StravaActivity): RawRideRow {
  return [
    activity.start_date_local,
    activity.name,
    secondsToMinutes(activity.moving_time),
    metersToMiles(activity.distance),
    metersToFeet(activity.total_elevation_gain),
    mpsToMph(activity.average_speed),
    mpsToMph(activity.max_speed),
    activity.kilojoules ?? null,
    activity.average_heartrate ?? null,
    activity.max_heartrate ?? null,
    activity.gear_id ?? null,
    activity.athlete_count,
  ];
}

export function formatSegmentEffortData(
  efforts: StravaSegmentEffort[],
  segmentId: number | string
): RawSegmentEffortRow[] {
  return efforts.map((effort) => [
    segmentId,
    effort.start_date_local,
    effort.elapsed_time,
  ]);
}

export function computeDashboardStats(activities: StravaActivity[]): DashboardStats {
  const rides = activities.filter((act) => act.type === 'Ride');
  if (rides.length === 0) {
    return {
      totalRides: 0,
      totalDistanceMiles: 0,
      totalElevationFeet: 0,
      totalMovingTimeSeconds: 0,
      avgSpeedMph: 0,
    };
  }

  const totalRides = rides.length;
  const totalDistanceMeters = rides.reduce((acc, r) => acc + (r.distance || 0), 0);
  const totalElevationGainMeters = rides.reduce((acc, r) => acc + (r.total_elevation_gain || 0), 0);
  const totalMovingTimeSeconds = rides.reduce((acc, r) => acc + (r.moving_time || 0), 0);

  const totalDistanceMiles = metersToMiles(totalDistanceMeters);
  const totalElevationFeet = metersToFeet(totalElevationGainMeters);

  // Overall average speed: total distance / total time (if time > 0)
  const avgSpeedMps = totalMovingTimeSeconds > 0 ? totalDistanceMeters / totalMovingTimeSeconds : 0;
  const avgSpeedMph = mpsToMph(avgSpeedMps);

  return {
    totalRides,
    totalDistanceMiles,
    totalElevationFeet,
    totalMovingTimeSeconds,
    avgSpeedMph,
  };
}

function parseUtcDate(dateStr: string): Date | null {
  if (!dateStr) return null;
  const date = new Date(dateStr);
  return isNaN(date.getTime()) ? null : date;
}

export function aggregateMonthlyStats(
  activities: StravaActivity[]
): MonthlyStatsPoint[] {
  const rides = activities.filter((act) => act.type === 'Ride');
  if (rides.length === 0) return [];

  const buckets = new Map<
    string,
    {
      monthKey: string;
      label: string;
      distanceMeters: number;
      elevationMeters: number;
      movingTimeSeconds: number;
      activityCount: number;
    }
  >();

  for (const ride of rides) {
    const date = parseUtcDate(ride.start_date_local);
    if (!date) continue;

    const year = date.getUTCFullYear();
    const month = date.getUTCMonth(); // 0-indexed
    const monthKey = `${year}-${String(month + 1).padStart(2, '0')}`;
    const label = `${SHORT_MONTHS[month]} ${year}`;

    const existing = buckets.get(monthKey);
    if (existing) {
      existing.distanceMeters += ride.distance || 0;
      existing.elevationMeters += ride.total_elevation_gain || 0;
      existing.movingTimeSeconds += ride.moving_time || 0;
      existing.activityCount += 1;
    } else {
      buckets.set(monthKey, {
        monthKey,
        label,
        distanceMeters: ride.distance || 0,
        elevationMeters: ride.total_elevation_gain || 0,
        movingTimeSeconds: ride.moving_time || 0,
        activityCount: 1,
      });
    }
  }

  return Array.from(buckets.values())
    .sort((a, b) => a.monthKey.localeCompare(b.monthKey))
    .map((b) => ({
      monthKey: b.monthKey,
      label: b.label,
      distanceMiles: metersToMiles(b.distanceMeters),
      elevationFeet: metersToFeet(b.elevationMeters),
      movingTimeSeconds: b.movingTimeSeconds,
      activityCount: b.activityCount,
    }));
}

export function aggregateWeeklyVolume(
  activities: StravaActivity[]
): WeeklyVolumePoint[] {
  const rides = activities.filter((act) => act.type === 'Ride');
  if (rides.length === 0) return [];

  const buckets = new Map<
    string,
    {
      weekKey: string;
      label: string;
      movingTimeSeconds: number;
      distanceMeters: number;
      elevationMeters: number;
      activityCount: number;
    }
  >();

  for (const ride of rides) {
    const date = parseUtcDate(ride.start_date_local);
    if (!date) continue;

    const dayOfWeek = date.getUTCDay(); // 0=Sun, 1=Mon, ..., 6=Sat
    const diffToMonday = (dayOfWeek + 6) % 7;
    const monday = new Date(
      Date.UTC(
        date.getUTCFullYear(),
        date.getUTCMonth(),
        date.getUTCDate() - diffToMonday
      )
    );

    const weekKey = monday.toISOString().slice(0, 10);
    const label = `${SHORT_MONTHS[monday.getUTCMonth()]} ${monday.getUTCDate()}`;

    const existing = buckets.get(weekKey);
    if (existing) {
      existing.movingTimeSeconds += ride.moving_time || 0;
      existing.distanceMeters += ride.distance || 0;
      existing.elevationMeters += ride.total_elevation_gain || 0;
      existing.activityCount += 1;
    } else {
      buckets.set(weekKey, {
        weekKey,
        label,
        movingTimeSeconds: ride.moving_time || 0,
        distanceMeters: ride.distance || 0,
        elevationMeters: ride.total_elevation_gain || 0,
        activityCount: 1,
      });
    }
  }

  return Array.from(buckets.values())
    .sort((a, b) => a.weekKey.localeCompare(b.weekKey))
    .map((b) => ({
      weekKey: b.weekKey,
      label: b.label,
      movingTimeHours: b.movingTimeSeconds / 3600,
      movingTimeSeconds: b.movingTimeSeconds,
      distanceMiles: metersToMiles(b.distanceMeters),
      elevationFeet: metersToFeet(b.elevationMeters),
      activityCount: b.activityCount,
    }));
}

export function aggregateRidePerformance(
  activities: StravaActivity[]
): RidePerformancePoint[] {
  return activities
    .filter((act) => act.type === 'Ride')
    .map((ride) => {
      const date = parseUtcDate(ride.start_date_local);
      const formattedDate = date
        ? `${SHORT_MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`
        : ride.start_date_local;

      return {
        id: ride.id,
        name: ride.name,
        date: formattedDate,
        avgSpeedMph: mpsToMph(ride.average_speed || 0),
        elevationFeet: metersToFeet(ride.total_elevation_gain || 0),
        distanceMiles: metersToMiles(ride.distance || 0),
        movingTimeSeconds: ride.moving_time || 0,
      };
    });
}

export { MOCK_ACTIVITIES, MOCK_SEGMENT_EFFORTS } from './mockData';
