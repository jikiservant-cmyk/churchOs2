'use client';

import { useState } from 'react';
import { History, Smartphone, CheckCircle2, XCircle, ChevronDown, ChevronUp, Clock3 } from 'lucide-react';
import type { BroadcastHistoryDateGroup } from '@/lib/broadcast-history';

type Props = { broadcastDates: BroadcastHistoryDateGroup[] };

const statusStyles: Record<BroadcastHistoryDateGroup['messages'][number]['statusLabel'], string> = {
  Queued: 'text-amber-800 bg-amber-50',
  Sending: 'text-amber-800 bg-amber-50',
  Sent: 'text-emerald-700 bg-emerald-50',
  Partial: 'text-orange-800 bg-orange-50',
  Failed: 'text-red-700 bg-red-50',
  Cancelled: 'text-slate-600 bg-slate-100',
};

export default function BroadcastHistory({ broadcastDates }: Props) {
  const [openDates, setOpenDates] = useState<Record<string, boolean>>({});

  const toggleDate = (dateStr: string) => {
    setOpenDates((prev) => ({ ...prev, [dateStr]: !prev[dateStr] }));
  };

  if (broadcastDates.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-10 text-center flex-1">
        <div className="w-12 h-12 bg-[rgba(90,55,20,0.05)] rounded-full flex items-center justify-center mb-3">
          <Smartphone className="w-6 h-6 text-[#C8B89A]" />
        </div>
        <h3 className="text-[#1E1208] font-bold text-sm">No History</h3>
        <p className="text-[#9A7E65] text-xs mt-1 max-w-[200px]">
          You haven&apos;t sent any bulk SMS broadcasts recently.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {broadcastDates.map((group) => {
        const isOpen = openDates[group.dateStr];
        return (
          <div key={group.dateStr} className="border border-[rgba(90,55,20,0.08)] rounded-xl overflow-hidden bg-white/50">
            <button
              onClick={() => toggleDate(group.dateStr)}
              className="w-full flex items-center justify-between p-3 bg-[rgba(90,55,20,0.02)] hover:bg-[rgba(90,55,20,0.05)] transition-colors"
            >
              <h3 className="text-[11px] font-bold text-[#7A4F30] uppercase tracking-widest">
                {group.dateStr}{' '}
                <span className="ml-2 text-[#9A7E65] lowercase tracking-normal">
                  ({group.messages.length} broadcast{group.messages.length !== 1 ? 's' : ''})
                </span>
              </h3>
              {isOpen ? <ChevronUp className="w-4 h-4 text-[#9A7E65]" /> : <ChevronDown className="w-4 h-4 text-[#9A7E65]" />}
            </button>

            {isOpen && (
              <ul className="divide-y divide-[rgba(90,55,20,0.05)] bg-white">
                {group.messages.map((broadcast) => {
                  const icon = broadcast.statusLabel === 'Sent'
                    ? <CheckCircle2 className="w-3 h-3" />
                    : broadcast.statusLabel === 'Queued' || broadcast.statusLabel === 'Sending'
                      ? <Clock3 className="w-3 h-3" />
                      : <XCircle className="w-3 h-3" />;
                  return (
                    <li key={broadcast.id} className="p-4">
                      <div className="flex justify-between items-start mb-1.5">
                        <span className="text-[10px] font-bold text-[#C8B89A] uppercase tracking-wider">
                          {(() => {
                            const date = new Date(broadcast.created_at);
                            return Number.isNaN(date.getTime())
                              ? ''
                              : date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                          })()}
                        </span>
                        <span className={`flex items-center gap-1 text-[9px] font-bold px-2 py-0.5 rounded-full uppercase tracking-widest ${statusStyles[broadcast.statusLabel]}`}>
                          {icon} {broadcast.statusLabel}
                        </span>
                      </div>
                      <p className="text-[13.5px] leading-relaxed font-medium text-[#1E1208] line-clamp-2">
                        {broadcast.message}
                      </p>
                      <p className="text-[11px] text-[#9A7E65] mt-2 font-medium">
                        Sent to {broadcast.sentCount} of {broadcast.count} recipients
                        {broadcast.failedCount > 0 && (
                          <span className="text-[#B5622A]"> · {broadcast.failedCount} failed</span>
                        )}
                        {broadcast.pendingCount > 0 && (
                          <span> · {broadcast.pendingCount} pending</span>
                        )}
                        {broadcast.cancelledCount > 0 && (
                          <span> · {broadcast.cancelledCount} cancelled</span>
                        )}
                      </p>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        );
      })}
    </div>
  );
}
