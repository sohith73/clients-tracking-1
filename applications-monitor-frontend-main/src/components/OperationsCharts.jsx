import React, { useMemo } from 'react';
import {
  BarChart,
  Bar,
  LabelList,
  XAxis,
  YAxis,
  CartesianGrid,
  ResponsiveContainer,
  Cell
} from 'recharts';
import {
  BarChart3,
  Award,
  Trophy,
  Medal
} from 'lucide-react';
import { AnimatedCounter } from './AnimatedCounter';

// performanceMap keys are lowercased emails; operator records may not be.
const appsFor = (map, email) => map[(email || '').toLowerCase()] || 0;

// Priority 1: Top Performers Bar Chart
export function TopPerformersBarChart({ operations, operationsPerformance, loading = false }) {
  const chartData = useMemo(() => {
    return operations
      .map(op => ({
        name: op.name || op.email.split('@')[0],
        applications: appsFor(operationsPerformance, op.email),
        email: op.email
      }))
      .sort((a, b) => b.applications - a.applications);
  }, [operations, operationsPerformance]);

  const renderApplicationsLabel = ({ x, y, width, height, index }) => {
    const entry = chartData[index];
    const total = entry?.applications || 0;

    return (
      <text
        x={x + width + 10}
        y={y + height / 2}
        dominantBaseline="middle"
        textAnchor="start"
        fill="#0f172a"
        fontSize={12}
        fontWeight={600}
      >
        {total.toLocaleString()}
      </text>
    );
  };

  // Colorful palette - mix of different colors
  const COLORS = [
    '#10b981', // Green
    '#3b82f6', // Blue
    '#8b5cf6', // Purple
    '#f59e0b', // Amber
    '#ef4444', // Red
    '#06b6d4', // Cyan
    '#ec4899', // Pink
    '#84cc16', // Lime
    '#f97316', // Orange
    '#6366f1', // Indigo
    '#14b8a6', // Teal
    '#a855f7', // Violet
    '#eab308', // Yellow
    '#22c55e', // Green
    '#0ea5e9', // Sky
  ];

  return (
    <div className="bg-white rounded-lg shadow-sm border border-slate-200 p-6 mb-6">
      <h3 className="text-lg font-semibold text-slate-900 mb-4">
        Top Performers
        {loading && (
          <span className="ml-2 inline-block w-3 h-3 bg-green-500 rounded-full animate-pulse"></span>
        )}
      </h3>
      {loading && chartData.length === 0 ? (
        <div className="flex items-center justify-center h-[300px]">
          <div className="text-center">
            <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-green-600 mx-auto mb-4"></div>
            <p className="text-slate-600">Loading performance data...</p>
          </div>
        </div>
      ) : (
        <ResponsiveContainer width="100%" height={Math.max(300, chartData.length * 40)}>
          <BarChart data={chartData} layout="vertical" margin={{ top: 5, right: 80, left: 100, bottom: 5 }}>
            <CartesianGrid strokeDasharray="3 3" />
            <XAxis type="number" />
            <YAxis dataKey="name" type="category" width={120} />
            <Bar 
              dataKey="applications" 
              radius={[0, 8, 8, 0]}
              animationDuration={loading ? 0 : 1000}
              animationBegin={0}
            >
              {/* Always-visible values on bars (instead of hover tooltip) */}
              <LabelList dataKey="applications" content={renderApplicationsLabel} />
              {chartData.map((entry, index) => (
                <Cell key={`cell-${index}`} fill={COLORS[index % COLORS.length]} />
              ))}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      )}
    </div>
  );
}

// Priority 1: Monthly Leaderboard Widget
export function MonthlyLeaderboard({ operations, operationsPerformance }) {
  const topPerformers = useMemo(() => {
    return operations
      .map(op => ({
        name: op.name || op.email.split('@')[0],
        email: op.email,
        applications: appsFor(operationsPerformance, op.email)
      }))
      .sort((a, b) => b.applications - a.applications)
      .slice(0, 3);
  }, [operations, operationsPerformance]);

  const totalApplications = useMemo(() => {
    return operations.reduce((sum, op) => sum + appsFor(operationsPerformance, op.email), 0);
  }, [operations, operationsPerformance]);

  const medals = [
    { position: 1, bgColor: 'bg-yellow-100', borderColor: 'border-yellow-400', textColor: 'text-yellow-800', iconColor: 'text-yellow-600' },
    { position: 2, bgColor: 'bg-gray-100', borderColor: 'border-gray-400', textColor: 'text-gray-800', iconColor: 'text-gray-600' },
    { position: 3, bgColor: 'bg-orange-100', borderColor: 'border-orange-400', textColor: 'text-orange-800', iconColor: 'text-orange-600' }
  ];

  return (
    <div className="bg-white rounded-lg shadow-sm border border-slate-200 p-6 mb-6">
      <h3 className="text-lg font-semibold text-slate-900 mb-4">Monthly Leaderboard</h3>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {topPerformers.map((performer, index) => {
          const medal = medals[index];
          const percentage = totalApplications > 0
            ? ((performer.applications / totalApplications) * 100).toFixed(1)
            : '0.0';

          return (
            <div
              key={performer.email}
              className={`${medal.bgColor} ${medal.borderColor} border-2 rounded-lg p-4 text-center`}
            >
              <div className="flex justify-center mb-2">
                {medal.position === 1 && <Trophy className={`w-10 h-10 ${medal.iconColor}`} />}
                {medal.position === 2 && <Medal className={`w-10 h-10 ${medal.iconColor}`} />}
                {medal.position === 3 && <Award className={`w-10 h-10 ${medal.iconColor}`} />}
              </div>
              <div className={`${medal.textColor} font-bold text-lg mb-1`}>{performer.name}</div>
              <div className={`${medal.textColor} text-2xl font-bold mb-1`}>{performer.applications}</div>
              <div className={`${medal.textColor} text-sm`}>Applications</div>
              <div className={`${medal.textColor} text-xs mt-1`}>{percentage}% of team total</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// Priority 1: Team Performance Summary Cards
export function TeamPerformanceSummary({ operations, operationsPerformance, loading = false }) {
  const stats = useMemo(() => {
    const totalApplications = operations.reduce((sum, op) => sum + appsFor(operationsPerformance, op.email), 0);
    const avgApplications = operations.length > 0 ? (totalApplications / operations.length).toFixed(1) : 0;
    
    // Only consider performers with applications > 0
    const performersWithApplications = operations
      .map(op => ({
        name: op.name || op.email.split('@')[0],
        email: op.email,
        applications: appsFor(operationsPerformance, op.email)
      }))
      .filter(p => p.applications > 0)
      .sort((a, b) => b.applications - a.applications);
    
    const topPerformer = performersWithApplications.length > 0 
      ? performersWithApplications[0] 
      : { name: 'N/A', email: '', applications: 0 };
    
    const totalClients = new Set(operations.flatMap(op => op.managedUsers || [])).size;

    return {
      totalApplications,
      avgApplications,
      topPerformer,
      totalClients
    };
  }, [operations, operationsPerformance]);

  const cards = [
    {
      title: 'Total Applications',
      value: stats.totalApplications,
      Icon: BarChart3,
      color: 'bg-blue-500'
    },
    {
      title: 'Top Performer',
      value: stats.topPerformer.name,
      subtitle: `${stats.topPerformer.applications.toLocaleString()} complete applications`,
      Icon: Award,
      color: 'bg-yellow-500'
    }
  ];

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
      {cards.map((card, index) => {
        const IconComponent = card.Icon;
        return (
          <div key={index} className="bg-white rounded-lg shadow-sm border border-slate-200 p-6">
            <div className="flex items-center justify-between mb-2">
              <div className={`${card.color} w-12 h-12 rounded-lg flex items-center justify-center`}>
                <IconComponent className="w-6 h-6 text-white" />
              </div>
            </div>
            <div className="text-sm text-slate-600 mb-1">{card.title}</div>
            <div className="text-2xl font-bold text-slate-900">
              {typeof card.value === 'number' ? (
                <AnimatedCounter value={card.value} loading={loading} />
              ) : (
                card.value
              )}
            </div>
            {card.subtitle && (
              <div className="text-xs text-slate-500 mt-1">
                {card.subtitle}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
