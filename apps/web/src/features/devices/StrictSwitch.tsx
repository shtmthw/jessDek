import { useId, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Switch } from '@/components/Switch';
import { setStrict } from '@/features/devices';
import { useStrict } from './useDevices';

/**
 * "Approve every device myself" (HARDENING.md §4): the first look at someone from now on trusts
 * nothing, so even the devices they have then wait for approval. It changes nothing for people
 * already known. The knob moves the moment it's pressed; if saving fails it slides back.
 */
export function StrictSwitch() {
  const strict = useStrict();
  const [asked, setAsked] = useState<boolean | null>(null);
  // Only the latest press clears `asked`, so two quick presses don't flash the older answer.
  const latest = useRef(0);
  const id = useId();

  async function change(on: boolean) {
    const mine = ++latest.current;
    setAsked(on);
    try {
      await setStrict(on);
    } catch {
      toast.error('Couldn’t save that. Try again.');
    } finally {
      if (latest.current === mine) setAsked(null);
    }
  }

  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <span id={`${id}-label`} className="text-sm font-medium">
          Approve every device myself
        </span>
        <p id={`${id}-hint`} className="mt-0.5 text-xs text-muted-foreground">
          People you open a chat with from now on will have all their devices wait for your
          approval, even the ones they have today. People you already know keep the devices you’ve
          approved.
        </p>
      </div>
      <Switch
        checked={asked ?? strict}
        onChange={(on) => void change(on)}
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-hint`}
      />
    </div>
  );
}
