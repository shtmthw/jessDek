import { Check } from 'lucide-react';
import { motion } from 'motion/react';
import type { ReactNode } from 'react';
import { cn } from '@/lib/cn';
import { spring } from '@/lib/motion';

/** The choices in a game of secret picks. Once one is pressed, it stays marked until both are in. */
export function PickButtons({
  options,
  picked,
  disabled,
  onPick,
  className,
}: {
  options: { id: string; label: string; show: ReactNode }[];
  picked: string | null;
  disabled: boolean;
  onPick: (id: string) => void;
  className?: string;
}) {
  return (
    <div className={cn('grid gap-2', className)}>
      {options.map(({ id, label, show }) => (
        <motion.button
          key={id}
          type="button"
          aria-label={label}
          aria-pressed={picked === id}
          disabled={disabled || picked !== null}
          onClick={() => onPick(id)}
          whileTap={{ scale: 0.96 }}
          transition={spring.pop}
          className={cn(
            'relative flex min-h-16 items-center justify-center rounded-2xl border px-2 text-center text-[15px] font-medium transition-colors',
            picked === id
              ? 'border-brand bg-brand/10 text-brand-text'
              : 'border-border bg-background enabled:hover:bg-muted disabled:opacity-45',
          )}
        >
          {show}
          {picked === id ? (
            <Check className="absolute right-2 top-2 size-3.5" strokeWidth={3} aria-hidden />
          ) : null}
        </motion.button>
      ))}
    </div>
  );
}
