import { Dialog } from '@/components/Dialog';
import { ENTRIES } from './registry';

/** Play: pick a game to invite them to. */
export function PlayDialog({
  open,
  onOpenChange,
  them,
  onInvite,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  them: string;
  onInvite: (gameId: string) => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Play a game"
      description={`${them} gets an invite in the chat.`}
    >
      <ul className="space-y-1.5">
        {ENTRIES.map(({ rules, name, about, icon: Icon }) => (
          <li key={rules.id}>
            <button
              type="button"
              onClick={() => {
                onOpenChange(false);
                onInvite(rules.id);
              }}
              className="flex w-full items-center gap-3.5 rounded-xl border border-border px-3.5 py-3 text-left transition-colors hover:bg-muted/60"
            >
              <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl bg-brand/10 text-brand-text">
                <Icon className="size-5" aria-hidden />
              </span>
              <span className="min-w-0">
                <span className="block text-[15px] font-semibold">{name}</span>
                <span className="block text-sm text-muted-foreground">{about}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </Dialog>
  );
}
