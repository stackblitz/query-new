'use client';

import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { MessageSquare, LayoutDashboard } from 'lucide-react';
import { cn } from '@/lib/utils';

interface RoutingConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  recommendation: 'chat' | 'dashboard';
  onSelect: (mode: 'chat' | 'dashboard') => void;
}

const options = [
  {
    mode: 'chat' as const,
    label: 'Chat',
    description: 'Conversational data analysis',
    icon: MessageSquare,
  },
  {
    mode: 'dashboard' as const,
    label: 'Dashboard',
    description: 'Build a visual dashboard',
    icon: LayoutDashboard,
  },
];

export function RoutingConfirmDialog({
  open,
  onOpenChange,
  recommendation,
  onSelect,
}: RoutingConfirmDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>Start a chat or build a dashboard?</DialogTitle>
        </DialogHeader>
        <div className="grid grid-cols-2 gap-3 mt-4">
          {options.map((opt) => {
            const Icon = opt.icon;
            const isRecommended = opt.mode === recommendation;
            return (
              <button
                key={opt.mode}
                onClick={() => onSelect(opt.mode)}
                className={cn(
                  'relative flex flex-col items-center gap-2 rounded-lg border p-4 transition-colors',
                  'hover:bg-accent hover:text-accent-foreground',
                  isRecommended ? 'border-primary bg-primary/5' : 'border-border',
                )}
              >
                <div
                  className={cn(
                    'rounded-full p-2',
                    isRecommended ? 'bg-primary text-primary-foreground' : 'bg-muted',
                  )}
                >
                  <Icon className="h-5 w-5" />
                </div>
                <span className="font-medium">{opt.label}</span>
                <span className="text-xs text-muted-foreground text-center">{opt.description}</span>
                {isRecommended && (
                  <span className="text-[10px] font-medium text-primary-text">
                    (recommended)
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}
