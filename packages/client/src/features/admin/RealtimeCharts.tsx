import React from 'react';
import type { AnalyticsInfo } from './api';

interface Props {
  analytics: AnalyticsInfo;
}

export function RealtimeCharts({ analytics }: Props) {
  const topRooms = analytics.roomRates.slice(0, 10);
  const maxUpdates = Math.max(1, ...topRooms.map(r => r.updatesApplied));
  const maxEditors = Math.max(1, ...topRooms.map(r => r.editors));

  return (
    <div className="bg-zinc-800 rounded-lg border border-zinc-700 overflow-hidden">
      <div className="px-4 py-3 border-b border-zinc-700">
        <h3 className="text-sm font-semibold text-white">Realtime Metrics</h3>
      </div>
      <div className="p-4 space-y-6">
        {/* Global Rate Summary */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <RateCard label="Edits / min" value={analytics.editsPerMinute} />
          <RateCard label="Editors" value={analytics.activeEditors} />
          <RateCard label="Viewers" value={analytics.activeViewers} />
          <RateCard label="WS Conns" value={analytics.websocketConnections} />
        </div>

        {/* Updates Per Room */}
        {topRooms.length > 0 && (
          <div>
            <h4 className="text-xs font-medium text-zinc-400 uppercase tracking-wider mb-2">
              Updates Applied by Room (top {topRooms.length})
            </h4>
            <div className="space-y-1">
              {topRooms.map(room => {
                const pct = Math.round((room.updatesApplied / maxUpdates) * 100);
                return (
                  <div key={room.roomId} className="flex items-center gap-2">
                    <span className="text-xs font-mono text-zinc-400 w-28 truncate" title={room.roomId}>
                      {room.roomId.length > 12 ? room.roomId.slice(0, 12) + '…' : room.roomId}
                    </span>
                    <div className="flex-1 h-5 bg-zinc-700 rounded-sm overflow-hidden relative">
                      <div
                        className="h-full bg-indigo-500 rounded-sm transition-all duration-500"
                        style={{ width: `${pct}%` }}
                      />
                      <span className="absolute inset-0 flex items-center justify-end pr-1 text-[10px] text-zinc-300 font-mono">
                        {room.updatesApplied}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Editors Per Room */}
        {topRooms.length > 0 && (
          <div>
            <h4 className="text-xs font-medium text-zinc-400 uppercase tracking-wider mb-2">
              Editors by Room (top {topRooms.length})
            </h4>
            <div className="space-y-1">
              {topRooms.map(room => {
                const pct = Math.round((room.editors / maxEditors) * 100);
                return (
                  <div key={room.roomId} className="flex items-center gap-2">
                    <span className="text-xs font-mono text-zinc-400 w-28 truncate" title={room.roomId}>
                      {room.roomId.length > 12 ? room.roomId.slice(0, 12) + '…' : room.roomId}
                    </span>
                    <div className="flex-1 h-5 bg-zinc-700 rounded-sm overflow-hidden relative">
                      <div
                        className="h-full bg-emerald-500 rounded-sm transition-all duration-500"
                        style={{ width: `${pct}%` }}
                      />
                      <span className="absolute inset-0 flex items-center justify-end pr-1 text-[10px] text-zinc-300 font-mono">
                        {room.editors}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Connections Per Room */}
        {topRooms.length > 0 && (
          <div>
            <h4 className="text-xs font-medium text-zinc-400 uppercase tracking-wider mb-2">
              Connections by Room (top {topRooms.length})
            </h4>
            <div className="space-y-1">
              {topRooms.map(room => {
                const maxConns = Math.max(1, ...topRooms.map(r => r.connections));
                const pct = Math.round((room.connections / maxConns) * 100);
                return (
                  <div key={room.roomId} className="flex items-center gap-2">
                    <span className="text-xs font-mono text-zinc-400 w-28 truncate" title={room.roomId}>
                      {room.roomId.length > 12 ? room.roomId.slice(0, 12) + '…' : room.roomId}
                    </span>
                    <div className="flex-1 h-5 bg-zinc-700 rounded-sm overflow-hidden relative">
                      <div
                        className="h-full bg-cyan-500 rounded-sm transition-all duration-500"
                        style={{ width: `${pct}%` }}
                      />
                      <span className="absolute inset-0 flex items-center justify-end pr-1 text-[10px] text-zinc-300 font-mono">
                        {room.connections}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {topRooms.length === 0 && (
          <div className="text-center text-sm text-zinc-500 py-8">No active rooms to chart</div>
        )}
      </div>
    </div>
  );
}

function RateCard({ label, value }: { label: string; value: number }) {
  return (
    <div className="bg-zinc-900/50 rounded p-3 text-center">
      <div className="text-lg font-bold text-white tabular-nums">{value}</div>
      <div className="text-xs text-zinc-500 mt-0.5">{label}</div>
    </div>
  );
}
