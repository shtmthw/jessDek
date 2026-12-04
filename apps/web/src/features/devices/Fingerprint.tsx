import { Skeleton } from '@/components/Skeleton';
import { cn } from '@/lib/cn';
import { useFingerprint } from './useDevices';

/**
 * A device's code: 30 digits in six groups of five, to read out or compare in person or on a call.
 * It's SHA-384 of the user, the device and its key, so it changes if any of them does.
 */
export function FingerprintCode({
  userId,
  deviceId,
  label,
  className,
}: {
  userId: string;
  deviceId: string;
  /** What the code is, for screen readers and tests: "Bob’s device code". */
  label: string;
  className?: string;
}) {
  const code = useFingerprint(userId, deviceId);
  if (!code) return <Skeleton className={cn('h-[3.25rem] w-full max-w-64', className)} />;
  const groups = code.split(' ');
  return (
    <div
      role="group"
      aria-label={label}
      data-code={code}
      className={cn(
        'tabular grid w-fit select-all grid-cols-3 gap-x-3.5 gap-y-1 rounded-xl bg-muted px-3.5 py-2.5 font-mono text-[15px] font-medium leading-6 tracking-wider',
        className,
      )}
    >
      {groups.map((g, i) => (
        <span key={i}>{g}</span>
      ))}
    </div>
  );
}
