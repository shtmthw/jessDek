import { ShieldAlert } from 'lucide-react';
import { INSECURE_SHORT, INSECURE_TITLE, isInsecureContext } from '@/lib/insecure';

/**
 * A slim strip across the top of the app on a page that isn't a secure context (plain HTTP).
 * It stays for the whole session and can't be dismissed: the connection doesn't get safer.
 * Short on purpose (two lines on a phone); the sign-in page gives the full reason.
 * It sits in the layout, not over it, so it never covers the header, and it leaves room for the
 * floating ConnectionBanner pill underneath.
 */
export function InsecureBanner() {
  if (!isInsecureContext()) return null;
  return (
    <div
      role="status"
      aria-label="Connection security"
      className="flex shrink-0 items-start gap-2.5 bg-foreground px-4 pb-2 pt-[max(0.5rem,env(safe-area-inset-top))] text-[13px] leading-snug text-background"
    >
      <ShieldAlert className="mt-px size-4 shrink-0" aria-hidden />
      <p className="min-w-0">
        <strong className="font-semibold">{INSECURE_TITLE}.</strong> {INSECURE_SHORT}
      </p>
    </div>
  );
}
