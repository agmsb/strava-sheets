'use client';

import React, { useMemo, useState, useEffect } from 'react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  AreaChart,
  Area,
  ScatterChart,
  Scatter,
  XAxis,
  YAxis,
  ZAxis,
  CartesianGrid,
  Tooltip,
  Legend,
} from 'recharts';
import {
  StravaActivity,
  MonthlyStatsPoint,
  WeeklyVolumePoint,
  RidePerformancePoint,
} from '@/types/strava';
import {
  aggregateMonthlyStats,
  aggregateWeeklyVolume,
  aggregateRidePerformance,
  formatDuration,
} from '@/lib/strava';
import { BarChart3, TrendingUp, Activity, Mountain } from 'lucide-react';

interface AnalyticsChartsProps {
  activities: StravaActivity[];
  isDemo?: boolean;
}

const CHART_COLORS = {
  stravaOrange: '#FC4C02',
  amber: '#F59E0B',
  emerald: '#10B981',
  grid: '#27272A', // zinc-800
  axisText: '#A1A1AA', // zinc-400
  surface: '#18181B', // zinc-900
};

interface CustomTooltipProps<T> {
  active?: boolean;
  payload?: Array<{ payload: T }>;
}

const MonthlyTooltip: React.FC<CustomTooltipProps<MonthlyStatsPoint>> = ({
  active,
  payload,
}) => {
  if (!active || !payload || payload.length === 0) return null;
  const data = payload[0].payload;

  return (
    <div className="rounded-lg border border-zinc-700 bg-zinc-950/95 p-3 text-xs shadow-xl backdrop-blur-sm">
      <p className="mb-2 font-bold text-white border-b border-zinc-800 pb-1.5">
        {data.label}
      </p>
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-4">
          <span className="flex items-center gap-1.5 text-zinc-400">
            <span className="h-2 w-2 rounded-full bg-[#FC4C02]" />
            Distance
          </span>
          <span className="font-mono font-semibold text-white">
            {data.distanceMiles.toFixed(1)} mi
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="flex items-center gap-1.5 text-zinc-400">
            <span className="h-2 w-2 rounded-full bg-amber-500" />
            Elevation
          </span>
          <span className="font-mono font-semibold text-white">
            {Math.round(data.elevationFeet).toLocaleString()} ft
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="text-zinc-400">Moving Time</span>
          <span className="font-mono font-semibold text-zinc-200">
            {formatDuration(data.movingTimeSeconds)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="text-zinc-400">Activities</span>
          <span className="font-mono font-semibold text-zinc-200">
            {data.activityCount} {data.activityCount === 1 ? 'ride' : 'rides'}
          </span>
        </div>
      </div>
    </div>
  );
};

const WeeklyTooltip: React.FC<CustomTooltipProps<WeeklyVolumePoint>> = ({
  active,
  payload,
}) => {
  if (!active || !payload || payload.length === 0) return null;
  const data = payload[0].payload;

  return (
    <div className="rounded-lg border border-zinc-700 bg-zinc-950/95 p-3 text-xs shadow-xl backdrop-blur-sm">
      <p className="mb-2 font-bold text-white border-b border-zinc-800 pb-1.5">
        Week of {data.label}
      </p>
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-4">
          <span className="flex items-center gap-1.5 text-zinc-400">
            <span className="h-2 w-2 rounded-full bg-[#FC4C02]" />
            Moving Time
          </span>
          <span className="font-mono font-semibold text-white">
            {formatDuration(data.movingTimeSeconds)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="text-zinc-400">Distance</span>
          <span className="font-mono font-semibold text-zinc-200">
            {data.distanceMiles.toFixed(1)} mi
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="text-zinc-400">Elevation</span>
          <span className="font-mono font-semibold text-zinc-200">
            {Math.round(data.elevationFeet).toLocaleString()} ft
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="text-zinc-400">Activities</span>
          <span className="font-mono font-semibold text-zinc-200">
            {data.activityCount} {data.activityCount === 1 ? 'ride' : 'rides'}
          </span>
        </div>
      </div>
    </div>
  );
};

const RidePerformanceTooltip: React.FC<CustomTooltipProps<RidePerformancePoint>> = ({
  active,
  payload,
}) => {
  if (!active || !payload || payload.length === 0) return null;
  const data = payload[0].payload;

  return (
    <div className="rounded-lg border border-zinc-700 bg-zinc-950/95 p-3 text-xs shadow-xl backdrop-blur-sm">
      <p className="font-bold text-white">{data.name}</p>
      <p className="mb-2 text-[11px] text-zinc-400 border-b border-zinc-800 pb-1.5">
        {data.date}
      </p>
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-4">
          <span className="text-zinc-400">Avg Speed</span>
          <span className="font-mono font-semibold text-orange-400">
            {data.avgSpeedMph.toFixed(1)} mph
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="text-zinc-400">Elevation</span>
          <span className="font-mono font-semibold text-amber-400">
            {Math.round(data.elevationFeet).toLocaleString()} ft
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="text-zinc-400">Distance</span>
          <span className="font-mono font-semibold text-zinc-200">
            {data.distanceMiles.toFixed(1)} mi
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="text-zinc-400">Moving Time</span>
          <span className="font-mono font-semibold text-zinc-200">
            {formatDuration(data.movingTimeSeconds)}
          </span>
        </div>
      </div>
    </div>
  );
};

interface EmptyChartPlaceholderProps {
  message: string;
}

const EmptyChartPlaceholder: React.FC<EmptyChartPlaceholderProps> = ({ message }) => (
  <div className="flex h-[260px] flex-col items-center justify-center rounded-lg border border-dashed border-zinc-800 bg-zinc-950/50 px-6 text-center">
    <Activity className="h-8 w-8 text-zinc-600 mb-2" />
    <p className="text-xs font-medium text-zinc-400">{message}</p>
    <p className="mt-1 text-[11px] text-zinc-500">
      Sync your Strava rides or switch to Demo Mode to view training trends.
    </p>
  </div>
);

export const AnalyticsCharts: React.FC<AnalyticsChartsProps> = ({
  activities,
  isDemo = true,
}) => {
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  const monthlyStats = useMemo(
    () => aggregateMonthlyStats(activities),
    [activities]
  );

  const weeklyVolume = useMemo(
    () => aggregateWeeklyVolume(activities),
    [activities]
  );

  const ridePerformance = useMemo(
    () => aggregateRidePerformance(activities),
    [activities]
  );

  return (
    <section className="space-y-4" aria-label="Visual Training Analytics">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-bold uppercase tracking-wider text-zinc-400">
          Training Trends & Visual Analytics
        </h2>
        <span className="text-xs text-zinc-500">
          {isDemo ? 'Demo dataset' : 'Live Strava data'} &bull;{' '}
          {ridePerformance.length}{' '}
          {ridePerformance.length === 1 ? 'ride' : 'rides'}
        </span>
      </div>

      {/* Primary Row: Monthly Distance & Elevation Bar Chart + Weekly Moving Time Area Chart */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Monthly Distance & Elevation Bar Chart */}
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/80 p-5 shadow-sm">
          <div className="mb-4 flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="rounded-lg bg-orange-500/10 p-2 text-orange-500">
                <BarChart3 className="h-4 w-4" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-white">
                  Monthly Distance & Elevation
                </h3>
                <p className="text-xs text-zinc-400">
                  Total mileage (mi) and climbing gain (ft) by month
                </p>
              </div>
            </div>
          </div>

          {monthlyStats.length === 0 ? (
            <EmptyChartPlaceholder message="No monthly ride data available" />
          ) : !mounted ? (
            <div className="h-[260px] w-full animate-pulse rounded-lg bg-zinc-800/40" />
          ) : (
            <div className="h-[260px] w-full">
              <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                <BarChart
                  data={monthlyStats}
                  margin={{ top: 8, right: 12, left: 0, bottom: 4 }}
                >
                  <CartesianGrid
                    strokeDasharray="3 3"
                    stroke={CHART_COLORS.grid}
                    vertical={false}
                  />
                  <XAxis
                    dataKey="label"
                    tick={{ fill: CHART_COLORS.axisText, fontSize: 11 }}
                    axisLine={{ stroke: CHART_COLORS.grid }}
                    tickLine={false}
                  />
                  <YAxis
                    yAxisId="distance"
                    tick={{ fill: CHART_COLORS.axisText, fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                    tickFormatter={(v: number) => `${Math.round(v)} mi`}
                    width={62}
                  />
                  <YAxis
                    yAxisId="elevation"
                    orientation="right"
                    tick={{ fill: CHART_COLORS.axisText, fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                    tickFormatter={(v: number) =>
                      v >= 1000 ? `${(v / 1000).toFixed(1)}k ft` : `${Math.round(v)} ft`
                    }
                    width={64}
                  />
                  <Tooltip
                    content={<MonthlyTooltip />}
                    cursor={{ fill: 'rgba(255, 255, 255, 0.04)' }}
                  />
                  <Legend
                    wrapperStyle={{ fontSize: '11px', paddingTop: '8px' }}
                  />
                  <Bar
                    yAxisId="distance"
                    dataKey="distanceMiles"
                    name="Distance (mi)"
                    fill={CHART_COLORS.stravaOrange}
                    radius={[6, 6, 0, 0]}
                    maxBarSize={44}
                    animationDuration={450}
                  />
                  <Bar
                    yAxisId="elevation"
                    dataKey="elevationFeet"
                    name="Elevation (ft)"
                    fill={CHART_COLORS.amber}
                    radius={[6, 6, 0, 0]}
                    maxBarSize={44}
                    animationDuration={450}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        {/* Weekly Moving Time Area Chart */}
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/80 p-5 shadow-sm">
          <div className="mb-4 flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="rounded-lg bg-orange-500/10 p-2 text-orange-500">
                <TrendingUp className="h-4 w-4" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-white">
                  Weekly Moving Time Volume
                </h3>
                <p className="text-xs text-zinc-400">
                  Hours in the saddle aggregated by ISO week
                </p>
              </div>
            </div>
          </div>

          {weeklyVolume.length === 0 ? (
            <EmptyChartPlaceholder message="No weekly moving time data available" />
          ) : !mounted ? (
            <div className="h-[260px] w-full animate-pulse rounded-lg bg-zinc-800/40" />
          ) : (
            <div className="h-[260px] w-full">
              <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                <AreaChart
                  data={weeklyVolume}
                  margin={{ top: 8, right: 16, left: 0, bottom: 4 }}
                >
                  <defs>
                    <linearGradient id="weeklyTimeGradient" x1="0" y1="0" x2="0" y2="1">
                      <stop
                        offset="5%"
                        stopColor={CHART_COLORS.stravaOrange}
                        stopOpacity={0.4}
                      />
                      <stop
                        offset="95%"
                        stopColor={CHART_COLORS.stravaOrange}
                        stopOpacity={0.02}
                      />
                    </linearGradient>
                  </defs>
                  <CartesianGrid
                    strokeDasharray="3 3"
                    stroke={CHART_COLORS.grid}
                    vertical={false}
                  />
                  <XAxis
                    dataKey="label"
                    tick={{ fill: CHART_COLORS.axisText, fontSize: 11 }}
                    axisLine={{ stroke: CHART_COLORS.grid }}
                    tickLine={false}
                  />
                  <YAxis
                    tick={{ fill: CHART_COLORS.axisText, fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                    tickFormatter={(v: number) => `${v.toFixed(1)}h`}
                    width={46}
                  />
                  <Tooltip
                    content={<WeeklyTooltip />}
                    cursor={{ stroke: CHART_COLORS.stravaOrange, strokeWidth: 1, strokeDasharray: '4 4' }}
                  />
                  <Area
                    type="monotone"
                    dataKey="movingTimeHours"
                    name="Moving Time (hrs)"
                    stroke={CHART_COLORS.stravaOrange}
                    strokeWidth={2.5}
                    fill="url(#weeklyTimeGradient)"
                    animationDuration={450}
                    activeDot={{
                      r: 5,
                      fill: CHART_COLORS.stravaOrange,
                      stroke: '#FFFFFF',
                      strokeWidth: 2,
                    }}
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>
      </div>

      {/* Secondary Row: Ride Performance Distribution Scatter Plot (Speed vs Elevation) */}
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/80 p-5 shadow-sm">
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="rounded-lg bg-amber-500/10 p-2 text-amber-400">
              <Mountain className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white">
                Ride Performance Distribution (Speed vs. Elevation)
              </h3>
              <p className="text-xs text-zinc-400">
                Compare average speed against climbing gain across individual rides (point size = distance)
              </p>
            </div>
          </div>
        </div>

        {ridePerformance.length === 0 ? (
          <EmptyChartPlaceholder message="No individual ride performance data available" />
        ) : !mounted ? (
          <div className="h-[240px] w-full animate-pulse rounded-lg bg-zinc-800/40" />
        ) : (
          <div className="h-[240px] w-full">
            <ResponsiveContainer width="100%" height="100%" minWidth={0}>
              <ScatterChart margin={{ top: 8, right: 20, left: 4, bottom: 8 }}>
                <CartesianGrid strokeDasharray="3 3" stroke={CHART_COLORS.grid} />
                <XAxis
                  type="number"
                  dataKey="elevationFeet"
                  name="Elevation"
                  tick={{ fill: CHART_COLORS.axisText, fontSize: 11 }}
                  axisLine={{ stroke: CHART_COLORS.grid }}
                  tickLine={false}
                  tickFormatter={(v: number) => `${Math.round(v).toLocaleString()} ft`}
                />
                <YAxis
                  type="number"
                  dataKey="avgSpeedMph"
                  name="Avg Speed"
                  tick={{ fill: CHART_COLORS.axisText, fontSize: 11 }}
                  axisLine={false}
                  tickLine={false}
                  domain={['auto', 'auto']}
                  tickFormatter={(v: number) => `${v.toFixed(0)} mph`}
                  width={62}
                />
                <ZAxis
                  type="number"
                  dataKey="distanceMiles"
                  range={[60, 260]}
                  name="Distance"
                />
                <Tooltip
                  content={<RidePerformanceTooltip />}
                  cursor={{ strokeDasharray: '3 3', stroke: '#52525B' }}
                />
                <Scatter
                  name="Rides"
                  data={ridePerformance}
                  fill={CHART_COLORS.stravaOrange}
                  fillOpacity={0.85}
                  stroke={CHART_COLORS.amber}
                  strokeWidth={1.5}
                  animationDuration={450}
                />
              </ScatterChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>
    </section>
  );
};

export default AnalyticsCharts;
